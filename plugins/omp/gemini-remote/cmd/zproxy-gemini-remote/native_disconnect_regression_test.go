package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestNativeRetryWaitsForPriorTurnTeardownAndAbortBeforeNextAttempt(t *testing.T) {
	var (
		mu             sync.Mutex
		events         []string
		attemptCount   int
		abortCompleted atomic.Bool
	)

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		mu.Lock()
		attemptCount++
		idx := attemptCount
		mu.Unlock()

		if idx == 1 {
			turn.setSnapshot(conversationSnapshot{CID: "c_retry_1", RID: "r_retry_1"})
			// Simulate runNativeTurn defer spawning an async AbortGeneration on cancel.
			abortDone := make(chan struct{})
			turn.setAbortDone(abortDone)
			// Emit excessive leading whitespace so consumeNativeTurn cancels attempt 1 mid-stream and retries.
			turn.emit(nativeEvent{Kind: "text", Delta: strings.Repeat(" ", maxLeadingWhitespaceBytes+8)})
			<-turn.ctx.Done()
			mu.Lock()
			events = append(events, "attempt1_done")
			mu.Unlock()
			go func() {
				time.Sleep(40 * time.Millisecond)
				abortCompleted.Store(true)
				mu.Lock()
				events = append(events, "attempt1_abort_done")
				mu.Unlock()
				close(abortDone)
			}()
			return
		}

		mu.Lock()
		events = append(events, "attempt2_start")
		sawAbortDone := abortCompleted.Load()
		mu.Unlock()
		if !sawAbortDone {
			t.Errorf("attempt 2 started before attempt 1 AbortGeneration finished")
		}
		turn.emit(nativeEvent{Kind: "text", Delta: "Recovered cleanly on attempt 2."})
		turn.emit(nativeEvent{
			Kind: "done",
			Final: &streamFinal{
				Text:           "Recovered cleanly on attempt 2.",
				ConversationID: "c_retry_1",
				RequestID:      "r_retry_2",
				ResponseID:     "rc_retry_2",
				TreeCompleted:  true,
				Terminal:       true,
			},
		})
	}

	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "parameters": map[string]any{"type": "object"}}}}

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-auto",
		"native_tools": true,
		"tools":        tools,
		"prompt":       "Continue working",
		"session_anchor": map[string]any{
			"cid":  "c_retry_1",
			"rid":  "r_prev",
			"rcid": "rc_prev",
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Recovered cleanly on attempt 2.") {
		t.Fatalf("expected attempt 2 response, got: %s", rec.Body.String())
	}

	mu.Lock()
	gotEvents := append([]string(nil), events...)
	mu.Unlock()
	if len(gotEvents) != 3 || gotEvents[0] != "attempt1_done" || gotEvents[1] != "attempt1_abort_done" || gotEvents[2] != "attempt2_start" {
		t.Fatalf("expected [attempt1_done, attempt1_abort_done, attempt2_start], got %v", gotEvents)
	}
}

func TestPrefixChunkEarlyAbortWaitsForTurnTeardown(t *testing.T) {
	var teardownFinished atomic.Bool

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.abortHandler = func(ctx context.Context, cid, rid string) error {
		return nil
	}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.setSnapshot(conversationSnapshot{CID: "c_chunk_1", RID: "r_chunk_1"})
		<-turn.ctx.Done()
		time.Sleep(35 * time.Millisecond)
		teardownFinished.Store(true)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	final, err := runNativePrefixChunk(ctx, fake, proto.ChatQueryParams{Text: "chunk"})
	if err != nil {
		t.Fatalf("runNativePrefixChunk failed: %v", err)
	}
	if final == nil || final.ConversationID != "c_chunk_1" || final.RequestID != "r_chunk_1" {
		t.Fatalf("unexpected final snapshot: %+v", final)
	}
	if !teardownFinished.Load() {
		t.Fatalf("runNativePrefixChunk returned before turn teardown (turn.done) finished")
	}
}

func TestNativeSteerGracefullyDrainsCleanAbortedTurn(t *testing.T) {
	var (
		mu              sync.Mutex
		sawSteerClosing bool
		turnIndex       int
	)

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.abortHandler = func(ctx context.Context, cid, rid string) error {
		return nil
	}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		mu.Lock()
		turnIndex++
		idx := turnIndex
		mu.Unlock()

		if idx == 1 {
			turn.tracksDelivery = true
			turn.setSnapshot(conversationSnapshot{CID: "c_grace_1", RID: "r_grace_1"})
			turn.emit(nativeEvent{
				Kind: "tool_calls",
				ToolCalls: []nativeToolCall{
					{ID: "call_1", Name: "bash", ArgsJSON: "{\"cmd\":\"pwd\"}"},
				},
			})
			select {
			case <-turn.results:
				mu.Lock()
				sawSteerClosing = turn.steerClosing.Load()
				mu.Unlock()
				turn.markResultsDelivered()
				// Simulate Robin committing tool_result after AbortGeneration and closing cleanly
				// with a final RCID within the grace window (before ctx is hard-canceled).
				time.Sleep(25 * time.Millisecond)
				if turn.ctx.Err() != nil {
					t.Errorf("parked turn context was hard-canceled before grace drain completed")
					return
				}
				turn.emit(nativeEvent{
					Kind: "done",
					Final: &streamFinal{
						ConversationID: "c_grace_1",
						RequestID:      "r_grace_1",
						ResponseID:     "rc_grace_final",
						TreeCompleted:  true,
						Terminal:       true,
					},
				})
			case <-turn.ctx.Done():
			}
			return
		}

		turn.emit(nativeEvent{Kind: "text", Delta: "Steered cleanly with RCID."})
		turn.emit(nativeEvent{
			Kind: "done",
			Final: &streamFinal{
				Text:           "Steered cleanly with RCID.",
				ConversationID: "c_grace_1",
				RequestID:      "r_grace_2",
				ResponseID:     "rc_grace_2",
				TreeCompleted:  true,
				Terminal:       true,
			},
		})
	}

	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "parameters": map[string]any{"type": "object"}}}}

	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-auto",
		"native_tools": true,
		"tools":        tools,
		"prompt":       "Run pwd",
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
		t.Fatalf("expected parked_turn_id from turn 1")
	}

	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-auto",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": parkedTurnID,
		"tool_results":   []map[string]any{{"call_id": "call_1", "content": "/workspace"}},
		"prompt":         "Switch direction now",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	mu.Lock()
	gotSteerClosing := sawSteerClosing
	mu.Unlock()
	if !gotSteerClosing {
		t.Fatalf("expected steerClosing=true before tool_results delivery")
	}
	calls := fake.calls()
	if len(calls) != 2 {
		t.Fatalf("expected 2 StartNativeTurn calls, got %d", len(calls))
	}
	if calls[1].ParentResponseID != "rc_grace_final" {
		t.Fatalf("expected grace-drained RCID rc_grace_final, got %q", calls[1].ParentResponseID)
	}
}

func TestNativeContinuationBidiRecoversMultipleStaleSessionCompletes(t *testing.T) {
	origProactive := bidiProactiveRetryBase
	origStale := bidiStaleSessionRetryBase
	bidiProactiveRetryBase = 5 * time.Millisecond
	bidiStaleSessionRetryBase = 5 * time.Millisecond
	defer func() {
		bidiProactiveRetryBase = origProactive
		bidiStaleSessionRetryBase = origStale
	}()

	var bidiAttempts atomic.Int32
	toolDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			writeNativeTestProcessQueryIdentifiers(w, "c_stale_sc", "r_turn2")
			if fl != nil {
				fl.Flush()
			}
			<-toolDone
			writeNativeTestProcessQueryText(w, "rc_turn2", "Tool succeeded after stale SessionComplete recovery.")
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			_, _ = readGRPCFrame(r.Body)
			attempt := bidiAttempts.Add(1)
			switch attempt {
			case 1:
				// First attempt gets gRPC NOT_FOUND (increments bidiReconnects before any SessionComplete).
				w.Header().Set("Grpc-Status", "5")
				return
			case 2, 3:
				// Next two attempts catch leftover SessionComplete from the aborted prior turn.
				writeNativeTestConnectAck(w, "c_stale_sc")
				writeNativeTestSessionComplete(w)
				if fl != nil {
					fl.Flush()
				}
				return
			default:
				// Fourth attempt attaches cleanly to the new turn and dispatches a tool call.
				writeNativeTestConnectAck(w, "c_stale_sc")
				if fl != nil {
					fl.Flush()
				}
				writeNativeTestRemoteFunctionCall(w, "run_command", "call_recover", map[string]any{"CommandLine": `#bash {"command":"echo ok"}`})
				if _, err := readGRPCFrame(r.Body); err != nil {
					t.Errorf("read tool result: %v", err)
					return
				}
				writeNativeTestSessionComplete(w)
				close(toolDone)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatal(err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 3 * time.Second
	cli.postTreeTimeout = 200 * time.Millisecond

	tools := []nativeToolSpec{{Name: "bash", Description: "Run shell command", Parameters: map[string]any{"type": "object"}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	turn, err := cli.StartNativeTurn(ctx, proto.ChatQueryParams{
		Text:            "Continue",
		ConversationID:  "c_stale_sc",
		ParentRequestID: "r_turn1",
	}, tools)
	if err != nil {
		t.Fatal(err)
	}
	defer turn.markClosed()

	var gotText string
	for ev := range turn.events {
		switch ev.Kind {
		case "tool_calls":
			if !turn.submitResults([]nativeToolResult{{CallID: ev.ToolCalls[0].ID, Content: "ok"}}) {
				t.Fatalf("submitResults failed")
			}
		case "done":
			if ev.Final != nil {
				gotText = ev.Final.Text
			}
		case "error":
			t.Fatalf("unexpected error event: %v", ev.Err)
		}
	}
	if gotText != "Tool succeeded after stale SessionComplete recovery." {
		t.Fatalf("unexpected final text: %q", gotText)
	}
	if got := bidiAttempts.Load(); got < 4 {
		t.Fatalf("expected at least 4 bidi attempts (NOT_FOUND + 2 stale SessionComplete + live), got %d", got)
	}
}


func TestNativeCannedFailureReplyDrainsToDoneWithoutMidStreamAbort(t *testing.T) {
	var (
		mu                sync.Mutex
		attemptCount      int
		attempt1Aborted   bool
		attempt1Canceled  bool
	)

	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.abortHandler = func(ctx context.Context, cid, rid string) error {
		mu.Lock()
		attempt1Aborted = true
		mu.Unlock()
		return nil
	}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		mu.Lock()
		attemptCount++
		idx := attemptCount
		mu.Unlock()

		if idx == 1 {
			turn.setSnapshot(conversationSnapshot{CID: "c_canned_1", RID: "r_canned_1"})
			msg := "Something went wrong. Please try again later. https://support.google.com/gemini"
			turn.emit(nativeEvent{Kind: "text", Delta: msg})
			// Give consumeNativeTurn a moment; it must NOT cancel turn.ctx mid-stream.
			time.Sleep(30 * time.Millisecond)
			if turn.ctx.Err() != nil {
				mu.Lock()
				attempt1Canceled = true
				mu.Unlock()
				return
			}
			turn.emit(nativeEvent{
				Kind: "done",
				Final: &streamFinal{
					Text:           msg,
					ConversationID: "c_canned_1",
					RequestID:      "r_canned_1",
					ResponseID:     "rc_canned_1",
					TreeCompleted:  true,
					Terminal:       true,
				},
			})
			return
		}

		turn.emit(nativeEvent{Kind: "text", Delta: "Clean retry after drained canned failure."})
		turn.emit(nativeEvent{
			Kind: "done",
			Final: &streamFinal{
				Text:           "Clean retry after drained canned failure.",
				ConversationID: "c_canned_1",
				RequestID:      "r_canned_2",
				ResponseID:     "rc_canned_2",
				TreeCompleted:  true,
				Terminal:       true,
			},
		})
	}

	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "parameters": map[string]any{"type": "object"}}}}

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-auto",
		"native_tools": true,
		"tools":        tools,
		"prompt":       "Continue",
		"session_anchor": map[string]any{
			"cid":  "c_canned_1",
			"rid":  "r_prev",
			"rcid": "rc_prev",
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if strings.Contains(body, "Something went wrong") {
		t.Fatalf("canned failure reply leaked into SSE: %s", body)
	}
	if !strings.Contains(body, "Clean retry after drained canned failure.") {
		t.Fatalf("expected clean retry output, got: %s", body)
	}
	mu.Lock()
	gotAborted := attempt1Aborted
	gotCanceled := attempt1Canceled
	mu.Unlock()
	if gotCanceled {
		t.Fatalf("expected canned failure reply to drain to done without mid-stream cancel")
	}
	if gotAborted {
		t.Fatalf("expected no AbortGeneration when canned failure reply drained cleanly to done")
	}
}
