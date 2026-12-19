package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestNativeSteerAbortsBeforeDeliveringToolResultsAndContinues(t *testing.T) {
	var (
		mu                sync.Mutex
		events            []string
		receivedResults   []nativeToolResult
		firstTurnCanceled bool
		turnIndex         int
	)

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.abortHandler = func(ctx context.Context, cid, rid string) error {
		mu.Lock()
		events = append(events, "abort:"+cid+":"+rid)
		mu.Unlock()
		return nil
	}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		mu.Lock()
		turnIndex++
		idx := turnIndex
		mu.Unlock()

		if idx == 1 {
			turn.tracksDelivery = true
			turn.setSnapshot(conversationSnapshot{CID: "c_steer_1", RID: "r_steer_1", RCID: "rc_steer_1"})
			turn.emit(nativeEvent{
				Kind: "tool_calls",
				ToolCalls: []nativeToolCall{
					{ID: "call_1", Name: "bash", ArgsJSON: "{\"cmd\":\"ls\"}"},
					{ID: "call_2", Name: "bash", ArgsJSON: "{\"cmd\":\"pwd\"}"},
				},
			})
			select {
			case results := <-turn.results:
				mu.Lock()
				events = append(events, "results_received")
				receivedResults = append(receivedResults, results...)
				mu.Unlock()
				turn.markResultsDelivered()
				// Emit pre-interrupt text that must be discarded and not leaked to SSE.
				turn.emit(nativeEvent{Kind: "text", Delta: "OLD_PLAN_SHOULD_NOT_LEAK"})
				<-turn.ctx.Done()
				mu.Lock()
				firstTurnCanceled = true
				events = append(events, "turn_closed")
				mu.Unlock()
			case <-turn.ctx.Done():
			}
			return
		}

		// Turn 2: continuation turn carrying the steer prompt on the same conversation.
		turn.emit(nativeEvent{Kind: "text", Delta: "Switched to plan B"})
		turn.emit(nativeEvent{
			Kind: "done",
			Final: &streamFinal{
				Text:           "Switched to plan B",
				ConversationID: "c_steer_1",
				RequestID:      "r_steer_2",
				ResponseID:     "rc_steer_2",
				TreeCompleted:  true,
				Terminal:       true,
			},
		})
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "parameters": map[string]any{"type": "object"}}}}

	// Turn 1: parks on 2 tool calls.
	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-helium",
		"native_tools": true,
		"tools":        tools,
		"prompt":       "Run ls and pwd",
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn1 status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	var parkedTurnID string
	for _, chunk := range parseSSEJSON(rec1.Body.String()) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedTurnID, _ = s["parked_turn_id"].(string)
		}
	}
	if parkedTurnID == "" {
		t.Fatalf("expected parked_turn_id from turn 1, body=%s", rec1.Body.String())
	}

	// Turn 2: delivers both tool results plus trailing user steer.
	steerPrompt := "Stop and switch to plan B"
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-helium",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": parkedTurnID,
		"tool_results": []map[string]any{
			{"call_id": "call_1", "content": "file1.txt"},
			{"call_id": "call_2", "content": "/workspace"},
		},
		"prompt": steerPrompt,
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	body2 := rec2.Body.String()
	if strings.Contains(body2, "OLD_PLAN_SHOULD_NOT_LEAK") {
		t.Fatalf("pre-interrupt text leaked into steer continuation SSE: %s", body2)
	}
	if !strings.Contains(body2, "Switched to plan B") {
		t.Fatalf("expected steer continuation output, got %s", body2)
	}

	mu.Lock()
	gotResults := append([]nativeToolResult(nil), receivedResults...)
	gotCanceled := firstTurnCanceled
	gotEvents := append([]string(nil), events...)
	mu.Unlock()

	if len(gotResults) != 2 || gotResults[0].CallID != "call_1" || gotResults[1].CallID != "call_2" {
		t.Fatalf("expected both tool results delivered before close, got %+v", gotResults)
	}
	if !gotCanceled {
		t.Fatalf("expected parked turn to be closed after delivering results")
	}
	// Negative-ms ordering invariant: AbortGeneration MUST precede tool_result delivery.
	if len(gotEvents) < 3 || gotEvents[0] != "abort:c_steer_1:r_steer_1" || gotEvents[1] != "results_received" || gotEvents[2] != "turn_closed" {
		t.Fatalf("expected negative-ms ordering [abort, results_received, turn_closed], got %v", gotEvents)
	}

	calls := fake.calls()
	if len(calls) != 2 {
		t.Fatalf("expected 2 StartNativeTurn calls (initial + steer continuation), got %d", len(calls))
	}
	cont := calls[1]
	if cont.ConversationID != "c_steer_1" || cont.ParentRequestID != "r_steer_1" || cont.ParentResponseID != "rc_steer_1" {
		t.Fatalf("continuation anchor mismatch: %+v", cont)
	}
	if cont.Text != steerPrompt {
		t.Fatalf("expected steer prompt %q, got %q", steerPrompt, cont.Text)
	}
}

func TestNativeSteerAllowsEmptyRCIDWithoutSessionStale(t *testing.T) {
	var (
		mu        sync.Mutex
		turnIndex int
	)
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		mu.Lock()
		turnIndex++
		idx := turnIndex
		mu.Unlock()

		if idx == 1 {
			turn.tracksDelivery = true
			// Fast tool-only turn: Robin sends CID + RID with empty RCID (completeness=0).
			turn.setSnapshot(conversationSnapshot{CID: "c_norcid_1", RID: "r_norcid_1", RCID: ""})
			turn.emit(nativeEvent{
				Kind:      "tool_calls",
				ToolCalls: []nativeToolCall{{ID: "call_1", Name: "read_file", ArgsJSON: "{\"path\":\"a1.txt\"}"}},
			})
			select {
			case <-turn.results:
				turn.markResultsDelivered()
				<-turn.ctx.Done()
			case <-turn.ctx.Done():
			}
			return
		}

		turn.emit(nativeEvent{Kind: "text", Delta: "Continued with empty RCID"})
		turn.emit(nativeEvent{
			Kind: "done",
			Final: &streamFinal{
				Text:           "Continued with empty RCID",
				ConversationID: "c_norcid_1",
				RequestID:      "r_norcid_2",
				ResponseID:     "rc_norcid_2",
				TreeCompleted:  true,
				Terminal:       true,
			},
		})
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "read_file", "parameters": map[string]any{"type": "object"}}}}

	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-helium", "native_tools": true, "tools": tools, "prompt": "read a1.txt",
	})
	var parkedTurnID string
	for _, chunk := range parseSSEJSON(rec1.Body.String()) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedTurnID, _ = s["parked_turn_id"].(string)
		}
	}
	if parkedTurnID == "" {
		t.Fatalf("expected parked_turn_id, body=%s", rec1.Body.String())
	}

	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-helium",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": parkedTurnID,
		"tool_results":   []map[string]any{{"call_id": "call_1", "content": "ok"}},
		"prompt":         "Continue in Chinese",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 (not 409 session_stale) for empty RCID, got status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	if !strings.Contains(rec2.Body.String(), "Continued with empty RCID") {
		t.Fatalf("unexpected body: %s", rec2.Body.String())
	}
	calls := fake.calls()
	if len(calls) != 2 || calls[1].ConversationID != "c_norcid_1" || calls[1].ParentRequestID != "r_norcid_1" || calls[1].ParentResponseID != "" {
		t.Fatalf("expected continuation on same CID/RID with empty RCID, got %+v", calls)
	}
}

func TestNativeSteerClientCancelDuringAbortExitsCleanly(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.abortHandler = func(ctx context.Context, cid, rid string) error {
		<-ctx.Done()
		return ctx.Err()
	}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.tracksDelivery = true
		turn.setSnapshot(conversationSnapshot{CID: "c_abort_1", RID: "r_abort_1", RCID: "rc_abort_1"})
		turn.emit(nativeEvent{
			Kind:      "tool_calls",
			ToolCalls: []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: "{}"}},
		})
		<-turn.ctx.Done()
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "parameters": map[string]any{"type": "object"}}}}
	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-helium", "native_tools": true, "tools": tools, "prompt": "go",
	})
	var parkedTurnID string
	for _, chunk := range parseSSEJSON(rec1.Body.String()) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedTurnID, _ = s["parked_turn_id"].(string)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(40 * time.Millisecond)
		cancel()
	}()
	body := "{\"account\":{\"handle\":\"acc-1\",\"refresh_token\":\"1//tok\"}," +
		"\"model\":\"gemini-helium\",\"native_tools\":true," +
		"\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"bash\",\"parameters\":{\"type\":\"object\"}}}]," +
		"\"parked_turn_id\":\"" + parkedTurnID + "\"," +
		"\"tool_results\":[{\"call_id\":\"call_1\",\"content\":\"ok\"}]," +
		"\"prompt\":\"abort me\"}"
	req := httptest.NewRequest(http.MethodPost, "/chat", strings.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	start := time.Now()
	w.handleChat(rec2, req)
	if time.Since(start) > time.Second {
		t.Fatalf("expected prompt exit on client cancel")
	}
	if len(fake.calls()) != 1 {
		t.Fatalf("aborted steer must not start continuation turn, got %d calls", len(fake.calls()))
	}
}
