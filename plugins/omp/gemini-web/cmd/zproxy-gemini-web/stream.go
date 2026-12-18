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
	var protocolErr *gemini.ProtocolError
	return errors.As(err, &protocolErr) && protocolErr.Code == 1050
}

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
	return s.writeSessionAndDone(nil)
}

// writeSessionAndDone emits the private `zproxy_session` cursor frame (consumed
// and stripped by JS) right before `data: [DONE]` so JS updates its Prefix Trie
// with zero extra `/bind-session` IPC roundtrips.
func (s *sseWriter) writeSessionAndDone(session any) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("sse writer closed")
	}
	s.beginLocked()
	if session != nil {
		encoded, err := json.Marshal(map[string]any{"zproxy_session": session})
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(s.w, "data: %s\n\n", encoded); err != nil {
			return err
		}
	}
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
	files, err := validateChatRequest(input)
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

	thinkingLevel := parseThinkingLevel(input.ReasoningEffort)

	anchorSnap := input.Anchor.snapshot()
	continuing := input.Anchor.valid()
	branch := input.Anchor != nil && input.Anchor.Branch
	contextTokens := 0
	existingCID := ""
	if continuing {
		existingCID = anchorSnap.CID
		contextTokens = input.Anchor.ContextTokens
	}
	prefixChunks := input.PrefixChunks
	basePrompt := input.Prompt
	baseFiles := files

	releaseCID := func() {}
	defer func() { releaseCID() }()
	conversation := gemini.NewConversationState()
	if continuing {
		rel, acquired := w.sessions.tryAcquireCID(existingCID)
		if !acquired {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "cid_busy", "Conversation anchor is busy on another stream.")
			return
		}
		releaseCID = rel
		conversation = gemini.NewConversationStateFrom(anchorSnap)
	}

	// Pre-check context window locally before spending upstream latency on an oversized prompt.
	if cw := account.client.ContextWindow(); cw > 0 {
		prefixEst := 0
		for _, ch := range prefixChunks {
			prefixEst += tokencount.Content(webPrefixChunkHeader + ch)
		}
		estimatedPrompt := contextTokens + prefixEst + tokencount.Content(basePrompt) + estimateWebFileTokens(baseFiles)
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
	reqTrace.Begin("chat", modelID, true, len(prefixChunks)+1, 0)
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

	regenerated := 0
	correctionDirective := ""
	var lastAttemptPrompt string
	var lastAttemptFiles []gemini.FileData
	for {
		var streamErr error
		var createdSessions []gemini.ConversationSnapshot
		var lastEventSession gemini.ConversationSnapshot
		var heldText string
		textTracker = snapshotTracker{}
		thoughtTracker = snapshotTracker{}
		sawDone = false
		upstreamUsage = nil

		attemptPrefixChunks := prefixChunks
		attemptPrompt := basePrompt
		attemptFiles := baseFiles
		if correctionDirective != "" {
			if attemptPrompt != "" {
				attemptPrompt += "\n\n" + correctionDirective
			} else {
				attemptPrompt = correctionDirective
			}
		}
		lastAttemptPrompt = attemptPrompt
		lastAttemptFiles = attemptFiles

		attemptBranch := branch
		if len(attemptPrefixChunks) > 0 {
			if conversation == nil {
				conversation = gemini.NewConversationState()
			}
			_, prefCreated, ierr := ingestWebPrefixChunks(reqCtx, account.client, modelID, conversation, attemptBranch, attemptPrefixChunks)
			createdSessions = append(createdSessions, prefCreated...)
			if ierr != nil {
				if !sse.started {
					finalStatus = http.StatusBadGateway
					writeErrorJSON(rw, http.StatusBadGateway, "upstream_error", "upstream_failed", ierr.Error())
				}
				return
			}
			attemptBranch = false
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
			Branch:        attemptBranch,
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

		toolCorrectionNeeded := false
		if err == nil && sawDone && !textFlushed {
			if card := strings.TrimSpace(textTracker.sent); actionCardPattern.MatchString(card) {
				heldText = ""
				textTracker.sent = "[Action card cancelled]"
				if err := sendRole(); err != nil {
					return
				}
				if err := sse.writeJSON(map[string]any{
					"id": responseID, "choices": []map[string]any{{"index": 0, "delta": map[string]string{"action_card": "cancel"}}},
				}); err != nil {
					return
				}
			} else if _, canned := leadingCannedFailure(textTracker.sent); canned {
				err = cannedFailureError(textTracker.sent)
			} else if input.ClientTools && misreportsTools(textTracker.sent) {
				toolCorrectionNeeded = true
				correctionDirective = xmlToolCorrectionDirective(textTracker.sent)
				err = errToolMisreport
			} else if strings.TrimSpace(textTracker.sent) == "" {
				err = errEmptyReply
			}
		}

		// Stale or mismatched upstream anchor: let JS evict the stale Trie node
		// and retry with a fresh Pug-compressed full-history turn.
		if err != nil && continuing && !textFlushed && r.Context().Err() == nil && isContinuationRebuildError(err) {
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			if !sse.started {
				writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", err.Error())
			}
			return
		}

		if err != nil && !textFlushed && r.Context().Err() == nil &&
			regenerated < maxPreOutputRegenerations && (isPreOutputRegenerable(err) || toolCorrectionNeeded) {
			regenerated++
			status, _, _ := classifyUpstreamError(err)
			reqTrace.AttemptFailed(account.handle, status, err)
			if continuing {
				if regenerated == 1 && canBranchFrom(anchorSnap) {
					conversation = gemini.NewConversationStateFrom(anchorSnap)
					branch = true
				} else {
					releaseCID()
					releaseCID = func() {}
					continuing = false
					existingCID = ""
					contextTokens = 0
					branch = false
					conversation = gemini.NewConversationState()
				}
			} else if !input.Anchor.valid() {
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
		return
	}
	snap := conversation.Snapshot()
	reqTrace.SetResult(modelID, snap.CID, string(gemini.FinishStop))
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
		usagePrompt := lastAttemptPrompt
		usageFiles := lastAttemptFiles
		if usagePrompt == "" {
			usagePrompt = basePrompt
			usageFiles = baseFiles
		}
		usage := computeUsage(usagePrompt, usageFiles, textTracker.sent, totalThoughtSent, contextTokens, continuing, upstreamUsage)
		if err := sse.writeJSON(map[string]any{
			"id": responseID, "object": "chat.completion.chunk", "created": created, "model": modelID,
			"choices": []any{},
			"usage":   usage,
		}); err != nil {
			return
		}
	}
	var sessionMeta map[string]any
	if snap.CID != "" {
		promptTokens, _, textTokens, _ := tokenBreakdown(lastAttemptPrompt, lastAttemptFiles, textTracker.sent, totalThoughtSent, contextTokens, continuing, upstreamUsage)
		sessionMeta = map[string]any{
			"cid":            snap.CID,
			"rid":            snap.RID,
			"rcid":           snap.RCID,
			"token":          snap.Token,
			"model_mode":     snap.ModelMode,
			"turns":          snap.Turns,
			"saved":          snap.Saved,
			"context_tokens": promptTokens + textTokens,
		}
	}
	_ = sse.writeSessionAndDone(sessionMeta)
}

func estimateWebFileTokens(files []gemini.FileData) int {
	total := 0
	for _, f := range files {
		if len(f.Data) == 0 {
			continue
		}
		mime := strings.ToLower(strings.TrimSpace(f.MimeType))
		if strings.HasPrefix(mime, "text/") || mime == "application/json" || strings.HasSuffix(strings.ToLower(f.FileName), ".txt") {
			total += tokencount.Text(string(f.Data))
		} else {
			total += 258
		}
	}
	return total
}

func tokenBreakdown(prompt string, files []gemini.FileData, text, thought string, contextTokens int, continuing bool, upstream *gemini.Usage) (promptTokens, cachedTokens, textTokens, thoughtTokens int) {
	if upstream != nil && (upstream.PromptTokens > 0 || upstream.CompletionTokens > 0 || upstream.ThoughtTokens > 0) {
		promptTokens = upstream.PromptTokens
		textTokens = upstream.CompletionTokens
		thoughtTokens = upstream.ThoughtTokens
		if continuing && contextTokens > 0 {
			cachedTokens = min(contextTokens, promptTokens)
		}
		return promptTokens, cachedTokens, textTokens, thoughtTokens
	}
	uncached := tokencount.Content(prompt) + estimateWebFileTokens(files)
	if continuing && contextTokens > 0 {
		cachedTokens = contextTokens
		promptTokens = cachedTokens + uncached
	} else {
		promptTokens = uncached
	}
	return promptTokens, cachedTokens, tokencount.Content(text), tokencount.Content(thought)
}

func computeUsage(prompt string, files []gemini.FileData, text, thought string, contextTokens int, continuing bool, upstream *gemini.Usage) map[string]any {
	promptTokens, cachedTokens, textTokens, thoughtTokens := tokenBreakdown(prompt, files, text, thought, contextTokens, continuing, upstream)
	completionTokens := textTokens + thoughtTokens
	out := map[string]any{
		"prompt_tokens":     promptTokens,
		"completion_tokens": completionTokens,
		"total_tokens":      promptTokens + completionTokens,
		"prompt_tokens_details": map[string]any{
			"cached_tokens": cachedTokens,
		},
	}
	if thoughtTokens > 0 {
		out["completion_tokens_details"] = map[string]any{
			"reasoning_tokens": thoughtTokens,
		}
	}
	return out
}
