package main

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestNativeBootstrapAndListMcpAdvertiseCompactArgsLimit(t *testing.T) {
	tools := []nativeToolSpec{{Name: "task", Description: "Dispatch tasks", Parameters: map[string]any{"type": "object"}}}
	boot := nativeBootstrapInstruction(tools)
	if !strings.Contains(boot, "under 8 KB") {
		t.Fatalf("nativeBootstrapInstruction missing compact Arguments hint: %q", boot)
	}
	payload := nativeListMcpPayload(tools)
	servers, _ := payload["mcp_servers"].([]any)
	if len(servers) != 1 {
		t.Fatalf("expected 1 mcp server, got %+v", payload)
	}
	instr, _ := servers[0].(map[string]any)["instruction"].(string)
	if !strings.Contains(instr, "under 8 KB") {
		t.Fatalf("nativeListMcpPayload instruction missing compact Arguments hint: %q", instr)
	}
}

func TestNativeEmptyDoneAfterInternalBidiUsesCompactArgsDirective(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	var attempts atomic.Int32
	var secondPrompt string

	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		n := attempts.Add(1)
		if n == 1 {
			turn.setDiag(nativeTurnDiag{
				endReason:       "done",
				treeCompleted:   true,
				sessionComplete: false,
				completeness:    proto.CompletenessPartial,
				textLen:         0,
				internalCalls:   1,
				clientCalls:     0,
			})
			turn.emit(nativeEvent{Kind: "thought", Delta: "Unlocking your client tools\n"})
			turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
				ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1",
				Text: "", TreeCompleted: true, Terminal: true,
			}})
			return
		}
		secondPrompt = p.Text
		turn.emit(nativeEvent{
			Kind:      "tool_calls",
			ToolCalls: []nativeToolCall{{ID: "call_1", Name: "task", ArgsJSON: "{\"async\":[{\"id\":\"a\"}]}"}},
		})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "prompt": "dispatch tasks",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "task"}}},
	})
	body := res.Body.String()
	if attempts.Load() != 2 {
		t.Fatalf("expected 2 attempts, got %d; body=%s", attempts.Load(), body)
	}
	if !strings.Contains(secondPrompt, "Arguments were too large") || !strings.Contains(secondPrompt, "under ~6 KB") {
		t.Fatalf("expected compact-Arguments retry directive on attempt 2, got: %q", secondPrompt)
	}
	if !strings.Contains(body, "\"finish_reason\":\"tool_calls\"") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("expected tool_calls completion on attempt 2, got: %s", body)
	}
}

func TestNativeEmptyDoneRetryReusesIngestedPrefixChunks(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	var chunkTurns atomic.Int32
	var mainTurns atomic.Int32
	var retryParentCID, retryParentRID, retryParentRCID string

	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		if len(tools) == 0 && strings.HasPrefix(p.Text, prefixChunkHeader) {
			n := chunkTurns.Add(1)
			turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
				ConversationID: "c_chunks",
				RequestID:      fmt.Sprintf("r_chunk_%d", n),
				ResponseID:     fmt.Sprintf("rc_chunk_%d", n),
				Text:           ".",
				TreeCompleted:  true,
				Terminal:       true,
			}})
			return
		}
		n := mainTurns.Add(1)
		if n == 1 {
			turn.setDiag(nativeTurnDiag{
				endReason:       "done",
				treeCompleted:   true,
				sessionComplete: false,
				completeness:    proto.CompletenessPartial,
				internalCalls:   1,
			})
			turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
				ConversationID: p.ConversationID, RequestID: "r_main_1", ResponseID: "rc_main_1",
				Text: "", TreeCompleted: true, Terminal: true,
			}})
			return
		}
		retryParentCID = p.ConversationID
		retryParentRID = p.ParentRequestID
		retryParentRCID = p.ParentResponseID
		turn.emit(nativeEvent{Kind: "text", Delta: "recovered reply"})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: p.ConversationID, RequestID: "r_main_2", ResponseID: "rc_main_2",
			Text: "recovered reply", TreeCompleted: true, Terminal: true,
		}})
	}

	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	res := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":       testCred(),
		"model":         "gemini-4-neon",
		"native_tools":  true,
		"prefix_chunks": []string{"chunk one", "chunk two"},
		"prompt":        "continue",
		"tools":         []map[string]any{{"type": "function", "function": map[string]string{"name": "task"}}},
	})
	body := res.Body.String()
	if chunkTurns.Load() != 2 {
		t.Fatalf("expected prefix chunks to be ingested once (2 turns), got %d", chunkTurns.Load())
	}
	if mainTurns.Load() != 2 {
		t.Fatalf("expected 2 main attempts, got %d", mainTurns.Load())
	}
	if retryParentCID != "c_chunks" || retryParentRID != "r_chunk_2" || retryParentRCID != "rc_chunk_2" {
		t.Fatalf("retry did not reuse ingested chunk snapshot: cid=%q rid=%q rcid=%q", retryParentCID, retryParentRID, retryParentRCID)
	}
	if !strings.Contains(body, "recovered reply") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("expected recovered reply, got: %s", body)
	}
}

