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
	"testing"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

type fakeWebClient struct {
	initErr       error
	models        []gemini.Model
	email         string
	tier          string
	contextWindow int
	streamFn      func(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error
	rotateFn      func(ctx context.Context) (time.Duration, error)
	save          func([]gemini.Cookie) error
	closed        bool
	lastReq       gemini.GenerateRequest
}

func (f *fakeWebClient) Init(context.Context) error                             { return f.initErr }
func (f *fakeWebClient) FetchUsage(context.Context) (gemini.UsageInfo, error)   { return gemini.UsageInfo{}, gemini.ErrUsageUnavailable }
func (f *fakeWebClient) CachedUsage() *gemini.UsageInfo                         { return nil }
func (f *fakeWebClient) ObserveCatalog()                                        {}
func (f *fakeWebClient) AcquireRequest(context.Context) (func(), error)         { return func() {}, nil }
func (f *fakeWebClient) Stream(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
	f.lastReq = req
	if f.streamFn != nil {
		return f.streamFn(ctx, req, emit)
	}
	return nil
}
func (f *fakeWebClient) Models() []gemini.Model { return f.models }
func (f *fakeWebClient) Email() string          { return f.email }
func (f *fakeWebClient) Tier() string           { return f.tier }
func (f *fakeWebClient) ContextWindow() int     { return f.contextWindow }
func (f *fakeWebClient) CloseIdleConnections()  { f.closed = true }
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
	fake := &fakeWebClient{email: "alice@example.test", contextWindow: 32768}
	fake.streamFn = func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
		if err := emit(gemini.Event{Kind: gemini.EventThought, Operation: gemini.SnapshotAppend, Delta: "thinking..."}); err != nil {
			return err
		}
		if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: `<invoke name="read"><parameter name="path">`}); err != nil {
			return err
		}
		// Snapshot replace with overlapping prefix must emit only the new suffix.
		if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotReplace, Snapshot: `<invoke name="read"><parameter name="path">中文.txt</parameter></invoke>`}); err != nil {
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
			{"role": "system", "content": "<tools>read</tools>"},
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
	if !strings.Contains(fake.lastReq.Prompt, "<tools>read</tools>") {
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
	if gotText != `<invoke name="read"><parameter name="path">中文.txt</parameter></invoke>` {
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
