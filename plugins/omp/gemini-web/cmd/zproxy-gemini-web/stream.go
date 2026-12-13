package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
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

func isContinuationRebuildError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, gemini.ErrConversationLost) {
		return true
	}
	// Error 1050 indicates a model/history mismatch when continuing an existing
	// Gemini Web session with a different model; rebuild cleanly with full history.
	var protocolErr *gemini.ProtocolError
	return errors.As(err, &protocolErr) && protocolErr.Code == 1050
}

// isTimeoutError reports a stalled or expired upstream wait. The gateway did
// not fail; it stopped waiting, so the caller must read this as 504 rather than
// as an upstream fault. Google's idle watchdogs surface as an unexported
// sentinel, so their wording is the only portable evidence.
func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	text := err.Error()
	return strings.Contains(text, "长时间没有收发数据") ||
		strings.Contains(text, "长时间没有新内容") ||
		strings.Contains(text, "context deadline exceeded")
}

func classifyUpstreamError(err error) (status int, errType, code string) {
	if errors.Is(err, context.Canceled) {
		return 499, "invalid_request_error", "request_cancelled"
	}
	if isTimeoutError(err) {
		return http.StatusGatewayTimeout, "upstream_error", "upstream_timeout"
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
	if err := validateChatRequest(input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	fullPrompt, fullFiles, err := buildPromptFromMessagesWithDirective(input.Messages, input.TurnDirective)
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

	sessionTTL := clampSessionTTL(input.SessionTTLMs)
	thinkingLevel := parseThinkingLevel(input.ReasoningEffort)

	prompt := fullPrompt
	files := fullFiles
	var conversation *gemini.ConversationState
	var baseSnapshot gemini.ConversationSnapshot
	var branch bool
	var contextTokens int
	var existingCID string
	var matchedKey string
	var continuing bool
	releaseCID := func() {}
	defer func() { releaseCID() }()

	if input.ContinueSession {
		if key, entry, tail, ok := w.sessions.findLongestPrefixMatch(
			input.SessionScope,
			account.handle,
			input.Messages,
			input.ResumeCandidates,
			input.ResumeKey,
			sessionTTL,
		); ok {
			linear := w.sessions.canLinearContinue(entry.snapshot)
			if linear || canBranchFrom(entry.snapshot) {
				incPrompt, incFiles, incErr := buildPromptFromMessagesWithDirective(tail, input.TurnDirective)
				if incErr == nil {
					rel, acqErr := w.sessions.acquireCID(r.Context(), entry.snapshot.CID)
					if acqErr != nil {
						status, errType, code := classifyUpstreamError(acqErr)
						writeErrorJSON(rw, status, errType, code, acqErr.Error())
						return
					}
					// Re-evaluate HEAD cleanliness after acquiring the CID lock in case
					// a concurrent request advanced or dirtied this conversation.
					linearNow := w.sessions.canLinearContinue(entry.snapshot)
					if !linearNow && !canBranchFrom(entry.snapshot) {
						rel()
					} else {
						releaseCID = rel
						matchedKey = key
						existingCID = entry.snapshot.CID
						baseSnapshot = entry.snapshot
						conversation = gemini.NewConversationStateFrom(entry.snapshot)
						branch = !linearNow
						contextTokens = entry.contextTokens
						prompt = incPrompt
						files = incFiles
						continuing = true
					}
				}
			}
		}
		if conversation == nil {
			conversation = gemini.NewConversationState()
		}
	}

	if account.concurrency > 0 {
		releaseSlot, err := account.client.AcquireRequest(r.Context())
		if err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
		defer releaseSlot()
	}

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
	// refusalOpen stays true while the reply could still be a canned refusal; it
	// is cleared the moment the text diverges from every known wording.
	refusalOpen := true
	var upstreamUsage *gemini.Usage
	var sawDone bool
	var resolvedModel gemini.Model
	if m, mErr := account.client.ResolveModel(modelID); mErr == nil {
		resolvedModel = m
	}
	deleteLevel := thinkingLevel
	if deleteLevel == 0 && len(resolvedModel.ThinkingLevels) > 0 {
		deleteLevel = resolvedModel.ThinkingLevels[0]
	}

	resetToFreshSession := func() {
		releaseCID()
		releaseCID = func() {}
		continuing = false
		existingCID = ""
		baseSnapshot = gemini.ConversationSnapshot{}
		branch = false
		contextTokens = 0
		prompt = fullPrompt
		files = fullFiles
		conversation = gemini.NewConversationState()
	}

	regenerated := 0
	rebuilt := false
	for {
		var streamErr error
		var createdSessions []gemini.ConversationSnapshot
		var lastEventSession gemini.ConversationSnapshot
		sawDone = false
		upstreamUsage = nil

		// Any upstream turn dispatched against an existing CID may advance the
		// server-side HEAD even if the stream later fails, cancels, or returns a
		// canned error reply. Mark it dirty upfront; only a complete turn clears it.
		if continuing && existingCID != "" {
			w.sessions.markHeadDirty(existingCID)
		}

		req := gemini.GenerateRequest{
			Prompt:        prompt,
			Model:         modelID,
			ThinkingLevel: thinkingLevel,
			Files:         files,
			Conversation:  conversation,
			Branch:        branch,
			ClientTools:   input.ClientTools,
			OnSession: func(snapshot gemini.ConversationSnapshot) {
				if snapshot.CID != "" {
					createdSessions = append(createdSessions, snapshot)
				}
			},
		}

		err = account.client.Stream(reqCtx, req, func(event gemini.Event) error {
			if event.Usage != nil {
				u := *event.Usage
				upstreamUsage = &u
			}
			if event.Kind == gemini.EventSession && event.Session.CID != "" {
				lastEventSession = event.Session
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
				// The body is forwarded unchanged. Only the verdict is tracked, so a
				// canned refusal is reported as a failure instead of a success.
				if refusalOpen && !isCannedFailurePrefix(textTracker.sent) {
					refusalOpen = false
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

		// Mirror upstream adapter/stream.go: track saved temporary chats created
		// for ClientTools when saveHistory is disabled so they are deleted once
		// no longer referenced by any live session entry.
		if len(createdSessions) == 0 && lastEventSession.CID != "" {
			createdSessions = append(createdSessions, lastEventSession)
		}
		if account.client.TemporaryChats() {
			for _, snap := range createdSessions {
				if snap.CID == "" {
					continue
				}
				if !w.sessions.isTemporary(snap.CID) {
					if snap.CID == existingCID || !input.ClientTools {
						continue
					}
				}
				mode := snap.ModelMode
				if mode == 0 {
					mode = resolvedModel.Mode
				}
				w.sessions.markTemporary(snap, account.handle, mode, resolvedModel.Variant, deleteLevel)
			}
		}

		// If continuing a stored web session failed before any visible output
		// because the upstream conversation vanished (409/1097) or mismatched
		// the requested model (1050), transparently rebuild with full history.
		if err != nil && continuing && !rebuilt && !sse.isStarted() && r.Context().Err() == nil && isContinuationRebuildError(err) {
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			w.sessions.deleteKey(matchedKey)
			rebuilt = true
			resetToFreshSession()
			reqTrace.RetryLastAttempt()
			continue
		}

		if err != nil && !sse.isStarted() && r.Context().Err() == nil &&
			regenerated < maxPreOutputRegenerations && isPreOutputRegenerable(err) {
			regenerated++
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			if continuing {
				// The failed attempt dirtied existingCID's head; retry explicitly
				// anchored to baseSnapshot, or rebuild fresh if no anchor exists.
				if canBranchFrom(baseSnapshot) {
					conversation = gemini.NewConversationStateFrom(baseSnapshot)
					branch = true
				} else {
					resetToFreshSession()
				}
			} else if input.ContinueSession {
				conversation = gemini.NewConversationState()
			}
			reqTrace.RetryLastAttempt()
			continue
		}

		if err == nil && sawDone && input.ContinueSession && conversation != nil {
			if lastEventSession.CID != "" {
				conversation.Update(lastEventSession)
			}
			snap := conversation.Snapshot()
			if snap.CID != "" {
				if snap.ModelMode == 0 {
					snap.ModelMode = resolvedModel.Mode
				}
				promptTokens, completionTokens, _ := tokenBreakdown(prompt, textTracker.sent, thoughtTracker.sent, contextTokens, upstreamUsage)
				nextContext := promptTokens + completionTokens + 1
				histKey := historyFullKey(input.SessionScope, account.handle, input.Messages, textTracker.sent)
				w.sessions.put(sessionEntry{
					snapshot:      snap,
					accountHandle: account.handle,
					modelID:       modelID,
					contextTokens: nextContext,
				}, sessionTTL, responseID, histKey)
			}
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
	reqTrace.SetResult(modelID, conversation.Snapshot().CID, string(gemini.FinishStop))
	if !sawDone {
		finalStatus = http.StatusBadGateway
		if !sse.isStarted() {
			writeErrorJSON(rw, http.StatusBadGateway, "upstream_error", "truncated_stream", "Gemini Web stream ended without a terminal event.")
		}
		return
	}
	if matched, canned := leadingCannedFailure(textTracker.sent); canned && thoughtTracker.sent == "" {
		_ = matched
		finalStatus = http.StatusBadGateway
		reason := cannedFailureError(textTracker.sent)
		reqTrace.Fail(http.StatusBadGateway, reason.Error())
		if !sse.isStarted() {
			writeErrorJSON(rw, http.StatusBadGateway, "upstream_error", "upstream_failure_reply", reason.Error())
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
		usage := computeUsage(prompt, textTracker.sent, thoughtTracker.sent, contextTokens, upstreamUsage)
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

func tokenBreakdown(prompt, text, thought string, contextTokens int, upstream *gemini.Usage) (int, int, int) {
	if upstream != nil && (upstream.PromptTokens > 0 || upstream.CompletionTokens > 0 || upstream.ThoughtTokens > 0) {
		return upstream.PromptTokens, upstream.CompletionTokens, upstream.ThoughtTokens
	}
	return contextTokens + tokencount.Content(prompt), tokencount.Content(text), tokencount.Content(thought)
}

func computeUsage(prompt, text, thought string, contextTokens int, upstream *gemini.Usage) map[string]any {
	promptTokens, completionTokens, thoughtTokens := tokenBreakdown(prompt, text, thought, contextTokens, upstream)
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
