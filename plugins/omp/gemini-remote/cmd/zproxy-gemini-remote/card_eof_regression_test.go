package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func sseContent(body string) string {
	var b strings.Builder
	for _, obj := range parseSSEJSON(body) {
		choices, _ := obj["choices"].([]any)
		for _, raw := range choices {
			choice, _ := raw.(map[string]any)
			delta, _ := choice["delta"].(map[string]any)
			if s, ok := delta["content"].(string); ok {
				b.WriteString(s)
			}
		}
	}
	return b.String()
}

func sseFinishReasons(body string) []string {
	_, _, fr, _ := collectSSEToolCalls(parseSSEJSON(body))
	return fr
}

var trailingCardProse = strings.Repeat("先落地核心模块，严格遵守分层设计，逐个写入文件并补充测试。", 12)

func TestNativeTrailingActionCardAfterProseSignalsCard(t *testing.T) {
	if len(trailingCardProse) <= openingHoldBytes {
		t.Fatalf("prose must exceed opening hold: %d", len(trailingCardProse))
	}
	for _, parts := range [][]string{
		{trailingCardProse + "\n\nhttp://googleusercontent.com/action_card_content/1959152063792017231"},
		{trailingCardProse, "\n\nhttp://googleuser", "content.com/action_card_", "content/1959152063792017231"},
		{trailingCardProse + "\n\ngoogleusercontent.com/action_card_content/1959152063792017231\n"},
	} {
		fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
		fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
			var full strings.Builder
			for _, part := range parts {
				full.WriteString(part)
				turn.emit(nativeEvent{Kind: "text", Delta: part})
			}
			turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{ConversationID: "c", RequestID: "r", ResponseID: "rc", Text: full.String(), TreeCompleted: true, Terminal: true}})
		}
		w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
		body := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
			"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "prompt": "write",
			"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "write"}}},
		}).Body.String()
		w.closeAll()
		if !strings.Contains(body, "action_card") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") {
			t.Fatalf("trailing card not signalled or leaked: %s", body)
		}
		if got := strings.TrimSpace(sseContent(body)); got != trailingCardProse {
			t.Fatalf("prose altered: %q", got)
		}
	}
}

func TestStreamTrailingActionCardAfterProseSignalsCard(t *testing.T) {
	fake := newFakeRobinClient()
	fake.streamHandler = func(_ context.Context, _ proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		for _, part := range []string{trailingCardProse, "\n\nhttp://googleuser", "content.com/action_card_content/1959152063792017231"} {
			if err := emit(streamEvent{TextDelta: part}); err != nil {
				return nil, err
			}
		}
		return &streamFinal{ConversationID: "c", RequestID: "r", ResponseID: "rc", Terminal: true, TreeCompleted: true}, nil
	}
	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{"account": testCred(), "model": "gemini-4-neon", "messages": []map[string]any{{"role": "user", "content": "inspect"}}})
	body := rec.Body.String()
	if rec.Code != 200 || !strings.Contains(body, "action_card") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("stream trailing card: %d %s", rec.Code, body)
	}
	if got := strings.TrimSpace(sseContent(body)); got != trailingCardProse {
		t.Fatalf("prose altered: %q", got)
	}

	// A card URL quoted inside a sentence is ordinary prose.
	quote := "The URL http://googleusercontent.com/action_card_content/123 is an example."
	if trailingActionCardStart(quote) >= 0 {
		t.Fatal("quoted card URL treated as trailing card")
	}
}

func TestActionCardTailFilterHoldback(t *testing.T) {
	var f actionCardTailFilter
	var out strings.Builder
	for _, d := range []string{"答案是", "42。\n", "\nhttp", "://googleuser", "content.com/action_card_content/", "77"} {
		out.WriteString(f.push(d))
	}
	if strings.Contains(out.String(), "googleuser") || strings.Contains(out.String(), "http") {
		t.Fatalf("card prefix leaked while streaming: %q", out.String())
	}
	tail, card := f.finish()
	if !card || tail != "" {
		t.Fatalf("finish card=%v tail=%q", card, tail)
	}
	if got := out.String(); got != "答案是42。\n" {
		t.Fatalf("unexpected emitted prose %q", got)
	}

	// A prefix that turns out not to be a card is released unchanged.
	var g actionCardTailFilter
	var o2 strings.Builder
	o2.WriteString(g.push("see http"))
	o2.WriteString(g.push("s://example.com ok"))
	tail, card = g.finish()
	o2.WriteString(tail)
	if card || o2.String() != "see https://example.com ok" {
		t.Fatalf("non-card suffix lost: card=%v %q", card, o2.String())
	}
}

func writeNativeTestProcessQueryTextFlags(w http.ResponseWriter, rcid, text string, treeCompleted bool) {
	mr := proto.NewBuilder()
	mr.AppendString(1, rcid)
	disp := proto.NewBuilder()
	disp.AppendString(1, text)
	mr.AppendMessage(2, disp.Bytes())
	cgr := proto.NewBuilder()
	cgr.AppendMessage(1, mr.Bytes())
	if treeCompleted {
		cgr.AppendInt32(9, 1)
	}
	ext := proto.NewBuilder()
	ext.AppendMessage(1, cgr.Bytes())
	root := proto.NewBuilder()
	root.AppendMessage(1003, ext.Bytes())
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

// runNativeEOFScenario serves one ProcessQuery text frame (optionally marked
// tree-completed) followed by EOF, with an ExecuteRemoteTools stream that
// optionally sends SessionComplete, and returns the /chat SSE body.
func runNativeEOFScenario(t *testing.T, treeCompleted, sessionComplete bool) string {
	t.Helper()
	var pqDone atomic.Bool
	stop := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			writeNativeTestProcessQueryIdentifiers(w, "c_eof", "r_eof")
			writeNativeTestProcessQueryTextFlags(w, "rc_eof", "先落地 4 个核心新模块：教会", treeCompleted)
			pqDone.Store(true)
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			_, _ = readGRPCFrame(r.Body)
			writeNativeTestConnectAck(w, "c_eof")
			if sessionComplete {
				for !pqDone.Load() {
					time.Sleep(5 * time.Millisecond)
				}
				writeNativeTestSessionComplete(w)
			}
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	defer close(stop)
	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 2 * time.Second
	cli.postTreeTimeout = 200 * time.Millisecond
	loop := &nativeLoopClient{fakeRobinClient: newFakeRobinClient(), client: cli}
	w := newWorker(func(accountCredentials) (robinClient, error) { return loop, nil })
	defer w.closeAll()
	return doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "prompt": "continue",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "write"}}},
	}).Body.String()
}

func TestNativePrematureEOFWithoutCompletionIsNotSilentStop(t *testing.T) {
	body := runNativeEOFScenario(t, false, false)
	for _, fr := range sseFinishReasons(body) {
		if fr == "stop" {
			t.Fatalf("premature EOF became finish_reason=stop: %s", body)
		}
	}
	if strings.Contains(body, "[DONE]") {
		t.Fatalf("premature EOF completed with [DONE]: %s", body)
	}
}

func TestNativeEOFWithTreeCompletedFinishesStop(t *testing.T) {
	body := runNativeEOFScenario(t, true, false)
	frs := sseFinishReasons(body)
	if len(frs) == 0 || frs[len(frs)-1] != "stop" || !strings.Contains(body, "[DONE]") || !strings.Contains(body, "教会") {
		t.Fatalf("tree-completed EOF did not finish cleanly: %s", body)
	}
}

func TestNativeEOFWithSessionCompleteFinishesStop(t *testing.T) {
	body := runNativeEOFScenario(t, false, true)
	frs := sseFinishReasons(body)
	if len(frs) == 0 || frs[len(frs)-1] != "stop" || !strings.Contains(body, "[DONE]") || !strings.Contains(body, "教会") {
		t.Fatalf("session-complete EOF did not finish cleanly: %s", body)
	}
}

func TestNetworkAccessPermissionActionCardNotMisclassifiedAsFailure(t *testing.T) {
	cases := []struct {
		name string
		text string
	}{
		{
			name: "zh",
			text: "我需要运行一个需要网络访问权限的命令。这可能包括访问互联网以下载或共享数据。Gemini 可能会犯错或共享个人数据。[了解更多](https://support.google.com/gemini/answer/13594961)\n\nhttp://googleusercontent.com/action_card_content/1959152063792017231",
		},
		{
			name: "en",
			text: "I need to run a command that requires network access. This could include accessing the internet to download or share data. Gemini may make mistakes or share personal data. [Learn more](https://support.google.com/gemini/answer/13594961)\n\nhttp://googleusercontent.com/action_card_content/1959152063792017231",
		},
		{
			name: "en_review_risks_zh_hl",
			text: "I need to run a command that requires network access. This could include accessing the internet to download or share data. Gemini may make mistakes or share personal data. Review the risks (https://support.google.com/gemini/answer/17011627?hl=zh-CN).\n\nhttp://googleusercontent.com/action_card_content/1959152063792017231",
		},
	}

	if !looksLikeFailureReply("Something went wrong. Visit https://support.google.com/gemini/answer/13594961 for help.") {
		t.Fatalf("plain support.google.com/gemini failure reply must still match looksLikeFailureReply")
	}

	for _, tc := range cases {
		t.Run("native/"+tc.name, func(t *testing.T) {
			if len(tc.text) > openingHoldBytes {
				t.Fatalf("case %s unexpectedly exceeds opening hold: %d", tc.name, len(tc.text))
			}
			if looksLikeFailureReply(tc.text) {
				t.Fatalf("permission action card misclassified as canned failure reply: %q", tc.text)
			}
			var attempts atomic.Int32
			fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
			fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
				attempts.Add(1)
				turn.emit(nativeEvent{Kind: "text", Delta: tc.text})
				turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{ConversationID: "c", RequestID: "r", ResponseID: "rc", Text: tc.text, TreeCompleted: true, Terminal: true}})
			}
			w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
			defer w.closeAll()
			rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
				"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "prompt": "run ssh",
				"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
			})
			body := rec.Body.String()
			if rec.Code != 200 || attempts.Load() != 1 {
				t.Fatalf("expected single native attempt with HTTP 200, got code=%d attempts=%d body=%s", rec.Code, attempts.Load(), body)
			}
			if !strings.Contains(body, "action_card") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") {
				t.Fatalf("native permission card not signalled or leaked: %s", body)
			}
			if got := sseContent(body); got != "" {
				t.Fatalf("native permission card prose leaked into visible content: %q", got)
			}
		})

		t.Run("stream/"+tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			fake := newFakeRobinClient()
			fake.streamHandler = func(_ context.Context, _ proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
				attempts.Add(1)
				if err := emit(streamEvent{TextDelta: tc.text}); err != nil {
					return nil, err
				}
				return &streamFinal{ConversationID: "c", RequestID: "r", ResponseID: "rc", Terminal: true, TreeCompleted: true}, nil
			}
			w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
			defer w.closeAll()
			rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
				"account": testCred(), "model": "gemini-4-neon",
				"messages": []map[string]any{{"role": "user", "content": "run ssh"}},
			})
			body := rec.Body.String()
			if rec.Code != 200 || attempts.Load() != 1 {
				t.Fatalf("expected single stream attempt with HTTP 200, got code=%d attempts=%d body=%s", rec.Code, attempts.Load(), body)
			}
			if !strings.Contains(body, "action_card") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") {
				t.Fatalf("stream permission card not signalled or leaked: %s", body)
			}
			if got := sseContent(body); got != "" {
				t.Fatalf("stream permission card prose leaked into visible content: %q", got)
			}
		})
	}
}

func TestNormalShortProseTrailingCardNotSuppressed(t *testing.T) {
	text := "我先检查一下构建日志，然后继续修复。\n\nhttp://googleusercontent.com/action_card_content/1959152063792017231"
	if isPermissionActionCard(text) || isSuppressedActionCard(text) {
		t.Fatalf("normal short prose before trailing card was wrongly classified as permission card")
	}
}
