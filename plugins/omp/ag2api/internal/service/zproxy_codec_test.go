package service

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/Mag1cFall/Antigravity2API/internal/antigravity"
)

func zproxyOutputFixture(t *testing.T, request antigravity.GenerateRequest, family string) *ZProxyOutput {
	t.Helper()
	model := antigravity.CatalogModel{ID: "fixture", ModelProvider: family, MaxOutputTokens: 1024, MaxTokens: 8192, SupportsImages: true}
	prepared, out, err := ZProxyPrepare(request, model, ZProxySignatures{})
	if err != nil {
		t.Fatal(err)
	}
	body, err := antigravity.BuildEnvelope("", model, antigravity.Conversation{}, prepared.System, prepared.Contents, prepared.Tools, prepared.Config, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	out.SetPrompt(body.Request)
	return out
}

func TestZProxyOutputRetainsClaudeEnumRepair(t *testing.T) {
	request := antigravity.GenerateRequest{Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "choose"}}}},
		Tools: antigravity.Tools{Functions: []antigravity.FunctionDeclaration{{Name: "color", Parameters: json.RawMessage(`{"type":"object","properties":{"color":{"type":"string","enum":["red","blue"]}}}`)}}}}
	out := zproxyOutputFixture(t, request, antigravity.ProviderAnthropic)
	wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"functionCall\":{\"id\":\"call\",\"name\":\"color\",\"args\":{\"color\":\"\\\"red\\\"\"}}}]},\"finishReason\":\"STOP\"}]}}\n\n"
	var args string
	_, err := out.Decode(context.Background(), io.NopCloser(strings.NewReader(wire)), 1<<20, func(event antigravity.Event) error {
		if event.ToolCall != nil {
			args = string(event.ToolCall.Arguments)
		}
		return nil
	})
	if err != nil || args != `{"color":"red"}` {
		t.Fatalf("repaired args %s, error %v", args, err)
	}
}

func TestZProxyDecodedSizeLimitIsAnError(t *testing.T) {
	request := antigravity.GenerateRequest{Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "hi"}}}}}
	out := zproxyOutputFixture(t, request, antigravity.ProviderGoogle)
	wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"long answer\"}]},\"finishReason\":\"STOP\"}]}}\n\n"
	var errorEvent bool
	result, err := out.Decode(context.Background(), io.NopCloser(strings.NewReader(wire)), 16, func(event antigravity.Event) error {
		errorEvent = errorEvent || event.Kind == antigravity.EventError
		return nil
	})
	if err == nil || !errorEvent || result.Complete {
		t.Fatalf("limit was ignored: %+v %v", result, err)
	}
}

type zproxyLimitReader struct{ data *strings.Reader }

func (reader *zproxyLimitReader) Read(p []byte) (int, error) {
	n, err := reader.data.Read(p)
	if err == io.EOF {
		err = ZProxyRawLimitError
	}
	return n, err
}
func (*zproxyLimitReader) Close() error { return nil }

func TestZProxyRawLimitCannotBecomeSuccessAfterAToolCall(t *testing.T) {
	request := antigravity.GenerateRequest{Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "hi"}}}},
		Tools: antigravity.Tools{Functions: []antigravity.FunctionDeclaration{{Name: "lookup", Parameters: json.RawMessage(`{"type":"object"}`)}}}}
	out := zproxyOutputFixture(t, request, antigravity.ProviderGoogle)
	wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"functionCall\":{\"id\":\"call\",\"name\":\"lookup\",\"args\":{}}}]}}]}}\n\n"
	var errorEvent bool
	result, err := out.Decode(context.Background(), &zproxyLimitReader{data: strings.NewReader(wire)}, 1<<20, func(event antigravity.Event) error {
		errorEvent = errorEvent || event.Kind == antigravity.EventError
		return nil
	})
	if err == nil || !errorEvent || result.Complete {
		t.Fatalf("raw limit became success: %+v %v", result, err)
	}
}

// A strict declaration may carry any JSON Schema the client sent, including a $ref
// the pinned compiler cannot load: nothing is compiled here, and the declaration and
// the call the model made both travel unchanged.
func TestZProxyPrepareKeepsStrictToolSchemas(t *testing.T) {
	parameters := json.RawMessage(`{"type":"object","properties":{"book":{"$ref":"https://schemas.invalid/book.json"}},"required":["book"]}`)
	request := antigravity.GenerateRequest{
		Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "Find a book"}}}},
		Tools: antigravity.Tools{Functions: []antigravity.FunctionDeclaration{
			{Name: "find_book", Strict: true, Parameters: json.RawMessage(parameters)}}},
	}
	model := antigravity.CatalogModel{ID: "fixture", ModelProvider: antigravity.ProviderGoogle, MaxOutputTokens: 1024, MaxTokens: 8192, SupportsImages: true}
	prepared, out, err := ZProxyPrepare(request, model, ZProxySignatures{})
	if err != nil {
		t.Fatalf("a strict tool schema was rejected: %v", err)
	}
	if declaration := prepared.Tools.Functions[0]; declaration.Name != "find_book" || string(declaration.Parameters) != string(parameters) {
		t.Fatalf("the tool declaration changed: %+v", declaration)
	}
	wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{" +
		"\"functionCall\":{\"id\":\"call-1\",\"name\":\"find_book\",\"args\":{}}}]},\"finishReason\":\"STOP\"}]}}\n\n"
	call, finish := (*antigravity.FunctionCall)(nil), ""
	result, err := out.Decode(context.Background(), io.NopCloser(strings.NewReader(wire)), 1<<20, func(event antigravity.Event) error {
		if event.ToolCall != nil {
			call = event.ToolCall
		}
		if event.Kind == antigravity.EventFinish {
			finish = event.FinishReason
		}
		return nil
	})
	if err != nil || call == nil || call.ID != "call-1" || call.Name != "find_book" || finish != "STOP" || !result.Complete {
		t.Fatalf("the strict call was rejected: %+v %q %+v %v", call, finish, result, err)
	}
}

// A request that declared no tools still gets the call the model made: the worker
// neither drops it nor rewrites the stop to UNEXPECTED_TOOL_CALL.
func TestZProxyOutputForwardsUndeclaredToolCalls(t *testing.T) {
	request := antigravity.GenerateRequest{Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "hi"}}}}}
	out := zproxyOutputFixture(t, request, antigravity.ProviderGoogle)
	wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{" +
		"\"functionCall\":{\"id\":\"call-1\",\"name\":\"lookup\",\"args\":{\"key\":\"book\"}}}]},\"finishReason\":\"STOP\"}]}}\n\n"
	var call *antigravity.FunctionCall
	var finish string
	result, err := out.Decode(context.Background(), io.NopCloser(strings.NewReader(wire)), 1<<20, func(event antigravity.Event) error {
		if event.ToolCall != nil {
			call = event.ToolCall
		}
		if event.Kind == antigravity.EventFinish {
			finish = event.FinishReason
		}
		return nil
	})
	if err != nil || call == nil || call.ID != "call-1" || call.Name != "lookup" || string(call.Arguments) != `{"key":"book"}` {
		t.Fatalf("the undeclared call was dropped: %+v %v", call, err)
	}
	if finish != "STOP" || !result.Complete {
		t.Fatalf("the answer was reported as %q: %+v", finish, result)
	}
}

// The prepared request keeps the client's JSON format for the upstream instruction,
// but an answer the client's schema would reject is forwarded as the model wrote it.
func TestZProxyOutputForwardsUnmatchedJSON(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","properties":{"ok":{"$ref":"https://schemas.invalid/flag.json"}},"required":["ok"]}`)
	request := antigravity.GenerateRequest{
		Contents: []antigravity.Content{{Role: antigravity.RoleUser, Parts: []antigravity.Part{{Text: "JSON"}}}},
		Config:   antigravity.GenerationConfig{ResponseMIMEType: "application/json", ResponseSchema: schema},
	}
	model := antigravity.CatalogModel{ID: "fixture", ModelProvider: antigravity.ProviderGoogle, MaxOutputTokens: 1024, MaxTokens: 8192, SupportsImages: true}
	prepared, _, err := ZProxyPrepare(request, model, ZProxySignatures{})
	if err != nil {
		t.Fatalf("the response schema was rejected: %v", err)
	}
	if !strings.EqualFold(prepared.Config.ResponseMIMEType, "application/json") || string(prepared.Config.ResponseSchema) != string(schema) {
		t.Fatalf("the response format was not forwarded: %+v", prepared.Config)
	}
	parts := prepared.Contents[0].Parts
	if last := parts[len(parts)-1].Text; !strings.Contains(last, "conforms to this JSON Schema") || !strings.Contains(last, "$ref") {
		t.Fatalf("the response schema instruction was not forwarded: %+v", parts)
	}
	for _, answer := range []string{"prose", `{"ok":"wrong"}`} {
		_, out, err := ZProxyPrepare(request, model, ZProxySignatures{})
		if err != nil {
			t.Fatal(err)
		}
		quoted, _ := json.Marshal(answer)
		wire := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":" +
			string(quoted) + "}]},\"finishReason\":\"STOP\"}]}}\n\n"
		var text strings.Builder
		result, err := out.Decode(context.Background(), io.NopCloser(strings.NewReader(wire)), 1<<20, func(event antigravity.Event) error {
			if event.Kind == antigravity.EventText {
				text.WriteString(event.Text)
			}
			return nil
		})
		if err != nil || !result.Complete || text.String() != answer {
			t.Fatalf("a mismatched answer was rejected or rewritten: %q %+v %v", text.String(), result, err)
		}
	}
}
