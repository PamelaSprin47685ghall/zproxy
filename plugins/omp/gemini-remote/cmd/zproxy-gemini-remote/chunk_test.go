package main

import (
	"bytes"
	"context"
	"encoding/json"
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
	if strings.Join(finalDecls, ",") != "list_mcp,execute_mcp" || finalSrv != "omp" || strings.Join(finalTools, ",") != "read" {
		t.Fatalf("final native turn lost MCP tool declaration: decls=%v srv=%q tools=%v", finalDecls, finalSrv, finalTools)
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
