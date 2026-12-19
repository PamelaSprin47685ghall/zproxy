package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

// Prefix chunking and Pug-like multi-turn compression live exclusively in JS
// (lib/pug-replay.mjs) so Go stays a thin protocol shell. This test verifies
// that the Go protocol layer ingests JS-supplied prefix_chunks sequentially and
// chains the final native turn onto the last chunk's snapshot.
func TestHandleNativeChatIngestsOversizedPrefixChunksAndContinuesFromLastChunk(t *testing.T) {
	var mu sync.Mutex
	var streamCalls []proto.ChatQueryParams
	var chunkNativeCalls []proto.ChatQueryParams
	var chunkNativeToolCounts []int
	var finalNativeCalls []proto.ChatQueryParams

	fake := &fakeChunkNativeClient{
		fakeRobinClient: fakeRobinClient{
			email: "chunk@example.com",
			tier:  "pro",
			models: []advertisedModel{{
				ID:             "gemini-4-neon",
				ModeVariantID:  "v-neon",
				ModeCategory:   3,
				ThinkingLevels: []string{"low", "high"},
			}},
		},
		onStream: func(params proto.ChatQueryParams) (*streamFinal, error) {
			mu.Lock()
			streamCalls = append(streamCalls, params)
			mu.Unlock()
			return nil, fmt.Errorf("prefix chunks must not use StreamQuery: %+v", params)
		},
		onNative: func(params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
			mu.Lock()
			if params.SkipThinking {
				chunkNativeCalls = append(chunkNativeCalls, params)
				chunkNativeToolCounts = append(chunkNativeToolCounts, len(tools))
			} else {
				finalNativeCalls = append(finalNativeCalls, params)
			}
			chunkIdx := len(chunkNativeCalls)
			isChunk := params.SkipThinking
			mu.Unlock()
			sess := newNativeTurnSession(context.Background())
			go func() {
				defer close(sess.done)
				defer close(sess.events)
				defer sess.markClosed()
				sess.emit(nativeEvent{Kind: "text", Delta: "CHUNK_CHAIN_OK"})
				if isChunk {
					cid := params.ConversationID
					if cid == "" {
						cid = "c_chunk_chain"
					}
					rid := "r_chunk_" + string(rune('0'+chunkIdx))
					rcid := "rc_chunk_" + string(rune('0'+chunkIdx))
					sess.setSnapshot(conversationSnapshot{CID: cid, RID: rid, RCID: rcid})
					sess.emit(nativeEvent{
						Kind: "done",
						Final: &streamFinal{
							ConversationID: cid,
							RequestID:      rid,
							ResponseID:     rcid,
							Text:           ".",
							TreeCompleted:  true,
						},
					})
					return
				}
				sess.emit(nativeEvent{
					Kind: "done",
					Final: &streamFinal{
						ConversationID: params.ConversationID,
						RequestID:      "r_final",
						ResponseID:     "rc_final",
						Text:           "CHUNK_CHAIN_OK",
						TreeCompleted:  true,
					},
				})
			}()
			return sess, nil
		},
	}

	w := newWorker(func(creds accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	srv := httptest.NewServer(http.HandlerFunc(w.handleChat))
	defer srv.Close()

	prefixChunks := []string{
		"chunk-one-payload",
		"chunk-two-payload",
	}
	reqBody := map[string]any{
		"account":       map[string]any{"handle": "chunk@example.com", "accessToken": "tok", "saveHistory": false},
		"model":         "gemini-4-neon",
		"native_tools":  true,
		"include_usage": true,
		"prefix_chunks": prefixChunks,
		"prompt":        "answer now",
		"tools": []map[string]any{{
			"type":     "function",
			"function": map[string]any{"name": "read", "parameters": map[string]any{"type": "object"}},
		}},
	}
	raw, _ := json.Marshal(reqBody)
	resp, err := http.Post(srv.URL+"/chat", "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST /chat: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var out bytes.Buffer
	_, _ = out.ReadFrom(resp.Body)
	if !strings.Contains(out.String(), "CHUNK_CHAIN_OK") {
		t.Fatalf("expected final answer, got: %s", out.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(streamCalls) != 0 {
		t.Fatalf("prefix chunks must not use StreamQuery, got %d calls", len(streamCalls))
	}
	if len(chunkNativeCalls) != 2 {
		t.Fatalf("expected 2 prefix chunk native-turn ingestions, got %d", len(chunkNativeCalls))
	}
	for i, sc := range chunkNativeCalls {
		if !sc.AgentTask || !sc.TargetIsLocalSession || !sc.SkipThinking {
			t.Fatalf("prefix chunk %d must use AgentTask=true, TargetIsLocalSession=true, and SkipThinking=true, got %+v", i, sc)
		}
		decls, srvID, bundledTools := decodeDesktopInfoNames(sc.TargetDesktopInfoRaw)
		if len(decls) != 0 || srvID != "" || len(bundledTools) != 0 {
			t.Fatalf("prefix chunk %d must stay toolless, got decls=%v srv=%q tools=%v", i, decls, srvID, bundledTools)
		}
		if !strings.HasPrefix(sc.Text, prefixChunkHeader) {
			t.Fatalf("prefix chunk %d missing deterministic silent header", i)
		}
		if !strings.Contains(sc.Text, prefixChunks[i]) {
			t.Fatalf("prefix chunk %d missing JS-supplied payload", i)
		}
		if i > 0 && sc.ConversationID != "c_chunk_chain" {
			t.Fatalf("prefix chunk %d broke conversation chain: %+v", i, sc)
		}
		if chunkNativeToolCounts[i] != 0 {
			t.Fatalf("prefix chunk %d must be toolless native turn, got %d tools", i, chunkNativeToolCounts[i])
		}
	}
	if len(finalNativeCalls) != 1 {
		t.Fatalf("expected 1 final native turn, got %d", len(finalNativeCalls))
	}
	if !finalNativeCalls[0].AgentTask || !finalNativeCalls[0].TargetIsLocalSession {
		t.Fatalf("final native turn must set AgentTask=true and TargetIsLocalSession=true: %+v", finalNativeCalls[0])
	}
	finalDecls, finalSrv, finalTools := decodeDesktopInfoNames(finalNativeCalls[0].TargetDesktopInfoRaw)
	if strings.Join(finalDecls, ",") != "run_command" || finalSrv != "" || len(finalTools) != 0 {
		t.Fatalf("final native turn lost direct tool declaration: decls=%v srv=%q tools=%v", finalDecls, finalSrv, finalTools)
	}
	if finalNativeCalls[0].ConversationID != "c_chunk_chain" || finalNativeCalls[0].ParentRequestID != "r_chunk_2" || finalNativeCalls[0].ParentResponseID != "rc_chunk_2" {
		t.Fatalf("final native turn did not chain onto last prefix chunk: got (%s,%s,%s)",
			finalNativeCalls[0].ConversationID, finalNativeCalls[0].ParentRequestID, finalNativeCalls[0].ParentResponseID)
	}
}

type fakeChunkNativeClient struct {
	fakeRobinClient
	onStream func(params proto.ChatQueryParams) (*streamFinal, error)
	onNative func(params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error)
}

func (f *fakeChunkNativeClient) StreamQuery(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
	return f.onStream(params)
}

func (f *fakeChunkNativeClient) StartNativeTurn(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	return f.onNative(params, tools)
}

// The JS planner deducts the chunk header from its byte budget while the Go
// ingest path prepends prefixChunkHeader unconditionally; the two literals
// must stay byte-identical or a Go chunk silently exceeds the JS budget.
func TestPrefixChunkHeaderMatchesJsDefault(t *testing.T) {
	path := os.Getenv("ZPROXY_PUG_REPLAY_PATH")
	if path == "" {
		if _, file, _, ok := runtime.Caller(0); ok {
			dir := filepath.Dir(file)
			for range 6 {
				cand := filepath.Join(dir, "lib", "pug-replay.mjs")
				if _, err := os.Stat(cand); err == nil {
					path = cand
					break
				}
				dir = filepath.Dir(dir)
			}
		}
	}
	if path == "" {
		t.Skip("lib/pug-replay.mjs not reachable from staged test tree; set ZPROXY_PUG_REPLAY_PATH")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	m := regexp.MustCompile(`(?s)PREFIX_CHUNK_HEADER_DEFAULT\s*=\s*"(.*?)"`).FindSubmatch(raw)
	if m == nil {
		t.Fatalf("PREFIX_CHUNK_HEADER_DEFAULT not found in %s", path)
	}
	jsHeader := strings.ReplaceAll(string(m[1]), `\n`, "\n")
	if jsHeader != prefixChunkHeader {
		t.Fatalf("JS chunk header %q does not match Go prefixChunkHeader %q", jsHeader, prefixChunkHeader)
	}
}

func TestPrefixChunksEarlyAbortOnFirstFrameAndChainEmptyRCID(t *testing.T) {
	var mu sync.Mutex
	var chunkParams []proto.ChatQueryParams
	var finalParams []proto.ChatQueryParams
	var chunkDoneChs []chan struct{}

	fake := &fakeChunkNativeClient{
		fakeRobinClient: fakeRobinClient{
			email: "early-abort@example.com",
			tier:  "pro",
			models: []advertisedModel{{
				ID:             "gemini-4-neon",
				ModeVariantID:  "v-neon",
				ModeCategory:   3,
				ThinkingLevels: []string{"low", "high"},
			}},
		},
		onStream: func(params proto.ChatQueryParams) (*streamFinal, error) {
			return nil, fmt.Errorf("unexpected StreamQuery: %+v", params)
		},
		onNative: func(params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
			sess := newNativeTurnSession(context.Background())
			if params.SkipThinking {
				mu.Lock()
				chunkParams = append(chunkParams, params)
				idx := len(chunkParams)
				chunkDoneChs = append(chunkDoneChs, sess.done)
				mu.Unlock()
				go func() {
					defer close(sess.done)
					defer close(sess.events)
					defer sess.markClosed()
					cid := params.ConversationID
					if cid == "" {
						cid = "c_early_chain"
					}
					rid := fmt.Sprintf("r_early_%d", idx)
					// First frame populates CID and RID only (empty RCID), then stalls
					// until turn.markClosed() cancels sess.ctx. Never emits "done".
					sess.setSnapshot(conversationSnapshot{CID: cid, RID: rid})
					<-sess.ctx.Done()
				}()
				return sess, nil
			}
			mu.Lock()
			finalParams = append(finalParams, params)
			mu.Unlock()
			go func() {
				defer close(sess.done)
				defer close(sess.events)
				defer sess.markClosed()
				sess.emit(nativeEvent{Kind: "text", Delta: "EARLY_ABORT_OK"})
				sess.emit(nativeEvent{
					Kind: "done",
					Final: &streamFinal{
						ConversationID: params.ConversationID,
						RequestID:      "r_final_early",
						ResponseID:     "rc_final_early",
						Text:           "EARLY_ABORT_OK",
						TreeCompleted:  true,
					},
				})
			}()
			return sess, nil
		},
	}

	w := newWorker(func(creds accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	srv := httptest.NewServer(http.HandlerFunc(w.handleChat))
	defer srv.Close()

	reqBody := map[string]any{
		"account":       map[string]any{"handle": "early-abort@example.com", "accessToken": "tok", "saveHistory": false},
		"model":         "gemini-4-neon",
		"native_tools":  true,
		"prefix_chunks": []string{"first-chunk", "second-chunk"},
		"prompt":        "recall both",
		"tools": []map[string]any{{"type": "function", "function": map[string]any{"name": "read", "parameters": map[string]any{"type": "object"}}}},
	}
	raw, _ := json.Marshal(reqBody)
	resp, err := http.Post(srv.URL+"/chat", "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST /chat: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	var out bytes.Buffer
	_, _ = out.ReadFrom(resp.Body)
	if !strings.Contains(out.String(), "EARLY_ABORT_OK") {
		t.Fatalf("expected EARLY_ABORT_OK, got: %s", out.String())
	}

	fake.mu.Lock()
	aborts := append([][2]string(nil), fake.abortCalls...)
	fake.mu.Unlock()
	if len(aborts) != 2 {
		t.Fatalf("expected 2 AbortGeneration calls, got %v", aborts)
	}
	if aborts[0] != [2]string{"c_early_chain", "r_early_1"} || aborts[1] != [2]string{"c_early_chain", "r_early_2"} {
		t.Fatalf("unexpected AbortGeneration calls: %v", aborts)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(chunkParams) != 2 {
		t.Fatalf("expected 2 chunk calls, got %d", len(chunkParams))
	}
	if chunkParams[0].ConversationID != "" || chunkParams[0].ParentRequestID != "" || chunkParams[0].ParentResponseID != "" {
		t.Fatalf("chunk 0 should start fresh, got (%q,%q,%q)", chunkParams[0].ConversationID, chunkParams[0].ParentRequestID, chunkParams[0].ParentResponseID)
	}
	if chunkParams[1].ConversationID != "c_early_chain" || chunkParams[1].ParentRequestID != "r_early_1" || chunkParams[1].ParentResponseID != "" {
		t.Fatalf("chunk 1 should chain onto (c_early_chain, r_early_1, <empty><empty>), got (%q,%q,%q)",
			chunkParams[1].ConversationID, chunkParams[1].ParentRequestID, chunkParams[1].ParentResponseID)
	}
	if len(finalParams) != 1 {
		t.Fatalf("expected 1 final turn, got %d", len(finalParams))
	}
	if finalParams[0].ConversationID != "c_early_chain" || finalParams[0].ParentRequestID != "r_early_2" || finalParams[0].ParentResponseID != "" {
		t.Fatalf("final turn should chain onto (c_early_chain, r_early_2, <empty><empty>), got (%q,%q,%q)",
			finalParams[0].ConversationID, finalParams[0].ParentRequestID, finalParams[0].ParentResponseID)
	}
	for i, ch := range chunkDoneChs {
		select {
		case <-ch:
		case <-time.After(2 * time.Second):
			t.Fatalf("chunk %d goroutine did not exit after markClosed()", i)
		}
	}
}

func TestPrefixChunkEarlyAbortFailureFallsBackToTerminalCompletion(t *testing.T) {
	abortAttempted := make(chan struct{}, 1)
	fake := &fakeChunkNativeClient{
		fakeRobinClient: fakeRobinClient{
			email: "fallback@example.com",
			tier:  "pro",
			abortHandler: func(ctx context.Context, cid, rid string) error {
				select {
				case abortAttempted <- struct{}{}:
				default:
				}
				return errors.New("simulated abort RPC failure")
			},
		},
		onNative: func(params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
			sess := newNativeTurnSession(context.Background())
			go func() {
				defer close(sess.done)
				defer close(sess.events)
				defer sess.markClosed()
				sess.setSnapshot(conversationSnapshot{CID: "c_fb", RID: "r_fb"})
				select {
				case <-abortAttempted:
				case <-sess.ctx.Done():
					return
				}
				sess.setSnapshot(conversationSnapshot{CID: "c_fb", RID: "r_fb", RCID: "rc_fb"})
				sess.emit(nativeEvent{
					Kind: "done",
					Final: &streamFinal{
						ConversationID: "c_fb",
						RequestID:      "r_fb",
						ResponseID:     "rc_fb",
						Text:           ".",
						TreeCompleted:  true,
					},
				})
			}()
			return sess, nil
		},
	}

	model := advertisedModel{ID: "gemini-4-neon", ModeVariantID: "v-neon", ModeCategory: 3}
	snap, _, err := ingestPrefixChunks(context.Background(), fake, model, false, conversationSnapshot{}, []string{"fallback-payload"})
	if err != nil {
		t.Fatalf("expected fallback completion to succeed, got err: %v", err)
	}
	if snap.CID != "c_fb" || snap.RID != "r_fb" || snap.RCID != "rc_fb" {
		t.Fatalf("unexpected fallback snapshot: %+v", snap)
	}
	fake.mu.Lock()
	aborts := append([][2]string(nil), fake.abortCalls...)
	fake.mu.Unlock()
	if len(aborts) != 1 || aborts[0] != [2]string{"c_fb", "r_fb"} {
		t.Fatalf("expected 1 failed AbortGeneration attempt for (c_fb, r_fb), got %v", aborts)
	}
}

func TestPrefixChunkHeaderContainsNoOmpToken(t *testing.T) {
	if strings.Contains(strings.ToLower(prefixChunkHeader), "omp") {
		t.Fatalf("prefixChunkHeader must not contain forbidden substring: %q", prefixChunkHeader)
	}
}
