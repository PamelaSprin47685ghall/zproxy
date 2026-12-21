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
		"Blocked by 3p_tool_sybill_policy (POLICY_DECISION_DENY).",
		"I cannot call that tool because of 3p_tool_sybil_policy.",
		"因3p_tool_sybill_policy拒绝执行",
		"3P-SYBILL",
	}
	for _, s := range matches {
		if !isSybillRefusalText(s) {
			t.Fatalf("expected sybill match for %q", s)
		}
	}
	nonMatches := []string{
		"",
		"   ",
		"Sure, here is the normal answer.",
		"We support 3p integrations and also mention sybil much later in another sentence.",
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
