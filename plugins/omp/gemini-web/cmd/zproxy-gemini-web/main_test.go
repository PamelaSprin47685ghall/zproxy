package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

type fakeWebClient struct {
	mu            sync.Mutex
	initErr       error
	models        []gemini.Model
	email         string
	tier          string
	contextWindow int
	saveHistory   bool
	streamFn      func(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error
	rotateFn      func(ctx context.Context) (time.Duration, error)
	save          func([]gemini.Cookie) error
	closed        bool
	lastReq       gemini.GenerateRequest
	requests      []gemini.GenerateRequest
	deletedCIDs   []string
}

func (f *fakeWebClient) Init(context.Context) error { return f.initErr }
func (f *fakeWebClient) FetchUsage(context.Context) (gemini.UsageInfo, error) {
	return gemini.UsageInfo{}, gemini.ErrUsageUnavailable
}
func (f *fakeWebClient) CachedUsage() *gemini.UsageInfo                 { return nil }
func (f *fakeWebClient) ObserveCatalog()                                {}
func (f *fakeWebClient) AcquireRequest(context.Context) (func(), error) { return func() {}, nil }
func (f *fakeWebClient) Stream(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
	f.mu.Lock()
	f.lastReq = req
	f.requests = append(f.requests, req)
	f.mu.Unlock()
	if f.streamFn != nil {
		return f.streamFn(ctx, req, emit)
	}
	return nil
}
func (f *fakeWebClient) Models() []gemini.Model { return f.models }
func (f *fakeWebClient) ResolveModel(id string) (gemini.Model, error) {
	for _, m := range f.models {
		if m.ID == id {
			return m, nil
		}
	}
	return gemini.Model{ID: id}, nil
}
func (f *fakeWebClient) TemporaryChats() bool { return !f.saveHistory }
func (f *fakeWebClient) DeleteConversation(_ context.Context, cid string, _ int, _ string, _ gemini.ThinkingLevel) error {
	f.mu.Lock()
	f.deletedCIDs = append(f.deletedCIDs, cid)
	f.mu.Unlock()
	return nil
}
func (f *fakeWebClient) Email() string         { return f.email }
func (f *fakeWebClient) Tier() string          { return f.tier }
func (f *fakeWebClient) ContextWindow() int    { return f.contextWindow }
func (f *fakeWebClient) CloseIdleConnections() { f.closed = true }
func (f *fakeWebClient) Rotate(ctx context.Context) (time.Duration, error) {
	if f.rotateFn != nil {
		return f.rotateFn(ctx)
	}
	return 10 * time.Minute, nil
}

func fixtureAccount() accountCredentials {
	return accountCredentials{
		Handle: "acct-handle-1",
		Cookies: []gemini.Cookie{
			{Name: "__Secure-1PSID", Value: "fixture-psid-secret", Domain: ".google.com", Path: "/"},
			{Name: "__Secure-1PSIDTS", Value: "fixture-psidts-secret", Domain: ".google.com", Path: "/"},
		},
		AuthUser: 0,
	}
}

func postJSON(t *testing.T, handler http.Handler, path string, payload any) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func extractSSEID(t *testing.T, wire string) string {
	t.Helper()
	for _, line := range strings.Split(wire, "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err == nil {
			if id, ok := chunk["id"].(string); ok && id != "" {
				return id
			}
		}
	}
	return ""
}

func TestModelsFilterAndCookieSync(t *testing.T) {
	var seenConcurrency int
	fake := &fakeWebClient{
		email:         "alice@example.test",
		tier:          "pro",
		contextWindow: 1048576,
		models: []gemini.Model{
			{ID: "gemini-4-hydrogen", DisplayName: "4 Hydrogen", Default: true, ThinkingLevels: []gemini.ThinkingLevel{gemini.ThinkingLow, gemini.ThinkingHigh}},
			{ID: "gemini-4-neon", DisplayName: "4 Neon", ThinkingLevels: []gemini.ThinkingLevel{gemini.ThinkingHigh}},
			{ID: "gemini-video", DisplayName: "Video", Feature: gemini.FeatureVideo},
			{ID: "gem-predef", DisplayName: "Predef", Gem: "abc", PredefinedGem: true},
		},
	}
	w := newWorker(func(source gemini.AccountSource, _ string, _ bool) (webClient, error) {
		seenConcurrency = source.Concurrency
		fake.save = source.Save
		return fake, nil
	})
	defer w.closeAll()

	rec := postJSON(t, w, "/models", map[string]any{"account": fixtureAccount()})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if seenConcurrency != defaultAccountConcurrency {
		t.Fatalf("expected default concurrency %d, got %d", defaultAccountConcurrency, seenConcurrency)
	}
	var resp struct {
		Email         string            `json:"email"`
		Tier          string            `json:"tier"`
		ContextWindow int               `json:"contextWindow"`
		Models        []advertisedModel `json:"models"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode models response: %v", err)
	}
	if resp.Email != "alice@example.test" || resp.Tier != "pro" || resp.ContextWindow != 1048576 {
		t.Fatalf("unexpected account metadata: %+v", resp)
	}
	if len(resp.Models) != 2 || resp.Models[0].ID != "gemini-4-hydrogen" || resp.Models[1].ID != "gemini-4-neon" {
		t.Fatalf("expected only conversational models, got %+v", resp.Models)
	}

	// Simulate cookie rotation callback from upstream library and verify /cookies sync.
	_ = fake.save([]gemini.Cookie{
		{Name: "__Secure-1PSID", Value: "fixture-psid-secret", Domain: ".google.com"},
		{Name: "__Secure-1PSIDTS", Value: "fixture-psidts-rotated", Domain: ".google.com"},
	})
	rec2 := postJSON(t, w, "/cookies", map[string]any{"handle": "acct-handle-1"})
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 from /cookies, got %d", rec2.Code)
	}
	var cookieResp struct {
		Cookies       []gemini.Cookie `json:"cookies"`
		CookieVersion uint64          `json:"cookieVersion"`
	}
	if err := json.Unmarshal(rec2.Body.Bytes(), &cookieResp); err != nil {
		t.Fatalf("decode /cookies: %v", err)
	}
	if cookieResp.CookieVersion != 1 || len(cookieResp.Cookies) != 2 || cookieResp.Cookies[1].Value != "fixture-psidts-rotated" {
		t.Fatalf("unexpected rotated cookie snapshot: %+v", cookieResp)
	}
}

func TestSSEWriterKeepaliveDuringSilentThinking(t *testing.T) {
	rec := httptest.NewRecorder()
	sse := newSSEWriter(rec, 30*time.Millisecond)
	if err := sse.writeJSON(map[string]any{"id": "1"}); err != nil {
		t.Fatalf("writeJSON: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if err := sse.writeDone(); err != nil {
		t.Fatalf("writeDone: %v", err)
	}
	sse.close()
	wire := rec.Body.String()
	if !strings.Contains(wire, ": ping\n\n") || !strings.Contains(wire, "data: [DONE]\n\n") {
		t.Fatalf("expected SSE keepalive ping during idle stretch, got %q", wire)
	}
}

func TestChatStreamingXMLDialectThoughtAndUsage(t *testing.T) {
	const xmlPrefix = "\x3cinvoke name=\"read\">\x3cparameter name=\"path\">"
	const xmlFull = "\x3cinvoke name=\"read\">\x3cparameter name=\"path\">中文.txt\x3c/parameter>\x3c/invoke>"
	fake := &fakeWebClient{email: "alice@example.test", contextWindow: 32768}
	fake.streamFn = func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
		if err := emit(gemini.Event{Kind: gemini.EventThought, Operation: gemini.SnapshotAppend, Delta: "thinking..."}); err != nil {
			return err
		}
		if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: xmlPrefix}); err != nil {
			return err
		}
		// Snapshot replace with overlapping prefix must emit only the new suffix.
		if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotReplace, Snapshot: xmlFull}); err != nil {
			return err
		}
		return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
	}
	w := newWorker(func(source gemini.AccountSource, _ string, _ bool) (webClient, error) {
		return fake, nil
	})
	defer w.closeAll()

	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 1, 2, 3}
	imgURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	rec := postJSON(t, w, "/chat", map[string]any{
		"account":          fixtureAccount(),
		"model":            "gemini-4-neon",
		"reasoning_effort": "high",
		"include_usage":    true,
		"messages": []map[string]any{
			{"role": "system", "content": "\x3ctools>read\x3c/tools>"},
			{"role": "user", "content": []map[string]any{
				{"type": "text", "text": "Inspect this"},
				{"type": "image_url", "image_url": map[string]any{"url": imgURL}},
			}},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 SSE, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("expected text/event-stream, got %q", rec.Header().Get("Content-Type"))
	}
	if fake.lastReq.ThinkingLevel != gemini.ThinkingHigh {
		t.Fatalf("expected ThinkingHigh, got %v", fake.lastReq.ThinkingLevel)
	}
	if !strings.Contains(fake.lastReq.Prompt, "\x3ctools>read\x3c/tools>") {
		t.Fatalf("expected XML tool catalog verbatim in prompt: %q", fake.lastReq.Prompt)
	}
	if len(fake.lastReq.Files) != 1 || !bytes.Equal(fake.lastReq.Files[0].Data, pngBytes) {
		t.Fatalf("expected inline image attachment, got %+v", fake.lastReq.Files)
	}

	wire := rec.Body.String()
	if !strings.Contains(wire, "data: [DONE]") {
		t.Fatalf("missing [DONE] terminator in SSE: %s", wire)
	}
	var gotText, gotThought string
	var gotFinish string
	var gotUsage map[string]any
	for _, line := range strings.Split(wire, "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
			t.Fatalf("invalid SSE JSON chunk %q: %v", line, err)
		}
		if u, ok := chunk["usage"].(map[string]any); ok {
			gotUsage = u
		}
		choices, _ := chunk["choices"].([]any)
		if len(choices) == 0 {
			continue
		}
		c0 := choices[0].(map[string]any)
		if fr, ok := c0["finish_reason"].(string); ok {
			gotFinish = fr
		}
		delta, _ := c0["delta"].(map[string]any)
		if s, ok := delta["content"].(string); ok {
			gotText += s
		}
		if s, ok := delta["reasoning_content"].(string); ok {
			gotThought += s
		}
	}
	if gotThought != "thinking..." {
		t.Fatalf("unexpected thought: %q", gotThought)
	}
	if gotText != xmlFull {
		t.Fatalf("unexpected text: %q", gotText)
	}
	if gotFinish != "stop" {
		t.Fatalf("expected finish_reason stop, got %q", gotFinish)
	}
	if gotUsage == nil || gotUsage["prompt_tokens"].(float64) <= 0 || gotUsage["completion_tokens"].(float64) <= 0 {
		t.Fatalf("expected real tokencount usage, got %+v", gotUsage)
	}
}

func TestChatRejectsNativeToolsAndRemoteImages(t *testing.T) {
	called := false
	w := newWorker(func(source gemini.AccountSource, _ string, _ bool) (webClient, error) {
		called = true
		return &fakeWebClient{}, nil
	})
	defer w.closeAll()

	cases := []map[string]any{
		{
			"account":  fixtureAccount(),
			"model":    "gemini-4-hydrogen",
			"messages": []map[string]any{{"role": "user", "content": "hi"}},
			"tools":    []map[string]any{{"type": "function", "function": map[string]any{"name": "read"}}},
		},
		{
			"account": fixtureAccount(),
			"model":   "gemini-4-hydrogen",
			"messages": []map[string]any{
				{"role": "tool", "tool_call_id": "call_1", "content": "ok"},
			},
		},
		{
			"account": fixtureAccount(),
			"model":   "gemini-4-hydrogen",
			"messages": []map[string]any{
				{"role": "user", "content": []map[string]any{
					{"type": "image_url", "image_url": map[string]any{"url": "https://example.invalid/pic.png"}},
				}},
			},
		},
	}
	for i, tc := range cases {
		rec := postJSON(t, w, "/chat", tc)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("case %d: expected 400, got %d: %s", i, rec.Code, rec.Body.String())
		}
	}
	if called {
		t.Fatal("client factory must not be invoked when request validation fails")
	}
}

func TestChatErrorClassificationAndNoFakeTermination(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
	}{
		{"signed-out", gemini.ErrSignedOut, http.StatusUnauthorized},
		{"quota-mismatch", gemini.ErrModelMismatch, http.StatusTooManyRequests},
		{"input-blocked", gemini.ErrInputBlocked, http.StatusBadRequest},
		{"quota-1037", &gemini.ProtocolError{Code: 1037, Message: "quota"}, http.StatusTooManyRequests},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeWebClient{
				streamFn: func(context.Context, gemini.GenerateRequest, func(gemini.Event) error) error {
					return tc.err
				},
			}
			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()
			rec := postJSON(t, w, "/chat", map[string]any{
				"account":  fixtureAccount(),
				"model":    "gemini-4-neon",
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
			})
			if rec.Code != tc.wantStatus {
				t.Fatalf("expected %d, got %d: %s", tc.wantStatus, rec.Code, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "fixture-psid-secret") {
				t.Fatal("error response leaked a cookie secret")
			}
		})
	}

	// Mid-stream failure must not emit [DONE] or finish_reason.
	midFake := &fakeWebClient{
		streamFn: func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
			_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "partial"})
			return errors.New("connection reset")
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return midFake, nil })
	defer w.closeAll()
	rec := postJSON(t, w, "/chat", map[string]any{
		"account":  fixtureAccount(),
		"model":    "gemini-4-neon",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	wire := rec.Body.String()
	if strings.Contains(wire, "data: [DONE]") || strings.Contains(wire, `"finish_reason":"stop"`) {
		t.Fatalf("mid-stream error fabricated a terminal event: %s", wire)
	}
}

func TestPreOutputRegenerationAndRotateDeduplication(t *testing.T) {
	rotateCalls := 0
	streamCalls := 0
	fake := &fakeWebClient{
		email: "alice@example.test",
		tier:  "ultra",
		rotateFn: func(context.Context) (time.Duration, error) {
			rotateCalls++
			if rotateCalls == 2 {
				return 10 * time.Minute, &gemini.ProtocolError{
					HTTPStatus: http.StatusTooManyRequests,
					Code:       http.StatusTooManyRequests,
					Message:    "too soon",
				}
			}
			return 10 * time.Minute, nil
		},
		streamFn: func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
			streamCalls++
			if streamCalls == 1 {
				return &gemini.ProtocolError{
					HTTPStatus: http.StatusBadGateway,
					Code:       http.StatusBadGateway,
					Retryable:  true,
					Cause:      gemini.ErrUpstreamFailureText,
					Message:    "canned failure reply",
				}
			}
			_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "RECOVERED"})
			return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	// Cold /rotate runs ensureInit (1 Rotate call), not 2 back-to-back calls.
	rec1 := postJSON(t, w, "/rotate", map[string]any{"account": fixtureAccount()})
	if rec1.Code != http.StatusOK || rotateCalls != 1 {
		t.Fatalf("cold /rotate expected 200 and 1 Rotate call, got status=%d calls=%d body=%s", rec1.Code, rotateCalls, rec1.Body.String())
	}

	// Warm /rotate hitting Google's 429 rotationTooSoon is treated as healthy.
	rec2 := postJSON(t, w, "/rotate", map[string]any{"account": fixtureAccount()})
	if rec2.Code != http.StatusOK || rotateCalls != 2 {
		t.Fatalf("warm /rotate 429 too-soon expected 200, got status=%d calls=%d body=%s", rec2.Code, rotateCalls, rec2.Body.String())
	}

	// Pre-output ErrUpstreamFailureText regenerates cleanly on attempt 2.
	rec3 := postJSON(t, w, "/chat", map[string]any{
		"account":  fixtureAccount(),
		"model":    "gemini-4-neon",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if rec3.Code != http.StatusOK || streamCalls != 2 || !strings.Contains(rec3.Body.String(), "RECOVERED") {
		t.Fatalf("expected pre-output regeneration recovery, got status=%d calls=%d body=%s", rec3.Code, streamCalls, rec3.Body.String())
	}
}

func TestMultiTurnContinueSessionBranchAndScopeIsolation(t *testing.T) {
	turn := 0
	fake := &fakeWebClient{
		email: "alice@example.test",
		tier:  "ultra",
		streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
			turn++
			snap := req.Conversation.Snapshot()
			switch turn {
			case 1:
				if snap.CID != "" || req.Branch {
					t.Errorf("turn 1 must start fresh, got cid=%q branch=%v", snap.CID, req.Branch)
				}
				next := gemini.ConversationSnapshot{CID: "c_1", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1}
				req.Conversation.Update(next)
				_ = emit(gemini.Event{Kind: gemini.EventSession, Session: next})
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "Hello Alice"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			case 2:
				if snap.CID != "c_1" || snap.RCID != "rc_1" || snap.Token != "tok_1" || req.Branch {
					t.Errorf("turn 2 expected linear continuation on c_1/rc_1, got snap=%+v branch=%v", snap, req.Branch)
				}
				if req.Prompt != "What is my name?" {
					t.Errorf("turn 2 expected incremental prompt only, got %q", req.Prompt)
				}
				next := gemini.ConversationSnapshot{CID: "c_1", RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 2}
				req.Conversation.Update(next)
				_ = emit(gemini.Event{Kind: gemini.EventSession, Session: next})
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "Alice"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			case 3:
				// Branching from turn 1 (rc_1 while latest is rc_2) must set Branch=true.
				if snap.CID != "c_1" || snap.RCID != "rc_1" || !req.Branch {
					t.Errorf("turn 3 expected Branch=true from rc_1, got snap=%+v branch=%v", snap, req.Branch)
				}
				if req.Prompt != "Tell me a joke." {
					t.Errorf("turn 3 expected incremental branch prompt only, got %q", req.Prompt)
				}
				next := gemini.ConversationSnapshot{CID: "c_1", RID: "r_3", RCID: "rc_3", Token: "tok_3", Turns: 2}
				req.Conversation.Update(next)
				_ = emit(gemini.Event{Kind: gemini.EventSession, Session: next})
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "Joke"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			default:
				// Different session_scope must NOT inherit user-a's conversation.
				if snap.CID != "" {
					t.Errorf("different user scope leaked conversation %+v", snap)
				}
				if !strings.Contains(req.Prompt, "My name is Alice") {
					t.Errorf("different user scope must send full prompt, got %q", req.Prompt)
				}
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "Isolated"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			}
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	rec1 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "user-a", "include_usage": true,
		"messages": []map[string]any{
			{"role": "system", "content": "Be concise."},
			{"role": "user", "content": "My name is Alice."},
		},
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn 1 failed: %d %s", rec1.Code, rec1.Body.String())
	}

	rec2 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "user-a", "include_usage": true,
		"messages": []map[string]any{
			{"role": "system", "content": "Be concise."},
			{"role": "user", "content": "My name is Alice."},
			{"role": "assistant", "content": "Hello Alice"},
			{"role": "user", "content": "What is my name?"},
		},
	})
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), "Alice") {
		t.Fatalf("turn 2 failed: %d %s", rec2.Code, rec2.Body.String())
	}

	rec3 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "user-a",
		"messages": []map[string]any{
			{"role": "system", "content": "Be concise."},
			{"role": "user", "content": "My name is Alice."},
			{"role": "assistant", "content": "Hello Alice"},
			{"role": "user", "content": "Tell me a joke."},
		},
	})
	if rec3.Code != http.StatusOK || !strings.Contains(rec3.Body.String(), "Joke") {
		t.Fatalf("turn 3 branch failed: %d %s", rec3.Code, rec3.Body.String())
	}

	rec4 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "user-b",
		"messages": []map[string]any{
			{"role": "system", "content": "Be concise."},
			{"role": "user", "content": "My name is Alice."},
			{"role": "assistant", "content": "Hello Alice"},
			{"role": "user", "content": "What is my name?"},
		},
	})
	if rec4.Code != http.StatusOK || !strings.Contains(rec4.Body.String(), "Isolated") {
		t.Fatalf("turn 4 isolation failed: %d %s", rec4.Code, rec4.Body.String())
	}
}

func TestContinueSessionRebuildsOnLostOrModelMismatchAndDeletesTempToolsChat(t *testing.T) {
	const xmlCall = "\x3cinvoke name=\"read\">\x3cparameter name=\"path\">a.txt\x3c/parameter>\x3c/invoke>"
	const toolResult = "\x3ctool_response>tool result\x3c/tool_response>"
	calls := 0
	fake := &fakeWebClient{
		email: "alice@example.test",
		tier:  "ultra",
		streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
			calls++
			switch calls {
			case 1:
				if !req.ClientTools {
					t.Errorf("turn 1 expected ClientTools=true")
				}
				next := gemini.ConversationSnapshot{CID: "c_temp_1", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1, Saved: true}
				req.Conversation.Update(next)
				if req.OnSession != nil {
					req.OnSession(next)
				}
				_ = emit(gemini.Event{Kind: gemini.EventSession, Session: next})
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "```xml\n" + xmlCall + "\n```"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			case 2:
				// Simulate 1050 model mismatch when continuing c_temp_1 with another model.
				if req.Conversation.Snapshot().CID != "c_temp_1" {
					t.Errorf("call 2 expected continuation via bound alias key on c_temp_1, got %+v", req.Conversation.Snapshot())
				}
				return &gemini.ProtocolError{HTTPStatus: 400, Code: 1050, Message: "model mismatch (1050)"}
			case 3:
				// Transparent fallback must rebuild as fresh conversation with full prompt.
				if req.Conversation.Snapshot().CID != "" {
					t.Errorf("call 3 fallback must start fresh CID, got %+v", req.Conversation.Snapshot())
				}
				if !strings.Contains(req.Prompt, "Initial user turn") || !strings.Contains(req.Prompt, "tool result") {
					t.Errorf("call 3 fallback must include full conversation history, got %q", req.Prompt)
				}
				next := gemini.ConversationSnapshot{CID: "c_temp_2", RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 1, Saved: true}
				req.Conversation.Update(next)
				if req.OnSession != nil {
					req.OnSession(next)
				}
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "REBUILT_OK"})
				return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
			default:
				t.Fatalf("unexpected stream call %d", calls)
				return nil
			}
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })

	// Turn 1 with ClientTools=true -> creates saved temporary chat c_temp_1.
	rec1 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "u1", "client_tools": true,
		"messages": []map[string]any{{"role": "user", "content": "Initial user turn"}},
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn 1 failed: %d %s", rec1.Code, rec1.Body.String())
	}
	turnID := extractSSEID(t, rec1.Body.String())
	if turnID == "" {
		t.Fatal("missing response id in SSE")
	}

	// Bind canonical XML alias key (different from raw fenced markdown emitted on turn 1).
	bindRec := postJSON(t, w, "/bind-session", map[string]any{
		"turnId": turnID, "handle": "acct-handle-1", "sessionScope": "u1", "key": "canonical-xml-key-1",
	})
	if bindRec.Code != http.StatusOK || !strings.Contains(bindRec.Body.String(), `"bound":true`) {
		t.Fatalf("bind-session failed: %d %s", bindRec.Code, bindRec.Body.String())
	}

	// Turn 2 resumes via resume_key, hits 1050, transparently rebuilds full prompt -> REBUILT_OK.
	rec2 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-carbon",
		"continue_session": true, "session_scope": "u1", "client_tools": true,
		"resume_key": "canonical-xml-key-1",
		"messages": []map[string]any{
			{"role": "user", "content": "Initial user turn"},
			{"role": "assistant", "content": xmlCall},
			{"role": "user", "content": toolResult},
		},
	})
	if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), "REBUILT_OK") {
		t.Fatalf("turn 2 rebuild failed: %d %s", rec2.Code, rec2.Body.String())
	}

	// Closing the worker must clean up all tracked temporary saved chats.
	w.closeAll()
	if len(fake.deletedCIDs) != 2 {
		t.Fatalf("expected 2 temporary chats deleted on shutdown, got %v", fake.deletedCIDs)
	}
}

func TestClassifyUpstreamErrorSeparatesTimeoutFromFault(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"deadline", context.DeadlineExceeded, http.StatusGatewayTimeout, "upstream_timeout"},
		{"stream-idle-wording", errors.New("官网的回答长时间没有新内容"), http.StatusGatewayTimeout, "upstream_timeout"},
		{"connection-idle-wording", errors.New("官网连接长时间没有收发数据（10m0s）"), http.StatusGatewayTimeout, "upstream_timeout"},
		{"cancelled-stays-499", context.Canceled, 499, "request_cancelled"},
		{"transient-fault-stays-502", errors.New("connection reset by peer"), http.StatusBadGateway, "upstream_error"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, _, code := classifyUpstreamError(tc.err)
			if status != tc.wantStatus || code != tc.wantCode {
				t.Fatalf("got %d/%s, want %d/%s", status, code, tc.wantStatus, tc.wantCode)
			}
		})
	}
}

func TestAccountConcurrencyReachesTheUpstreamClient(t *testing.T) {
	var seen []int
	w := newWorker(func(source gemini.AccountSource, _ string, _ bool) (webClient, error) {
		seen = append(seen, source.Concurrency)
		return &fakeWebClient{email: "a@example.test"}, nil
	})
	defer w.closeAll()
	// Default cap is applied when the caller omits one.
	_, err := w.getOrCreateAccount(fixtureAccount())
	if err != nil {
		t.Fatalf("default account: %v", err)
	}
	if seen[0] != defaultAccountConcurrency {
		t.Fatalf("default concurrency %d, want %d", seen[0], defaultAccountConcurrency)
	}
	// An explicit cap from the remote config wins.
	explicit := fixtureAccount()
	explicit.Handle = "acct-handle-2"
	explicit.Concurrency = 24
	if _, err := w.getOrCreateAccount(explicit); err != nil {
		t.Fatalf("explicit account: %v", err)
	}
	if seen[1] != 24 {
		t.Fatalf("explicit concurrency %d, want 24", seen[1])
	}
}

// jsonMessage builds one chat message with a JSON string content field.
func jsonMessage(t *testing.T, role, content string) chatMessage {
	t.Helper()
	raw, err := json.Marshal(content)
	if err != nil {
		t.Fatalf("marshal content: %v", err)
	}
	return chatMessage{Role: role, Content: raw}
}
