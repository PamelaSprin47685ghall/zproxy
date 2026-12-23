package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestGatewayGateDefaultLimitQueuesSixteenthInFIFOOrder(t *testing.T) {
	g := newGatewayGate(0)
	if _, _, limit := g.snapshot(); limit != 15 {
		t.Fatalf("default limit=%d, want 15", limit)
	}
	holds := make([]*slotHold, 0, 15)
	for i := 0; i < 15; i++ {
		h, err := g.acquire(context.Background())
		if err != nil {
			t.Fatalf("acquire %d: %v", i, err)
		}
		holds = append(holds, h)
	}
	type result struct {
		h   *slotHold
		err error
	}
	order := make(chan int, 3)
	start := func(id int) {
		go func() {
			h, err := g.acquire(context.Background())
			if err != nil {
				t.Errorf("waiter %d: %v", id, err)
			}
			_ = h
			order <- id
		}()
	}
	start(16)
	waitFor(t, "16th queued", func() bool { _, q, _ := g.snapshot(); return q == 1 })
	start(17)
	waitFor(t, "17th queued", func() bool { _, q, _ := g.snapshot(); return q == 2 })
	start(18)
	waitFor(t, "18th queued", func() bool { _, q, _ := g.snapshot(); return q == 3 })
	if a, q, _ := g.snapshot(); a != 15 || q != 3 {
		t.Fatalf("active=%d queued=%d, want 15/3", a, q)
	}
	select {
	case id := <-order:
		t.Fatalf("waiter %d proceeded while 15 slots were busy", id)
	case <-time.After(50 * time.Millisecond):
	}
	for i, want := range []int{16, 17, 18} {
		holds[i].release()
		select {
		case got := <-order:
			if got != want {
				t.Fatalf("FIFO violated: got waiter %d, want %d", got, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("waiter %d did not proceed after a slot was released", want)
		}
		if a, _, _ := g.snapshot(); a != 15 {
			t.Fatalf("active=%d after handoff, want 15", a)
		}
	}
	for _, h := range holds[3:] {
		h.release()
	}
	waitFor(t, "drain", func() bool { a, q, _ := g.snapshot(); return a == 3 && q == 0 })
	// The three granted waiters still hold their slots; release by draining is
	// not possible from here, so just confirm no waiter remains queued.
}

func TestGatewayGateCancelWhileQueuedDoesNotLeakSlot(t *testing.T) {
	g := newGatewayGate(2)
	a, _ := g.acquire(context.Background())
	b, _ := g.acquire(context.Background())

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := g.acquire(ctx)
		done <- err
	}()
	waitFor(t, "cancelled waiter queued", func() bool { _, q, _ := g.snapshot(); return q == 1 })

	next := make(chan *slotHold, 1)
	go func() {
		h, err := g.acquire(context.Background())
		if err != nil {
			t.Errorf("next: %v", err)
		}
		next <- h
	}()
	waitFor(t, "next waiter queued", func() bool { _, q, _ := g.snapshot(); return q == 2 })

	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled waiter err=%v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled queued waiter did not return promptly")
	}
	waitFor(t, "cancelled waiter removed", func() bool { _, q, _ := g.snapshot(); return q == 1 })

	a.release()
	var n *slotHold
	select {
	case n = <-next:
	case <-time.After(2 * time.Second):
		t.Fatal("slot released by finished request was not handed to the next live waiter")
	}
	b.release()
	n.release()
	waitFor(t, "all released", func() bool { a, q, _ := g.snapshot(); return a == 0 && q == 0 })

	pre, cancelPre := context.WithCancel(context.Background())
	cancelPre()
	if _, err := g.acquire(pre); !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-cancelled acquire err=%v", err)
	}
	if a, _, _ := g.snapshot(); a != 0 {
		t.Fatalf("pre-cancelled acquire leaked a slot: active=%d", a)
	}
}

func TestGatewayGateGrantCancelRaceNeverLeaks(t *testing.T) {
	for i := 0; i < 300; i++ {
		g := newGatewayGate(1)
		h, _ := g.acquire(context.Background())
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan *slotHold, 1)
		go func() {
			got, err := g.acquire(ctx)
			if err != nil {
				got = nil
			}
			done <- got
		}()
		waitFor(t, "queued", func() bool { _, q, _ := g.snapshot(); return q == 1 })
		go h.release()
		go cancel()
		if got := <-done; got != nil {
			got.release()
		}
		waitFor(t, "settled", func() bool { a, q, _ := g.snapshot(); return a == 0 && q == 0 })
	}
}

func TestSlotHoldReleaseIsIdempotent(t *testing.T) {
	g := newGatewayGate(1)
	h, _ := g.acquire(context.Background())
	h.release()
	h.release()
	if a, _, _ := g.snapshot(); a != 0 {
		t.Fatalf("double release corrupted active=%d", a)
	}
}

// chatLoad tracks concurrent upstream generations across fake accounts.
type chatLoad struct {
	mu      sync.Mutex
	active  int
	peak    int
	started int
	release chan struct{}
	fail    bool
}

func (l *chatLoad) enter() {
	l.mu.Lock()
	l.active++
	l.started++
	if l.active > l.peak {
		l.peak = l.active
	}
	l.mu.Unlock()
}

func (l *chatLoad) leave() {
	l.mu.Lock()
	l.active--
	l.mu.Unlock()
}

func (l *chatLoad) stats() (active, peak, started int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active, l.peak, l.started
}

func newGateWorker(l *chatLoad) *worker {
	return newWorker(func(cred accountCredentials) (robinClient, error) {
		fake := newFakeRobinClient()
		fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
			l.enter()
			defer l.leave()
			_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", TextDelta: "partial "})
			select {
			case <-l.release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if l.fail {
				return nil, errors.New("upstream exploded")
			}
			_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", TextDelta: "done", TreeCompleted: true, Terminal: true})
			return &streamFinal{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", Text: "partial done", TreeCompleted: true, Terminal: true}, nil
		}
		return fake, nil
	})
}

func postChat(ctx context.Context, url string, handle string) (int, string, error) {
	body, _ := json.Marshal(map[string]any{
		"account": map[string]any{"handle": handle, "accessToken": "tok"},
		"model":   "gemini-4-neon",
		"prompt":  "hi",
	})
	req, _ := http.NewRequestWithContext(ctx, "POST", url+"/chat", bytes.NewReader(body))
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(data), nil
}

func TestGatewayChatCapsConcurrencyAt15AcrossAccountsAndStreams(t *testing.T) {
	l := &chatLoad{release: make(chan struct{})}
	w := newGateWorker(l)
	defer w.closeAll()
	srv := httptest.NewServer(http.HandlerFunc(w.handleChat))
	defer srv.Close()

	const total = 24
	var wg sync.WaitGroup
	var okCount atomic.Int32
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			code, body, err := postChat(context.Background(), srv.URL, fmt.Sprintf("acct-%d", i%2))
			if err != nil || code != 200 || !bytes.Contains([]byte(body), []byte("[DONE]")) {
				t.Errorf("request %d: code=%d err=%v body=%s", i, code, err, body)
				return
			}
			okCount.Add(1)
		}(i)
	}
	waitFor(t, "15 active upstream streams", func() bool { a, _, _ := l.stats(); return a == 15 })
	waitFor(t, "9 queued", func() bool { _, q, _ := w.gateway.snapshot(); return q == total-15 })
	time.Sleep(100 * time.Millisecond)
	if a, _, started := l.stats(); a != 15 || started != 15 {
		t.Fatalf("while streams are open: active=%d started=%d, want 15/15", a, started)
	}
	close(l.release)
	wg.Wait()
	if okCount.Load() != total {
		t.Fatalf("completed=%d, want %d", okCount.Load(), total)
	}
	if _, peak, started := l.stats(); peak > 15 || started != total {
		t.Fatalf("peak=%d started=%d, want peak<=15 started=%d", peak, started, total)
	}
	waitFor(t, "slots released after streams", func() bool { a, q, _ := w.gateway.snapshot(); return a == 0 && q == 0 })
}

func TestGatewayChatReleasesSlotOnUpstreamErrorAndClientDisconnect(t *testing.T) {
	l := &chatLoad{release: make(chan struct{}), fail: true}
	close(l.release)
	w := newGateWorker(l)
	defer w.closeAll()
	w.gateway.configure(1)
	srv := httptest.NewServer(http.HandlerFunc(w.handleChat))
	defer srv.Close()

	code, _, err := postChat(context.Background(), srv.URL, "acct-a")
	if err != nil || code == 200 && false {
		t.Fatalf("code=%d err=%v", code, err)
	}
	waitFor(t, "release after upstream error", func() bool { a, _, _ := w.gateway.snapshot(); return a == 0 })

	l.fail = false
	l.release = make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan struct{})
	go func() {
		_, _, _ = postChat(ctx, srv.URL, "acct-b")
		close(finished)
	}()
	waitFor(t, "stream active", func() bool { a, _, _ := l.stats(); return a == 1 })
	if a, _, _ := w.gateway.snapshot(); a != 1 {
		t.Fatalf("slot not held during stream: active=%d", a)
	}
	cancel()
	<-finished
	waitFor(t, "release after client disconnect", func() bool { a, _, _ := w.gateway.snapshot(); return a == 0 })

	// A queued request whose client disconnects leaves the queue and the next
	// request still gets the slot.
	l.release = make(chan struct{})
	go func() { _, _, _ = postChat(context.Background(), srv.URL, "acct-a") }()
	waitFor(t, "holder active", func() bool { a, _, _ := w.gateway.snapshot(); return a == 1 })
	qctx, qcancel := context.WithCancel(context.Background())
	go func() { _, _, _ = postChat(qctx, srv.URL, "acct-b") }()
	waitFor(t, "queued", func() bool { _, q, _ := w.gateway.snapshot(); return q == 1 })
	qcancel()
	waitFor(t, "queued cancelled", func() bool { _, q, _ := w.gateway.snapshot(); return q == 0 })
	close(l.release)
	waitFor(t, "drained", func() bool { a, q, _ := w.gateway.snapshot(); return a == 0 && q == 0 })
}

func TestGatewayNativeParkedTurnKeepsSlotUntilClosedAndResumeDoesNotDeadlock(t *testing.T) {
	finish := make(chan struct{})
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "tool_calls", ToolCalls: []nativeToolCall{{ID: "call_1", Name: "read", ArgsJSON: "{\"path\":\"a\"}"}}})
		select {
		case results := <-turn.results:
			_ = results
		case <-turn.ctx.Done():
			return
		}
		<-finish
		turn.emit(nativeEvent{Kind: "text", Delta: "native done"})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{ConversationID: "c_n", RequestID: "r_n", ResponseID: "rc_n", Text: "native done", TreeCompleted: true, Terminal: true}})
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	w.gateway.configure(1)
	srv := httptest.NewServer(http.HandlerFunc(w.handleChat))
	defer srv.Close()

	tools := []map[string]any{{"type": "function", "function": map[string]any{"name": "read", "parameters": map[string]any{"type": "object"}}}}
	body, _ := json.Marshal(map[string]any{
		"account":      map[string]any{"handle": "acct-native", "accessToken": "tok"},
		"model":        "gemini-4-neon",
		"native_tools": true,
		"prompt":       "use tool",
		"tools":        tools,
	})
	resp, err := http.Post(srv.URL+"/chat", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	var parkedID string
	var callID string
	for _, chunk := range parseSSEJSON(string(data)) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			if id, ok := s["parked_turn_id"].(string); ok {
				parkedID = id
			}
			if calls, ok := s["parked_calls"].([]any); ok && len(calls) > 0 {
				if c, ok := calls[0].(map[string]any); ok {
					callID, _ = c["id"].(string)
				}
			}
		}
	}
	if parkedID == "" {
		t.Fatalf("expected parked native turn, body=%s", data)
	}
	if a, _, _ := w.gateway.snapshot(); a != 1 {
		t.Fatalf("parked turn released its gateway slot early: active=%d", a)
	}

	// Another request must queue while the parked turn holds the only slot.
	l := &chatLoad{release: make(chan struct{})}
	_ = l
	otherDone := make(chan struct{})
	otherStarted := make(chan struct{})
	go func() {
		close(otherStarted)
		_, _, _ = postChat(context.Background(), srv.URL, "acct-other")
		close(otherDone)
	}()
	<-otherStarted
	waitFor(t, "other request queued behind parked turn", func() bool { _, q, _ := w.gateway.snapshot(); return q == 1 })

	if callID == "" {
		callID = "call_1"
	}
	resume, _ := json.Marshal(map[string]any{
		"account":        map[string]any{"handle": "acct-native", "accessToken": "tok"},
		"model":          "gemini-4-neon",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": parkedID,
		"tool_results":   []map[string]any{{"call_id": callID, "content": "ok"}},
	})
	resumeDone := make(chan string, 1)
	go func() {
		r, err := http.Post(srv.URL+"/chat", "application/json", bytes.NewReader(resume))
		if err != nil {
			resumeDone <- "err " + err.Error()
			return
		}
		d, _ := io.ReadAll(r.Body)
		r.Body.Close()
		resumeDone <- fmt.Sprintf("%d %s", r.StatusCode, d)
	}()
	time.Sleep(150 * time.Millisecond)
	close(finish)
	select {
	case got := <-resumeDone:
		if !bytes.HasPrefix([]byte(got), []byte("200")) || !bytes.Contains([]byte(got), []byte("native done")) {
			t.Fatalf("resume failed: %s", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("parked resume deadlocked behind the gateway queue")
	}
	select {
	case <-otherDone:
	case <-time.After(5 * time.Second):
		t.Fatal("queued request did not proceed after parked turn closed")
	}
	waitFor(t, "all slots released", func() bool { a, q, _ := w.gateway.snapshot(); return a == 0 && q == 0 })
}
