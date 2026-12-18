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

func TestNativeSteerInterruptsAfterLastToolAndContinuesWithSteerPrompt(t *testing.T) {
	origDelay := nativeSteerInterruptDelay
	nativeSteerInterruptDelay = 40 * time.Millisecond
	defer func() { nativeSteerInterruptDelay = origDelay }()

	var (
		mu                sync.Mutex
		receivedResults   []nativeToolResult
		firstTurnCanceled bool
		cancelledAt       time.Time
		lastDeliveredAt   time.Time
		turnIndex         int
	)

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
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
					{ID: "call_1", Name: "bash", ArgsJSON: `{"cmd":"ls"}`},
					{ID: "call_2", Name: "bash", ArgsJSON: `{"cmd":"pwd"}`},
				},
			})
			select {
			case results := <-turn.results:
				// Simulate sequential delivery of tool 1 then tool 2.
				mu.Lock()
				receivedResults = append(receivedResults, results[0])
				mu.Unlock()
				time.Sleep(30 * time.Millisecond)
				mu.Lock()
				receivedResults = append(receivedResults, results[1])
				lastDeliveredAt = time.Now()
				mu.Unlock()
				turn.markResultsDelivered()
				// Emit pre-interrupt text that must be discarded and not leaked to SSE.
				turn.emit(nativeEvent{Kind: "text", Delta: "OLD_PLAN_SHOULD_NOT_LEAK"})
				<-turn.ctx.Done()
				mu.Lock()
				firstTurnCanceled = true
				cancelledAt = time.Now()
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
		"account":       testCred(),
		"model":         "gemini-helium",
		"native_tools":  true,
		"tools":         tools,
		"tool_choice":   "auto",
		"include_usage": true,
		"prompt":        "Inspect server",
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
		t.Fatalf("missing parked_turn_id: %s", rec1.Body.String())
	}

	// Turn 2: resume parked turn with unmodified tool results + steer prompt.
	steerPrompt := "Stop and switch to plan B"
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-helium",
		"native_tools":   true,
		"tools":          tools,
		"tool_choice":    "auto",
		"include_usage":  true,
		"parked_turn_id": parkedTurnID,
		"tool_results": []map[string]any{
			{"call_id": "call_1", "content": `{"ok":true}`},
			{"call_id": "call_2", "content": "/workspace"},
		},
		"prompt": steerPrompt,
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	body2 := rec2.Body.String()
	if strings.Contains(body2, "OLD_PLAN_SHOULD_NOT_LEAK") {
		t.Fatalf("pre-interrupt text leaked into SSE: %s", body2)
	}
	if !strings.Contains(body2, "Switched to plan B") || !strings.Contains(body2, "data: [DONE]") {
		t.Fatalf("missing steer continuation output: %s", body2)
	}

	mu.Lock()
	gotResults := append([]nativeToolResult(nil), receivedResults...)
	canceled := firstTurnCanceled
	delayObserved := cancelledAt.Sub(lastDeliveredAt)
	mu.Unlock()

	if len(gotResults) != 2 || gotResults[0].Content != `{"ok":true}` || gotResults[1].Content != "/workspace" {
		t.Fatalf("tool results must be delivered unmodified, got %+v", gotResults)
	}
	if !canceled {
		t.Fatalf("expected first parked turn to be interrupted after short delay")
	}
	if delayObserved < 25*time.Millisecond {
		t.Fatalf("expected interrupt after last tool delivery + short delay, got %s", delayObserved)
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

func TestNativeSteerNaturalCompletionCancelsDelayAndContinues(t *testing.T) {
	origDelay := nativeSteerInterruptDelay
	nativeSteerInterruptDelay = 3 * time.Second
	defer func() { nativeSteerInterruptDelay = origDelay }()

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
			turn.setSnapshot(conversationSnapshot{CID: "c_nat_1", RID: "r_nat_1", RCID: "rc_nat_1"})
			turn.emit(nativeEvent{
				Kind:      "tool_calls",
				ToolCalls: []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: `{}`}},
			})
			select {
			case <-turn.results:
				turn.markResultsDelivered()
				// Turn finishes naturally well before the 3s delay.
				turn.emit(nativeEvent{
					Kind: "done",
					Final: &streamFinal{
						Text:           "natural finish",
						ConversationID: "c_nat_1",
						RequestID:      "r_nat_1b",
						ResponseID:     "rc_nat_1b",
						TreeCompleted:  true,
						Terminal:       true,
					},
				})
			case <-turn.ctx.Done():
			}
			return
		}

		turn.emit(nativeEvent{Kind: "text", Delta: "Handled steer after natural finish"})
		turn.emit(nativeEvent{
			Kind:  "done",
			Final: &streamFinal{Text: "Handled steer after natural finish", ConversationID: "c_nat_1", RequestID: "r_nat_2", ResponseID: "rc_nat_2", TreeCompleted: true, Terminal: true},
		})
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

	start := time.Now()
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-helium",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": parkedTurnID,
		"tool_results":   []map[string]any{{"call_id": "call_1", "content": "ok"}},
		"prompt":         "Now do X instead",
	})
	elapsed := time.Since(start)
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	if elapsed > time.Second {
		t.Fatalf("natural completion should cancel delay timer immediately, took %s", elapsed)
	}
	if !strings.Contains(rec2.Body.String(), "Handled steer after natural finish") {
		t.Fatalf("unexpected body: %s", rec2.Body.String())
	}
	calls := fake.calls()
	if len(calls) != 2 || calls[1].ParentRequestID != "r_nat_1b" || calls[1].ParentResponseID != "rc_nat_1b" || calls[1].Text != "Now do X instead" {
		t.Fatalf("continuation should use natural final snapshot and steer prompt, got %+v", calls)
	}
}

func TestNativeSteerClientCancelDuringDelayAbortsCleanly(t *testing.T) {
	origDelay := nativeSteerInterruptDelay
	nativeSteerInterruptDelay = 2 * time.Second
	defer func() { nativeSteerInterruptDelay = origDelay }()

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.tracksDelivery = true
		turn.setSnapshot(conversationSnapshot{CID: "c_abort_1", RID: "r_abort_1", RCID: "rc_abort_1"})
		turn.emit(nativeEvent{
			Kind:      "tool_calls",
			ToolCalls: []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: `{}`}},
		})
		select {
		case <-turn.results:
			turn.markResultsDelivered()
			<-turn.ctx.Done()
		case <-turn.ctx.Done():
		}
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
	req := httptest.NewRequest(http.MethodPost, "/chat", strings.NewReader(`{`+
		`"account":{"handle":"acc-1","refresh_token":"1//tok"},`+
		`"model":"gemini-helium","native_tools":true,`+
		`"tools":[{"type":"function","function":{"name":"bash","parameters":{"type":"object"}}}],`+
		`"parked_turn_id":"`+parkedTurnID+`",`+
		`"tool_results":[{"call_id":"call_1","content":"ok"}],`+
		`"prompt":"abort me"}`)).WithContext(ctx)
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
