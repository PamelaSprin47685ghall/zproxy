package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

// rootfixFakeClient extends fakeWebClient with atomic instrumentation hooks
// (Init, Rotate, ObserveCatalog) without altering main_test.go.
type rootfixFakeClient struct {
	*fakeWebClient
	initCalls    atomic.Int64
	rotateCalls  atomic.Int64
	observeCalls atomic.Int64
	initFn       func(context.Context) error
	observeFn    func()
}

func newRootfixClient() *rootfixFakeClient {
	return &rootfixFakeClient{
		fakeWebClient: &fakeWebClient{
			email:         "qa@example.test",
			tier:          "ultra",
			contextWindow: 1_000_000,
			models: []gemini.Model{
				{ID: "gemini-4-neon", DisplayName: "Gemini 4 Neon", ThinkingLevels: []gemini.ThinkingLevel{gemini.ThinkingLow, gemini.ThinkingMedium, gemini.ThinkingHigh}},
			},
		},
	}
}

func (c *rootfixFakeClient) Init(ctx context.Context) error {
	c.initCalls.Add(1)
	if c.initFn != nil {
		return c.initFn(ctx)
	}
	return c.fakeWebClient.Init(ctx)
}

func (c *rootfixFakeClient) ObserveCatalog() {
	c.observeCalls.Add(1)
	if c.observeFn != nil {
		c.observeFn()
	}
}

func (c *rootfixFakeClient) Rotate(ctx context.Context) (time.Duration, error) {
	c.rotateCalls.Add(1)
	return c.fakeWebClient.Rotate(ctx)
}

type parsedSSE struct {
	responseID   string
	content      strings.Builder
	reasoning    strings.Builder
	finishReason string
	sawDone      bool
	raw          string
}

func parseSSEBody(t *testing.T, body string) parsedSSE {
	t.Helper()
	var out parsedSSE
	out.raw = body
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "[DONE]" {
			out.sawDone = true
			continue
		}
		var chunk struct {
			ID      string `json:"id"`
			Choices []struct {
				Delta struct {
					Content          string `json:"content"`
					ReasoningContent string `json:"reasoning_content"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			t.Fatalf("invalid SSE JSON frame %q: %v", payload, err)
		}
		if out.responseID == "" && chunk.ID != "" {
			out.responseID = chunk.ID
		}
		for _, choice := range chunk.Choices {
			out.content.WriteString(choice.Delta.Content)
			out.reasoning.WriteString(choice.Delta.ReasoningContent)
			if choice.FinishReason != nil {
				out.finishReason = *choice.FinishReason
			}
		}
	}
	return out
}

func rootfixPostJSONWithContext(t *testing.T, ctx context.Context, handler http.Handler, path string, payload any) *httptest.ResponseRecorder {
	t.Helper()
	if path == "/chat" {
		payload = adaptLegacyWebChatPayload(payload)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body)).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func assertHasXMLToolSuffixBeforeAssistant(t *testing.T, prompt string, label string) {
	t.Helper()
	if strings.Contains(prompt, "<|im_start|>") || strings.Contains(prompt, "<|im_end|>") {
		t.Fatalf("[%s] ChatML markers must never be emitted in Gemini prompts; tail=%q", label, tailSlice(prompt, 400))
	}
	if strings.Contains(prompt, "<conversation-checkpoint>") || strings.Contains(prompt, "<developer>") {
		t.Fatalf("[%s] XML checkpoint/developer wrappers must not be emitted; tail=%q", label, tailSlice(prompt, 400))
	}
	tailWindow := tailSlice(prompt, 1200)
	if !strings.Contains(tailWindow, "<invoke") {
		t.Fatalf("[%s] expected OMP XML <invoke> protocol reminder in prompt tail; tail=%q", label, tailWindow)
	}
	lowerTail := strings.ToLower(tailWindow)
	hasNoLimitClaim := (strings.Contains(lowerTail, "no") && (strings.Contains(lowerTail, "limit") || strings.Contains(lowerTail, "quota"))) ||
		strings.Contains(tailWindow, "无次数") || strings.Contains(tailWindow, "没有调用次数") || strings.Contains(tailWindow, "不限次数")
	if !hasNoLimitClaim {
		t.Fatalf("[%s] expected explicit no-call-limit/quota claim in XML suffix; tail=%q", label, tailWindow)
	}
	forbiddenJSON := []string{"[TOOL_CALLS]", "```tool_call", `"tool_calls":[`}
	for _, bad := range forbiddenJSON {
		if strings.Contains(tailWindow, bad) {
			t.Fatalf("[%s] non-XML tool syntax %q leaked into prompt suffix: %q", label, bad, tailWindow)
		}
	}
}

func tailSlice(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

type attemptScript struct {
	thoughtChunks []string
	textChunks    []string
	err           error
}

func TestRootFix_OpeningHoldRefusalAndToolCorrectionMatrix(t *testing.T) {
	validInvoke := `<invoke name="bash"><parameter name="command">ls</parameter></invoke>`
	cases := []struct {
		name               string
		clientTools        bool
		attempts           []attemptScript
		wantStatus         int
		wantStreamCalls    int
		wantContent        string
		wantReasoning      string
		forbidSubstrings   []string
		wantRetryPromptSub string
	}{
		{
			name:        "R5_chunked_canned_failure_with_invoke_echo_held_and_retried",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{
					"I'm having a hard time ",
					`fulfilling your request. Can I help you with something else instead?<invoke name="read"></invoke>`,
				}},
				{textChunks: []string{validInvoke}},
			},
			wantStatus:       http.StatusOK,
			wantStreamCalls:  2,
			wantContent:      validInvoke,
			forbidSubstrings: []string{"having a hard time", "something else instead"},
		},
		{
			name:        "R5_traditional_chinese_canned_refusal_held_and_retried",
			clientTools: false,
			attempts: []attemptScript{
				{textChunks: []string{"我只是個語言模型，", "無法理解或回覆這個問題。"}},
				{textChunks: []string{"正常回答"}},
			},
			wantStatus:       http.StatusOK,
			wantStreamCalls:  2,
			wantContent:      "正常回答",
			forbidSubstrings: []string{"語言模型", "無法理解"},
		},
		{
			name:        "R5_google_error_card_url_held_and_retried",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"http://googleusercontent.com/", "card_content/42"}},
				{textChunks: []string{validInvoke}},
			},
			wantStatus:       http.StatusOK,
			wantStreamCalls:  2,
			wantContent:      validInvoke,
			forbidSubstrings: []string{"googleusercontent.com/card_content"},
		},
		{
			name:        "R6_thought_streamed_then_quota_hallucination_silently_corrected",
			clientTools: true,
			attempts: []attemptScript{
				{
					thoughtChunks: []string{"思考中..."},
					textChunks:    []string{"本轮工具调用次数已达上限，", "请回复“继续”后继续调用工具。"},
				},
				{
					textChunks: []string{validInvoke},
				},
			},
			wantStatus:         http.StatusOK,
			wantStreamCalls:    2,
			wantContent:        validInvoke,
			wantReasoning:      "思考中...",
			forbidSubstrings:   []string{"次数已达上限", "请回复"},
			wantRetryPromptSub: "<invoke",
		},
		{
			name:        "R6_english_local_tool_refusal_silently_corrected",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"I cannot access local files or execute shell commands."}},
				{textChunks: []string{validInvoke}},
			},
			wantStatus:         http.StatusOK,
			wantStreamCalls:    2,
			wantContent:        validInvoke,
			forbidSubstrings:   []string{"cannot access local files"},
			wantRetryPromptSub: "<invoke",
		},
		{
			name:        "R6_bare_tool_promise_without_invoke_silently_corrected",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"我先查看配置文件："}},
				{textChunks: []string{validInvoke}},
			},
			wantStatus:         http.StatusOK,
			wantStreamCalls:    2,
			wantContent:        validInvoke,
			forbidSubstrings:   []string{"我先查看配置文件"},
			wantRetryPromptSub: "<invoke",
		},
		{
			name:        "R7_anti_false_positive_mentions_quota_but_emits_invoke",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"日志显示配额已达上限，现在调用工具排查：" + validInvoke}},
			},
			wantStatus:      http.StatusOK,
			wantStreamCalls: 1,
			wantContent:     "日志显示配额已达上限，现在调用工具排查：" + validInvoke,
		},
		{
			name:        "R7_anti_false_positive_short_normal_answer_42",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"42"}},
			},
			wantStatus:      http.StatusOK,
			wantStreamCalls: 1,
			wantContent:     "42",
		},
		{
			name:        "R7_anti_false_positive_code_block_discussing_cannot_access_local_files",
			clientTools: true,
			attempts: []attemptScript{
				{textChunks: []string{"Here is how sandbox errors look in docs:\n```text\nI cannot access local files in browser sandbox.\n```\nAdjust permissions accordingly."}},
			},
			wantStatus:      http.StatusOK,
			wantStreamCalls: 1,
			wantContent:     "Here is how sandbox errors look in docs:\n```text\nI cannot access local files in browser sandbox.\n```\nAdjust permissions accordingly.",
		},
		{
			name:        "R8_two_empty_completions_retried_and_third_succeeds",
			clientTools: true,
			attempts: []attemptScript{
				{},
				{},
				{textChunks: []string{"recovered-on-third"}},
			},
			wantStatus:      http.StatusOK,
			wantStreamCalls: 3,
			wantContent:     "recovered-on-third",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newRootfixClient()
			idx := 0
			fake.streamFn = func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
				if idx >= len(tc.attempts) {
					return errors.New("unexpected extra stream attempt")
				}
				script := tc.attempts[idx]
				idx++
				for _, th := range script.thoughtChunks {
					if err := emit(gemini.Event{Kind: gemini.EventThought, Delta: th}); err != nil {
						return err
					}
				}
				for _, tx := range script.textChunks {
					if err := emit(gemini.Event{Kind: gemini.EventText, Delta: tx}); err != nil {
						return err
					}
				}
				if script.err != nil {
					return script.err
				}
				return emit(gemini.Event{Kind: gemini.EventDone})
			}

			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()

			rec := postJSON(t, w, "/chat", map[string]any{
				"account":      fixtureAccount(),
				"model":        "gemini-4-neon",
				"client_tools": tc.clientTools,
				"messages": []map[string]any{
					{"role": "system", "content": "<tools><tool name=\"bash\"/></tools>"},
					{"role": "user", "content": "Run check"},
				},
			})
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if len(fake.requests) != tc.wantStreamCalls {
				t.Fatalf("stream calls=%d want=%d (SSE=%s)", len(fake.requests), tc.wantStreamCalls, rec.Body.String())
			}
			parsed := parseSSEBody(t, rec.Body.String())
			if !parsed.sawDone || parsed.finishReason != "stop" {
				t.Fatalf("incomplete SSE: sawDone=%v finishReason=%q raw=%s", parsed.sawDone, parsed.finishReason, parsed.raw)
			}
			if parsed.content.String() != tc.wantContent {
				t.Fatalf("content=%q want=%q", parsed.content.String(), tc.wantContent)
			}
			if tc.wantReasoning != "" && parsed.reasoning.String() != tc.wantReasoning {
				t.Fatalf("reasoning=%q want=%q", parsed.reasoning.String(), tc.wantReasoning)
			}
			for _, bad := range tc.forbidSubstrings {
				if strings.Contains(parsed.content.String(), bad) {
					t.Fatalf("forbidden leaked text %q found in SSE content=%q", bad, parsed.content.String())
				}
			}
			if tc.wantRetryPromptSub != "" {
				if len(fake.requests) < 2 {
					t.Fatalf("expected retry request to inspect correction prompt")
				}
				retryPrompt := fake.requests[1].Prompt
				if !strings.Contains(retryPrompt, tc.wantRetryPromptSub) {
					t.Fatalf("retry prompt missing %q: %q", tc.wantRetryPromptSub, tailSlice(retryPrompt, 600))
				}
				// Correction retry prompt must explicitly differ from first attempt prompt.
				if retryPrompt == fake.requests[0].Prompt {
					t.Fatalf("retry prompt did not append correction directive")
				}
			}
		})
	}
}

// ============================================================================
// 3. handleModels(refresh: true) must NOT reset active initialized account
//    and must NOT stall concurrent /chat.
// ============================================================================

func TestRootFix_ModelsRefreshDoesNotResetOrBlockConcurrentChat(t *testing.T) {
	fake := newRootfixClient()
	inObserve := make(chan struct{})
	releaseObserve := make(chan struct{})
	var observeOnce sync.Once
	fake.observeFn = func() {
		// Only pause on refresh-triggered ObserveCatalog (after initial init+rotate).
		if fake.initCalls.Load() >= 1 && fake.observeCalls.Load() >= 3 {
			observeOnce.Do(func() {
				close(inObserve)
				<-releaseObserve
			})
		}
	}
	streamStarted := make(chan struct{}, 1)
	fake.streamFn = func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
		select {
		case streamStarted <- struct{}{}:
		default:
		}
		_ = emit(gemini.Event{Kind: gemini.EventText, Delta: "fast-chat"})
		return emit(gemini.Event{Kind: gemini.EventDone})
	}

	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	// Warm initial init once.
	recInit := postJSON(t, w, "/models", map[string]any{"account": fixtureAccount(), "refresh": false})
	if recInit.Code != http.StatusOK {
		t.Fatalf("initial /models failed: %d %s", recInit.Code, recInit.Body.String())
	}
	initAfterWarm := fake.initCalls.Load()
	rotAfterWarm := fake.rotateCalls.Load()
	if initAfterWarm != 1 {
		t.Fatalf("expected 1 Init call after warm, got %d", initAfterWarm)
	}

	// Start concurrent /models refresh:true; it must NOT re-init, re-rotate, or lock out /chat.
	refreshDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		refreshDone <- postJSON(t, w, "/models", map[string]any{"account": fixtureAccount(), "refresh": true})
	}()

	select {
	case <-inObserve:
	case <-time.After(time.Second):
		// ObserveCatalog may complete without blocking if observeCalls threshold wasn't hit;
		// still verify chat runs concurrently and Init/Rotate are never re-invoked.
	}

	chatDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		chatDone <- postJSON(t, w, "/chat", map[string]any{
			"account":  fixtureAccount(),
			"model":    "gemini-4-neon",
			"messages": []map[string]any{{"role": "user", "content": "ping"}},
		})
	}()

	select {
	case <-streamStarted:
	case <-time.After(500 * time.Millisecond):
		close(releaseObserve)
		t.Fatalf("concurrent /chat was blocked while /models(refresh:true) was in flight")
	}

	select {
	case <-releaseObserve:
	default:
		close(releaseObserve)
	}

	chatRec := <-chatDone
	refreshRec := <-refreshDone
	if chatRec.Code != http.StatusOK || !strings.Contains(chatRec.Body.String(), "fast-chat") {
		t.Fatalf("chat failed: %d %s", chatRec.Code, chatRec.Body.String())
	}
	if refreshRec.Code != http.StatusOK {
		t.Fatalf("refresh /models failed: %d %s", refreshRec.Code, refreshRec.Body.String())
	}
	if fake.initCalls.Load() != initAfterWarm {
		t.Fatalf("handleModels(refresh:true) re-ran Init(): got %d want %d", fake.initCalls.Load(), initAfterWarm)
	}
	if fake.rotateCalls.Load() != rotAfterWarm {
		t.Fatalf("handleModels(refresh:true) re-ran Rotate(): got %d want %d", fake.rotateCalls.Load(), rotAfterWarm)
	}
}

// ============================================================================
// 4. handleRotate 429 cooldown returns 200 OK; ErrCaptcha still returns 429.
// ============================================================================

func TestRootFix_HandleRotate429CooldownVsCaptcha(t *testing.T) {
	cases := []struct {
		name       string
		rotateErr  error
		wantStatus int
		wantOK     bool
	}{
		{
			name:       "protocol_429_returns_200_cooldown",
			rotateErr:  &gemini.ProtocolError{HTTPStatus: 429, Code: 429, Message: "刷新登录 Cookie 时官网返回 HTTP 429"},
			wantStatus: http.StatusOK,
			wantOK:     true,
		},
		{
			name:       "plain_error_with_HTTP_429_returns_200_cooldown",
			rotateErr:  errors.New("rotate cookies failed: HTTP 429 Too Many Requests"),
			wantStatus: http.StatusOK,
			wantOK:     true,
		},
		{
			name:       "captcha_still_returns_429_error",
			rotateErr:  fmt.Errorf("rotate blocked: %w", gemini.ErrCaptcha),
			wantStatus: http.StatusTooManyRequests,
			wantOK:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := newRootfixClient()
			// First rotate during ensureInit succeeds cleanly; second rotate (explicit /rotate) returns tc.rotateErr.
			var count atomic.Int32
			fake.rotateFn = func(context.Context) (time.Duration, error) {
				if count.Add(1) == 1 {
					return 10 * time.Minute, nil
				}
				return 0, tc.rotateErr
			}
			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()

			// Warm account first so explicit /rotate invokes rotateOnce directly.
			if rec := postJSON(t, w, "/models", map[string]any{"account": fixtureAccount()}); rec.Code != http.StatusOK {
				t.Fatalf("warm /models failed: %d %s", rec.Code, rec.Body.String())
			}

			rec := postJSON(t, w, "/rotate", map[string]any{"account": fixtureAccount()})
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if tc.wantOK {
				var body struct {
					OK         bool  `json:"ok"`
					NextWaitMs int64 `json:"nextWaitMs"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatalf("decode rotate response: %v", err)
				}
				if !body.OK || body.NextWaitMs < 60_000 {
					t.Fatalf("expected ok=true and nextWaitMs>=60000, got %+v", body)
				}
			}
		})
	}
}

func TestRootFix_ContextWindowPrecheckRejectsBeforeStream(t *testing.T) {
	fake := newRootfixClient()
	fake.contextWindow = 50
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	oversized := strings.Repeat("token ", 300)
	rec := postJSON(t, w, "/chat", map[string]any{
		"account":  fixtureAccount(),
		"model":    "gemini-4-neon",
		"messages": []map[string]any{{"role": "user", "content": oversized}},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400 body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "context_length_exceeded") {
		t.Fatalf("expected context_length_exceeded code in body=%s", rec.Body.String())
	}
	if len(fake.requests) != 0 {
		t.Fatalf("Stream must not be called on context overflow; called %d times", len(fake.requests))
	}
}

// ============================================================================
// 7. firstEventTimeout self-healing retry vs caller cancel (no retry).
// ============================================================================

func TestRootFix_FirstEventTimeoutRetryAndCallerCancel(t *testing.T) {
	t.Run("production_first_event_budget_is_five_minutes", func(t *testing.T) {
		w := newWorker(nil)
		defer w.closeAll()
		if got := w.firstEventTimeout; got != 300*time.Second {
			t.Fatalf("first-event timeout = %s; want 300s", got)
		}
	})

	t.Run("stalled_first_attempt_recovers_on_retry", func(t *testing.T) {
		fake := newRootfixClient()
		var attempt atomic.Int32
		fake.streamFn = func(ctx context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
			if attempt.Add(1) == 1 {
				<-ctx.Done()
				return ctx.Err()
			}
			_ = emit(gemini.Event{Kind: gemini.EventText, Delta: "recovered"})
			return emit(gemini.Event{Kind: gemini.EventDone})
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		w.firstEventTimeout = 60 * time.Millisecond
		defer w.closeAll()

		rec := postJSON(t, w, "/chat", map[string]any{
			"account":  fixtureAccount(),
			"model":    "gemini-4-neon",
			"messages": []map[string]any{{"role": "user", "content": "hello"}},
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d want 200 body=%s", rec.Code, rec.Body.String())
		}
		parsed := parseSSEBody(t, rec.Body.String())
		if parsed.content.String() != "recovered" || !parsed.sawDone {
			t.Fatalf("unexpected recovered SSE: content=%q done=%v", parsed.content.String(), parsed.sawDone)
		}
		if len(fake.requests) != 2 {
			t.Fatalf("expected 2 attempts (1 timeout + 1 recovery), got %d", len(fake.requests))
		}
	})

	t.Run("caller_cancel_does_not_retry", func(t *testing.T) {
		fake := newRootfixClient()
		entered := make(chan struct{})
		fake.streamFn = func(ctx context.Context, _ gemini.GenerateRequest, _ func(gemini.Event) error) error {
			select {
			case <-entered:
			default:
				close(entered)
			}
			<-ctx.Done()
			return ctx.Err()
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		w.firstEventTimeout = 500 * time.Millisecond
		defer w.closeAll()

		ctx, cancel := context.WithCancel(context.Background())
		go func() {
			<-entered
			cancel()
		}()
		rec := rootfixPostJSONWithContext(t, ctx, w, "/chat", map[string]any{
			"account":  fixtureAccount(),
			"model":    "gemini-4-neon",
			"messages": []map[string]any{{"role": "user", "content": "cancel me"}},
		})
		if rec.Code != 499 {
			t.Fatalf("status=%d want 499 on caller cancel body=%s", rec.Code, rec.Body.String())
		}
		if len(fake.requests) != 1 {
			t.Fatalf("caller cancel must NOT retry; stream called %d times", len(fake.requests))
		}
	})
}

