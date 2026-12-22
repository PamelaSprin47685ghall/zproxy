package main

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestIsSybillRefusalText(t *testing.T) {
	matches := []string{
		"Blocked by 3p_tool_sybill_policy.",
		"status POLICY_DECISION_DENY",
		"因3p_tool_sybill_policy拒绝执行",
	}
	for _, s := range matches {
		if !isSybillRefusalText(s) {
			t.Fatalf("expected sybill match for %q", s)
		}
	}
	nonMatches := []string{
		"",
		"Sure, here is the normal answer.",
		"3p_tool_sybil_policy",
		"policy_decision_deny",
		"3P-SYBILL",
	}
	for _, s := range nonMatches {
		if isSybillRefusalText(s) {
			t.Fatalf("unexpected sybill match for %q", s)
		}
	}
}

func TestNativeSybillRefusalReturns409WhenNoSSEStarted(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "text", Delta: "Blocked by 3p_tool_sybill_policy."})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: "c_poison", RequestID: "r_1", ResponseID: "rc_1",
			Text: "Blocked by 3p_tool_sybill_policy.", TreeCompleted: true, Terminal: true,
		}})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": true, "prompt": "run command",
		"session_anchor": map[string]any{"cid": "c_poison", "rid": "r_0", "rcid": "rc_0"},
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res.Code != http.StatusConflict {
		t.Fatalf("expected 409 sybill_refusal, got %d body=%s", res.Code, res.Body.String())
	}
	if !strings.Contains(res.Body.String(), "sybill_refusal") {
		t.Fatalf("expected sybill_refusal error code, got body=%s", res.Body.String())
	}
}

func TestNativeSybillRefusalSignalsInStreamAfterThought(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "thought", Delta: "Thinking..."})
		turn.emit(nativeEvent{Kind: "text", Delta: "Denied by 3p_tool_sybill_policy."})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: "c_poison", RequestID: "r_1", ResponseID: "rc_1",
			Text: "Denied by 3p_tool_sybill_policy.", TreeCompleted: true, Terminal: true,
		}})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": true, "prompt": "run command",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 SSE after thought, got %d body=%s", res.Code, res.Body.String())
	}
	body := res.Body.String()
	if !strings.Contains(body, "\"zproxy_sybill_refusal\":true") {
		t.Fatalf("expected zproxy_sybill_refusal control frame, got: %s", body)
	}
	if strings.Contains(body, "3p_tool_sybill_policy") {
		t.Fatalf("refusal text must be withheld when signalled pre-flush, got: %s", body)
	}
	if strings.Contains(body, "\"finish_reason\":\"stop\"") {
		t.Fatalf("must not emit finish_reason stop on sybill refusal signal, got: %s", body)
	}
}

func TestNativeSybillRefusalPassesThroughWhenAllowFalse(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "text", Delta: "Blocked by 3p_tool_sybill_policy."})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: "c_2", RequestID: "r_2", ResponseID: "rc_2",
			Text: "Blocked by 3p_tool_sybill_policy.", TreeCompleted: true, Terminal: true,
		}})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": false, "prompt": "run command",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 when allow_sybill_retry=false, got %d body=%s", res.Code, res.Body.String())
	}
	body := res.Body.String()
	if !strings.Contains(body, "3p_tool_sybill_policy") || !strings.Contains(body, "\"finish_reason\":\"stop\"") {
		t.Fatalf("expected refusal text and stop finish_reason when allow_sybill_retry=false, got: %s", body)
	}
}

func TestNativeSybillRefusalNotTriggeredWhenToolCallsPresent(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "text", Delta: "Note: checking 3p_tool_sybill_policy via tool."})
		turn.emit(nativeEvent{
			Kind:      "tool_calls",
			ToolCalls: []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: "{\"command\":\"ls\"}"}},
		})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": true, "prompt": "run command",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 with tool_calls, got %d body=%s", res.Code, res.Body.String())
	}
	body := res.Body.String()
	if !strings.Contains(body, "\"finish_reason\":\"tool_calls\"") || strings.Contains(body, "zproxy_sybill_refusal") {
		t.Fatalf("expected normal tool_calls completion, got: %s", body)
	}
}

func TestNativeSybillRefusalOnParkedResumeWithLongProse(t *testing.T) {
	longRefusal := "当前会话的工具通道 client:run_command 触发了上游网关 3p_tool_sybill_policy 策略拦截。" + strings.Repeat("详细状态说明与基线记录。", 80)
	if len(longRefusal) <= openingHoldBytes {
		t.Fatalf("expected longRefusal > openingHoldBytes (%d), got %d", openingHoldBytes, len(longRefusal))
	}

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.mu.Lock()
		turn.diag.clientCalls = 1
		turn.mu.Unlock()
		turn.emit(nativeEvent{
			Kind:      "tool_calls",
			ToolCalls: []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: "{\"command\":\"ls\"}"}},
		})
		if _, ok := <-turn.results; !ok {
			return
		}
		turn.emit(nativeEvent{Kind: "thought", Delta: "分析策略限制\n"})
		turn.emit(nativeEvent{Kind: "text", Delta: longRefusal[:200]})
		turn.emit(nativeEvent{Kind: "text", Delta: longRefusal[200:]})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: "c_parked_poison", RequestID: "r_2", ResponseID: "rc_2",
			Text: longRefusal, TreeCompleted: true, Terminal: true,
		}})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	res1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": true, "prompt": "run command",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res1.Code != http.StatusOK {
		t.Fatalf("step 1 expected 200, got %d body=%s", res1.Code, res1.Body.String())
	}
	parkedID := ""
	for _, line := range strings.Split(res1.Body.String(), "\n") {
		if strings.Contains(line, "\"parked_turn_id\":") {
			idx := strings.Index(line, "\"parked_turn_id\":\"")
			if idx >= 0 {
				rest := line[idx+len("\"parked_turn_id\":\""):]
				if end := strings.IndexByte(rest, '"'); end >= 0 {
					parkedID = rest[:end]
				}
			}
		}
	}
	if parkedID == "" {
		t.Fatalf("step 1 missing parked_turn_id in body: %s", res1.Body.String())
	}

	res2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true,
		"allow_sybill_retry": true, "parked_turn_id": parkedID,
		"tool_results": []map[string]any{{"call_id": "call_1", "content": "ok"}},
		"tools":        []map[string]any{{"type": "function", "function": map[string]string{"name": "bash"}}},
	})
	if res2.Code != http.StatusOK {
		t.Fatalf("step 2 expected 200 SSE after thought, got %d body=%s", res2.Code, res2.Body.String())
	}
	body2 := res2.Body.String()
	if !strings.Contains(body2, "\"zproxy_sybill_refusal\":true") {
		t.Fatalf("expected zproxy_sybill_refusal signal on parked resume, got: %s", body2)
	}
	if strings.Contains(body2, "3p_tool_sybill_policy") {
		t.Fatalf("long sybill refusal prose must not leak downstream, got: %s", body2)
	}
	if strings.Contains(body2, "\"finish_reason\":\"stop\"") {
		t.Fatalf("must not emit finish_reason stop on sybill refusal signal, got: %s", body2)
	}
}
