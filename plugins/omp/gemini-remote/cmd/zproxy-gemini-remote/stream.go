package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const (
	sseKeepaliveInterval = 10 * time.Second
	maxChatRetries       = 3
)

var retryBackoffBase = 200 * time.Millisecond

var (
	errFirstEventTimeout           = errors.New("upstream produced no response before timeout")
	errRetryFailureReply           = errors.New("upstream returned a canned failure reply")
	errRetryToolClaimIssue         = errors.New("upstream returned an invalid tool refusal or bare promise")
	errRetryEmptyReply             = errors.New("upstream ended without visible assistant content")
	errRetryWhitespaceDegeneration = errors.New("upstream degenerated into excessive blank lines")
	errRetryRepetitionLoop         = errors.New("upstream degenerated into duplicate XML tool invocations")
)

func isPreContentRetryable(err error) bool {
	return errors.Is(err, errRetryFailureReply) ||
		errors.Is(err, errRetryToolClaimIssue) ||
		errors.Is(err, errRetryEmptyReply) ||
		errors.Is(err, errRetryWhitespaceDegeneration) ||
		errors.Is(err, errRetryRepetitionLoop)
}

func isTransientUpstreamError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || isTermsOfServiceRequiredError(err) {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var gerr *grpcStatusError
	if errors.As(err, &gerr) {
		switch gerr.status {
		case "2", "4", "13", "14":
			return true
		default:
			return false
		}
	}
	var herr *httpStatusError
	if errors.As(err, &herr) {
		switch herr.status {
		case http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		default:
			return false
		}
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	low := strings.ToLower(err.Error())
	for _, marker := range []string{
		"connection reset",
		"broken pipe",
		"unexpected eof",
		"http2:",
		"goaway",
		"stream error:",
		"connection refused",
	} {
		if strings.Contains(low, marker) {
			return true
		}
	}
	return false
}

func waitRetryBackoff(ctx context.Context, attempt int) bool {
	if retryBackoffBase <= 0 {
		return ctx.Err() == nil
	}
	delay := min(retryBackoffBase*time.Duration(attempt+1), time.Second)
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func classifyUpstreamError(err error) (int, string, string) {
	if err == nil {
		return http.StatusInternalServerError, "server_error", "internal_error"
	}
	if errors.Is(err, context.Canceled) {
		return 499, "request_cancelled", "request_cancelled"
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, errFirstEventTimeout) || errors.Is(err, errMidStreamIdleTimeout) {
		return http.StatusGatewayTimeout, "upstream_timeout", "timeout"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return http.StatusGatewayTimeout, "upstream_timeout", "timeout"
	}
	if isTermsOfServiceRequiredError(err) {
		return http.StatusForbidden, "permission_error", "tos_required"
	}
	var gerr *grpcStatusError
	if errors.As(err, &gerr) {
		switch gerr.status {
		case "16":
			return http.StatusUnauthorized, "authentication_error", "session_expired"
		case "9":
			return http.StatusForbidden, "permission_error", "failed_precondition"
		case "8":
			return http.StatusTooManyRequests, "insufficient_quota", "rate_limit_exceeded"
		case "7":
			return http.StatusForbidden, "permission_error", "permission_denied"
		case "3":
			low := strings.ToLower(gerr.message)
			if strings.Contains(low, "context") || strings.Contains(low, "too long") || strings.Contains(low, "length") || strings.Contains(low, "token") {
				return http.StatusBadRequest, "invalid_request_error", "context_length_exceeded"
			}
			return http.StatusBadRequest, "invalid_request_error", "invalid_argument"
		case "4":
			return http.StatusGatewayTimeout, "upstream_timeout", "timeout"
		case "14":
			return http.StatusServiceUnavailable, "upstream_unavailable", "unavailable"
		case "5":
			return http.StatusNotFound, "invalid_request_error", "not_found"
		default:
			return http.StatusBadGateway, "upstream_error", "upstream_error"
		}
	}
	var herr *httpStatusError
	if errors.As(err, &herr) {
		switch herr.status {
		case http.StatusUnauthorized:
			return http.StatusUnauthorized, "authentication_error", "session_expired"
		case http.StatusForbidden:
			return http.StatusForbidden, "permission_error", "permission_denied"
		case http.StatusTooManyRequests:
			return http.StatusTooManyRequests, "insufficient_quota", "rate_limit_exceeded"
		case http.StatusBadRequest:
			return http.StatusBadRequest, "invalid_request_error", "invalid_request"
		case http.StatusServiceUnavailable:
			return http.StatusServiceUnavailable, "upstream_unavailable", "unavailable"
		case http.StatusGatewayTimeout:
			return http.StatusGatewayTimeout, "upstream_timeout", "timeout"
		default:
			return http.StatusBadGateway, "upstream_error", "upstream_error"
		}
	}
	low := strings.ToLower(err.Error())
	if strings.Contains(low, "unauthorized") || strings.Contains(low, "invalid_grant") || strings.Contains(low, "unauthenticated") {
		return http.StatusUnauthorized, "authentication_error", "session_expired"
	}
	if strings.Contains(low, "rate limit") || strings.Contains(low, "quota") || strings.Contains(low, "resource_exhausted") {
		return http.StatusTooManyRequests, "insufficient_quota", "rate_limit_exceeded"
	}
	return http.StatusBadGateway, "upstream_error", "upstream_error"
}

func isSessionStaleError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || isTermsOfServiceRequiredError(err) || isPreContentRetryable(err) {
		return false
	}
	// Only called while continuing a matched session and before any SSE byte
	// was flushed, so any upstream failure here is safest treated as a stale
	// anchor: drop the match and rebuild the full transcript once instead of
	// surfacing a hard error for a recoverable continuation mismatch.
	var gerr *grpcStatusError
	if errors.As(err, &gerr) {
		switch gerr.status {
		case "16", "8", "7":
			return false // auth/quota: handled by outer retry/failover, not stale
		default:
			return true
		}
	}
	var herr *httpStatusError
	if errors.As(err, &herr) {
		switch herr.status {
		case http.StatusUnauthorized, http.StatusForbidden, http.StatusTooManyRequests:
			return false
		default:
			return true
		}
	}
	return true
}

type sseWriter struct {
	mu      sync.Mutex
	rw      http.ResponseWriter
	flusher http.Flusher
	rc      *http.ResponseController
	id      string
	model   string
	created int64
	started bool
	lastIO  time.Time
}

func newSSEWriter(rw http.ResponseWriter, id, model string) *sseWriter {
	flusher, _ := rw.(http.Flusher)
	return &sseWriter{
		rw:      rw,
		flusher: flusher,
		rc:      http.NewResponseController(rw),
		id:      id,
		model:   model,
		created: time.Now().Unix(),
		lastIO:  time.Now(),
	}
}

func (s *sseWriter) flushLocked() {
	if s.flusher != nil {
		s.flusher.Flush()
		return
	}
	if s.rc != nil {
		_ = s.rc.Flush()
	}
}

func (s *sseWriter) isStarted() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.started
}

func (s *sseWriter) beginLocked() error {
	if s.started {
		return nil
	}
	h := s.rw.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no")
	s.rw.WriteHeader(http.StatusOK)
	s.started = true
	return s.writeChunkLocked(map[string]any{
		"id":      s.id,
		"object":  "chat.completion.chunk",
		"created": s.created,
		"model":   s.model,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{"role": "assistant", "content": ""},
			"finish_reason": nil,
		}},
	})
}

func (s *sseWriter) writeChunkLocked(payload map[string]any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(s.rw, "data: %s\n\n", raw); err != nil {
		return err
	}
	s.flushLocked()
	s.lastIO = time.Now()
	return nil
}

func (s *sseWriter) writeDelta(field, delta string) error {
	if delta == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.beginLocked(); err != nil {
		return err
	}
	return s.writeChunkLocked(map[string]any{
		"id":      s.id,
		"object":  "chat.completion.chunk",
		"created": s.created,
		"model":   s.model,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{field: delta},
			"finish_reason": nil,
		}},
	})
}

func (s *sseWriter) writeToolCalls(calls []nativeToolCall) error {
	if len(calls) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.beginLocked(); err != nil {
		return err
	}
	deltaCalls := make([]map[string]any, 0, len(calls))
	for i, c := range calls {
		args := strings.TrimSpace(c.ArgsJSON)
		if args == "" {
			args = "{}"
		}
		deltaCalls = append(deltaCalls, map[string]any{
			"index": i,
			"id":    c.ID,
			"type":  "function",
			"function": map[string]any{
				"name":      c.Name,
				"arguments": args,
			},
		})
	}
	return s.writeChunkLocked(map[string]any{
		"id":      s.id,
		"object":  "chat.completion.chunk",
		"created": s.created,
		"model":   s.model,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{"tool_calls": deltaCalls},
			"finish_reason": nil,
		}},
	})
}

func (s *sseWriter) writeFinish(includeUsage bool, finishReason string, promptTokens, cachedTokens, completionTokens, reasoningTokens int) error {
	if finishReason == "" {
		finishReason = "stop"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.beginLocked(); err != nil {
		return err
	}
	if err := s.writeChunkLocked(map[string]any{
		"id":      s.id,
		"object":  "chat.completion.chunk",
		"created": s.created,
		"model":   s.model,
		"choices": []map[string]any{{
			"index":         0,
			"delta":         map[string]any{},
			"finish_reason": finishReason,
		}},
	}); err != nil {
		return err
	}
	if includeUsage {
		if cachedTokens < 0 {
			cachedTokens = 0
		}
		if cachedTokens > promptTokens {
			cachedTokens = promptTokens
		}
		usage := map[string]any{
			"prompt_tokens":     promptTokens,
			"completion_tokens": completionTokens,
			"total_tokens":      promptTokens + completionTokens,
			"prompt_tokens_details": map[string]any{
				"cached_tokens": cachedTokens,
			},
		}
		if reasoningTokens > 0 {
			usage["completion_tokens_details"] = map[string]any{
				"reasoning_tokens": reasoningTokens,
			}
		}
		if err := s.writeChunkLocked(map[string]any{
			"id":      s.id,
			"object":  "chat.completion.chunk",
			"created": s.created,
			"model":   s.model,
			"choices": []map[string]any{},
			"usage":   usage,
		}); err != nil {
			return err
		}
	}
	return nil
}

// writeSessionAndDone emits the private `zproxy_session` anchor frame (consumed
// and stripped by JS) right before `data: [DONE]` so JS updates its Prefix Trie
// with zero extra `/bind-session` HTTP roundtrips.
func (s *sseWriter) writeSessionAndDone(session any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.beginLocked(); err != nil {
		return err
	}
	if session != nil {
		if err := s.writeChunkLocked(map[string]any{
			"id":             s.id,
			"zproxy_session": session,
		}); err != nil {
			return err
		}
	}
	if _, err := fmt.Fprint(s.rw, "data: [DONE]\n\n"); err != nil {
		return err
	}
	s.flushLocked()
	s.lastIO = time.Now()
	return nil
}

// writeSybillRefusalAndDone emits a private zproxy_sybill_refusal control
// frame (consumed and stripped by JS) followed by optional zproxy_session
// and data: [DONE] when SSE has already started (e.g. thoughts were
// streamed) so JS can invalidate the poisoned session and seamlessly rebuild.
func (s *sseWriter) writeSybillRefusalAndDone(session any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.beginLocked(); err != nil {
		return err
	}
	if err := s.writeChunkLocked(map[string]any{
		"id":                    s.id,
		"zproxy_sybill_refusal": true,
	}); err != nil {
		return err
	}
	if session != nil {
		if err := s.writeChunkLocked(map[string]any{
			"id":             s.id,
			"zproxy_session": session,
		}); err != nil {
			return err
		}
	}
	if _, err := fmt.Fprint(s.rw, "data: [DONE]\n\n"); err != nil {
		return err
	}
	s.flushLocked()
	s.lastIO = time.Now()
	return nil
}

func (s *sseWriter) writePingIfIdle(threshold time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.started || time.Since(s.lastIO) < threshold {
		return
	}
	_, _ = fmt.Fprint(s.rw, ": ping\n\n")
	s.flushLocked()
	s.lastIO = time.Now()
}

func (w *worker) handleChat(rw http.ResponseWriter, r *http.Request) {
	var req chatRequest
	if err := readJSONBody(r.Body, maxRequestBytes, &req); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	files, err := validateChatRequest(req)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	var tools []nativeToolSpec
	if req.NativeTools && isNonEmptyJSON(req.Tools) {
		tools, err = parseNativeTools(req.Tools)
		if err != nil {
			writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
			return
		}
	}
	account, err := w.getOrCreateAccount(req.Account)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	if err := account.ensureInit(r.Context()); err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}

	resolvedModel, err := account.client.ResolveModel(req.Model)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "model_not_found", err.Error())
		return
	}

	// Gateway-wide Gemini Mac concurrency cap (default 15) shared by mac-xml,
	// mac-native and every account. A parked native resume keeps the slot its
	// parked turn already holds, so it neither queues nor double-counts.
	w.gateway.configure(req.Account.Concurrency)
	slot := &requestSlot{}
	if !w.parkedResumeKeepsSlot(req, account, resolvedModel) {
		hold, err := w.gateway.acquire(r.Context())
		if err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
		slot.hold = hold
	}
	defer slot.releaseIfOwned()

	ttl := clampSessionTTL(req.SessionTTLMs)
	supportsThinking := len(resolvedModel.ThinkingLevels) > 0
	thinkingLevel, skipThinking := parseThinkingLevel(req.ReasoningEffort, supportsThinking)

	if req.NativeTools && (strings.TrimSpace(req.ParkedTurnID) != "" || (len(tools) > 0 && !nativeToolChoiceIsNone(req.ToolChoice))) {
		w.handleNativeChat(rw, r, req, account, resolvedModel, thinkingLevel, skipThinking, ttl, tools, files, slot)
		return
	}

	anchorSnap := req.Anchor.snapshot()
	continuing := req.Anchor.valid()
	releaseCID := func() {}
	if continuing {
		var locked bool
		releaseCID, locked = w.sessions.tryAcquireCID(anchorSnap.CID)
		if !locked {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "cid_busy", "Conversation anchor is busy on another stream.")
			return
		}
	}
	defer func() { releaseCID() }()

	var correctionDirective string
	buildAttemptPrompt := func() string {
		if correctionDirective == "" {
			return req.Prompt
		}
		if req.Prompt == "" {
			return correctionDirective
		}
		return req.Prompt + "\n\n" + correctionDirective
	}

	responseID := randomID("chatcmpl-")
	sse := newSSEWriter(rw, responseID, resolvedModel.ID)
	keepaliveStop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(sseKeepaliveInterval)
		defer ticker.Stop()
		for {
			select {
			case <-keepaliveStop:
				return
			case <-r.Context().Done():
				return
			case <-ticker.C:
				sse.writePingIfIdle(sseKeepaliveInterval)
			}
		}
	}()
	defer close(keepaliveStop)

	var (
		finalRes               *streamFinal
		promptTokensEst        int
		cachedTokensEst        int
		lastErr                error
		tosAcceptedRetry       bool
		contentFlushed         bool
		emittedAnyThoughts     bool
		thoughtEndsWithNewline = true
		emittedThoughtLines    = make(map[string]struct{}, 8)
	)

	emitThoughtDelta := func(attempt int, delta string) error {
		// Never interleave reasoning_content after visible assistant content has started;
		// doing so would split downstream text / XML <invoke> blocks and disrupt pacing.
		if delta == "" || contentFlushed {
			return nil
		}
		out := filterRetryThoughtDelta(attempt, emittedAnyThoughts, thoughtEndsWithNewline, emittedThoughtLines, delta)
		if out == "" {
			return nil
		}
		emittedAnyThoughts = true
		thoughtEndsWithNewline = strings.HasSuffix(out, "\n")
		return sse.writeDelta("reasoning_content", out)
	}

	// Upload inline image attachments once per request via Scotty.
	var uploaded []proto.ChatAttachment
	for _, f := range files {
		att, uerr := account.client.UploadAttachment(r.Context(), f)
		if uerr != nil {
			status, errType, code := classifyUpstreamError(uerr)
			writeErrorJSON(rw, status, errType, code, uerr.Error())
			return
		}
		uploaded = append(uploaded, att)
	}

	for attempt := range maxChatRetries {
		promptText := buildAttemptPrompt()

		var prefixTokens int
		activeSnap := conversationSnapshot{}
		if continuing {
			activeSnap = anchorSnap
		}
		if len(req.PrefixChunks) > 0 {
			chunkSnap, ptok, ierr := ingestPrefixChunks(r.Context(), account.client, resolvedModel, req.Account.SaveHistory, activeSnap, req.PrefixChunks)
			if chunkSnap.CID != "" && !req.Account.SaveHistory {
				w.sessions.markTemporary(chunkSnap.CID, account.handle, ttl)
			}
			if ierr != nil {
				lastErr = ierr
				fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: prefix chunk ingestion failed attempt=%d/%d chunks=%d err=%v\n",
					attempt+1, maxChatRetries, len(req.PrefixChunks), ierr)
				if continuing && isSessionStaleError(ierr) {
					writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", ierr.Error())
					return
				}
				break
			}
			activeSnap = chunkSnap
			prefixTokens = ptok
		}

		uncachedEst := prefixTokens + estimateTokens(promptText) + estimateFileTokens(files)
		if continuing {
			cachedTokensEst = req.Anchor.ContextTokens
			promptTokensEst = cachedTokensEst + uncachedEst
		} else {
			cachedTokensEst = 0
			promptTokensEst = uncachedEst
		}

		params := proto.ChatQueryParams{
			Text:          promptText,
			Temporary:     !req.Account.SaveHistory,
			ModeVariantID: resolvedModel.ModeVariantID,
			ModeCategory:  resolvedModel.ModeCategory,
			ThinkingLevel: thinkingLevel,
			SkipThinking:  skipThinking,
			Attachments:   uploaded,
		}
		applyAgentTargetParams(&params, account.client.DeviceID(), "", nil)
		if activeSnap.CID != "" {
			params.ConversationID = activeSnap.CID
			params.ParentRequestID = activeSnap.RID
			params.ParentResponseID = activeSnap.RCID
		}

		attemptCtx, attemptCancel := context.WithCancel(r.Context())
		firstEventCh := make(chan struct{}, 1)
		var timedOut atomic.Bool
		firstTimer := time.AfterFunc(w.firstEventTimeout, func() {
			select {
			case <-firstEventCh:
				return
			default:
				timedOut.Store(true)
				attemptCancel()
			}
		})
		markFirstEvent := func() {
			select {
			case firstEventCh <- struct{}{}:
				firstTimer.Stop()
			default:
			}
		}

		// Opening hold buffer + streaming degeneration circuit breakers:
		//   1) Hold opening text until visible non-whitespace passes canned-failure / tool-refusal checks.
		//   2) Strip leading blank lines and cap mid-stream consecutive blank frames to prevent
		//      "receiving 1.3K events" blank-newline floods.
		//   3) Trip immediately on duplicate <invoke>...</invoke> repetition loops.
		var openingBuf strings.Builder
		flushedOpening := false
		blankFilter := newBlankRunFilter()
		loopGuard := newInvokeLoopGuard(req.ToolDialect)
		var cardTail actionCardTailFilter

		writeVisibleContent := func(text string) error {
			if text == "" {
				return nil
			}
			contentFlushed = true
			return sse.writeDelta("content", text)
		}
		writeFilteredContent := func(chunk string) error {
			filtered, ferr := blankFilter.filter(chunk)
			if ferr != nil {
				return fmt.Errorf("%w: %v", errRetryWhitespaceDegeneration, ferr)
			}
			if filtered == "" {
				return nil
			}
			return writeVisibleContent(cardTail.push(filtered))
		}

		flushOpening := func() error {
			if flushedOpening {
				return nil
			}
			flushedOpening = true
			if openingBuf.Len() > 0 {
				return writeFilteredContent(openingBuf.String())
			}
			return nil
		}

		var guardErr error
		res, serr := account.client.StreamQuery(withGenuineContinuation(attemptCtx, continuing), params, func(ev streamEvent) error {
			if ev.ThoughtsDelta != "" {
				markFirstEvent()
				if err := emitThoughtDelta(attempt, ev.ThoughtsDelta); err != nil {
					return err
				}
			}
			if ev.TextDelta != "" {
				markFirstEvent()
				if req.ClientTools && loopGuard.feed(ev.TextDelta) {
					guardErr = errRetryRepetitionLoop
					return guardErr
				}
				if flushedOpening {
					if err := writeFilteredContent(ev.TextDelta); err != nil {
						if errors.Is(err, errRetryWhitespaceDegeneration) {
							guardErr = err
						}
						return err
					}
					return nil
				}
				openingBuf.WriteString(ev.TextDelta)
				buffered := openingBuf.String()
				trimmed := strings.TrimSpace(buffered)
				if trimmed == "" {
					if len(buffered) >= maxLeadingWhitespaceBytes {
						guardErr = errRetryWhitespaceDegeneration
						return guardErr
					}
					return nil
				}
				if isSuppressedActionCard(buffered) {
					return nil
				}
				if looksLikeFailureReply(buffered) {
					guardErr = errRetryFailureReply
					return guardErr
				}
				if req.ClientTools {
					issue, wait := detectToolClaimIssue(buffered, false)
					if issue != "" {
						guardErr = fmt.Errorf("%w: %s", errRetryToolClaimIssue, issue)
						return guardErr
					}
					if wait {
						return nil
					}
				} else if len(trimmed) < openingHoldBytes {
					return nil
				}
				return flushOpening()
			}
			if ev.Terminal {
				markFirstEvent()
				if isSuppressedActionCard(openingBuf.String()) {
					return nil
				}
				if !flushedOpening {
					buffered := openingBuf.String()
					if strings.TrimSpace(buffered) == "" {
						guardErr = errRetryEmptyReply
						return guardErr
					}
					if looksLikeFailureReply(buffered) {
						guardErr = errRetryFailureReply
						return guardErr
					}
					if req.ClientTools {
						if issue, _ := detectToolClaimIssue(buffered, true); issue != "" {
							guardErr = fmt.Errorf("%w: %s", errRetryToolClaimIssue, issue)
							return guardErr
						}
					}
					return flushOpening()
				}
			}
			return nil
		})
		firstTimer.Stop()
		attemptCancel()
		if serr == nil && guardErr != nil {
			serr = guardErr
		}

		if serr == nil && res != nil && res.Terminal {
			if !flushedOpening && (isSuppressedActionCard(openingBuf.String()) || isSuppressedActionCard(res.Text)) {
				if err := sse.writeDelta("action_card", "cancel"); err != nil {
					return
				}
				flushedOpening = true
				res.Text = cancelledCard
			}
			// Ensure any short final response that never exceeded openingHoldBytes is flushed.
			if !flushedOpening && openingBuf.Len() > 0 {
				if err := flushOpening(); err != nil {
					return
				}
			}
			// Release text withheld as a possible trailing action card. A
			// trailing card after prose becomes the action_card signal so the
			// JS session driver auto-confirms it instead of leaking the URL.
			tail, trailingCard := cardTail.finish()
			if err := writeVisibleContent(tail); err != nil {
				return
			}
			if trailingCard {
				if err := sse.writeDelta("action_card", "cancel"); err != nil {
					return
				}
			}
			if !contentFlushed && strings.TrimSpace(res.Text) == "" {
				serr = errRetryEmptyReply
			} else {
				finalRes = res
				lastErr = nil
				break
			}
		}

		if timedOut.Load() {
			serr = errFirstEventTimeout
		}
		lastErr = serr
		fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: stream attempt=%d/%d failed contentFlushed=%v sseStarted=%v continuing=%v promptBytes=%d chunks=%d err=%v\n",
			attempt+1, maxChatRetries, contentFlushed, sse.isStarted(), continuing, len(promptText), len(req.PrefixChunks), lastErr)

		// Fail-closed invariant once visible assistant content has been streamed,
		// or when retries are exhausted. (Streaming reasoning_content early for
		// live visibility still permits silent pre-content recovery on the same SSE
		// stream, matching gemini-web's pre-output regeneration contract.)
		if contentFlushed || attempt+1 >= maxChatRetries || r.Context().Err() != nil {
			if sse.isStarted() {
				fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: stream aborted after sse started (model=%s continuing=%v): %v\n",
					resolvedModel.ID, continuing, lastErr)
				return
			}
			break
		}

		// Automatic Terms of Service acceptance retry once before SSE headers are committed.
		if !sse.isStarted() && req.Account.AutoAcceptTOS && !tosAcceptedRetry && isTermsOfServiceRequiredError(serr) {
			tosAcceptedRetry = true
			if _, terr := account.client.AcceptTermsOfService(r.Context(), false, 0); terr == nil {
				continue
			}
		}

		// Stale session anchor: let JS evict the stale node from Prefix Trie and retry fresh.
		if continuing && !sse.isStarted() && isSessionStaleError(serr) {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", serr.Error())
			return
		}

		// Retryable pre-content rejections (even if reasoning_content streamed early).
		if isPreContentRetryable(serr) {
			if dir := toolCorrectionDirective(serr.Error(), req.ToolDialect == "hermes"); !req.NativeTools && dir != "" {
				correctionDirective = dir
			}
			continue
		}
		if isTransientUpstreamError(serr) {
			if !waitRetryBackoff(r.Context(), attempt) {
				break
			}
			continue
		}

		if sse.isStarted() {
			fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: stream aborted after sse started (model=%s continuing=%v): %v\n",
				resolvedModel.ID, continuing, lastErr)
			return
		}
		break
	}

	if lastErr != nil || finalRes == nil {
		if sse.isStarted() {
			fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: stream aborted after sse started (model=%s continuing=%v): %v\n",
				resolvedModel.ID, continuing, lastErr)
			return
		}
		if lastErr == nil {
			lastErr = errors.New("upstream ended without a response")
		}
		status, errType, code := classifyUpstreamError(lastErr)
		writeErrorJSON(rw, status, errType, code, lastErr.Error())
		return
	}

	textTokens := estimateTokens(finalRes.Text)
	reasoningTokens := estimateTokens(finalRes.Thoughts)
	completionTokens := textTokens + reasoningTokens

	var sessionMeta map[string]any
	if finalRes.ConversationID != "" && finalRes.RequestID != "" && finalRes.ResponseID != "" {
		if !req.Account.SaveHistory {
			w.sessions.markTemporary(finalRes.ConversationID, account.handle, ttl)
		}
		sessionMeta = map[string]any{
			"cid":            finalRes.ConversationID,
			"rid":            finalRes.RequestID,
			"rcid":           finalRes.ResponseID,
			"context_tokens": promptTokensEst + textTokens,
		}
	}

	if err := sse.writeFinish(req.IncludeUsage, "stop", promptTokensEst, cachedTokensEst, completionTokens, reasoningTokens); err != nil {
		return
	}
	_ = sse.writeSessionAndDone(sessionMeta)
}
