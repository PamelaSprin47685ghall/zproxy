package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
	"github.com/Mag1cFall/Gemini-Web2API/internal/logging"
	"github.com/Mag1cFall/Gemini-Web2API/internal/tokencount"
)

// maxPreOutputRegenerations retries once (2 total attempts, staying well inside
// zproxy's 120s headerTimeoutMs) when Google returns a transient 5xx, stream
// reset, or canned failure reply before any SSE byte has been emitted.
const (
	maxPreOutputRegenerations = 1
	sseKeepaliveInterval      = 10 * time.Second
)

func isPreOutputRegenerable(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, gemini.ErrUpstreamFailureText) || gemini.TransientError(err)
}

func classifyUpstreamError(err error) (status int, errType, code string) {
	if errors.Is(err, context.Canceled) {
		return 499, "invalid_request_error", "request_cancelled"
	}
	if gemini.IsAuthenticationError(err) || errors.Is(err, gemini.ErrSignedOut) {
		return http.StatusUnauthorized, "authentication_error", "session_expired"
	}
	if errors.Is(err, gemini.ErrModelMismatch) || errors.Is(err, gemini.ErrCaptcha) {
		return http.StatusTooManyRequests, "insufficient_quota", "rate_limit_exceeded"
	}
	if errors.Is(err, gemini.ErrAccountRestricted) {
		return http.StatusForbidden, "permission_error", "account_restricted"
	}
	if errors.Is(err, gemini.ErrInputBlocked) {
		return http.StatusBadRequest, "invalid_request_error", "invalid_prompt"
	}
	var protocolErr *gemini.ProtocolError
	if errors.As(err, &protocolErr) {
		if protocolErr.Code == 1060 {
			return http.StatusServiceUnavailable, "upstream_error", "upstream_unavailable"
		}
		if protocolErr.Code == 1037 || protocolErr.Code == 1033 || protocolErr.HTTPStatus == http.StatusTooManyRequests {
			return http.StatusTooManyRequests, "insufficient_quota", "rate_limit_exceeded"
		}
		if protocolErr.HTTPStatus == http.StatusUnauthorized {
			return http.StatusUnauthorized, "authentication_error", "session_expired"
		}
		if protocolErr.HTTPStatus == http.StatusForbidden {
			return http.StatusForbidden, "permission_error", "forbidden"
		}
		if protocolErr.HTTPStatus == http.StatusNotFound {
			return http.StatusNotFound, "invalid_request_error", "model_not_found"
		}
		if protocolErr.HTTPStatus >= 400 && protocolErr.HTTPStatus <= 599 {
			t := "upstream_error"
			if protocolErr.HTTPStatus < 500 {
				t = "invalid_request_error"
			}
			return protocolErr.HTTPStatus, t, "upstream_error"
		}
	}
	return http.StatusBadGateway, "upstream_error", "upstream_error"
}

// snapshotTracker converts cumulative or incremental Gemini Web events into
// monotonically appended UTF-8 deltas without duplicating previously sent text.
type snapshotTracker struct {
	sent string
}

func (s *snapshotTracker) apply(event gemini.Event) string {
	if event.Operation == gemini.SnapshotAppend && event.Delta != "" {
		s.sent += event.Delta
		return event.Delta
	}
	snapshot := event.Snapshot
	if snapshot == "" {
		if event.Delta == "" {
			return ""
		}
		s.sent += event.Delta
		return event.Delta
	}
	if strings.HasPrefix(snapshot, s.sent) {
		delta := snapshot[len(s.sent):]
		s.sent = snapshot
		return delta
	}
	// If upstream revised earlier text, locate the longest overlap with the tail
	// of what was already emitted and emit only genuinely new trailing runes.
	sentRunes := []rune(s.sent)
	snapRunes := []rune(snapshot)
	overlap := commonPrefixLen(sentRunes, snapRunes)
	if overlap == len(snapRunes) {
		return ""
	}
	if len(snapRunes) > len(sentRunes) {
		delta := string(snapRunes[len(sentRunes):])
		s.sent = snapshot
		return delta
	}
	return ""
}

func commonPrefixLen(a, b []rune) int {
	limit := min(len(a), len(b))
	i := 0
	for i < limit && a[i] == b[i] {
		i++
	}
	return i
}

// sseWriter serializes SSE frames and, once SSE headers have been committed,
// mirrors upstream adapter.openAIKeepalive by emitting ": ping\n\n" comments
// during long silent thinking stretches so idle timers never fire mid-thought.
type sseWriter struct {
	mu        sync.Mutex
	w         http.ResponseWriter
	flusher   *http.ResponseController
	interval  time.Duration
	started   bool
	closed    bool
	lastWrite time.Time
	stopCh    chan struct{}
	doneCh    chan struct{}
}

func newSSEWriter(w http.ResponseWriter, interval time.Duration) *sseWriter {
	if interval <= 0 {
		interval = sseKeepaliveInterval
	}
	return &sseWriter{
		w:        w,
		flusher:  http.NewResponseController(w),
		interval: interval,
		stopCh:   make(chan struct{}),
		doneCh:   make(chan struct{}),
	}
}

func (s *sseWriter) isStarted() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.started
}

func (s *sseWriter) beginLocked() {
	if s.started {
		return
	}
	s.started = true
	s.lastWrite = time.Now()
	s.w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	s.w.Header().Set("Cache-Control", "no-cache")
	s.w.Header().Set("X-Accel-Buffering", "no")
	s.w.WriteHeader(http.StatusOK)
	_ = s.flusher.Flush()
	go s.keepaliveLoop()
}

func (s *sseWriter) keepaliveLoop() {
	defer close(s.doneCh)
	ticker := time.NewTicker(s.interval / 2)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.mu.Lock()
			if !s.closed && s.started && time.Since(s.lastWrite) >= s.interval {
				if _, err := fmt.Fprint(s.w, ": ping\n\n"); err == nil {
					_ = s.flusher.Flush()
					s.lastWrite = time.Now()
				}
			}
			s.mu.Unlock()
		}
	}
}

func (s *sseWriter) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	wasStarted := s.started
	close(s.stopCh)
	s.mu.Unlock()
	if wasStarted {
		<-s.doneCh
	}
}

func (s *sseWriter) writeJSON(payload any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("sse writer closed")
	}
	s.beginLocked()
	if _, err := fmt.Fprintf(s.w, "data: %s\n\n", encoded); err != nil {
		return err
	}
	s.lastWrite = time.Now()
	return s.flusher.Flush()
}

func (s *sseWriter) writeDone() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("sse writer closed")
	}
	s.beginLocked()
	if _, err := fmt.Fprint(s.w, "data: [DONE]\n\n"); err != nil {
		return err
	}
	s.lastWrite = time.Now()
	return s.flusher.Flush()
}

func (w *worker) handleChat(rw http.ResponseWriter, r *http.Request) {
	var input chatRequest
	if err := readJSONBody(r.Body, maxRequestBytes, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	modelID := strings.TrimSpace(input.Model)
	if modelID == "" {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "model is required")
		return
	}
	prompt, files, err := buildPrompt(input)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	account, err := w.getOrCreateAccount(input.Account)
	if err != nil {
		writeErrorJSON(rw, http.StatusUnauthorized, "authentication_error", "invalid_credential", err.Error())
		return
	}
	if err := account.ensureInit(r.Context()); err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	releaseSlot, err := account.client.AcquireRequest(r.Context())
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	defer releaseSlot()

	reqTrace, reqCtx := logging.NewRequest(r.Context(), "POST", "/v1/chat/completions", "127.0.0.1")
	reqTrace.Begin("chat", modelID, true, len(input.Messages), 0)
	reqTrace.AccountReady(account.handle, modelID)
	finalStatus := http.StatusOK
	defer func() {
		reqTrace.Finish(finalStatus, r.Context().Err() != nil)
	}()

	responseID := randomID("chatcmpl-gw-")
	created := time.Now().Unix()
	sse := newSSEWriter(rw, sseKeepaliveInterval)
	defer sse.close()
	roleSent := false
	sendRole := func() error {
		if roleSent {
			return nil
		}
		roleSent = true
		return sse.writeJSON(map[string]any{
			"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
			"choices": []map[string]any{{
				"index":         0,
				"delta":         map[string]any{"role": "assistant", "content": ""},
				"finish_reason": nil,
			}},
		})
	}

	var textTracker snapshotTracker
	var thoughtTracker snapshotTracker
	var upstreamUsage *gemini.Usage
	var sawDone bool

	req := gemini.GenerateRequest{
		Prompt:        prompt,
		Model:         modelID,
		ThinkingLevel: parseThinkingLevel(input.ReasoningEffort),
		Files:         files,
	}

	for attempt := 0; ; attempt++ {
		if attempt > 0 {
			reqTrace.RetryLastAttempt()
		}
		var streamErr error
		sawDone = false
		upstreamUsage = nil

		err = account.client.Stream(reqCtx, req, func(event gemini.Event) error {
			if event.Usage != nil {
				u := *event.Usage
				upstreamUsage = &u
			}
			if event.Candidate != 0 && (event.Kind == gemini.EventText || event.Kind == gemini.EventThought) {
				return nil
			}
			switch event.Kind {
			case gemini.EventThought:
				delta := thoughtTracker.apply(event)
				if delta == "" {
					return nil
				}
				if err := sendRole(); err != nil {
					return err
				}
				return sse.writeJSON(map[string]any{
					"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
					"choices": []map[string]any{{
						"index":         0,
						"delta":         map[string]any{"reasoning_content": delta},
						"finish_reason": nil,
					}},
				})
			case gemini.EventText:
				delta := textTracker.apply(event)
				if delta == "" {
					return nil
				}
				if err := sendRole(); err != nil {
					return err
				}
				return sse.writeJSON(map[string]any{
					"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
					"choices": []map[string]any{{
						"index":         0,
						"delta":         map[string]any{"content": delta},
						"finish_reason": nil,
					}},
				})
			case gemini.EventError:
				if event.Err != nil {
					streamErr = event.Err
					return event.Err
				}
				streamErr = errors.New("upstream stream failed")
				return streamErr
			case gemini.EventDone:
				sawDone = true
				return nil
			default:
				return nil
			}
		})
		if err == nil && streamErr != nil {
			err = streamErr
		}
		if err != nil && !sse.isStarted() && r.Context().Err() == nil &&
			attempt < maxPreOutputRegenerations && isPreOutputRegenerable(err) {
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			continue
		}
		break
	}
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		finalStatus = status
		reqTrace.AttemptFailed(account.handle, status, err)
		reqTrace.Fail(status, err.Error())
		if !sse.isStarted() {
			writeErrorJSON(rw, status, errType, code, err.Error())
		}
		// Once SSE output has started, never fabricate a finish_reason or [DONE]:
		// aborting without termination lets zproxy's text-dialect guard fail closed.
		return
	}
	reqTrace.SetResult(modelID, "", string(gemini.FinishStop))
	if !sawDone {
		finalStatus = http.StatusBadGateway
		if !sse.isStarted() {
			writeErrorJSON(rw, http.StatusBadGateway, "upstream_error", "truncated_stream", "Gemini Web stream ended without a terminal event.")
		}
		return
	}
	if err := sendRole(); err != nil {
		return
	}
	if err := sse.writeJSON(map[string]any{
		"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{},
			"finish_reason": "stop",
		}},
	}); err != nil {
		return
	}
	if input.IncludeUsage {
		usage := computeUsage(prompt, textTracker.sent, thoughtTracker.sent, upstreamUsage)
		if err := sse.writeJSON(map[string]any{
			"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
			"choices": []any{},
			"usage":   usage,
		}); err != nil {
			return
		}
	}
	_ = sse.writeDone()
}

func computeUsage(prompt, text, thought string, upstream *gemini.Usage) map[string]any {
	var promptTokens, completionTokens, thoughtTokens int
	if upstream != nil && (upstream.PromptTokens > 0 || upstream.CompletionTokens > 0 || upstream.ThoughtTokens > 0) {
		promptTokens = upstream.PromptTokens
		completionTokens = upstream.CompletionTokens
		thoughtTokens = upstream.ThoughtTokens
	} else {
		promptTokens = tokencount.Content(prompt)
		completionTokens = tokencount.Content(text)
		thoughtTokens = tokencount.Content(thought)
	}
	out := map[string]any{
		"prompt_tokens":     promptTokens,
		"completion_tokens": completionTokens,
		"total_tokens":      promptTokens + completionTokens + thoughtTokens,
	}
	if thoughtTokens > 0 {
		out["completion_tokens_details"] = map[string]any{
			"reasoning_tokens": thoughtTokens,
		}
	}
	return out
}
