package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

type fakeRobinClient struct {
	mu             sync.Mutex
	models         []advertisedModel
	email          string
	tier           string
	snap           tokenSnapshot
	streamCalls    []proto.ChatQueryParams
	streamHandler  func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error)
	uploadCalls    []fileAttachment
	deleteCalls    []string
	abortCalls     [][2]string
	abortHandler   func(ctx context.Context, cid, rid string) error
	tosAcceptCalls int
	refreshCalls   int
	initErr        error
}

func newFakeRobinClient() *fakeRobinClient {
	return &fakeRobinClient{
		email: "alice@example.com",
		tier:  "Ultra",
		snap: tokenSnapshot{
			AccessToken:  "ya29.fake-access-secret-1111",
			RefreshToken: "1//fake-refresh-secret-2222",
			ExpiryMs:     time.Now().Add(time.Hour).UnixMilli(),
			TokenVersion: 1,
		},
		models: toAdvertisedModels(&proto.UserStatusResult{
			Tier: "Ultra",
			Models: []proto.BardModeOption{
				{ID: "1d44b34bcaa1c04d", ModeCategory: 6, SupportsThinking: false, Title: "Auto"},
				{ID: "56fdd199312815e2", ModeCategory: 1, SupportsThinking: true, Title: "4 Hydrogen"},
				{ID: "797f3d0293f288ad", ModeCategory: 3, SupportsThinking: true, Title: "4 Neon", RequiresAdvanced: true},
				{ID: "95a4c0abcba24364", ModeCategory: 8, SupportsThinking: true, Title: "4 Carbon", RequiresAdvanced: true},
			},
		}),
	}
}

func (f *fakeRobinClient) Init(ctx context.Context, forceRefresh bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.initErr != nil {
		return f.initErr
	}
	return nil
}

func (f *fakeRobinClient) RefreshToken(ctx context.Context, force bool) (tokenSnapshot, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refreshCalls++
	f.snap.TokenVersion++
	f.snap.AccessToken = "ya29.refreshed-token-secret"
	f.snap.ExpiryMs = time.Now().Add(time.Hour).UnixMilli()
	return f.snap, nil
}

func (f *fakeRobinClient) TokenSnapshot() tokenSnapshot {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.snap
}

func (f *fakeRobinClient) Models() []advertisedModel {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]advertisedModel(nil), f.models...)
}

func (f *fakeRobinClient) ResolveModel(id string) (advertisedModel, error) {
	return resolveModelFromList(id, f.Models())
}

func (f *fakeRobinClient) Email() string        { return f.email }
func (f *fakeRobinClient) Tier() string         { return f.tier }
func (f *fakeRobinClient) ContextWindow() int   { return contextWindowForTier(f.tier) }
func (f *fakeRobinClient) DeviceID() string     { return "DEV-1111" }
func (f *fakeRobinClient) CloseIdleConnections() {}
func (f *fakeRobinClient) StartNativeTurn(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	return nil, errors.New("native mode not configured in this fake")
}

func (f *fakeRobinClient) AcceptTermsOfService(ctx context.Context, checkOnly bool, versionNo int32) (*acceptTermsResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tosAcceptCalls++
	return &acceptTermsResult{Accepted: !checkOnly, VersionNo: 7}, nil
}

func (f *fakeRobinClient) UploadAttachment(ctx context.Context, att fileAttachment) (proto.ChatAttachment, error) {
	f.mu.Lock()
	f.uploadCalls = append(f.uploadCalls, att)
	f.mu.Unlock()
	return proto.ChatAttachment{
		BlobID:     "/contrib_service/ttl_1d/test-blob",
		FileType:   1,
		MimeType:   att.MimeType,
		FileSource: 1,
		Name:       att.FileName,
	}, nil
}

func (f *fakeRobinClient) StreamQuery(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
	f.mu.Lock()
	f.streamCalls = append(f.streamCalls, params)
	handler := f.streamHandler
	f.mu.Unlock()
	if handler != nil {
		return handler(ctx, params, emit)
	}
	if emit != nil {
		_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", ThoughtsDelta: "thinking..."})
		_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", TextDelta: "hello world"})
		_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", TreeCompleted: true, Terminal: true})
	}
	return &streamFinal{
		ConversationID: "c_1",
		RequestID:      "r_1",
		ResponseID:     "rc_1",
		Thoughts:       "thinking...",
		Text:           "hello world",
		TreeCompleted:  true,
		Terminal:       true,
	}, nil
}

func (f *fakeRobinClient) AbortGeneration(ctx context.Context, cid, rid string) error {
	f.mu.Lock()
	f.abortCalls = append(f.abortCalls, [2]string{cid, rid})
	h := f.abortHandler
	f.mu.Unlock()
	if h != nil {
		return h(ctx, cid, rid)
	}
	return nil
}

func (f *fakeRobinClient) DeleteConversation(ctx context.Context, cid string) error {
	f.mu.Lock()
	f.deleteCalls = append(f.deleteCalls, cid)
	f.mu.Unlock()
	return nil
}

func adaptLegacyChatPayload(body any) any {
	payload, ok := body.(map[string]any)
	if !ok {
		return body
	}
	rawMsgs, hasMessages := payload["messages"]
	if !hasMessages {
		return payload
	}
	if _, hasPrompt := payload["prompt"]; hasPrompt {
		return payload
	}
	out := make(map[string]any, len(payload))
	for k, v := range payload {
		switch k {
		case "messages", "continue_session", "session_scope", "resume_key", "resume_candidates",
			"turn_directive", "inline_safe_limit", "inline_chunk_budget", "continuation_tool_catalog":
			continue
		default:
			out[k] = v
		}
	}
	var lines []string
	var images []string
	if list, ok := rawMsgs.([]map[string]any); ok {
		for _, msg := range list {
			role, _ := msg["role"].(string)
			content := ""
			switch c := msg["content"].(type) {
			case string:
				content = c
			case []map[string]any:
				var parts []string
				for _, part := range c {
					ptype, _ := part["type"].(string)
					switch ptype {
					case "text":
						if t, ok := part["text"].(string); ok {
							parts = append(parts, t)
						}
					case "image_url":
						if img, ok := part["image_url"].(map[string]any); ok {
							if u, ok := img["url"].(string); ok {
								images = append(images, u)
								parts = append(parts, "[Image]")
							}
						}
					}
				}
				content = strings.Join(parts, "\n")
			}
			if calls, ok := msg["tool_calls"].([]map[string]any); ok && len(calls) > 0 {
				var callLines []string
				for _, call := range calls {
					fn, _ := call["function"].(map[string]any)
					fnName, _ := fn["name"].(string)
					fnArgs, _ := fn["arguments"].(string)
					callLines = append(callLines, "call."+fnName+"("+fnArgs+")")
				}
				if content != "" {
					lines = append(lines, role+"\n| "+content+"\n"+strings.Join(callLines, "\n"))
				} else {
					lines = append(lines, role+"\n"+strings.Join(callLines, "\n"))
				}
				continue
			}
			lines = append(lines, role+"\n| "+content)
		}
	}
	out["prompt"] = strings.Join(lines, "\n\n")
	if len(images) > 0 {
		out["images"] = images
	}
	return out
}

func doWorkerJSON(t *testing.T, w *worker, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	if path == "/chat" {
		body = adaptLegacyChatPayload(body)
	}
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "http://unix"+path, r)
	rec := httptest.NewRecorder()
	w.ServeHTTP(rec, req)
	return rec
}

func testCred() accountCredentials {
	return accountCredentials{
		Handle:       "acct-handle-1",
		AccessToken:  "ya29.fake-access-secret-1111",
		RefreshToken: "1//fake-refresh-secret-2222",
		ClientID:     "123456789012-abc.apps.googleusercontent.com",
		ClientSecret: "GOCSPX-secret-client-value-0123456789",
		DeviceID:     "DEV-1111",
		Locale:       "en-US",
		TimeZone:     "UTC",
	}
}

func TestHealthAndUnknownRoutes(t *testing.T) {
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return newFakeRobinClient(), nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "GET", "/health", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("health status = %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"ready":true`) {
		t.Fatalf("unexpected health body: %s", rec.Body.String())
	}

	// Query strings must be rejected.
	qrec := httptest.NewRecorder()
	w.ServeHTTP(qrec, httptest.NewRequest("GET", "http://unix/health?foo=1", nil))
	if qrec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for query string, got %d", qrec.Code)
	}
}

func TestModelsRefreshAndTokensSync(t *testing.T) {
	fake := newFakeRobinClient()
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/models", map[string]any{"account": testCred()})
	if rec.Code != http.StatusOK {
		t.Fatalf("models status = %d body=%s", rec.Code, rec.Body.String())
	}
	var mresp struct {
		Email         string            `json:"email"`
		Tier          string            `json:"tier"`
		ContextWindow int               `json:"contextWindow"`
		Models        []advertisedModel `json:"models"`
		TokenVersion  uint64            `json:"tokenVersion"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &mresp); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if mresp.Tier != "Ultra" || mresp.ContextWindow != paidContextWindow || len(mresp.Models) != 4 {
		t.Fatalf("unexpected models response: %+v", mresp)
	}
	if mresp.Models[0].ID != "gemini-auto" || len(mresp.Models[0].ThinkingLevels) != 0 {
		t.Fatalf("unexpected auto model: %+v", mresp.Models[0])
	}
	if mresp.Models[2].ID != "gemini-4-neon" || len(mresp.Models[2].ThinkingLevels) != 3 {
		t.Fatalf("unexpected neon model: %+v", mresp.Models[2])
	}

	rrec := doWorkerJSON(t, w, "POST", "/refresh", map[string]any{"account": testCred(), "force": true})
	if rrec.Code != http.StatusOK {
		t.Fatalf("refresh status = %d body=%s", rrec.Code, rrec.Body.String())
	}
	trec := doWorkerJSON(t, w, "POST", "/tokens", map[string]any{"handle": "acct-handle-1"})
	if trec.Code != http.StatusOK || !strings.Contains(trec.Body.String(), `"tokenVersion":2`) {
		t.Fatalf("tokens status=%d body=%s", trec.Code, trec.Body.String())
	}
}

func TestRejectNativeToolsAndUnknownFields(t *testing.T) {
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return newFakeRobinClient(), nil })
	defer w.closeAll()

	// Native tools rejected with 400.
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":  testCred(),
		"model":    "gemini-4-neon",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
		"tools":    []map[string]any{{"type": "function"}},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for native tools, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Unknown JSON field rejected with 400.
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":     testCred(),
		"model":       "gemini-4-neon",
		"prompt":      "hi",
		"bogus_field": true,
	})
	if rec2.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown field, got %d", rec2.Code)
	}
}

func TestRejectRemoteImageURLBeforeUpstreamInit(t *testing.T) {
	fake := newFakeRobinClient()
	fake.initErr = errors.New("should not init")
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(),
		"model":   "gemini-4-neon",
		"prompt":  "describe image",
		"images":  []string{"https://example.invalid/remote.png"},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 before upstream Init, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestChatStreamingTreeBranchingAndBindSession(t *testing.T) {
	fake := newFakeRobinClient()
	var turn atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		n := turn.Add(1)
		cid := params.ConversationID
		if cid == "" {
			cid = "c_tree_1"
		}
		rid := "r_" + string(rune('0'+n))
		rcid := "rc_" + string(rune('0'+n))
		txt := "reply-" + string(rune('0'+n))
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, ThoughtsDelta: "step"})
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, TextDelta: txt})
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, TreeCompleted: true, Terminal: true})
		return &streamFinal{ConversationID: cid, RequestID: rid, ResponseID: rcid, Text: txt, Thoughts: "step", TreeCompleted: true, Terminal: true}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	// Turn 1: fresh session, JS receives private `zproxy_session` frame before [DONE].
	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":          testCred(),
		"model":            "gemini-4-neon",
		"reasoning_effort": "medium",
		"include_usage":    true,
		"prompt":           "turn1",
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn1 status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	body1 := rec1.Body.String()
	if !strings.Contains(body1, `"reasoning_content":"step"`) || !strings.Contains(body1, `"content":"reply-1"`) || !strings.Contains(body1, "data: [DONE]") || !strings.Contains(body1, `"reasoning_tokens":`) {
		t.Fatalf("unexpected SSE body1: %s", body1)
	}
	var session1 map[string]any
	for _, chunk := range parseSSEJSON(body1) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			session1 = s
		}
	}
	if session1 == nil || session1["cid"] != "c_tree_1" || session1["rid"] != "r_1" || session1["rcid"] != "rc_1" {
		t.Fatalf("expected zproxy_session anchor from turn1, got %#v body=%s", session1, body1)
	}

	anchor := map[string]any{
		"cid": session1["cid"], "rid": session1["rid"], "rcid": session1["rcid"],
		"context_tokens": session1["context_tokens"],
	}

	// Turn 2: linear continuation via explicit JS-derived session_anchor.
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-4-neon",
		"session_anchor": anchor,
		"prompt":         "turn2-branch-a",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}

	// Turn 2B: explicit fork from Turn 1's anchor (branch=true).
	forkAnchor := map[string]any{
		"cid": session1["cid"], "rid": session1["rid"], "rcid": session1["rcid"],
		"context_tokens": session1["context_tokens"], "branch": true,
	}
	rec2b := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-4-neon",
		"session_anchor": forkAnchor,
		"prompt":         "turn2-branch-b",
	})
	if rec2b.Code != http.StatusOK {
		t.Fatalf("turn2b status=%d body=%s", rec2b.Code, rec2b.Body.String())
	}

	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.streamCalls) != 3 {
		t.Fatalf("expected 3 stream calls, got %d", len(fake.streamCalls))
	}
	if fake.streamCalls[0].ThinkingLevel != proto.ThinkingLevelMedium {
		t.Fatalf("expected ThinkingLevelMedium(4), got %d", fake.streamCalls[0].ThinkingLevel)
	}
	// Both Turn 2 and Turn 2B must point to Turn 1's (c_tree_1, r_1, rc_1) and only send the incremental tail!
	for _, idx := range []int{1, 2} {
		c := fake.streamCalls[idx]
		if c.ConversationID != "c_tree_1" || c.ParentRequestID != "r_1" || c.ParentResponseID != "rc_1" {
			t.Fatalf("call[%d] wrong parent anchor: cid=%s rid=%s rcid=%s", idx, c.ConversationID, c.ParentRequestID, c.ParentResponseID)
		}
		if strings.Contains(c.Text, "turn1") {
			t.Fatalf("call[%d] should send only incremental tail, got %q", idx, c.Text)
		}
	}
}

func TestBusySessionAnchorReturns409Conflict(t *testing.T) {
	fake := newFakeRobinClient()
	block := make(chan struct{})
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		<-block
		return &streamFinal{ConversationID: "c_shared", RequestID: "r_1", ResponseID: "rc_1", Text: "ok", Terminal: true}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	anchor := map[string]any{"cid": "c_shared", "rid": "r_0", "rcid": "rc_0"}
	done := make(chan int, 1)
	go func() {
		rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
			"account": testCred(), "model": "gemini-4-neon", "session_anchor": anchor, "prompt": "slow",
		})
		done <- rec.Code
	}()
	deadline := time.After(2 * time.Second)
	for {
		fake.mu.Lock()
		n := len(fake.streamCalls)
		fake.mu.Unlock()
		if n > 0 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("first request never started")
		case <-time.After(10 * time.Millisecond):
		}
	}
	busy := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "session_anchor": anchor, "prompt": "parallel",
	})
	close(block)
	if busy.Code != http.StatusConflict || !strings.Contains(busy.Body.String(), "cid_busy") {
		t.Fatalf("expected 409 cid_busy, got %d %s", busy.Code, busy.Body.String())
	}
	if code := <-done; code != http.StatusOK {
		t.Fatalf("first request failed: %d", code)
	}
}

func TestTOSAutoAcceptRetryAndFailClosedMidStream(t *testing.T) {
	// 1) AutoAcceptTOS recovers from status=9 TOS failure before any byte is written.
	fake := newFakeRobinClient()
	var attempts atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		if attempts.Add(1) == 1 {
			return nil, newGRPCStatusError("ProcessQuery gRPC error", "9", "Before proceeding, please accept our terms of service.")
		}
		_ = emit(streamEvent{ConversationID: "c_tos", RequestID: "r_1", ResponseID: "rc_1", TextDelta: "accepted ok"})
		_ = emit(streamEvent{ConversationID: "c_tos", RequestID: "r_1", ResponseID: "rc_1", TreeCompleted: true, Terminal: true})
		return &streamFinal{ConversationID: "c_tos", RequestID: "r_1", ResponseID: "rc_1", Text: "accepted ok", TreeCompleted: true, Terminal: true}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	cred := testCred()
	cred.AutoAcceptTOS = true
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":  cred,
		"model":    "gemini-4-hydrogen",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "accepted ok") || fake.tosAcceptCalls != 1 {
		t.Fatalf("TOS auto-accept failed: code=%d tosCalls=%d body=%s", rec.Code, fake.tosAcceptCalls, rec.Body.String())
	}

	// 2) Fail-closed mid-stream: once thoughts or content flushed, an error must NOT emit finish_reason or [DONE].
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		_ = emit(streamEvent{ThoughtsDelta: "partial thought"})
		return nil, io.ErrUnexpectedEOF
	}
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":  cred,
		"model":    "gemini-4-hydrogen",
		"messages": []map[string]any{{"role": "user", "content": "midstream break"}},
	})
	body2 := rec2.Body.String()
	if strings.Contains(body2, `"finish_reason":"stop"`) || strings.Contains(body2, "[DONE]") {
		t.Fatalf("fail-closed violated: forged terminal frame on truncated stream: %s", body2)
	}
}

func TestOpeningGuardRetriesToolRefusalSilently(t *testing.T) {
	fake := newFakeRobinClient()
	var attempts atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		if attempts.Add(1) == 1 {
			if err := emit(streamEvent{TextDelta: "I cannot execute local tools or shell commands."}); err != nil {
				return nil, err
			}
			if err := emit(streamEvent{Terminal: true}); err != nil {
				return nil, err
			}
			return &streamFinal{Text: "I cannot execute local tools or shell commands.", Terminal: true}, nil
		}
		xml := `<invoke name="read"><parameter name="path">a.txt</parameter></invoke>`
		_ = emit(streamEvent{ConversationID: "c_tool", RequestID: "r_2", ResponseID: "rc_2", TextDelta: xml})
		_ = emit(streamEvent{ConversationID: "c_tool", RequestID: "r_2", ResponseID: "rc_2", TreeCompleted: true, Terminal: true})
		return &streamFinal{ConversationID: "c_tool", RequestID: "r_2", ResponseID: "rc_2", Text: xml, TreeCompleted: true, Terminal: true}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-4-neon",
		"client_tools": true,
		"messages":     []map[string]any{{"role": "user", "content": "read a.txt"}},
	})
	if rec.Code != http.StatusOK || attempts.Load() != 2 {
		t.Fatalf("expected silent retry to succeed on attempt 2, code=%d attempts=%d body=%s", rec.Code, attempts.Load(), rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "cannot execute") || !strings.Contains(rec.Body.String(), `name=\"read\"`) {
		t.Fatalf("unexpected retried SSE body: %s", rec.Body.String())
	}
}

func TestInlineImageUploadAndErrorSanitization(t *testing.T) {
	fake := newFakeRobinClient()
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 1}
	dataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(),
		"model":   "gemini-4-hydrogen",
		"messages": []map[string]any{{
			"role": "user",
			"content": []map[string]any{
				{"type": "text", "text": "describe image"},
				{"type": "image_url", "image_url": map[string]any{"url": dataURL}},
			},
		}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("image chat failed: %d %s", rec.Code, rec.Body.String())
	}
	if len(fake.uploadCalls) != 1 || fake.uploadCalls[0].MimeType != "image/png" {
		t.Fatalf("expected 1 png upload, got %+v", fake.uploadCalls)
	}

	// Verify secret sanitization strips tokens and secrets from error responses.
	raw := "OAuth failed: Bearer ya29.SECRET-ACCESS refresh_token=1//SECRET-REFRESH client_secret=GOCSPX-SECRET-VAL"
	clean := sanitizeErrorText(raw)
	for _, secret := range []string{"SECRET-ACCESS", "SECRET-REFRESH", "SECRET-VAL"} {
		if strings.Contains(clean, secret) {
			t.Fatalf("sanitizeErrorText leaked %q in %q", secret, clean)
		}
	}
}

func TestOAuthSingleflightAndTOSProtoRoundtrip(t *testing.T) {
	var refreshCount atomic.Int32
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		refreshCount.Add(1)
		time.Sleep(40 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"ya29.new-tok-123","refresh_token":"1//new-ref-456","expires_in":3600}`))
	}))
	defer oauthSrv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.tokenURL = oauthSrv.URL
	cli.httpClient = oauthSrv.Client()
	cli.expiry = time.Now().Add(-time.Minute) // expired

	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			snap, rerr := cli.RefreshToken(context.Background(), false)
			if rerr != nil {
				errs <- rerr
				return
			}
			if snap.AccessToken != "ya29.new-tok-123" || snap.RefreshToken != "1//new-ref-456" {
				errs <- errors.New("unexpected refreshed snapshot")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("singleflight error: %v", err)
	}
	if refreshCount.Load() != 1 {
		t.Fatalf("expected 1 coalesced OAuth refresh call, got %d", refreshCount.Load())
	}

	// Verify TOS encode/decode roundtrip.
	b := proto.NewBuilder()
	b.AppendInt32(1, 3)
	b.AppendInt32(2, 42)
	td := proto.NewBuilder()
	td.AppendString(1, "Gemini Terms")
	td.AppendString(5, "https://policies.google.com/terms")
	b.AppendMessage(3, td.Bytes())
	decoded, err := decodeGetTermsOfServiceVersionResponse(b.Bytes())
	if err != nil || decoded.effectiveVersionNo() != 42 || decoded.Data.Title != "Gemini Terms" {
		t.Fatalf("TOS decode mismatch: err=%v res=%+v", err, decoded)
	}
	acceptWire := encodeAcceptTermsOfServiceRequest(3, 42, "en-US", []byte{1, 2}, time.Unix(1700000000, 0))
	if len(acceptWire) == 0 {
		t.Fatalf("empty accept TOS wire bytes")
	}
}

func TestNormalizeRobinMetadataLocaleAvoidsStalledEnglishStreams(t *testing.T) {
	for input, want := range map[string]string{
		"":         "zh-CN",
		"en":       "zh-CN",
		"en-US":    "zh-CN",
		"EN-us":    "zh-CN",
		"en_US":    "zh-CN",
		"ko-KR":    "ko-KR",
		"zh-CN":    "zh-CN",
		"ja-JP":    "ja-JP",
		"  en-GB ": "zh-CN",
	} {
		if got := normalizeRobinMetadataLocale(input); got != want {
			t.Fatalf("normalizeRobinMetadataLocale(%q) = %q, want %q", input, got, want)
		}
	}

	cred := testCred()
	cred.Locale = "en-US"
	cli, err := newRealRobinClient(cred)
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	meta := cli.chatMetadata()
	fields, err := proto.ParseFields(meta)
	if err != nil {
		t.Fatalf("parse chat metadata: %v", err)
	}
	var sawInterfaceLocale, sawLanguageCode bool
	for _, f := range fields {
		if f.Num == 2 && f.WireType == proto.WireBytes {
			locFields, err := proto.ParseFields(f.Bytes)
			if err != nil {
				t.Fatalf("parse interface locale: %v", err)
			}
			for _, lf := range locFields {
				if lf.Num == 1 && string(lf.Bytes) == "zh-CN" {
					sawInterfaceLocale = true
				}
			}
		}
		if f.Num == 7 && f.WireType == proto.WireBytes && string(f.Bytes) == "zh-CN" {
			sawLanguageCode = true
		}
	}
	if !sawInterfaceLocale || !sawLanguageCode {
		t.Fatalf("chat metadata must use zh-CN for interface_locale and language_code; got interface=%v language=%v", sawInterfaceLocale, sawLanguageCode)
	}
	// Caller's locale still drives UserQuery locale and Accept-Language; only
	// the metadata locale is normalized. The client keeps the original value.
	if cli.locale != "en-US" {
		t.Fatalf("client locale = %q, want en-US", cli.locale)
	}
}

func TestRobinThoughtTrackerStreamsStatusStepsWithoutDisruptingPacing(t *testing.T) {
	var tracker robinThoughtTracker

	// Step 1 arrives once, then repeats across heartbeat frames.
	d1, tot1 := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Establishing mathematical induction"})
	if d1 != "Establishing mathematical induction\n" || tot1 != "Establishing mathematical induction\n" {
		t.Fatalf("step1 got delta=%q total=%q", d1, tot1)
	}
	if dDup, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Establishing mathematical induction"}); dDup != "" {
		t.Fatalf("duplicate status step must not emit delta, got %q", dDup)
	}
	if dBlank, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "   "}); dBlank != "" {
		t.Fatalf("blank status must not emit delta, got %q", dBlank)
	}

	// Step 2 emits cleanly on its own line.
	d2, tot2 := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Proving inductive step"})
	if d2 != "Proving inductive step\n" || tot2 != "Establishing mathematical induction\nProving inductive step\n" {
		t.Fatalf("step2 got delta=%q total=%q", d2, tot2)
	}

	// Once visible assistant text starts, trailing status echoes MUST NOT emit reasoning_content.
	if d3, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", Text: "Here is the proof.", StatusText: "Late trailing status"}); d3 != "" {
		t.Fatalf("status on visible text frame must not emit thought delta, got %q", d3)
	}
	if d4, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Another trailing status", Thoughts: "late full thought"}); d4 != "" {
		t.Fatalf("thoughts after visible text started must be suppressed, got %q", d4)
	}
}

func TestPreContentRecoveryAfterEarlyThoughtsAndDeduplicatedRetryThoughts(t *testing.T) {
	fake := newFakeRobinClient()
	var attempts atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		n := attempts.Add(1)
		if n == 1 {
			// Early live thought flushes SSE headers, then model refuses tools.
			if err := emit(streamEvent{ThoughtsDelta: "Inspecting workspace\n"}); err != nil {
				return nil, err
			}
			if err := emit(streamEvent{TextDelta: "I cannot execute local tools or shell commands."}); err != nil {
				return nil, err
			}
			return nil, errors.New("unexpected fallthrough")
		}
		// Retry attempt repeats the first thought step, adds a new step, then emits valid XML invoke.
		if err := emit(streamEvent{ThoughtsDelta: "Inspecting workspace\n"}); err != nil {
			return nil, err
		}
		if err := emit(streamEvent{ThoughtsDelta: "Invoking read tool\n"}); err != nil {
			return nil, err
		}
		xml := "\n\n\n<invoke name=\"read\"><parameter name=\"path\">pkg.json</parameter></invoke>"
		if err := emit(streamEvent{ConversationID: "c_ok", RequestID: "r_2", ResponseID: "rc_2", TextDelta: xml}); err != nil {
			return nil, err
		}
		if err := emit(streamEvent{ConversationID: "c_ok", RequestID: "r_2", ResponseID: "rc_2", TreeCompleted: true, Terminal: true}); err != nil {
			return nil, err
		}
		return &streamFinal{
			ConversationID: "c_ok",
			RequestID:      "r_2",
			ResponseID:     "rc_2",
			Thoughts:       "Inspecting workspace\nInvoking read tool\n",
			Text:           xml,
			TreeCompleted:  true,
			Terminal:       true,
		}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-4-neon",
		"client_tools": true,
		"messages":     []map[string]any{{"role": "user", "content": "read pkg.json"}},
	})
	if rec.Code != http.StatusOK || attempts.Load() != 2 {
		t.Fatalf("expected pre-content recovery after early thoughts, code=%d attempts=%d body=%s", rec.Code, attempts.Load(), rec.Body.String())
	}
	body := rec.Body.String()
	if strings.Count(body, `"role":"assistant"`) != 1 {
		t.Fatalf("expected exactly 1 role chunk across retry, body=%s", body)
	}
	if strings.Count(body, "Inspecting workspace") != 1 {
		t.Fatalf("expected repeated thought step to be deduplicated across retry, body=%s", body)
	}
	if !strings.Contains(body, "Invoking read tool") || strings.Contains(body, "cannot execute") {
		t.Fatalf("unexpected thoughts/refusal in body=%s", body)
	}
	// Leading "\n\n\n" before <invoke> must be stripped cleanly.
	if !strings.Contains(body, `"content":"\u003cinvoke`) && !strings.Contains(body, `"content":"<invoke`) {
		t.Fatalf("expected leading blank lines before <invoke> to be stripped, body=%s", body)
	}
	if !strings.Contains(body, "data: [DONE]") {
		t.Fatalf("expected clean [DONE], body=%s", body)
	}
}

func TestBlankFrameFloodSuppressionAndMidStreamDegenerationBreakers(t *testing.T) {
	// 1) Excess blank newline frames between valid tool calls are capped at 2 newlines (no 1.3K blank SSE frames).
	fake := newFakeRobinClient()
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		_ = emit(streamEvent{TextDelta: "\n\n\n\n<invoke name=\"read\"><parameter name=\"path\">a</parameter></invoke>"})
		for range 25 {
			if err := emit(streamEvent{TextDelta: "\n"}); err != nil {
				return nil, err
			}
		}
		_ = emit(streamEvent{TextDelta: "<invoke name=\"read\"><parameter name=\"path\">b</parameter></invoke>"})
		_ = emit(streamEvent{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", TreeCompleted: true, Terminal: true})
		return &streamFinal{ConversationID: "c_1", RequestID: "r_1", ResponseID: "rc_1", Text: "ok", TreeCompleted: true, Terminal: true}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-4-neon",
		"client_tools": true,
		"messages":     []map[string]any{{"role": "user", "content": "read a and b"}},
	})
	body := rec.Body.String()
	if strings.Count(body, `"content":"\n"`) > 2 {
		t.Fatalf("expected excess blank newline SSE frames to be suppressed, got %d frames in:\n%s", strings.Count(body, `"content":"\n"`), body)
	}
	if !strings.Contains(body, "data: [DONE]") {
		t.Fatalf("expected clean completion, got:\n%s", body)
	}

	// 2) Runaway duplicate <invoke> repetition loop after content flushed trips breaker and fails closed.
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		if err := emit(streamEvent{TextDelta: "Starting checks:\n"}); err != nil {
			return nil, err
		}
		dup := "<invoke name=\"read\"><parameter name=\"path\">same.txt</parameter></invoke>\n"
		for range 20 {
			if err := emit(streamEvent{TextDelta: dup}); err != nil {
				return nil, err
			}
		}
		return &streamFinal{Text: "loop", TreeCompleted: true, Terminal: true}, nil
	}
	recLoop := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-4-neon",
		"client_tools": true,
		"messages":     []map[string]any{{"role": "user", "content": "trigger loop"}},
	})
	loopBody := recLoop.Body.String()
	if strings.Contains(loopBody, "[DONE]") || strings.Contains(loopBody, `"finish_reason":"stop"`) {
		t.Fatalf("expected duplicate <invoke> loop to abort fail-closed without [DONE], got:\n%s", loopBody)
	}
	if strings.Count(loopBody, "same.txt") > maxConsecutiveDuplicateInvokes {
		t.Fatalf("expected breaker to trip at %d duplicates, got %d", maxConsecutiveDuplicateInvokes, strings.Count(loopBody, "same.txt"))
	}
}

func TestStreamQueryPostTreeCompletedWatchdogSettlesStalledEnvelope(t *testing.T) {
	// Build a real gRPC ProcessQuery frame containing StatusUpdateResponse + completed ModelResponse,
	// then hold the HTTP body open without sending EOF to simulate Robin's stalled tail envelope.
	buildStatusChunk := func(status string) []byte {
		su := proto.NewBuilder()
		su.AppendString(1, status)
		cgr := proto.NewBuilder()
		cgr.AppendMessage(6, su.Bytes())
		ext := proto.NewBuilder()
		ext.AppendMessage(1, cgr.Bytes())
		root := proto.NewBuilder()
		root.AppendMessage(1003, ext.Bytes())
		return frameGRPC(root.Bytes())
	}
	buildCompletedTextChunk := func(rcid, text string) []byte {
		mr := proto.NewBuilder()
		mr.AppendString(1, rcid)
		disp := proto.NewBuilder()
		disp.AppendString(1, text)
		mr.AppendMessage(2, disp.Bytes())
		cgr := proto.NewBuilder()
		cgr.AppendMessage(1, mr.Bytes())
		cgr.AppendInt32(9, 2) // CompletenessState=2 => TreeCompleted=true
		ext := proto.NewBuilder()
		ext.AppendMessage(1, cgr.Bytes())
		root := proto.NewBuilder()
		root.AppendMessage(1003, ext.Bytes())
		return frameGRPC(root.Bytes())
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/grpc")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = w.Write(buildStatusChunk("Step 1 reasoning"))
		if fl != nil {
			fl.Flush()
		}
		_, _ = w.Write(buildCompletedTextChunk("rc_done", "Final settled answer."))
		if fl != nil {
			fl.Flush()
		}
		// Hang without EOF until client cancels via postTreeTimeout watchdog.
		<-r.Context().Done()
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 200 * time.Millisecond
	cli.postTreeTimeout = 45 * time.Millisecond

	var gotThoughts, gotText string
	var sawTerminal bool
	res, err := cli.StreamQuery(context.Background(), proto.ChatQueryParams{Text: "hello"}, func(ev streamEvent) error {
		gotThoughts += ev.ThoughtsDelta
		gotText += ev.TextDelta
		if ev.Terminal {
			sawTerminal = true
		}
		return nil
	})
	if err != nil {
		t.Fatalf("expected postTreeTimeout to settle cleanly, got err=%v", err)
	}
	if !sawTerminal || res == nil || !res.Terminal || gotThoughts != "Step 1 reasoning\n" || gotText != "Final settled answer." {
		t.Fatalf("unexpected settled stream: sawTerminal=%v thoughts=%q text=%q res=%+v", sawTerminal, gotThoughts, gotText, res)
	}
}

type nonFlushingRecorder struct {
	header  http.Header
	code    int
	flushes atomic.Int32
	onFlush func()
}

func (n *nonFlushingRecorder) Header() http.Header {
	if n.header == nil {
		n.header = make(http.Header)
	}
	return n.header
}
func (n *nonFlushingRecorder) WriteHeader(status int) { n.code = status }
func (n *nonFlushingRecorder) Write(p []byte) (int, error) {
	return len(p), nil
}
func (n *nonFlushingRecorder) Flush() {
	n.flushes.Add(1)
	if n.onFlush != nil {
		n.onFlush()
	}
}

func TestChunkedWriterFlushesEverySSEDeltaImmediately(t *testing.T) {
	rec := &nonFlushingRecorder{}
	cw := &chunkedWriter{ResponseWriter: rec}
	// Verify chunkedWriter itself satisfies http.Flusher AND forwards ResponseController.Flush().
	if _, ok := any(cw).(http.Flusher); !ok {
		t.Fatal("chunkedWriter must implement http.Flusher")
	}
	sse := newSSEWriter(cw, "chatcmpl-flush-test", "gemini-4-neon")
	before := rec.flushes.Load()
	if err := sse.writeDelta("reasoning_content", "Step 1\n"); err != nil {
		t.Fatalf("writeDelta: %v", err)
	}
	afterFirst := rec.flushes.Load()
	if afterFirst <= before {
		t.Fatalf("expected immediate socket flush on first thought delta, flushes=%d->%d", before, afterFirst)
	}
	if err := sse.writeDelta("content", "Answer"); err != nil {
		t.Fatalf("writeDelta content: %v", err)
	}
	if rec.flushes.Load() <= afterFirst {
		t.Fatalf("expected immediate socket flush on content delta, flushes=%d", rec.flushes.Load())
	}
}

func TestUsageAccountingReportsCachedContinuationAndOverflowAttachments(t *testing.T) {
	fake := newFakeRobinClient()
	var turn atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		n := turn.Add(1)
		cid := params.ConversationID
		if cid == "" {
			cid = "c_usage_1"
		}
		rid := "r_" + string(rune('0'+n))
		rcid := "rc_" + string(rune('0'+n))
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, ThoughtsDelta: "Deriving the result step by step\n"})
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, TextDelta: "Final visible answer."})
		_ = emit(streamEvent{ConversationID: cid, RequestID: rid, ResponseID: rcid, TreeCompleted: true, Terminal: true})
		return &streamFinal{
			ConversationID: cid,
			RequestID:      rid,
			ResponseID:     rcid,
			Thoughts:       "Deriving the result step by step\n",
			Text:           "Final visible answer.",
			TreeCompleted:  true,
			Terminal:       true,
		}, nil
	}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	parseUsage := func(body string) map[string]any {
		for _, line := range strings.Split(body, "\n") {
			if !strings.HasPrefix(line, "data: {") {
				continue
			}
			var chunk map[string]any
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk) == nil {
				if u, ok := chunk["usage"].(map[string]any); ok {
					return u
				}
			}
		}
		t.Fatalf("missing usage frame in SSE body:\n%s", body)
		return nil
	}

	// Turn 1: fresh session -> cached_tokens == 0, completion_tokens includes reasoning_tokens.
	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":       testCred(),
		"model":         "gemini-4-neon",
		"include_usage": true,
		"session_scope": "u-usage",
		"messages":      []map[string]any{{"role": "user", "content": strings.Repeat("hello world ", 40)}},
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn1 status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	u1 := parseUsage(rec1.Body.String())
	p1 := int(u1["prompt_tokens"].(float64))
	c1 := int(u1["completion_tokens"].(float64))
	t1 := int(u1["total_tokens"].(float64))
	cd1 := u1["prompt_tokens_details"].(map[string]any)
	rd1 := u1["completion_tokens_details"].(map[string]any)
	if int(cd1["cached_tokens"].(float64)) != 0 {
		t.Fatalf("turn1 expected cached_tokens=0, got %v", cd1["cached_tokens"])
	}
	if int(rd1["reasoning_tokens"].(float64)) <= 0 || c1 < int(rd1["reasoning_tokens"].(float64)) {
		t.Fatalf("turn1 completion_tokens=%d must include reasoning_tokens=%v", c1, rd1["reasoning_tokens"])
	}
	if t1 != p1+c1 {
		t.Fatalf("turn1 total_tokens=%d != prompt(%d)+completion(%d)", t1, p1, c1)
	}

	// Turn 2: continuation hit via explicit session_anchor -> cached_tokens > 0 and prompt_tokens > cached_tokens.
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":       testCred(),
		"model":         "gemini-4-neon",
		"include_usage": true,
		"session_anchor": map[string]any{
			"cid": "c_usage_1", "rid": "r_1", "rcid": "rc_1", "context_tokens": p1,
		},
		"prompt": "Follow-up question",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	u2 := parseUsage(rec2.Body.String())
	p2 := int(u2["prompt_tokens"].(float64))
	cached2 := int(u2["prompt_tokens_details"].(map[string]any)["cached_tokens"].(float64))
	if cached2 <= 0 || cached2 >= p2 {
		t.Fatalf("turn2 continuation must report 0 < cached_tokens(%d) < prompt_tokens(%d)", cached2, p2)
	}

	// Overflow message.txt (>200K chars): prompt_tokens must count the attached file, not just the short stub.
	huge := strings.Repeat("abcd ", 50_000) // 250,000 bytes -> ~62,500 tokens
	recHuge := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":       testCred(),
		"model":         "gemini-4-neon",
		"include_usage": true,
		"session_scope": "u-overflow",
		"messages":      []map[string]any{{"role": "user", "content": huge}},
	})
	if recHuge.Code != http.StatusOK {
		t.Fatalf("overflow status=%d body=%s", recHuge.Code, recHuge.Body.String())
	}
	uHuge := parseUsage(recHuge.Body.String())
	if int(uHuge["prompt_tokens"].(float64)) < 50_000 {
		t.Fatalf("overflow message.txt prompt_tokens collapsed to %v; expected >= 50000", uHuge["prompt_tokens"])
	}
}

func TestRobinThoughtTrackerSuppressesEchoedPromptAndPreservesRealHeadlines(t *testing.T) {
	pugPrompt := "messages\n  system\n    | You are omp's trusted coding assistant.\n\n  user\n    | Check /etc/hosts\n\nRespond directly as a normal assistant turn."
	tracker := newRobinThoughtTracker(pugPrompt)

	// 1. Full multi-line Pug prompt echoed in Remy goal_title (StatusText) MUST be suppressed.
	if d, tot := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: pugPrompt}); d != "" || tot != "" {
		t.Fatalf("echoed multi-line prompt in StatusText must be suppressed, got delta=%q total=%q", d, tot)
	}

	// 2. Truncated or whitespace-collapsed prefix of prompt in StatusText MUST be suppressed.
	if d, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "messages system | You are omp's trusted coding assistant..."}); d != "" {
		t.Fatalf("normalized prompt prefix in StatusText must be suppressed, got delta=%q", d)
	}

	// 3. Exact prompt echoed in ModelResponse.Thoughts MUST be suppressed.
	if d, _ := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", Thoughts: pugPrompt}); d != "" {
		t.Fatalf("echoed prompt in Thoughts must be suppressed, got delta=%q", d)
	}

	// 4. Genuine single-line Gemini 4 status headlines MUST still stream cleanly.
	d1, tot1 := tracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Configuring your PolyStrataHerd workspace on the remote server"})
	if d1 != "Configuring your PolyStrataHerd workspace on the remote server\n" {
		t.Fatalf("genuine status headline dropped, got %q", d1)
	}
	if tot1 != "Configuring your PolyStrataHerd workspace on the remote server\n" {
		t.Fatalf("unexpected totalThoughts: %q", tot1)
	}

	// 5. Single-line user prompt echoed verbatim MUST also be suppressed.
	shortTracker := newRobinThoughtTracker("帮我查一下 /etc/hosts")
	if d, _ := shortTracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "帮我查一下 /etc/hosts"}); d != "" {
		t.Fatalf("verbatim single-line prompt echo must be suppressed, got %q", d)
	}
}

func TestRobinThoughtTrackerSuppressesIncrementalAndEmbeddedPromptEchoes(t *testing.T) {
	pugPrompt := "messages\n  system\n    | You are omp's trusted coding assistant.\n\n  user\n    | Inspect the build logs and summarize failures.\n\nRespond directly as a normal assistant turn."

	incremental := newRobinThoughtTracker(pugPrompt)
	for i, cur := range []string{pugPrompt[:48], pugPrompt[:120], pugPrompt} {
		if d, tot := incremental.observeChunk(proto.ChatStreamChunk{Type: "data", Thoughts: cur}); d != "" || tot != "" {
			t.Errorf("thoughts chunk %d echoing a prompt prefix must be suppressed, got delta=%q total=%q", i, d, tot)
		}
	}

	directives := []string{
		`Call execute_mcp(ServerName="omp", ToolName="...", Arguments={...}) to invoke the required tool.`,
		`Respond directly with visible content or call execute_mcp; do not emit leading blank lines or an empty reply.`,
	}
	base := "Run the local build and report the failing packages."
	for _, dir := range directives {
		retryPrompt := base + "\n\n" + dir
		statusTracker := newRobinThoughtTracker(retryPrompt)
		if d, _ := statusTracker.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: dir}); d != "" {
			t.Errorf("retry directive echoed in StatusText must be suppressed, got %q", d)
		}
		thoughtsTracker := newRobinThoughtTracker(retryPrompt)
		if d, _ := thoughtsTracker.observeChunk(proto.ChatStreamChunk{Type: "data", Thoughts: dir}); d != "" {
			t.Errorf("retry directive echoed in Thoughts must be suppressed, got %q", d)
		}
		control := newRobinThoughtTracker(retryPrompt)
		if d, _ := control.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Analyzing the build failure"}); d != "Analyzing the build failure\n" {
			t.Fatalf("genuine headline must still stream, got %q", d)
		}
	}

	cases := []struct {
		name       string
		status     string
		suppressed bool
	}{
		{"prompt suffix sentence", "Respond directly as a normal assistant turn.", true},
		{"prompt middle system sentence", "You are omp's trusted coding assistant.", true},
		{"prompt middle user sentence", "Inspect the build logs and summarize failures.", true},
		{"titled prompt prefix", "Title: messages system | You are omp's trusted coding assistant", true},
		{"genuine headline", "Checking the referenced build logs", false},
	}
	for _, tc := range cases {
		tr := newRobinThoughtTracker(pugPrompt)
		d, _ := tr.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: tc.status})
		if tc.suppressed && d != "" {
			t.Errorf("%s: echoed prompt fragment must be suppressed, got %q", tc.name, d)
		}
		if !tc.suppressed && d != tc.status+"\n" {
			t.Fatalf("%s: genuine headline must stream, got %q", tc.name, d)
		}
	}
}

func TestFilterRetryThoughtDeltaSuppressesBlankLineFlood(t *testing.T) {
	seen := make(map[string]struct{}, 8)
	first := filterRetryThoughtDelta(0, false, false, seen, "Step 1\n\n\nStep 2\n")
	if first != "Step 1\n\n\nStep 2\n" {
		t.Fatalf("attempt 0 got %q", first)
	}
	// Attempt 1 repeats the same lines with many blank lines -> must emit nothing!
	dupOnly := filterRetryThoughtDelta(1, true, true, seen, "Step 1\n\n\n\n\nStep 2\n\n\n")
	if dupOnly != "" {
		t.Fatalf("duplicate retry thought leaked blank lines: %q", dupOnly)
	}
	// Attempt 2 repeats old lines with blank runs + one genuinely new line -> only the new line!
	withNew := filterRetryThoughtDelta(2, true, true, seen, "Step 1\n\n\n\nStep 2\n\n\nStep 3\n")
	if withNew != "Step 3\n" {
		t.Fatalf("expected only new line without leading blank flood, got %q", withNew)
	}
}

func TestFilterRetryThoughtDeltaAttemptZeroSuppressesBlankFloodAfterContent(t *testing.T) {
	seen := map[string]struct{}{"Step 1": {}}
	if out := filterRetryThoughtDelta(0, true, true, seen, strings.Repeat("\n", 60)); out != "" {
		t.Errorf("attempt 0 pure blank-line delta after content must be suppressed, got %q", out)
	}
	if out := filterRetryThoughtDelta(0, true, true, seen, "Step 3\n"+strings.Repeat("\n", 60)); !strings.Contains(out, "Step 3") || strings.Contains(out, "\n\n\n") {
		t.Errorf("attempt 0 thought delta must not carry a blank-line flood, got %q", out)
	}
}

func findAdvertisedModel(t *testing.T, models []advertisedModel, id string) advertisedModel {
	t.Helper()
	for _, model := range models {
		if model.ID == id {
			return model
		}
	}
	t.Fatalf("advertised models do not contain %q: %+v", id, models)
	return advertisedModel{}
}

// TestPaidAutoOnlyCatalogExposesKnownAdvancedModels pins the live gateway
// contract where Robin returns only its category-6 Auto variant for a paid
// account. The discovered Auto variant must not be rewritten to Neon, but
// the worker's known advanced models must still be routable under their own
// variant IDs. Free accounts and catalogs that already contain a non-Auto
// model must not gain those paid models.
func TestPaidAutoOnlyCatalogExposesKnownAdvancedModels(t *testing.T) {
	autoOnly := []proto.BardModeOption{
		{ID: "cf41b0e0dd7d53e5", Title: "自动", ModeCategory: 6, SupportsThinking: false},
	}
	fullCatalog := []proto.BardModeOption{
		{ID: "cf41b0e0dd7d53e5", Title: "自动", ModeCategory: 6, SupportsThinking: false},
		{ID: "56fdd199312815e2", ModeCategory: 1, SupportsThinking: true, Title: "4 Hydrogen"},
		{ID: "797f3d0293f288ad", ModeCategory: 3, SupportsThinking: true, Title: "4 Neon", RequiresAdvanced: true},
		{ID: "95a4c0abcba24364", ModeCategory: 8, SupportsThinking: true, Title: "4 Carbon", RequiresAdvanced: true},
	}
	cases := []struct {
		name          string
		tier          string
		options       []proto.BardModeOption
		wantNeon      bool
		wantModelIDs  []string
		wantContext   int
		resolveNeon   bool
		resolveAutoID string
	}{
		{
			name:          "Pro auto only resolves Neon under its own variant",
			tier:          "Pro",
			options:       autoOnly,
			wantNeon:      true,
			wantModelIDs:  []string{"gemini-helium", "gemini-4-neon", "gemini-4-carbon"},
			wantContext:   paidContextWindow,
			resolveNeon:   true,
			resolveAutoID: "cf41b0e0dd7d53e5",
		},
		{
			name:          "Ultra auto only resolves Neon under its own variant",
			tier:          "Ultra",
			options:       autoOnly,
			wantNeon:      true,
			wantModelIDs:  []string{"gemini-helium", "gemini-4-neon", "gemini-4-carbon"},
			wantContext:   paidContextWindow,
			resolveNeon:   true,
			resolveAutoID: "cf41b0e0dd7d53e5",
		},
		{
			name:          "Advanced auto only resolves Neon under its own variant",
			tier:          "Advanced",
			options:       autoOnly,
			wantNeon:      true,
			wantModelIDs:  []string{"gemini-helium", "gemini-4-neon", "gemini-4-carbon"},
			wantContext:   paidContextWindow,
			resolveNeon:   true,
			resolveAutoID: "cf41b0e0dd7d53e5",
		},
		{
			name:         "free auto only does not gain advanced models",
			tier:         "Free",
			options:      autoOnly,
			wantNeon:     false,
			wantModelIDs: nil,
			wantContext:  defaultContextWindow,
		},
		{
			name:    "paid catalog with a non-Auto model is not expanded",
			tier:    "Pro",
			options: []proto.BardModeOption{{ID: "56fdd199312815e2", ModeCategory: 1, SupportsThinking: true, Title: "4 Hydrogen"}},
			// Hydrogen is the only discovered model; Neon must remain absent.
			wantNeon:      false,
			wantModelIDs:  nil,
			wantContext:   paidContextWindow,
			resolveAutoID: "",
		},
		{
			name:          "complete paid catalog stays complete",
			tier:          "Pro",
			options:       fullCatalog,
			wantNeon:      true,
			wantModelIDs:  []string{"gemini-helium", "gemini-4-neon", "gemini-4-carbon"},
			wantContext:   paidContextWindow,
			resolveNeon:   true,
			resolveAutoID: "cf41b0e0dd7d53e5",
		},
		{
			name:          "empty paid catalog keeps the existing known fallback",
			tier:          "Pro",
			options:       nil,
			wantNeon:      true,
			wantModelIDs:  []string{"gemini-auto", "gemini-helium", "gemini-4-neon", "gemini-4-carbon"},
			wantContext:   paidContextWindow,
			resolveNeon:   true,
			resolveAutoID: "1d44b34bcaa1c04d",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			models := toAdvertisedModels(&proto.UserStatusResult{Tier: tc.tier, Models: tc.options})
			// The discovered Auto option slugs from its localized title, so
			// locate it by category instead of depending on that slug. Some
			// negative cases intentionally have no Auto model at all.
			autoID := ""
			for _, model := range models {
				if model.ModeCategory == 6 {
					autoID = model.ID
					break
				}
			}
			if autoID != "" || tc.resolveAutoID != "" {
				auto := findAdvertisedModel(t, models, autoID)
				if auto.ModeCategory != 6 {
					t.Fatalf("Auto model = %+v, want category 6", auto)
				}
				if tc.resolveAutoID != "" && auto.ModeVariantID != tc.resolveAutoID {
					t.Fatalf("discovered Auto variant = %q, want %q (discovered Auto must not be rewritten)", auto.ModeVariantID, tc.resolveAutoID)
				}
				if auto.ContextWindow != tc.wantContext {
					t.Fatalf("Auto context window = %d, want %d", auto.ContextWindow, tc.wantContext)
				}
			}

			neon, neonErr := resolveModelFromList("gemini-4-neon", models)
			if tc.wantNeon {
				if neonErr != nil {
					t.Fatalf("resolve Neon from catalog failed: %v", neonErr)
				}
				if neon.ID != "gemini-4-neon" || neon.ModeVariantID != "797f3d0293f288ad" || neon.ModeCategory != 3 {
					t.Fatalf("resolved Neon = %+v, want ID/variant/category gemini-4-neon/797f3d0293f288ad/3", neon)
				}
				if !neon.RequiresAdvanced {
					t.Fatalf("resolved Neon must require advanced access: %+v", neon)
				}
				if len(neon.ThinkingLevels) != 3 || neon.ThinkingLevels[0] != "low" || neon.ThinkingLevels[1] != "medium" || neon.ThinkingLevels[2] != "high" {
					t.Fatalf("resolved Neon thinking levels = %v, want low/medium/high", neon.ThinkingLevels)
				}
				if neon.ContextWindow != paidContextWindow {
					t.Fatalf("resolved Neon context window = %d, want paid window %d", neon.ContextWindow, paidContextWindow)
				}
				for _, id := range tc.wantModelIDs {
					findAdvertisedModel(t, models, id)
				}
			} else {
				// Negative cases pin catalog injection only. The pre-existing
				// resolver fallback for an unpopulated catalog is separate and
				// must not be conflated with advertising Neon to the gateway.
				for _, model := range models {
					if model.ID == "gemini-4-neon" || strings.EqualFold(model.ModeVariantID, "797f3d0293f288ad") {
						t.Fatalf("catalog unexpectedly gained Neon model %+v (resolve err=%v)", model, neonErr)
					}
				}
			}
			if tc.resolveNeon && !tc.wantNeon {
				t.Fatalf("test table inconsistency: resolveNeon without wantNeon")
			}
		})
	}
}

func TestRobinThoughtTrackerSuppressesShortPromptAndDirectivePrefixes(t *testing.T) {
	pugPrompt := "messages\n  system\n    | You are omp's trusted coding assistant.\n\n  user\n    | Inspect the build logs and summarize failures.\n\nRespond directly as a normal assistant turn."
	for i, cur := range []string{"m", "me", "mes", "mess", "messa", "messag"} {
		tr := newRobinThoughtTracker(pugPrompt)
		if d, tot := tr.observeChunk(proto.ChatStreamChunk{Type: "data", Thoughts: cur}); d != "" || tot != "" {
			t.Errorf("thoughts prefix %d %q leaked into reasoning, delta=%q total=%q", i, cur, d, tot)
		}
	}

	directive := `Call execute_mcp(ServerName="omp", ToolName="...", Arguments={...}) to invoke the required tool.`
	retryPrompt := "Run the local build and report the failing packages.\n\n" + directive
	// The directive is a fragment embedded after the base prompt. Its first
	// bytes still identify a prompt echo even though the cumulative thoughts
	// value does not exactly equal the whole prompt.
	for i, cur := range []string{"C", "Ca", "Cal", "Call", "Call ", "Call execute_mcp"} {
		tr := newRobinThoughtTracker(retryPrompt)
		if d, tot := tr.observeChunk(proto.ChatStreamChunk{Type: "data", Thoughts: cur}); d != "" || tot != "" {
			t.Errorf("directive thoughts prefix %d %q leaked into reasoning, delta=%q total=%q", i, cur, d, tot)
		}
	}

	// A status headline that starts with the same short bytes but then
	// diverges into genuine work must still stream.
	genuine := newRobinThoughtTracker(pugPrompt)
	if d, _ := genuine.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Measuring cache latency"}); d != "Measuring cache latency\n" {
		t.Fatalf("genuine divergent headline was suppressed: %q", d)
	}
	genuineDirective := newRobinThoughtTracker(retryPrompt)
	if d, _ := genuineDirective.observeChunk(proto.ChatStreamChunk{Type: "data", StatusText: "Checking the referenced build logs"}); d != "Checking the referenced build logs\n" {
		t.Fatalf("genuine headline under directive prompt was suppressed: %q", d)
	}
}

func TestFilterRetryThoughtDeltaFirstDeltaSuppressesBlankFloodAndPreservesContinuity(t *testing.T) {
	seen := map[string]struct{}{}
	first := filterRetryThoughtDelta(0, false, false, seen, "Analyzing the failure"+strings.Repeat("\n", 60))
	if !strings.Contains(first, "Analyzing the failure") || strings.Contains(first, "\n\n\n") {
		t.Fatalf("first delta must keep its content without a blank flood, got %q", first)
	}

	continues := map[string]struct{}{"Analyzing": {}}
	second := filterRetryThoughtDelta(0, true, false, continues, " the cache")
	if second != " the cache" {
		t.Fatalf("ordinary continuation must not gain a forced newline, got %q", second)
	}
	third := filterRetryThoughtDelta(0, true, true, continues, " miss rate")
	if third != " miss rate" {
		t.Fatalf("ordinary continuation after newline state must remain inline, got %q", third)
	}
}

func TestTransient502AndEOFRetriedBeforeSurfacingError(t *testing.T) {
	origBackoff := retryBackoffBase
	retryBackoffBase = 0
	t.Cleanup(func() { retryBackoffBase = origBackoff })

	fake := newFakeRobinClient()
	var attempts atomic.Int32
	fake.streamHandler = func(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
		n := attempts.Add(1)
		switch n {
		case 1:
			return nil, &httpStatusError{status: http.StatusBadGateway, message: "upstream 502"}
		case 2:
			return nil, io.ErrUnexpectedEOF
		default:
			_ = emit(streamEvent{ConversationID: "c_retry", RequestID: "r_retry", ResponseID: "rc_retry", TextDelta: "Recovered after transient errors."})
			return &streamFinal{ConversationID: "c_retry", RequestID: "r_retry", ResponseID: "rc_retry", Text: "Recovered after transient errors.", Terminal: true}, nil
		}
	}

	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(),
		"model":   "gemini-4-neon",
		"prompt":  "hello",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 after retrying transient 502/EOF, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Recovered after transient errors.") {
		t.Fatalf("missing recovered reply in body: %s", rec.Body.String())
	}
	if attempts.Load() != 3 {
		t.Fatalf("expected 3 attempts, got %d", attempts.Load())
	}
}

func TestNativeParkedResumeReturns409SessionStaleOnDeadStream(t *testing.T) {
	fake := newFakeRobinClient()
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	cred := testCred()

	turn := newNativeTurnSession(context.Background())
	go func() {
		<-turn.results
		turn.emit(nativeEvent{Kind: "error", Err: io.ErrUnexpectedEOF})
		close(turn.events)
	}()

	calls := []nativeToolCall{{ID: "call_1", Name: "bash", ArgsJSON: `{"cmd":"pwd"}`}}
	w.sessions.putParked("chatcmpl-parked-dead", parkedEntry{
		accountHandle: cred.Handle,
		modelID:       "gemini-4-neon",
		contextTokens: 100,
		batch:         &nativeBatch{turn: turn, calls: calls},
	}, time.Minute)

	rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        cred,
		"model":          "gemini-4-neon",
		"native_tools":   true,
		"tools":          []map[string]any{{"type": "function", "function": map[string]any{"name": "bash", "description": "run bash", "parameters": map[string]any{"type": "object"}}}},
		"parked_turn_id": "chatcmpl-parked-dead",
		"tool_results":   []map[string]any{{"call_id": "call_1", "content": "/tmp"}},
	})
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "session_stale") {
		t.Fatalf("expected 409 session_stale on dead parked stream, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestSessionStaleErrorExcludesInternalRetryableErrors(t *testing.T) {
	for _, err := range []error{
		errRetryEmptyReply,
		errRetryFailureReply,
		errRetryToolClaimIssue,
		errRetryWhitespaceDegeneration,
		errRetryRepetitionLoop,
	} {
		if isSessionStaleError(err) {
			t.Fatalf("internal retryable error %v must not be treated as session_stale", err)
		}
	}
	if !isSessionStaleError(io.ErrUnexpectedEOF) {
		t.Fatal("transient EOF on a continuing session should remain eligible for stale fallback")
	}
}

func TestStreamQueryEncodesAgentTaskProtobufFramesWithoutMCPTools(t *testing.T) {
	var capturedBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != pathProcessQuery {
			http.NotFound(w, r)
			return
		}
		capturedBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/grpc")
		w.WriteHeader(http.StatusOK)
		writeNativeTestProcessQueryIdentifiers(w, "c_agent_stream", "r_agent_stream")
		writeNativeTestProcessQueryText(w, "rc_agent_stream", "AGENT_STREAM_OK")
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)

	// Even if a caller passes AgentTask=false, StreamQuery must enforce AgentTask=true
	// (FeatureModeJanusRemy + is_agent_chat=1 + local device target) without MCP tools.
	res, err := cli.StreamQuery(context.Background(), proto.ChatQueryParams{
		Text:      "hello agent stream",
		AgentTask: false,
	}, nil)
	if err != nil {
		t.Fatalf("StreamQuery failed: %v", err)
	}
	if res == nil || res.Text != "AGENT_STREAM_OK" || res.ConversationID != "c_agent_stream" {
		t.Fatalf("unexpected StreamQuery result: %+v", res)
	}

	// Read first gRPC frame (frame 1: initial request) and inspect proto wire fields.
	frame1, err := readGRPCFrame(bytes.NewReader(capturedBody))
	if err != nil {
		t.Fatalf("read frame1: %v", err)
	}
	rootFields, err := proto.ParseFields(frame1)
	if err != nil {
		t.Fatalf("parse frame1: %v", err)
	}
	var initRaw, genFeatRaw, genReqRaw []byte
	for _, f := range rootFields {
		if f.Num == 1000 { // extProcessQueryInitialReq
			initRaw = f.Bytes
		}
	}
	initFields, _ := proto.ParseFields(initRaw)
	for _, f := range initFields {
		if f.Num == 1001 { // extClientGenerateFeature
			genFeatRaw = f.Bytes
		}
	}
	genFeatFields, _ := proto.ParseFields(genFeatRaw)
	for _, f := range genFeatFields {
		if f.Num == 1 { // template
			genReqRaw = f.Bytes
		}
	}
	genReqFields, err := proto.ParseFields(genReqRaw)
	if err != nil {
		t.Fatalf("parse genReq: %v", err)
	}
	var (
		featureMode uint64
		isAgentChat uint64
		rdtRaw      []byte
	)
	for _, f := range genReqFields {
		switch f.Num {
		case 26:
			featureMode = f.Varint
		case 49:
			isAgentChat = f.Varint
		case 51:
			rdtRaw = f.Bytes
		}
	}
	if featureMode != uint64(proto.FeatureModeJanusRemy) {
		t.Fatalf("expected FeatureModeJanusRemy(%d) on field 26, got %d", proto.FeatureModeJanusRemy, featureMode)
	}
	if isAgentChat != 1 {
		t.Fatalf("expected is_agent_chat=1 on field 49, got %d", isAgentChat)
	}
	if len(rdtRaw) == 0 {
		t.Fatal("expected remote_device_target on field 51")
	}
	rdtFields, _ := proto.ParseFields(rdtRaw)
	var isLocal uint64
	var desktopRaw []byte
	for _, f := range rdtFields {
		if f.Num == 3 {
			desktopRaw = f.Bytes
		} else if f.Num == 5 {
			isLocal = f.Varint
		}
	}
	if isLocal != 1 || len(desktopRaw) == 0 {
		t.Fatalf("expected is_local_session=1 and desktop info, got isLocal=%d len=%d", isLocal, len(desktopRaw))
	}
	decls, srvID, bundled := decodeDesktopInfoNames(desktopRaw)
	if len(decls) != 0 || srvID != "" || len(bundled) != 0 || strings.Contains(string(desktopRaw), "execute_mcp") {
		t.Fatalf("StreamQuery desktop info must stay toolless, got decls=%v srv=%q bundled=%v", decls, srvID, bundled)
	}
}

func TestStreamQueryOpensExecuteRemoteToolsBidiForToollessAgentTask(t *testing.T) {
	bidiConnected := make(chan struct{})
	var bidiOnce sync.Once
	var bidiCalls atomic.Int32

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			_, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			writeNativeTestProcessQueryIdentifiers(w, "c_toolless_bidi", "r_toolless_bidi")
			if fl != nil {
				fl.Flush()
			}
			// Simulate Robin waiting for ExecuteRemoteTools bidi before completing an AgentTask turn.
			select {
			case <-bidiConnected:
			case <-time.After(3 * time.Second):
				t.Errorf("timed out waiting for ExecuteRemoteTools bidi connection")
				return
			case <-r.Context().Done():
				return
			}
			writeNativeTestProcessQueryText(w, "rc_toolless_bidi", "收到")
			if fl != nil {
				fl.Flush()
			}
		case pathExecuteRemoteTools:
			bidiCalls.Add(1)
			frame, err := readGRPCFrame(r.Body)
			if err != nil || len(frame) == 0 {
				t.Errorf("failed reading ExecuteRemoteTools connect frame: %v", err)
				return
			}
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			ack := proto.NewBuilder()
			ack.AppendBool(1, true)
			ev1 := proto.NewBuilder()
			ev1.AppendMessage(1, ack.Bytes())
			_, _ = w.Write(frameGRPC(ev1.Bytes()))
			if fl != nil {
				fl.Flush()
			}
			bidiOnce.Do(func() { close(bidiConnected) })
			ev2 := proto.NewBuilder()
			ev2.AppendBool(3, true) // SessionComplete
			_, _ = w.Write(frameGRPC(ev2.Bytes()))
			if fl != nil {
				fl.Flush()
			}
		default:
			http.NotFound(w, r)
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)

	var gotText string
	var sawTerminal bool
	res, err := cli.StreamQuery(context.Background(), proto.ChatQueryParams{Text: "只回复两个字：收到"}, func(ev streamEvent) error {
		gotText += ev.TextDelta
		if ev.Terminal {
			sawTerminal = true
		}
		return nil
	})
	if err != nil {
		t.Fatalf("StreamQuery failed: %v", err)
	}
	if bidiCalls.Load() < 1 {
		t.Fatalf("expected StreamQuery to open ExecuteRemoteTools bidi, got %d calls", bidiCalls.Load())
	}
	if !sawTerminal || res == nil || !res.Terminal || gotText != "收到" || res.Text != "收到" || res.ResponseID != "rc_toolless_bidi" {
		t.Fatalf("unexpected StreamQuery result: sawTerminal=%v gotText=%q res=%+v", sawTerminal, gotText, res)
	}
}
