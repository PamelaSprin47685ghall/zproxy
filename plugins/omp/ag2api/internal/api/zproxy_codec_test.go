package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Mag1cFall/Antigravity2API/internal/antigravity"
	"github.com/Mag1cFall/Antigravity2API/internal/service"
)

func zproxyTestModel(provider string) ZProxyModel {
	return ZProxyModel{ID: "fixture-model", ModelProvider: ZProxyProvider(provider), MaxTokens: 8192,
		MaxOutputTokens: 1024, SupportsThinking: true, SupportsImages: true}
}

func zproxyFrame(parts string) string {
	return `data: {"response":{"modelVersion":"fixture-wire","candidates":[{"content":{"role":"model","parts":` + parts + `}}]}}` + "\n\n"
}

func zproxyEnd() string {
	return "data: {\"response\":{\"candidates\":[{\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":7,\"cachedContentTokenCount\":2,\"candidatesTokenCount\":3,\"thoughtsTokenCount\":2,\"totalTokenCount\":12}}}\n\n"
}

func zproxyDecodeFixture(t *testing.T, raw, response, family, path string, order bool, cache *ZProxyCache) *httptest.ResponseRecorder {
	t.Helper()
	writer := httptest.NewRecorder()
	request := httptest.NewRequest("POST", "http://private/decode", nil)
	ZProxyDecode(writer, request, path, []byte(raw), zproxyTestModel(family), io.NopCloser(strings.NewReader(response)), order, cache)
	return writer
}

// zproxyToolCalls reads the ids, names and raw argument JSON a client received.
func zproxyToolCalls(t *testing.T, stream bool, text string) map[string][2]string {
	t.Helper()
	calls := map[string][2]string{}
	record := func(body map[string]any) {
		choices, _ := body["choices"].([]any)
		for _, choice := range choices {
			choice, _ := choice.(map[string]any)
			message, _ := choice["delta"].(map[string]any)
			if message == nil {
				message, _ = choice["message"].(map[string]any)
			}
			list, _ := message["tool_calls"].([]any)
			for _, item := range list {
				item, _ := item.(map[string]any)
				function, _ := item["function"].(map[string]any)
				id, _ := item["id"].(string)
				name, _ := function["name"].(string)
				args, _ := function["arguments"].(string)
				calls[id] = [2]string{name, args}
			}
		}
	}
	if !stream {
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatalf("the unary response is not JSON: %v %s", err, text)
		}
		record(body)
		return calls
	}
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
			t.Fatalf("the stream frame is not JSON: %v %s", err, line)
		}
		record(chunk)
	}
	return calls
}

func zproxyArguments(t *testing.T, raw string) any {
	t.Helper()
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		t.Fatalf("the forwarded arguments are not JSON: %v %s", err, raw)
	}
	return value
}

// zproxyContent returns the answer text a client received, streamed or not.
func zproxyContent(t *testing.T, stream bool, text string) string {
	t.Helper()
	record := func(body map[string]any) string {
		var answer strings.Builder
		choices, _ := body["choices"].([]any)
		for _, choice := range choices {
			choice, _ := choice.(map[string]any)
			message, _ := choice["delta"].(map[string]any)
			if message == nil {
				message, _ = choice["message"].(map[string]any)
			}
			if value, _ := message["content"].(string); value != "" {
				answer.WriteString(value)
			}
		}
		return answer.String()
	}
	if !stream {
		var body map[string]any
		if err := json.Unmarshal([]byte(text), &body); err != nil {
			t.Fatalf("the unary response is not JSON: %v %s", err, text)
		}
		return record(body)
	}
	var answer strings.Builder
	for _, line := range strings.Split(text, "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
			t.Fatalf("the stream frame is not JSON: %v %s", err, line)
		}
		answer.WriteString(record(chunk))
	}
	return answer.String()
}

func TestZProxyPrepareUsesThePinnedToolAndSchemaRules(t *testing.T) {
	raw := []byte(`{"model":"friendly","messages":[{"role":"user","content":"Find a book"}],"tools":[{"type":"function","function":{"name":"find.book","parameters":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]},"strict":true}}],"tool_choice":"required","parallel_tool_calls":false,"max_tokens":20}`)
	body, err := ZProxyPrepare(raw, zproxyTestModel("anthropic"), "private-project", "fixture-session")
	if err != nil {
		t.Fatal(err)
	}
	if body.Model != "fixture-model" || body.Project != "private-project" || body.Request.Tools[0].FunctionDeclarations[0].Name != "find_book" {
		t.Fatalf("unexpected prepared wire: %+v", body)
	}
	if !strings.Contains(body.Request.SystemInstruction.Parts[0].Text, "Call at most one function") {
		t.Fatal("the upstream tool-choice rules were not applied")
	}
	if body.Request.GenerationConfig.MaxOutputTokens != 1024 {
		t.Fatal("the catalog output limit changed")
	}
}

func TestZProxyStreamPreservesToolsReasoningUsageAndNames(t *testing.T) {
	raw := `{"model":"friendly","stream":true,"stream_options":{"include_usage":true},"messages":[{"role":"user","content":"Find a book"}],"tools":[{"type":"function","function":{"name":"find.book","parameters":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}}}]}`
	wire := zproxyFrame(`[{"thought":true,"text":"consider"}]`) + zproxyFrame(`[{"text":"Found it"}]`) +
		zproxyFrame(`[{"functionCall":{"id":"original-call","name":"find_book","args":{"title":"Example"}},"thoughtSignature":"tool-signature"}]`) + zproxyEnd()
	response := zproxyDecodeFixture(t, raw, wire, "anthropic", "/v1/chat/completions", false, nil)
	text := response.Body.String()
	for _, expected := range []string{`"model":"friendly"`, `"reasoning_content":"consider"`, `"content":"Found it"`,
		`"name":"find.book"`, `"id":"original-call"`, `"thought_signature":"tool-signature"`, `"finish_reason":"tool_calls"`,
		`"completion_tokens":5`, `"cached_tokens":2`, "data: [DONE]"} {
		if !strings.Contains(text, expected) {
			t.Fatalf("missing %s in %s", expected, text)
		}
	}
}

func TestZProxyStopAndStrictJSONUseTheRealOutputProcessor(t *testing.T) {
	response := zproxyDecodeFixture(t, `{"model":"friendly","messages":[{"role":"user","content":"hello"}],"stop":"<STOP>"}`,
		zproxyFrame(`[{"text":"Hello<ST"}]`)+zproxyFrame(`[{"text":"OP>hidden"}]`)+zproxyEnd(), "google", "/v1/chat/completions", false, nil)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"content":"Hello"`) || strings.Contains(response.Body.String(), "hidden") {
		t.Fatal(response.Body.String())
	}
	request := `{"model":"friendly","messages":[{"role":"user","content":"JSON"}],"response_format":{"type":"json_schema","json_schema":{"schema":{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}}}}`
	for _, value := range []string{"```json\n{\"ok\":true}\n```", `{"ok":"wrong"}`, "no JSON at all"} {
		part, _ := json.Marshal([]map[string]string{{"text": value}})
		result := zproxyDecodeFixture(t, request, zproxyFrame(string(part))+zproxyEnd(), "google", "/v1/chat/completions", false, nil)
		if result.Code != 200 || zproxyContent(t, false, result.Body.String()) != value {
			t.Fatalf("a JSON-format answer was rewritten or rejected: %s", result.Body.String())
		}
	}
}

func TestZProxyStrictToolArgumentsAndOutputLimitRules(t *testing.T) {
	request := `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"tool"}],"tools":[{"type":"function","function":{"name":"lookup","strict":true,"parameters":{"type":"object","properties":{"key":{"type":"string"}},"required":["key"]}}}]}`
	result := zproxyDecodeFixture(t, request, zproxyFrame(`[{"functionCall":{"id":"one","name":"lookup","args":{"key":42}}}]`)+zproxyEnd(), "google", "/v1/chat/completions", false, nil)
	text := result.Body.String()
	if result.Code != 200 || strings.Contains(text, "upstream_error") {
		t.Fatal(text)
	}
	if args := zproxyArguments(t, zproxyToolCalls(t, true, text)["one"][1]); !reflect.DeepEqual(args, map[string]any{"key": float64(42)}) {
		t.Fatalf("strict arguments changed: %v %s", args, text)
	}
	limited := "data: {\"response\":{\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"over limit\"}]}}],\"usageMetadata\":{\"promptTokenCount\":7,\"candidatesTokenCount\":3,\"totalTokenCount\":10}}}\n\n" + zproxyEnd()
	result = zproxyDecodeFixture(t, `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"limit"}],"max_tokens":2}`,
		limited, "google", "/v1/chat/completions", false, nil)
	if strings.Contains(result.Body.String(), "over limit") || !strings.Contains(result.Body.String(), `"finish_reason":"length"`) {
		t.Fatal(result.Body.String())
	}
}

// A client that declared required tool arguments still owns the decision: a model
// call that omits them must reach the client unchanged instead of becoming a 502.
func TestZProxyToolCallsMissingRequiredArgumentsPassThrough(t *testing.T) {
	const tools = `"tools":[{"type":"function","function":{"name":"kanban_finish","parameters":{"type":"object","properties":{"i":{"type":"string"},"status":{"type":"string"}},"required":["i"]}}}]`
	for _, test := range []struct {
		name   string
		stream bool
		args   string
	}{
		{name: "empty", stream: true, args: "{}"},
		{name: "empty-unary", args: "{}"},
		{name: "partial", stream: true, args: `{"status":"done"}`},
		{name: "partial-unary", args: `{"status":"done"}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := `{"model":"friendly","messages":[{"role":"user","content":"finish"}],` + tools
			if test.stream {
				request += `,"stream":true`
			}
			request += `}`
			wire := zproxyFrame(`[{"functionCall":{"id":"call-1","name":"kanban_finish","args":`+test.args+`}}]`) + zproxyEnd()
			result := zproxyDecodeFixture(t, request, wire, "google", "/v1/chat/completions", false, nil)
			text := result.Body.String()
			if result.Code != 200 || !strings.Contains(text, `"finish_reason":"tool_calls"`) {
				t.Fatalf("tool call was not forwarded: %s", text)
			}
			call, found := zproxyToolCalls(t, test.stream, text)["call-1"]
			if !found || call[0] != "kanban_finish" || !reflect.DeepEqual(zproxyArguments(t, call[1]), zproxyArguments(t, test.args)) {
				t.Fatalf("the call changed on the way to the client: %v %s", call, text)
			}
			for _, rejected := range []string{"upstream_error", "missing required argument", "Internal server error"} {
				if strings.Contains(text, rejected) {
					t.Fatalf("tool call was rejected with %q: %s", rejected, text)
				}
			}
			if test.stream && !strings.Contains(text, "data: [DONE]") {
				t.Fatalf("the stream did not finish: %s", text)
			}
		})
	}
}

// One tolerable call must not discard its siblings, and a nested required property
// inside a strict schema is the client's own contract, not an upstream failure.
func TestZProxyToolCallArgumentContractsDoNotDropCalls(t *testing.T) {
	const tools = `"tools":[{"type":"function","function":{"name":"kanban_finish","parameters":{"type":"object","properties":{"i":{"type":"string"}},"required":["i"]}}},` +
		`{"type":"function","function":{"name":"search","strict":true,"parameters":{"type":"object","properties":{"query":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}},"required":["query"]}}}]`
	request := `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"act"}],` + tools + `}`
	wire := zproxyFrame(`[{"functionCall":{"id":"call-1","name":"kanban_finish","args":{}}},{"functionCall":{"id":"call-2","name":"search","args":{"query":{}}}}]`) + zproxyEnd()
	result := zproxyDecodeFixture(t, request, wire, "google", "/v1/chat/completions", false, nil)
	text := result.Body.String()
	if result.Code != 200 || !strings.Contains(text, `"finish_reason":"tool_calls"`) || !strings.Contains(text, "data: [DONE]") {
		t.Fatalf("tolerable calls were not both forwarded: %s", text)
	}
	calls := zproxyToolCalls(t, true, text)
	if len(calls) != 2 || calls["call-1"][0] != "kanban_finish" || calls["call-2"][0] != "search" ||
		!reflect.DeepEqual(zproxyArguments(t, calls["call-2"][1]), map[string]any{"query": map[string]any{}}) {
		t.Fatalf("tolerable calls changed: %v %s", calls, text)
	}
	for _, rejected := range []string{"upstream_error", "missing required argument", "strict schema"} {
		if strings.Contains(text, rejected) {
			t.Fatalf("a tolerable call was rejected with %q: %s", rejected, text)
		}
	}
}

// A strict declaration may carry any JSON Schema the client sends, including a $ref
// the pinned compiler cannot load. The declaration travels upstream as it is, and the
// call the model made reaches the client instead of a 400 or a 502.
func TestZProxyStrictToolSchemaWithReferenceIsForwarded(t *testing.T) {
	const parameters = `{"type":"object","properties":{"book":{"$ref":"https://schemas.invalid/book.json"}},"required":["book"]}`
	raw := `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"Find a book"}],` +
		`"tools":[{"type":"function","function":{"name":"find_book","strict":true,"parameters":` + parameters + `}}]}`
	body, err := ZProxyPrepare([]byte(raw), zproxyTestModel("google"), "project", "session")
	if err != nil {
		t.Fatalf("a strict tool schema was rejected: %v", err)
	}
	// The pinned Google wire profile rewrites a schema it cannot send as-is into
	// parameters and keeps the client's JSON Schema, $ref included, in the description.
	declaration := body.Request.Tools[0].FunctionDeclarations[0]
	if declaration.Name != "find_book" || !strings.Contains(declaration.Description, `"$ref":"https://schemas.invalid/book.json"`) {
		t.Fatalf("the tool declaration changed on the way upstream: %+v", declaration)
	}
	wire := zproxyFrame(`[{"functionCall":{"id":"call-1","name":"find_book","args":{"book":{"title":"Example"}}}}]`) + zproxyEnd()
	result := zproxyDecodeFixture(t, raw, wire, "google", "/v1/chat/completions", false, nil)
	text := result.Body.String()
	if result.Code != 200 || !strings.Contains(text, `"finish_reason":"tool_calls"`) || strings.Contains(text, "upstream_error") {
		t.Fatalf("the strict call was rejected: %s", text)
	}
	call, found := zproxyToolCalls(t, true, text)["call-1"]
	if !found || call[0] != "find_book" || !reflect.DeepEqual(zproxyArguments(t, call[1]), map[string]any{"book": map[string]any{"title": "Example"}}) {
		t.Fatalf("the strict call changed: %v %s", call, text)
	}
}

// Upstream drops a function call when the request declared no functions and reports
// UNEXPECTED_TOOL_CALL. The worker keeps the call the model made in both modes.
func TestZProxyUndeclaredToolCallsReachTheClient(t *testing.T) {
	for _, stream := range []bool{false, true} {
		name, streaming := "unary", ""
		if stream {
			name, streaming = "stream", `"stream":true,`
		}
		t.Run(name, func(t *testing.T) {
			request := `{"model":"friendly",` + streaming + `"messages":[{"role":"user","content":"look something up"}]}`
			wire := zproxyFrame(`[{"functionCall":{"id":"call-1","name":"lookup","args":{"key":"book"}}}]`) + zproxyEnd()
			result := zproxyDecodeFixture(t, request, wire, "google", "/v1/chat/completions", false, nil)
			text := result.Body.String()
			if result.Code != 200 || !strings.Contains(text, `"finish_reason":"tool_calls"`) {
				t.Fatalf("the undeclared call did not reach the client: %s", text)
			}
			call, found := zproxyToolCalls(t, stream, text)["call-1"]
			if !found || call[0] != "lookup" || !reflect.DeepEqual(zproxyArguments(t, call[1]), map[string]any{"key": "book"}) {
				t.Fatalf("the call changed on the way to the client: %v %s", call, text)
			}
			if stream && !strings.Contains(text, "data: [DONE]") {
				t.Fatalf("the stream did not finish: %s", text)
			}
			for _, rejected := range []string{"UNEXPECTED_TOOL_CALL", "upstream_error"} {
				if strings.Contains(text, rejected) {
					t.Fatalf("the call was reported as %q: %s", rejected, text)
				}
			}
		})
	}
}

// The client's response_format still travels upstream as the instruction written for
// it, but the worker no longer fails an answer that does not match: the caller judges.
func TestZProxyResponseFormatIsForwardedWithoutJSONRejection(t *testing.T) {
	const schema = `{"type":"object","properties":{"ok":{"$ref":"https://schemas.invalid/flag.json"}},"required":["ok"]}`
	formats := []struct{ name, format string }{
		{"json_object", `{"type":"json_object"}`},
		{"json_schema", `{"type":"json_schema","json_schema":{"name":"answer","schema":` + schema + `}}`},
	}
	for _, format := range formats {
		for _, stream := range []bool{false, true} {
			name, streaming := "unary", ""
			if stream {
				name, streaming = "stream", `"stream":true,`
			}
			t.Run(format.name+"/"+name, func(t *testing.T) {
				request := `{"model":"friendly",` + streaming + `"messages":[{"role":"user","content":"JSON please"}],"response_format":` + format.format + `}`
				body, err := ZProxyPrepare([]byte(request), zproxyTestModel("google"), "project", "session")
				if err != nil {
					t.Fatalf("the response format was rejected: %v", err)
				}
				parts := body.Request.Contents[0].Parts
				if instruction := parts[len(parts)-1].Text; !strings.HasPrefix(instruction, "Respond with a single JSON value") {
					t.Fatalf("the response format instruction was not forwarded: %+v", parts)
				}
				if strings.Contains(format.name, "json_schema") && !strings.Contains(parts[len(parts)-1].Text, `"$ref":"https://schemas.invalid/flag.json"`) {
					t.Fatal("the response schema was not forwarded")
				}
				for _, answer := range []string{"That is prose, not JSON.", `{"ok":"wrong"}`} {
					part, _ := json.Marshal([]map[string]string{{"text": answer}})
					result := zproxyDecodeFixture(t, request, zproxyFrame(string(part))+zproxyEnd(), "google", "/v1/chat/completions", false, nil)
					text := result.Body.String()
					if result.Code != 200 || zproxyContent(t, stream, text) != answer {
						t.Fatalf("a mismatched answer was rejected or rewritten: %s", text)
					}
					for _, rejected := range []string{"upstream_error", "does not match the requested JSON format"} {
						if strings.Contains(text, rejected) {
							t.Fatalf("the answer was rejected with %q: %s", rejected, text)
						}
					}
				}
			})
		}
	}
}

func TestZProxyLegacyAndReasoningOrder(t *testing.T) {
	wire := zproxyFrame(`[{"text":"visible"}]`) + zproxyFrame(`[{"thought":true,"text":"late-thought"}]`) + zproxyEnd()
	for _, streaming := range []bool{false, true} {
		request, _ := json.Marshal(map[string]any{"model": "friendly", "prompt": "hello", "stream": streaming})
		result := zproxyDecodeFixture(t, string(request), wire, "google", "/v1/completions", false, nil)
		if result.Code != 200 || !strings.Contains(result.Body.String(), `"object":"text_completion"`) || !strings.Contains(result.Body.String(), "visible") {
			t.Fatal(result.Body.String())
		}
	}
	for _, order := range []bool{false, true} {
		result := zproxyDecodeFixture(t, `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"hi"}]}`, wire,
			"google", "/v1/chat/completions", order, nil)
		text := result.Body.String()
		if (strings.Index(text, "late-thought") < strings.Index(text, "visible")) != order {
			t.Fatal(text)
		}
	}
}

func TestZProxyToolCallOrderingPreventsInterleaving(t *testing.T) {
	request := `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"act"}],"tools":[` +
		`{"type":"function","function":{"name":"first_tool","parameters":{"type":"object"}}},` +
		`{"type":"function","function":{"name":"second_tool","parameters":{"type":"object"}}}]}`
	wire := zproxyFrame(`[{"text":"part-1-"}]`) +
		zproxyFrame(`[{"functionCall":{"id":"call-1","name":"first_tool","args":{"a":1}}}]`) +
		zproxyFrame(`[{"thought":true,"text":"late-thought"}]`) +
		zproxyFrame(`[{"text":"part-2"}]`) +
		zproxyFrame(`[{"functionCall":{"id":"call-2","name":"second_tool","args":{"b":2}}}]`) +
		zproxyEnd()
	for _, order := range []bool{false, true} {
		result := zproxyDecodeFixture(t, request, wire, "google", "/v1/chat/completions", order, nil)
		text := result.Body.String()
		if result.Code != 200 || !strings.Contains(text, `"finish_reason":"tool_calls"`) || !strings.Contains(text, "data: [DONE]") {
			t.Fatalf("order=%t failed: %s", order, text)
		}
		if got := zproxyContent(t, true, text); got != "part-1-part-2" {
			t.Fatalf("order=%t content=%q, want part-1-part-2", order, got)
		}
		calls := zproxyToolCalls(t, true, text)
		if len(calls) != 2 || calls["call-1"][0] != "first_tool" || calls["call-2"][0] != "second_tool" {
			t.Fatalf("order=%t calls=%v", order, calls)
		}
		posThought := strings.Index(text, "late-thought")
		posPart1 := strings.Index(text, "part-1-")
		posPart2 := strings.Index(text, "part-2")
		posCall1 := strings.Index(text, "call-1")
		posCall2 := strings.Index(text, "call-2")
		if posPart1 < 0 || posPart2 <= posPart1 || posThought < 0 || posCall1 <= posPart2 || posCall1 <= posThought || posCall2 <= posCall1 {
			t.Fatalf("order=%t tool calls interleaved: thought=%d part1=%d part2=%d call1=%d call2=%d\n%s",
				order, posThought, posPart1, posPart2, posCall1, posCall2, text)
		}
		if order && posThought >= posPart1 {
			t.Fatalf("order=true reasoning did not precede text: thought=%d part1=%d\n%s", posThought, posPart1, text)
		}
	}
}

func TestZProxySignatureCacheBindsHistoryAndProvider(t *testing.T) {
	cache := NewZProxyCache()
	first := `{"model":"friendly","messages":[{"role":"user","content":"original prompt"}]}`
	result := zproxyDecodeFixture(t, first, zproxyFrame(`[{"text":"answer","thoughtSignature":"answer-signature"}]`)+zproxyEnd(),
		"google", "/v1/chat/completions", false, cache)
	if result.Code != 200 {
		t.Fatal(result.Body.String())
	}
	next := `{"model":"friendly","messages":[{"role":"user","content":"original prompt"},{"role":"assistant","content":"answer"},{"role":"user","content":"next"}]}`
	augmented, err := cache.Augment([]byte(next))
	if err != nil || !strings.Contains(string(augmented), "_zproxy_ag") {
		t.Fatalf("%s %v", augmented, err)
	}
	body, err := ZProxyPrepare(augmented, zproxyTestModel("google"), "project", "session")
	if err != nil {
		t.Fatal(err)
	}
	if body.Request.Contents[1].Parts[0].ThoughtSignature != "answer-signature" {
		t.Fatal("body signature was not restored")
	}
	body, err = ZProxyPrepare(augmented, zproxyTestModel("anthropic"), "project", "session")
	if err != nil || body.Request.Contents[1].Parts[0].ThoughtSignature != "" {
		t.Fatal("a foreign signature was restored")
	}
	changed, _ := cache.Augment([]byte(strings.Replace(next, "original prompt", "other prompt", 1)))
	if strings.Contains(string(changed), "_zproxy_ag") {
		t.Fatal("another history received the signature")
	}
	forged := bytesReplace(augmented, `"content":"answer"`, `"content":"changed"`)
	if _, err := ZProxyPrepare(forged, zproxyTestModel("google"), "project", "session"); err == nil {
		t.Fatal("modified history accepted an old capsule")
	}
}

func bytesReplace(value []byte, from, to string) []byte {
	return []byte(strings.Replace(string(value), from, to, 1))
}

func TestZProxyToolSignatureCacheAndExpiry(t *testing.T) {
	cache := NewZProxyCache()
	now := time.Now()
	cache.now = func() time.Time { return now }
	request := `{"model":"friendly","messages":[{"role":"user","content":"tool"}],"tools":[{"type":"function","function":{"name":"lookup","parameters":{"type":"object"}}}]}`
	result := zproxyDecodeFixture(t, request, zproxyFrame(`[{"functionCall":{"id":"call-1","name":"lookup","args":{}},"thoughtSignature":"call-signature"}]`)+zproxyEnd(),
		"google", "/v1/chat/completions", false, cache)
	if result.Code != 200 {
		t.Fatal(result.Body.String())
	}
	var next map[string]any
	_ = json.Unmarshal([]byte(request), &next)
	next["messages"] = append(next["messages"].([]any), map[string]any{"role": "assistant", "content": nil,
		"tool_calls": []any{map[string]any{"id": "call-1", "type": "function", "function": map[string]string{"name": "lookup", "arguments": "{}"}}}},
		map[string]any{"role": "tool", "tool_call_id": "call-1", "content": "result"})
	raw, _ := json.Marshal(next)
	augmented, err := cache.Augment(raw)
	if err != nil || !strings.Contains(string(augmented), "call-signature") {
		t.Fatalf("%s %v", augmented, err)
	}
	prepared, err := ZProxyPrepare(augmented, zproxyTestModel("google"), "project", "session")
	if err != nil {
		t.Fatal(err)
	}
	var restored bool
	for _, content := range prepared.Request.Contents {
		for _, part := range content.Parts {
			restored = restored || part.FunctionCall != nil && part.ThoughtSignature == "call-signature"
		}
	}
	if !restored {
		t.Fatal("the tool signature was not restored")
	}
	now = now.Add(zproxyCacheTTL + time.Second)
	augmented, _ = cache.Augment(raw)
	if strings.Contains(string(augmented), "_zproxy_ag") {
		t.Fatal("an expired signature was returned")
	}
}

func TestZProxyThinkingOffRequiresTheExplicitCatalogDecision(t *testing.T) {
	raw := []byte(`{"model":"friendly","messages":[{"role":"user","content":"hi"}],"reasoning_effort":"none"}`)
	model := zproxyTestModel("google")
	model.ThinkingLevel = 2
	for _, disabled := range []bool{false, true} {
		model.ThinkingDisabled = disabled
		body, err := ZProxyPrepare(raw, model, "project", "session")
		if err != nil {
			t.Fatal(err)
		}
		thinking := body.Request.GenerationConfig.ThinkingConfig
		if disabled {
			if thinking.IncludeThoughts || thinking.ThinkingLevel != nil || thinking.ThinkingBudget == nil || *thinking.ThinkingBudget != 0 {
				t.Fatalf("the approved off route did not disable thinking: %+v", thinking)
			}
		} else if !thinking.IncludeThoughts || thinking.ThinkingLevel != "MEDIUM" {
			t.Fatalf("a mandatory model lost its actual catalog tier: %+v", thinking)
		}
	}
}

func TestZProxyCacheIsBoundedAndRejectsUnknownPrivateFields(t *testing.T) {
	cache := NewZProxyCache()
	for index := 0; index < zproxyCacheEntries+20; index++ {
		raw, _ := json.Marshal(map[string]any{"model": "friendly", "messages": []any{map[string]any{"role": "user", "content": index}}})
		cache.save(raw, service.ZProxySummary{Complete: true, Digest: "digest", Provider: antigravity.ProviderGoogle, Signature: "signature"})
	}
	if len(cache.items) != zproxyCacheEntries || cache.bytes > zproxyCacheBytes {
		t.Fatal("the signature cache exceeded its limits")
	}
	request := []byte(`{"model":"friendly","messages":[],"_zproxy_ag":{"version":1,"messages":[],"apiKey":"not-accepted"}}`)
	if _, err := ZProxyPrepare(request, zproxyTestModel("google"), "project", "session"); err == nil {
		t.Fatal("an account-shaped signature context was accepted")
	}
}

type zproxyCloseReader struct {
	*io.PipeReader
	once   sync.Once
	closed chan struct{}
}

func (reader *zproxyCloseReader) Close() error {
	reader.once.Do(func() { close(reader.closed) })
	return reader.PipeReader.Close()
}

func TestZProxyCancellationClosesAndDrainsTheDecoder(t *testing.T) {
	for _, already := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		reader, writer := io.Pipe()
		source := &zproxyCloseReader{PipeReader: reader, closed: make(chan struct{})}
		if already {
			cancel()
		}
		done := make(chan struct{})
		go func() {
			defer close(done)
			r := httptest.NewRequest("POST", "http://private/decode", nil).WithContext(ctx)
			ZProxyDecode(httptest.NewRecorder(), r, "/v1/chat/completions", []byte(`{"model":"friendly","stream":true,"messages":[{"role":"user","content":"hi"}]}`),
				zproxyTestModel("google"), source, false, nil)
		}()
		if !already {
			if _, err := io.WriteString(writer, zproxyFrame(`[{"text":"first"}]`)); err != nil {
				t.Fatal(err)
			}
			cancel()
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("decoder did not finish after cancellation")
		}
		select {
		case <-source.closed:
		default:
			t.Fatal("raw input was not closed")
		}
		_ = writer.Close()
		cancel()
	}
}

func TestZProxyRawErrorsCloseThePublicSSE(t *testing.T) {
	result := zproxyDecodeFixture(t, `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
		zproxyFrame(`[{"text":"partial"}]`)+"data: invalid-json\n\n", "google", "/v1/chat/completions", false, nil)
	if !strings.Contains(result.Body.String(), `"error"`) || !strings.Contains(result.Body.String(), "data: [DONE]") {
		t.Fatal(result.Body.String())
	}
}

func TestZProxyPromptRejectionKeepsItsHTTPStatusBeforeAnyContent(t *testing.T) {
	result := zproxyDecodeFixture(t, `{"model":"friendly","stream":true,"messages":[{"role":"user","content":"fixture"}]}`,
		"data: {\"response\":{\"promptFeedback\":{\"blockReason\":\"SAFETY\",\"blockReasonMessage\":\"fixture rejection\"}}}\n\n", "google", "/v1/chat/completions", false, nil)
	if result.Code != 400 || !strings.Contains(result.Body.String(), `"error"`) || strings.Contains(result.Body.String(), "data:") {
		t.Fatalf("%d %s", result.Code, result.Body.String())
	}
}

// zproxyRecordingWriter records one upstream payload per write, with its time.
type zproxyRecordingWriter struct {
	*httptest.ResponseRecorder
	mu      sync.Mutex
	payload [][]byte
	written []time.Time
}

func (writer *zproxyRecordingWriter) Write(data []byte) (int, error) {
	writer.mu.Lock()
	writer.payload = append(writer.payload, append([]byte(nil), data...))
	writer.written = append(writer.written, time.Now())
	writer.mu.Unlock()
	return writer.ResponseRecorder.Write(data)
}

func (writer *zproxyRecordingWriter) WriteString(data string) (int, error) {
	return writer.Write([]byte(data))
}

func (writer *zproxyRecordingWriter) frames() ([][]byte, []time.Time) {
	writer.mu.Lock()
	defer writer.mu.Unlock()
	return append([][]byte(nil), writer.payload...), append([]time.Time(nil), writer.written...)
}

// FlushError keeps the flushing path identical to the real writer. It uses the
// recorder's own Flush so the test file needs no extra import.
func (writer *zproxyRecordingWriter) FlushError() error {
	writer.ResponseRecorder.Flush()
	return nil
}

// zproxyCheckFrames requires every payload to be one whole SSE frame: either
// the exact comment, or one data value, and never a split event.
func zproxyCheckFrames(t *testing.T, frames [][]byte) {
	t.Helper()
	for index, frame := range frames {
		text := string(frame)
		if text == sseHeartbeat {
			continue
		}
		if !strings.HasPrefix(text, "data: ") || !strings.HasSuffix(text, "\n\n") {
			t.Fatalf("payload %d is not one whole event frame: %q", index, frame)
		}
		if data := text[len("data: "):len(text)-2]; data != "[DONE]" && !json.Valid([]byte(data)) {
			t.Fatalf("payload %d is not one SSE data value: %q", index, frame)
		}
	}
}


// A heartbeat is one whole comment payload and is written only between whole
// event payloads. A stopped stream writes nothing more.
func TestZProxyStreamHeartbeatKeepsFramesWholeAndStops(t *testing.T) {
	t.Parallel()
	recorder := &zproxyRecordingWriter{ResponseRecorder: httptest.NewRecorder()}
	// A one-hour timer keeps this unit test deterministic: the beat below is
	// called by hand, so no scheduled beat can race the expected frame count.
	stream := &streamKeepalive{ResponseWriter: recorder, frame: sseHeartbeat}
	stream.mu.Lock()
	stream.timer = time.AfterFunc(time.Hour, stream.beat)
	stream.mu.Unlock()
	if err := stream.open(); err != nil {
		t.Fatal(err)
	}
	first := map[string]any{"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"content": "first"}}}}
	if err := writeSSE(stream, "", first); err != nil {
		t.Fatal(err)
	}
	stream.beat()
	if err := writeSSE(stream, "", map[string]any{"choices": []any{}}); err != nil {
		t.Fatal(err)
	}
	if err := writeSSEText(stream, "[DONE]"); err != nil {
		t.Fatal(err)
	}
	if !stream.stop() {
		t.Fatal("the stream headers were not written before the stream ended")
	}
	frames, _ := recorder.frames()
	zproxyCheckFrames(t, frames)
	if len(frames) != 4 {
		t.Fatalf("the stream wrote %d payloads instead of four whole frames", len(frames))
	}
	if string(frames[1]) != sseHeartbeat {
		t.Fatalf("the heartbeat is not one whole comment frame: %q", frames[1])
	}
	if tail := string(frames[3]); tail != "data: [DONE]\n\n" {
		t.Fatalf("the terminal marker moved: %q", tail)
	}
	stream.beat()
	if after, _ := recorder.frames(); len(after) != len(frames) {
		t.Fatalf("a stopped stream wrote %d more payloads", len(after)-len(frames))
	}
}

// The stream stays silent for one whole heartbeat interval. The comment must
// cover that silence, land between whole frames, and leave the model output
// unchanged.
func TestZProxyStreamHeartbeatCoversOneIdleInterval(t *testing.T) {
	t.Parallel()
	reader, writer := io.Pipe()
	go func() {
		defer writer.Close()
		if _, err := io.WriteString(writer, zproxyFrame(`[{"text":"first"}]`)); err != nil {
			return
		}
		time.Sleep(streamHeartbeatInterval + 2*time.Second)
		_, _ = io.WriteString(writer, zproxyEnd())
	}()
	recorder := &zproxyRecordingWriter{ResponseRecorder: httptest.NewRecorder()}
	request := httptest.NewRequest("POST", "http://private/decode", nil)
	ZProxyDecode(recorder, request, "/v1/chat/completions",
		[]byte(`{"model":"friendly","stream":true,"messages":[{"role":"user","content":"hi"}]}`),
		zproxyTestModel("google"), reader, false, nil)
	frames, times := recorder.frames()
	zproxyCheckFrames(t, frames)
	answer, beat, done := -1, -1, -1
	for index, frame := range frames {
		text := string(frame)
		switch {
		case answer < 0 && strings.Contains(text, `"content":"first"`):
			answer = index
		case beat < 0 && text == sseHeartbeat:
			beat = index
		case done < 0 && text == "data: [DONE]\n\n":
			done = index
		}
	}
	// The answer chunk is written, then the upstream stays silent for one whole
	// interval. The comment must cover that silence and precede [DONE].
	if answer < 0 || beat < 0 || done < 0 || answer > beat || beat > done {
		t.Fatalf("the idle interval was not covered between whole frames: %q", frames)
	}
	if gap := times[beat].Sub(times[answer]); gap < streamHeartbeatInterval/2 {
		t.Fatalf("the heartbeat arrived after only %s of silence", gap)
	}
}

// A non-stream answer never enters the streaming writer. It stays one JSON
// object, with no stream header, comment, or event frame.
func TestZProxyNonStreamOutputNeverWritesAHeartbeat(t *testing.T) {
	t.Parallel()
	response := zproxyDecodeFixture(t, `{"model":"friendly","messages":[{"role":"user","content":"hi"}]}`,
		zproxyFrame(`[{"text":"settled"}]`)+zproxyEnd(), "google", "/v1/chat/completions", false, nil)
	body := response.Body.String()
	if response.Code != 200 || strings.Contains(body, sseHeartbeat) || strings.Contains(body, "data: ") {
		t.Fatalf("a non-stream response carried stream bytes: %d %q", response.Code, body)
	}
	var object map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &object); err != nil || object["object"] != "chat.completion" {
		t.Fatalf("a non-stream response is not one JSON object: %v %q", err, body)
	}
}
