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
	"sync/atomic"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
	"github.com/Mag1cFall/Gemini-Web2API/internal/logging"
	"github.com/Mag1cFall/Gemini-Web2API/internal/tokencount"
)

// maxPreOutputRegenerations matches upstream adapter (3 retries, 4 total attempts)
// when Google returns a transient 5xx, first-event stall, canned refusal, empty
// reply, or client-tool misreport before any assistant content text is flushed.
const (
	maxPreOutputRegenerations = 3
	sseKeepaliveInterval      = 10 * time.Second
)

var (
	errFirstEventTimeout = errors.New("Gemini Web timed out waiting for the first event")
	errEmptyReply        = errors.New("Gemini Web returned an empty completion")
)

func isPreOutputRegenerable(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, gemini.ErrUpstreamFailureText) ||
		errors.Is(err, errCannedFailure) ||
		errors.Is(err, errFirstEventTimeout) ||
		errors.Is(err, errEmptyReply) ||
		errors.Is(err, errToolMisreport) ||
		gemini.TransientError(err)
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
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, errFirstEventTimeout) {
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

func combineDirectives(base, extra string) string {
	b := strings.TrimSpace(base)
	e := strings.TrimSpace(extra)
	if b == "" {
		return e
	}
	if e == "" {
		return b
	}
	return b + "\n" + e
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
	fullPrompt, fullFiles, err := buildPromptWithOptions(input.Messages, promptOptions{
		TurnDirective: input.TurnDirective,
		ClientTools:   input.ClientTools,
		Continuing:    false,
	})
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
	var activeMessages = input.Messages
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
				incPrompt, incFiles, incErr := buildPromptWithOptions(tail, promptOptions{
					TurnDirective:           input.TurnDirective,
					ClientTools:             input.ClientTools,
					Continuing:              true,
					ContinuationToolCatalog: input.ContinuationToolCatalog,
				})
				if incErr == nil {
					// Non-blocking CID claim (mirrors upstream SessionIdle): if another
					// request is currently streaming on this CID, do not stall behind it—
					// start a clean independent session with full history immediately.
					if rel, acquired := w.sessions.tryAcquireCID(entry.snapshot.CID); acquired {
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
							activeMessages = tail
							continuing = true
						}
					}
				}
			}
		}
		if conversation == nil {
			conversation = gemini.NewConversationState()
		}
	}

	// Pre-check context window locally before spending upstream latency on an oversized prompt.
	if cw := account.client.ContextWindow(); cw > 0 {
		estimatedPrompt := contextTokens + tokencount.Content(prompt)
		if estimatedPrompt > cw {
			writeErrorJSON(
				rw,
				http.StatusBadRequest,
				"invalid_request_error",
				"context_length_exceeded",
				fmt.Sprintf("Prompt (~%d tokens) exceeds Gemini Web context window (%d tokens).", estimatedPrompt, cw),
			)
			return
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
	sendContent := func(delta string) error {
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
	}

	var textTracker snapshotTracker
	var thoughtTracker snapshotTracker
	var totalThoughtSent string
	var textFlushed bool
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
		activeMessages = input.Messages
		conversation = gemini.NewConversationState()
	}

	regenerated := 0
	rebuilt := false
	correctionDirective := ""
	for {
		var streamErr error
		var createdSessions []gemini.ConversationSnapshot
		var lastEventSession gemini.ConversationSnapshot
		var heldText string
		textTracker = snapshotTracker{}
		thoughtTracker = snapshotTracker{}
		sawDone = false
		upstreamUsage = nil

		attemptPrompt := prompt
		attemptFiles := files
		if correctionDirective != "" {
			correctedPrompt, correctedFiles, corrErr := buildPromptWithOptions(activeMessages, promptOptions{
				TurnDirective:           combineDirectives(input.TurnDirective, correctionDirective),
				ClientTools:             input.ClientTools,
				Continuing:              continuing,
				ContinuationToolCatalog: input.ContinuationToolCatalog,
			})
			if corrErr == nil {
				attemptPrompt = correctedPrompt
				attemptFiles = correctedFiles
			}
		}

		// Any upstream turn dispatched against an existing CID may advance the
		// server-side HEAD even if the stream later fails, cancels, or returns a
		// canned error reply. Mark it dirty upfront; only a complete turn clears it.
		if continuing && existingCID != "" {
			w.sessions.markHeadDirty(existingCID)
		}

		attemptCtx := reqCtx
		var attemptCancel context.CancelFunc
		var firstTimer *time.Timer
		var sawFirstEvent atomic.Bool
		var firstEventTimedOut atomic.Bool
		if w.firstEventTimeout > 0 {
			attemptCtx, attemptCancel = context.WithCancel(reqCtx)
			firstTimer = time.AfterFunc(w.firstEventTimeout, func() {
				if !sawFirstEvent.Load() {
					firstEventTimedOut.Store(true)
					attemptCancel()
				}
			})
		}
		markFirstEvent := func() {
			if sawFirstEvent.CompareAndSwap(false, true) && firstTimer != nil {
				firstTimer.Stop()
			}
		}

		req := gemini.GenerateRequest{
			Prompt:        attemptPrompt,
			Model:         modelID,
			ThinkingLevel: thinkingLevel,
			Files:         attemptFiles,
			Conversation:  conversation,
			Branch:        branch,
			ClientTools:   input.ClientTools,
			OnSession: func(snapshot gemini.ConversationSnapshot) {
				if snapshot.CID != "" {
					createdSessions = append(createdSessions, snapshot)
				}
			},
		}

		err = account.client.Stream(attemptCtx, req, func(event gemini.Event) error {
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
				markFirstEvent()
				delta := thoughtTracker.apply(event)
				if delta == "" {
					return nil
				}
				totalThoughtSent += delta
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
				markFirstEvent()
				delta := textTracker.apply(event)
				if delta == "" {
					return nil
				}
				if textFlushed {
					return sendContent(delta)
				}
				// Hold the opening text window until we know it is neither a canned
				// refusal / error card nor a hallucinated tool-limit / capability
				// refusal. An XML <invoke> tag releases the buffer immediately.
				heldText += delta
				if _, canned := leadingCannedFailure(heldText); canned {
					streamErr = cannedFailureError(heldText)
					return streamErr
				}
				if shouldHoldOpening(heldText, input.ClientTools) {
					return nil
				}
				textFlushed = true
				toSend := heldText
				heldText = ""
				return sendContent(toSend)
			case gemini.EventError:
				markFirstEvent()
				if event.Err != nil {
					streamErr = event.Err
					return event.Err
				}
				streamErr = errors.New("upstream stream failed")
				return streamErr
			case gemini.EventDone:
				markFirstEvent()
				sawDone = true
				return nil
			default:
				return nil
			}
		})
		if firstTimer != nil {
			firstTimer.Stop()
		}
		if attemptCancel != nil {
			attemptCancel()
		}
		if err == nil && streamErr != nil {
			err = streamErr
		}
		if firstEventTimedOut.Load() && r.Context().Err() == nil {
			err = errFirstEventTimeout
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

		// Evaluate held opening text on clean stream completion before flushing anything.
		toolCorrectionNeeded := false
		if err == nil && sawDone && !textFlushed {
			if _, canned := leadingCannedFailure(textTracker.sent); canned {
				err = cannedFailureError(textTracker.sent)
			} else if input.ClientTools && misreportsTools(textTracker.sent) {
				toolCorrectionNeeded = true
				correctionDirective = xmlToolCorrectionDirective(textTracker.sent)
				err = errToolMisreport
			} else if strings.TrimSpace(textTracker.sent) == "" {
				err = errEmptyReply
			}
		}

		// If continuing a stored web session failed before any visible content
		// because the upstream conversation vanished (409/1097) or mismatched
		// the requested model (1050), transparently rebuild with full history.
		if err != nil && continuing && !rebuilt && !textFlushed && r.Context().Err() == nil && isContinuationRebuildError(err) {
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			w.sessions.deleteKey(matchedKey)
			rebuilt = true
			resetToFreshSession()
			reqTrace.RetryLastAttempt()
			continue
		}

		// Retry silently whenever no assistant content has been emitted yet
		// (even if reasoning_content streamed early to preserve fast TTFT).
		if err != nil && !textFlushed && r.Context().Err() == nil &&
			regenerated < maxPreOutputRegenerations && (isPreOutputRegenerable(err) || toolCorrectionNeeded) {
			regenerated++
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			if continuing {
				// First retry branches explicitly from baseSnapshot; later retries or
				// missing anchors fall back to a fresh full-history session.
				if regenerated == 1 && canBranchFrom(baseSnapshot) {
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

		if err == nil && sawDone {
			if !textFlushed && heldText != "" {
				textFlushed = true
				if sendErr := sendContent(heldText); sendErr != nil {
					err = sendErr
					break
				}
				heldText = ""
			}
			if input.ContinueSession && conversation != nil {
				if lastEventSession.CID != "" {
					conversation.Update(lastEventSession)
				}
				snap := conversation.Snapshot()
				if snap.CID != "" {
					if snap.ModelMode == 0 {
						snap.ModelMode = resolvedModel.Mode
					}
					promptTokens, completionTokens, _ := tokenBreakdown(attemptPrompt, textTracker.sent, totalThoughtSent, contextTokens, upstreamUsage)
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
		usage := computeUsage(prompt, textTracker.sent, totalThoughtSent, contextTokens, upstreamUsage)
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
