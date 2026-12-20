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


type cancelStallClient struct {
	*fakeRobinClient
	client *realRobinClient
}

func (c *cancelStallClient) StartNativeTurn(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	return c.client.StartNativeTurn(ctx, params, tools)
}

func (c *cancelStallClient) StreamQuery(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
	return c.client.StreamQuery(ctx, params, emit)
}

func TestStartNativeTurnCancelFiresBestEffortAbortGeneration(t *testing.T) {
	abortCh := make(chan [2]string, 4)
	stop := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			writeNativeTestProcessQueryIdentifiers(w, "c_cancel_1", "r_cancel_1")
			writeNativeTestProcessQueryTextFlags(w, "rc_cancel_1", "partial output", false)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			_, _ = readGRPCFrame(r.Body)
			writeNativeTestConnectAck(w, "c_cancel_1")
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathAbortGeneration:
			frame, err := readGRPCFrame(r.Body)
			cid, rid := "", ""
			if err == nil {
				s := string(frame)
				if strings.Contains(s, "c_cancel_1") {
					cid = "c_cancel_1"
				}
				if strings.Contains(s, "r_cancel_1") {
					rid = "r_cancel_1"
				}
			}
			abortCh <- [2]string{cid, rid}
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "0")
			w.WriteHeader(http.StatusOK)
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
	cli.midStreamTimeout = 5 * time.Second

	ctx, cancel := context.WithCancel(context.Background())
	turn, err := cli.StartNativeTurn(ctx, proto.ChatQueryParams{Text: "hello", Temporary: true}, nil)
	if err != nil {
		t.Fatalf("StartNativeTurn: %v", err)
	}
	defer turn.markClosed()

	select {
	case ev := <-turn.events:
		if ev.Kind != "text" || !strings.Contains(ev.Delta, "partial output") {
			t.Fatalf("expected partial text event, got %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for partial text")
	}

	// Cancel mid-stream: StartNativeTurn should fire best-effort AbortGeneration(c_cancel_1, r_cancel_1).
	cancel()

	select {
	case pair := <-abortCh:
		if pair[0] != "c_cancel_1" || pair[1] != "r_cancel_1" {
			t.Fatalf("unexpected AbortGeneration pair: %v", pair)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for best-effort AbortGeneration on cancel")
	}
}

func TestContinuationZeroOutputStallTriggersSessionStale(t *testing.T) {
	stop := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			// Echo existing CID only with zero text/thought/tool output, then hang silently.
			writeNativeTestProcessQueryIdentifiers(w, "c_wedged", "r_wedged")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			_, _ = readGRPCFrame(r.Body)
			writeNativeTestConnectAck(w, "c_wedged")
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathAbortGeneration:
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "0")
			w.WriteHeader(http.StatusOK)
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
	cli.midStreamTimeout = 5 * time.Second
	cli.continuationFirstOutputTimeout = 150 * time.Millisecond

	loop := &cancelStallClient{fakeRobinClient: newFakeRobinClient(), client: cli}
	w := newWorker(func(accountCredentials) (robinClient, error) { return loop, nil })
	defer w.closeAll()

	started := time.Now()
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(),
		"model":   "gemini-4-neon",
		"prompt":  "follow up on wedged session",
		"session_anchor": map[string]any{
			"cid":  "c_wedged",
			"rid":  "r_prev",
			"rcid": "rc_prev",
		},
	})
	elapsed := time.Since(started)

	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "session_stale") {
		t.Fatalf("expected 409 session_stale on wedged continuation, got status=%d body=%s", rec.Code, rec.Body.String())
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("continuation zero-output stall took too long (%v); should trip continuationFirstOutputTimeout before midStreamTimeout", elapsed)
	}
}

func TestContinuationWithOutputDoesNotTriggerFirstOutputTimeout(t *testing.T) {
	var mu sync.Mutex
	abortCount := 0
	stop := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			writeNativeTestProcessQueryIdentifiers(w, "c_ok", "r_ok")
			writeNativeTestProcessQueryTextFlags(w, "rc_ok", "first ", false)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			// Pause longer than continuationFirstOutputTimeout (150ms) but well under midStreamTimeout (3s).
			time.Sleep(300 * time.Millisecond)
			writeNativeTestProcessQueryTextFlags(w, "rc_ok", "first second", true)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			_, _ = readGRPCFrame(r.Body)
			writeNativeTestConnectAck(w, "c_ok")
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathAbortGeneration:
			mu.Lock()
			abortCount++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "0")
			w.WriteHeader(http.StatusOK)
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
	cli.midStreamTimeout = 3 * time.Second
	cli.continuationFirstOutputTimeout = 150 * time.Millisecond
	cli.postTreeTimeout = 150 * time.Millisecond

	loop := &cancelStallClient{fakeRobinClient: newFakeRobinClient(), client: cli}
	w := newWorker(func(accountCredentials) (robinClient, error) { return loop, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(),
		"model":   "gemini-4-neon",
		"prompt":  "healthy continuation",
		"session_anchor": map[string]any{
			"cid":  "c_ok",
			"rid":  "r_prev",
			"rcid": "rc_prev",
		},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "second") || !strings.Contains(rec.Body.String(), "[DONE]") {
		t.Fatalf("expected healthy continuation to complete, got status=%d body=%s", rec.Code, rec.Body.String())
	}
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if abortCount != 0 {
		t.Fatalf("expected 0 AbortGeneration calls on completed turn, got %d", abortCount)
	}
}


func TestFreshChunkedTurnDoesNotTripContinuationFirstOutputTimeout(t *testing.T) {
	stop := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			writeNativeTestProcessQueryIdentifiers(w, "c_fresh_chunk", "r_fresh_chunk")
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			// Silent thinking longer than continuationFirstOutputTimeout.
			time.Sleep(400 * time.Millisecond)
			writeNativeTestProcessQueryTextFlags(w, "rc_fresh_chunk", "fresh answer", true)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			_, _ = readGRPCFrame(r.Body)
			writeNativeTestConnectAck(w, "c_fresh_chunk")
			select {
			case <-r.Context().Done():
			case <-stop:
			}
		case pathAbortGeneration:
			w.Header().Set("Content-Type", "application/grpc")
			w.Header().Set("Grpc-Status", "0")
			w.WriteHeader(http.StatusOK)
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
	cli.midStreamTimeout = 3 * time.Second
	cli.continuationFirstOutputTimeout = 100 * time.Millisecond
	cli.postTreeTimeout = 150 * time.Millisecond

	// Fresh turn (no genuine continuation marker) whose CID already exists from prefix-chunk ingestion.
	turn, err := cli.StartNativeTurn(context.Background(), proto.ChatQueryParams{Text: "final", Temporary: true, ConversationID: "c_fresh_chunk", ParentRequestID: "r_chunk"}, nil)
	if err != nil {
		t.Fatalf("StartNativeTurn: %v", err)
	}
	defer turn.markClosed()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev, ok := <-turn.events:
			if !ok {
				t.Fatal("events closed before done")
			}
			if ev.Kind == "error" {
				t.Fatalf("fresh chunked turn errored: %v", ev.Err)
			}
			if ev.Kind == "done" {
				if d := turn.diagSnapshot(); d.endReason == "continuation_first_output_timeout" {
					t.Fatalf("fresh turn tripped continuation timeout")
				}
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for fresh chunked turn")
		}
	}
}
