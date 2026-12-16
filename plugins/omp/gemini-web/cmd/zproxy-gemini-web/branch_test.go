package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

func TestBranchCurrentToolCatalogWithoutHistoryReplay(t *testing.T) {
	const catalog = `{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}`
	const required = "You MUST call read in this turn."
	const historyAnchor = "HISTORY_ANCHOR"
	xmlCall := `<invoke name="read"><parameter name="path">sample.md</parameter></invoke>`
	var calls []recordedStreamCall
	fake := &fakeWebClient{
		email: "catalog@example.test",
		tier:  "ultra",
		streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
			calls = append(calls, recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch})
			id := fmt.Sprint(len(calls))
			text := xmlCall
			// A model that no longer has the tool schema cannot make the call.
			if strings.Count(req.Prompt, catalog) != 1 {
				text = "Here is the plan for the next step."
			}
			return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
				CID: "c_catalog", RID: "r_" + id, RCID: "rc_" + id, Token: "token_" + id, Turns: len(calls),
			}, text)
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()
	transcript := []map[string]any{
		{"role": "system", "content": "<tools>\n" + catalog + "\n</tools>"},
		{"role": "user", "content": historyAnchor},
	}
	post := func(messages []map[string]any) {
		t.Helper()
		rec := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen", "continue_session": true,
			"client_tools": true, "continuation_tool_catalog": catalog, "turn_directive": required, "messages": messages,
		})
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "invoke") {
			t.Fatalf("turn %d did not use the tool: %d %s", len(calls), rec.Code, rec.Body.String())
		}
	}
	post(transcript)
	if !strings.Contains(calls[0].prompt, historyAnchor) || strings.Contains(calls[0].prompt, "supersede") {
		t.Fatal("fresh turn should use its original catalog once")
	}
	var fork []map[string]any
	for i := 1; i <= 3; i++ {
		tail := fmt.Sprintf("TOOL_RESULT_%d", i)
		transcript = append(transcript, map[string]any{"role": "assistant", "content": xmlCall},
			map[string]any{"role": "user", "content": tail})
		if i == 1 {
			fork = append([]map[string]any{}, transcript[:3]...)
		}
		post(transcript)
		call := calls[i]
		if call.snap.CID != "c_catalog" || call.snap.RCID != fmt.Sprintf("rc_%d", i) || call.branch {
			t.Fatalf("turn %d did not linearly reuse the previous web conversation: %+v", i+1, call)
		}
		if strings.Contains(call.prompt, historyAnchor) || !strings.Contains(call.prompt, tail) || !strings.Contains(call.prompt, required) {
			t.Fatalf("turn %d did not send just the increment, the schema, and current directive: %q", i+1, call.prompt)
		}
	}
	post(append(fork, map[string]any{"role": "user", "content": "FORK_TAIL"}))
	if call := calls[4]; call.snap.CID != "c_catalog" || call.snap.RCID != "rc_1" || !call.branch ||
		strings.Contains(call.prompt, historyAnchor) || !strings.Contains(call.prompt, "FORK_TAIL") {
		t.Fatalf("fork did not reuse the original conversation and current catalog: %+v", call)
	}
}

type recordedStreamCall struct {
	prompt   string
	snap     gemini.ConversationSnapshot
	branch   bool
	model    string
	clientTl bool
}

func postJSONWithContext(t *testing.T, ctx context.Context, handler http.Handler, path string, payload any) *httptest.ResponseRecorder {
	t.Helper()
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

func emitSimpleReply(req gemini.GenerateRequest, emit func(gemini.Event) error, next gemini.ConversationSnapshot, text string) error {
	if next.CID != "" {
		req.Conversation.Update(next)
		if req.OnSession != nil {
			req.OnSession(next)
		}
		if err := emit(gemini.Event{Kind: gemini.EventSession, Session: next}); err != nil {
			return err
		}
	}
	if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: text}); err != nil {
		return err
	}
	return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
}

// TestBranchLongestMatchingPrefix verifies longest-prefix backtracking across
// local history hashes, out-of-order / earlier resume_candidates, multi-message
// incremental tails, and non-assistant / trailing candidate indices.
func TestBranchLongestMatchingPrefix(t *testing.T) {
	t.Run("backtracks-to-earlier-assistant-with-multi-message-tail", func(t *testing.T) {
		var calls []recordedStreamCall
		fake := &fakeWebClient{
			email: "alice@example.test",
			tier:  "ultra",
			streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				idx := len(calls) + 1
				calls = append(calls, recordedStreamCall{
					prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch, model: req.Model,
				})
				switch idx {
				case 1:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_1", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1,
					}, "A1")
				case 2:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_1", RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 2,
					}, "A2")
				case 3:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_1", RID: "r_3", RCID: "rc_3", Token: "tok_3", Turns: 2,
					}, "A3_BRANCH")
				default:
					t.Fatalf("unexpected call %d", idx)
					return nil
				}
			},
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		defer w.closeAll()

		// Turn 1: [S, U1] -> A1 (c_1/rc_1)
		rec1 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{
				{"role": "system", "content": "SYS_ANCHOR"},
				{"role": "user", "content": "U1_ORIG"},
			},
		})
		if rec1.Code != http.StatusOK {
			t.Fatalf("T1 status=%d body=%s", rec1.Code, rec1.Body.String())
		}

		// Turn 2: [S, U1, A1, U2] -> A2 (c_1/rc_2), advances latest[c_1] = rc_2
		rec2 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{
				{"role": "system", "content": "SYS_ANCHOR"},
				{"role": "user", "content": "U1_ORIG"},
				{"role": "assistant", "content": "A1"},
				{"role": "user", "content": "U2_ORIG"},
			},
		})
		if rec2.Code != http.StatusOK {
			t.Fatalf("T2 status=%d body=%s", rec2.Code, rec2.Body.String())
		}

		// Turn 3: edited/injected foreign turn [S, U1, A1, U2_edited, A2_other, U3]
		// Last assistant (index 4 = A2_other) misses; must backtrack to index 2 (A1 -> rc_1),
		// set Branch=true (latest is rc_2), and send full unsent tail [U2_edited, A2_other, U3].
		rec3 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{
				{"role": "system", "content": "SYS_ANCHOR"},
				{"role": "user", "content": "U1_ORIG"},
				{"role": "assistant", "content": "A1"},
				{"role": "user", "content": "U2_EDITED"},
				{"role": "assistant", "content": "A2_FOREIGN_MODEL"},
				{"role": "user", "content": "U3_FOLLOWUP"},
			},
		})
		if rec3.Code != http.StatusOK || !strings.Contains(rec3.Body.String(), "A3_BRANCH") {
			t.Fatalf("T3 status=%d body=%s", rec3.Code, rec3.Body.String())
		}
		if len(calls) != 3 {
			t.Fatalf("expected 3 upstream calls, got %d", len(calls))
		}
		c3 := calls[2]
		if c3.snap.CID != "c_1" || c3.snap.RID != "r_1" || c3.snap.RCID != "rc_1" || !c3.branch {
			t.Fatalf("T3 expected branch from (c_1,r_1,rc_1), got snap=%+v branch=%v", c3.snap, c3.branch)
		}
		for _, want := range []string{"U2_EDITED", "A2_FOREIGN_MODEL", "U3_FOLLOWUP"} {
			if !strings.Contains(c3.prompt, want) {
				t.Errorf("T3 incremental prompt missing tail segment %q: %q", want, c3.prompt)
			}
		}
		for _, forbid := range []string{"SYS_ANCHOR", "U1_ORIG", "A1"} {
			if strings.Contains(c3.prompt, forbid) {
				t.Errorf("T3 incremental prompt duplicated prefix %q: %q", forbid, c3.prompt)
			}
		}
	})

	t.Run("resume_candidates-backtrack-longest-index-wins-and-ignores-non-assistant", func(t *testing.T) {
		var calls []recordedStreamCall
		fake := &fakeWebClient{
			email: "alice@example.test",
			tier:  "ultra",
			streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				idx := len(calls) + 1
				calls = append(calls, recordedStreamCall{
					prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch,
				})
				switch idx {
				case 1:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_cand", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1,
					}, "```xml\nRAW_A1\n```")
				case 2:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_cand", RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 2,
					}, "```xml\nRAW_A2\n```")
				case 3:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_cand", RID: "r_3", RCID: "rc_3", Token: "tok_3", Turns: 3,
					}, "A3_LONGEST")
				case 4:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_cand", RID: "r_4", RCID: "rc_4", Token: "tok_4", Turns: 2,
					}, "A4_EARLIER")
				default:
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_new", RID: "r_n", RCID: "rc_n", Token: "tok_n", Turns: 1,
					}, "A5_FRESH")
				}
			},
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		defer w.closeAll()

		// T1 -> bind canonical alias "hit-a1"
		rec1 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{
				{"role": "system", "content": "SYS"},
				{"role": "user", "content": "U1"},
			},
		})
		id1 := extractSSEID(t, rec1.Body.String())
		b1 := postJSON(t, w, "/bind-session", map[string]any{
			"turnId": id1, "handle": "acct-handle-1", "sessionScope": "u1", "key": "hit-a1",
		})
		if b1.Code != http.StatusOK || !strings.Contains(b1.Body.String(), `"bound":true`) {
			t.Fatalf("bind a1 failed: %d %s", b1.Code, b1.Body.String())
		}

		// T2 -> resume via hit-a1, then bind canonical alias "hit-a2"
		rec2 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"resume_candidates": []map[string]any{{"index": 2, "key": "hit-a1"}},
			"messages": []map[string]any{
				{"role": "system", "content": "SYS"},
				{"role": "user", "content": "U1"},
				{"role": "assistant", "content": "CANONICAL_A1"},
				{"role": "user", "content": "U2"},
			},
		})
		if rec2.Code != http.StatusOK {
			t.Fatalf("T2 failed: %d %s", rec2.Code, rec2.Body.String())
		}
		id2 := extractSSEID(t, rec2.Body.String())
		b2 := postJSON(t, w, "/bind-session", map[string]any{
			"turnId": id2, "handle": "acct-handle-1", "sessionScope": "u1", "key": "hit-a2",
		})
		if b2.Code != http.StatusOK || !strings.Contains(b2.Body.String(), `"bound":true`) {
			t.Fatalf("bind a2 failed: %d %s", b2.Code, b2.Body.String())
		}

		// T3: out-of-order candidates [{index:2, hit-a1}, {index:4, hit-a2}] -> MUST pick max index 4 (linear rc_2)!
		rec3 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"resume_candidates": []map[string]any{
				{"index": 2, "key": "hit-a1"},
				{"index": 4, "key": "hit-a2"},
			},
			"messages": []map[string]any{
				{"role": "system", "content": "SYS"},
				{"role": "user", "content": "U1"},
				{"role": "assistant", "content": "CANONICAL_A1"},
				{"role": "user", "content": "U2"},
				{"role": "assistant", "content": "CANONICAL_A2"},
				{"role": "user", "content": "U3_LINEAR"},
			},
		})
		if rec3.Code != http.StatusOK {
			t.Fatalf("T3 failed: %d %s", rec3.Code, rec3.Body.String())
		}
		if calls[2].snap.RCID != "rc_2" || calls[2].branch || calls[2].prompt != "U3_LINEAR" {
			t.Fatalf("T3 must pick longest index 4 linearly: snap=%+v branch=%v prompt=%q",
				calls[2].snap, calls[2].branch, calls[2].prompt)
		}

		// T4: index 4 misses, index 2 hits "hit-a1" -> must branch from rc_1 with full tail [U2_ALT, A2_ALT, U3_ALT].
		rec4 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"resume_candidates": []map[string]any{
				{"index": 4, "key": "miss-key"},
				{"index": 2, "key": "hit-a1"},
			},
			"messages": []map[string]any{
				{"role": "system", "content": "SYS"},
				{"role": "user", "content": "U1"},
				{"role": "assistant", "content": "CANONICAL_A1"},
				{"role": "user", "content": "U2_ALT"},
				{"role": "assistant", "content": "A2_ALT"},
				{"role": "user", "content": "U3_ALT"},
			},
		})
		if rec4.Code != http.StatusOK {
			t.Fatalf("T4 failed: %d %s", rec4.Code, rec4.Body.String())
		}
		if calls[3].snap.RCID != "rc_1" || !calls[3].branch ||
			!strings.Contains(calls[3].prompt, "U2_ALT") || !strings.Contains(calls[3].prompt, "A2_ALT") || !strings.Contains(calls[3].prompt, "U3_ALT") ||
			strings.Contains(calls[3].prompt, "U1") {
			t.Fatalf("T4 expected branch from rc_1 with full tail, got snap=%+v branch=%v prompt=%q",
				calls[3].snap, calls[3].branch, calls[3].prompt)
		}

		// T5: candidate pointing at non-assistant (index 1 user) or last message (index 3, empty tail)
		// must NOT panic or slice an empty tail; must fall back to fresh full prompt.
		rec5 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"resume_candidates": []map[string]any{
				{"index": 1, "key": "hit-a1"},
				{"index": 3, "key": "hit-a2"},
			},
			"messages": []map[string]any{
				{"role": "system", "content": "SYS_FRESH"},
				{"role": "user", "content": "U1_FRESH"},
				{"role": "assistant", "content": "UNSEEN_A"},
				{"role": "user", "content": "U2_FRESH"},
			},
		})
		if rec5.Code != http.StatusOK {
			t.Fatalf("T5 failed: %d %s", rec5.Code, rec5.Body.String())
		}
		if calls[4].snap.CID != "" || !strings.Contains(calls[4].prompt, "U1_FRESH") || !strings.Contains(calls[4].prompt, "U2_FRESH") {
			t.Fatalf("T5 invalid candidate indices must start fresh full prompt, got snap=%+v prompt=%q",
				calls[4].snap, calls[4].prompt)
		}
	})
}

// TestBranchDirtyHeadAndInRequestRetry verifies that ANY failed, cancelled, or
// truncated upstream attempt on an existing CID marks its HEAD dirty so the next
// attempt (including in-request retries) MUST send Branch=true anchored to the
// clean parent (CID, RID, RCID), and only a complete err==nil && sawDone reply
// clears dirtyHead and restores linear continuation.
func TestBranchDirtyHeadAndInRequestRetry(t *testing.T) {
	failureCases := []struct {
		name               string
		failStreamFn       func(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error
		verifyTruncNotSave bool
	}{
		{
			name: "non-retryable-input-blocked",
			failStreamFn: func(_ context.Context, req gemini.GenerateRequest, _ func(gemini.Event) error) error {
				req.Conversation.Update(gemini.ConversationSnapshot{CID: "c_1", RID: "r_fail", RCID: "rc_fail"})
				return gemini.ErrInputBlocked
			},
		},
		{
			name: "exhausted-upstream-failure-text",
			failStreamFn: func(_ context.Context, req gemini.GenerateRequest, _ func(gemini.Event) error) error {
				req.Conversation.Update(gemini.ConversationSnapshot{CID: "c_1", RID: "r_canned", RCID: "rc_canned"})
				return &gemini.ProtocolError{
					HTTPStatus: http.StatusBadGateway, Code: http.StatusBadGateway,
					Retryable: true, Cause: gemini.ErrUpstreamFailureText, Message: "canned failure",
				}
			},
		},
		{
			name: "mid-stream-context-canceled",
			failStreamFn: func(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				ghost := gemini.ConversationSnapshot{CID: "c_1", RID: "r_ghost", RCID: "rc_ghost", Turns: 2}
				req.Conversation.Update(ghost)
				_ = emit(gemini.Event{Kind: gemini.EventSession, Session: ghost})
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "half"})
				<-ctx.Done()
				return ctx.Err()
			},
		},
		{
			name:               "truncated-stream-without-done-keeps-dirty-and-never-stores-turn",
			verifyTruncNotSave: true,
			failStreamFn: func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
				// No EventSession with a new RCID and no EventDone:
				// old code would both keep latest==rc_1 AND store "truncated" into sessions!
				_ = emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "TRUNCATED_HALF"})
				return nil
			},
		},
	}

	for _, tc := range failureCases {
		t.Run(tc.name, func(t *testing.T) {
			phase := 0
			var seenT3, seenT4, seenT5 recordedStreamCall
			fake := &fakeWebClient{
				email: "alice@example.test",
				tier:  "ultra",
				streamFn: func(ctx context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
					switch phase {
					case 1:
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_1", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1,
						}, "A1")
					case 2:
						return tc.failStreamFn(ctx, req, emit)
					case 3:
						seenT3 = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_1", RID: "r_3", RCID: "rc_3", Token: "tok_3", Turns: 2,
						}, "A3")
					case 4:
						seenT4 = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_1", RID: "r_4", RCID: "rc_4", Token: "tok_4", Turns: 3,
						}, "A4")
					case 5:
						seenT5 = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_1", RID: "r_5", RCID: "rc_5", Token: "tok_5", Turns: 2,
						}, "A5")
					default:
						t.Fatalf("unexpected phase %d", phase)
						return nil
					}
				},
			}
			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()

			// T1: clean parent (c_1, r_1, rc_1)
			phase = 1
			rec1 := postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS"},
					{"role": "user", "content": "U1"},
				},
			})
			if rec1.Code != http.StatusOK {
				t.Fatalf("T1 failed: %d", rec1.Code)
			}

			// T2: failure / cancel / truncation on c_1 -> must mark dirtyHead[c_1]=true
			phase = 2
			t2Body := map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS"},
					{"role": "user", "content": "U1"},
					{"role": "assistant", "content": "A1"},
					{"role": "user", "content": "U2_FAIL"},
				},
			}
			if tc.name == "mid-stream-context-canceled" {
				ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
				defer cancel()
				_ = postJSONWithContext(t, ctx, w, "/chat", t2Body)
			} else {
				_ = postJSON(t, w, "/chat", t2Body)
			}

			// T3: resuming from T1 after dirty failure MUST force Branch=true anchored to (c_1, r_1, rc_1)
			phase = 3
			rec3 := postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS"},
					{"role": "user", "content": "U1"},
					{"role": "assistant", "content": "A1"},
					{"role": "user", "content": "U3_RECOVER"},
				},
			})
			if rec3.Code != http.StatusOK || !strings.Contains(rec3.Body.String(), "A3") {
				t.Fatalf("T3 failed: %d %s", rec3.Code, rec3.Body.String())
			}
			if !seenT3.branch || seenT3.snap.CID != "c_1" || seenT3.snap.RID != "r_1" || seenT3.snap.RCID != "rc_1" {
				t.Fatalf("T3 after %s MUST force Branch=true on (c_1,r_1,rc_1); got branch=%v snap=%+v",
					tc.name, seenT3.branch, seenT3.snap)
			}

			// T4: T3 completed cleanly -> dirtyHead cleared -> linear Branch=false anchored to rc_3
			phase = 4
			rec4 := postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS"},
					{"role": "user", "content": "U1"},
					{"role": "assistant", "content": "A1"},
					{"role": "user", "content": "U3_RECOVER"},
					{"role": "assistant", "content": "A3"},
					{"role": "user", "content": "U4_LINEAR"},
				},
			})
			if rec4.Code != http.StatusOK || !strings.Contains(rec4.Body.String(), "A4") {
				t.Fatalf("T4 failed: %d %s", rec4.Code, rec4.Body.String())
			}
			if seenT4.branch || seenT4.snap.CID != "c_1" || seenT4.snap.RCID != "rc_3" {
				t.Fatalf("T4 after clean recovery expected linear Branch=false on rc_3; got branch=%v snap=%+v",
					seenT4.branch, seenT4.snap)
			}

			// For truncated stream: verify the truncated turn ("TRUNCATED_HALF") was NEVER stored;
			// passing [S, U1, A1, U2_FAIL, TRUNCATED_HALF, U5] must backtrack to A1 (rc_1) with full tail!
			if tc.verifyTruncNotSave {
				phase = 5
				rec5 := postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS"},
						{"role": "user", "content": "U1"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U2_FAIL"},
						{"role": "assistant", "content": "TRUNCATED_HALF"},
						{"role": "user", "content": "U5_AFTER_TRUNC"},
					},
				})
				if rec5.Code != http.StatusOK {
					t.Fatalf("T5 failed: %d", rec5.Code)
				}
				if !seenT5.branch || seenT5.snap.RCID != "rc_1" || !strings.Contains(seenT5.prompt, "U2_FAIL") || !strings.Contains(seenT5.prompt, "TRUNCATED_HALF") {
					t.Fatalf("truncated turn must NOT be stored as a resumable node; expected backtrack to rc_1 with full tail, got branch=%v snap=%+v prompt=%q",
						seenT5.branch, seenT5.snap, seenT5.prompt)
				}
			}
		})
	}

	t.Run("in-request-retry-forces-branch-on-clean-parent-snapshot", func(t *testing.T) {
		var attempts []recordedStreamCall
		turn := 0
		fake := &fakeWebClient{
			email: "alice@example.test",
			tier:  "ultra",
			streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				turn++
				if turn == 1 {
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_1", RID: "r_1", RCID: "rc_1", Token: "tok_1", Turns: 1,
					}, "A1")
				}
				attempts = append(attempts, recordedStreamCall{
					prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch,
				})
				if len(attempts) == 1 {
					req.Conversation.Update(gemini.ConversationSnapshot{CID: "c_1", RID: "r_polluted", RCID: "rc_polluted", Turns: 2})
					return &gemini.ProtocolError{
						HTTPStatus: http.StatusBadGateway, Code: http.StatusBadGateway,
						Retryable: true, Cause: gemini.ErrUpstreamFailureText, Message: "canned retryable",
					}
				}
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_1", RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 2,
				}, "A2_RETRY_OK")
			},
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		defer w.closeAll()

		_ = postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{{"role": "user", "content": "U1"}},
		})
		rec2 := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"messages": []map[string]any{
				{"role": "user", "content": "U1"},
				{"role": "assistant", "content": "A1"},
				{"role": "user", "content": "U2"},
			},
		})
		if rec2.Code != http.StatusOK || !strings.Contains(rec2.Body.String(), "A2_RETRY_OK") {
			t.Fatalf("T2 retry failed: %d %s", rec2.Code, rec2.Body.String())
		}
		if len(attempts) != 2 {
			t.Fatalf("expected 2 attempts on T2, got %d", len(attempts))
		}
		if attempts[0].branch {
			t.Fatalf("attempt 1 should start linear (Branch=false), got Branch=true")
		}
		if !attempts[1].branch || attempts[1].snap.CID != "c_1" || attempts[1].snap.RID != "r_1" || attempts[1].snap.RCID != "rc_1" {
			t.Fatalf("attempt 2 must retry with Branch=true on clean parent (c_1,r_1,rc_1), got branch=%v snap=%+v",
				attempts[1].branch, attempts[1].snap)
		}
	})
}

// TestBranchMissingAnchorFallback ensures a parent snapshot missing RID or RCID
// never sends a malformed Branch=true request and degrades cleanly to a fresh
// conversation with full history.
func TestBranchMissingAnchorFallback(t *testing.T) {
	cases := []struct {
		name          string
		t1Snap        gemini.ConversationSnapshot
		advanceSister bool
		retryOnT2     bool
	}{
		{
			name:          "missing-RID-on-sister-branch",
			t1Snap:        gemini.ConversationSnapshot{CID: "c_norid", RID: "", RCID: "rc_1", Token: "tok_1", Turns: 1},
			advanceSister: true,
		},
		{
			name:          "missing-RCID-forces-fresh-rebuild",
			t1Snap:        gemini.ConversationSnapshot{CID: "c_norcid", RID: "r_1", RCID: "", Token: "tok_1", Turns: 1},
			advanceSister: false,
		},
		{
			name:      "missing-RID-on-in-request-retry",
			t1Snap:    gemini.ConversationSnapshot{CID: "c_retry_norid", RID: "", RCID: "rc_1", Token: "tok_1", Turns: 1},
			retryOnT2: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var targetCall recordedStreamCall
			step := 0
			retryFailedOnce := false
			fake := &fakeWebClient{
				email: "alice@example.test",
				tier:  "ultra",
				streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
					step++
					if step == 1 {
						return emitSimpleReply(req, emit, tc.t1Snap, "A1")
					}
					if tc.advanceSister && step == 2 {
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: tc.t1Snap.CID, RID: "r_2", RCID: "rc_2", Token: "tok_2", Turns: 2,
						}, "A2_SISTER")
					}
					if tc.retryOnT2 && !retryFailedOnce {
						retryFailedOnce = true
						return &gemini.ProtocolError{
							HTTPStatus: http.StatusBadGateway, Code: http.StatusBadGateway,
							Retryable: true, Cause: gemini.ErrUpstreamFailureText, Message: "canned",
						}
					}
					targetCall = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
					return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
						CID: "c_fresh", RID: "r_fresh", RCID: "rc_fresh", Token: "tok_f", Turns: 1,
					}, "FRESH_OK")
				},
			}
			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()

			_ = postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS_ANCHOR"},
					{"role": "user", "content": "U1_ANCHOR"},
				},
			})
			if tc.advanceSister {
				_ = postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS_ANCHOR"},
						{"role": "user", "content": "U1_ANCHOR"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U2_SISTER"},
					},
				})
			}

			rec := postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{
					{"role": "system", "content": "SYS_ANCHOR"},
					{"role": "user", "content": "U1_ANCHOR"},
					{"role": "assistant", "content": "A1"},
					{"role": "user", "content": "U_TARGET"},
				},
			})
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "FRESH_OK") {
				t.Fatalf("expected clean fallback 200 FRESH_OK, got %d %s", rec.Code, rec.Body.String())
			}
			if targetCall.branch || targetCall.snap.CID != "" {
				t.Fatalf("missing anchor must degrade to fresh session (CID=\"\", Branch=false), got snap=%+v branch=%v",
					targetCall.snap, targetCall.branch)
			}
			for _, want := range []string{"SYS_ANCHOR", "U1_ANCHOR", "A1", "U_TARGET"} {
				if !strings.Contains(targetCall.prompt, want) {
					t.Errorf("fresh fallback prompt missing %q: %q", want, targetCall.prompt)
				}
			}
		})
	}
}

// TestBranchTurnDirectiveDecoupledFromHistory verifies that per-turn directives
// are appended to single-user and multi-message prompts without affecting
// history/prefix hashes across turns or branches.
func TestBranchTurnDirectiveDecoupledFromHistory(t *testing.T) {
	var calls []recordedStreamCall
	fake := &fakeWebClient{
		email: "alice@example.test",
		tier:  "ultra",
		streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
			calls = append(calls, recordedStreamCall{
				prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch,
			})
			switch len(calls) {
			case 1:
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_single", RID: "rs_1", RCID: "rcs_1", Token: "ts_1", Turns: 1,
				}, "SINGLE_A1")
			case 2:
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_dir", RID: "r_1", RCID: "rc_1", Token: "t_1", Turns: 1,
				}, "MULTI_A1")
			case 3:
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_dir", RID: "r_2", RCID: "rc_2", Token: "t_2", Turns: 2,
				}, "MULTI_A2")
			default:
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_dir", RID: "r_3", RCID: "rc_3", Token: "t_3", Turns: 2,
				}, "MULTI_A3_BRANCH")
			}
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	// 1. Single user message + turn_directive -> directive appended after body, no ChatML wrapper.
	rec0 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "u1",
		"turn_directive": "MUST call tool SINGLE_X",
		"messages":       []map[string]any{{"role": "user", "content": "HELLO_SINGLE"}},
	})
	if rec0.Code != http.StatusOK {
		t.Fatalf("single user directive failed: %d %s", rec0.Code, rec0.Body.String())
	}
	if !strings.Contains(calls[0].prompt, "HELLO_SINGLE") || !strings.Contains(calls[0].prompt, "MUST call tool SINGLE_X") {
		t.Fatalf("single user prompt missing body or directive: %q", calls[0].prompt)
	}
	if strings.Contains(calls[0].prompt, "\x3c|im_start|>") {
		t.Fatalf("single user prompt with directive should stay plain text without ChatML tags: %q", calls[0].prompt)
	}

	// 2. Multi-message T1 with turn_directive -> T2 without directive must hit T1 linearly!
	rec1 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "u1",
		"turn_directive": "MUST call tool X",
		"messages": []map[string]any{
			{"role": "system", "content": "SYS_DIR"},
			{"role": "user", "content": "U1_DIR"},
		},
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("multi T1 failed: %d %s", rec1.Code, rec1.Body.String())
	}
	if !strings.Contains(calls[1].prompt, "MUST call tool X") {
		t.Fatalf("multi T1 prompt missing turn_directive: %q", calls[1].prompt)
	}

	rec2 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "u1",
		"messages": []map[string]any{
			{"role": "system", "content": "SYS_DIR"},
			{"role": "user", "content": "U1_DIR"},
			{"role": "assistant", "content": "MULTI_A1"},
			{"role": "user", "content": "U2_DIR"},
		},
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("multi T2 failed: %d %s", rec2.Code, rec2.Body.String())
	}
	if calls[2].snap.CID != "c_dir" || calls[2].snap.RCID != "rc_1" || calls[2].branch {
		t.Fatalf("T2 without directive must linearly continue T1 on c_dir/rc_1, got snap=%+v branch=%v",
			calls[2].snap, calls[2].branch)
	}
	if calls[2].prompt != "U2_DIR" || strings.Contains(calls[2].prompt, "MUST call tool X") {
		t.Fatalf("T2 incremental prompt must only be U2_DIR without T1 directive: %q", calls[2].prompt)
	}

	// 3. T3 branches from T1 with a DIFFERENT turn_directive -> must branch from rc_1 with new directive only.
	rec3 := postJSON(t, w, "/chat", map[string]any{
		"account": fixtureAccount(), "model": "gemini-4-hydrogen",
		"continue_session": true, "session_scope": "u1",
		"turn_directive": "MUST call tool Y",
		"messages": []map[string]any{
			{"role": "system", "content": "SYS_DIR"},
			{"role": "user", "content": "U1_DIR"},
			{"role": "assistant", "content": "MULTI_A1"},
			{"role": "user", "content": "U3_BRANCH"},
		},
	})
	if rec3.Code != http.StatusOK {
		t.Fatalf("multi T3 failed: %d %s", rec3.Code, rec3.Body.String())
	}
	if calls[3].snap.CID != "c_dir" || calls[3].snap.RCID != "rc_1" || !calls[3].branch {
		t.Fatalf("T3 expected branch from c_dir/rc_1, got snap=%+v branch=%v", calls[3].snap, calls[3].branch)
	}
	if !strings.Contains(calls[3].prompt, "U3_BRANCH") || !strings.Contains(calls[3].prompt, "MUST call tool Y") ||
		strings.Contains(calls[3].prompt, "MUST call tool X") || strings.Contains(calls[3].prompt, "U1_DIR") {
		t.Fatalf("T3 incremental prompt unexpected: %q", calls[3].prompt)
	}
}

// TestBranchPokaYokeScopeIsolationAndRebuild covers input validation bounds,
// cross-user session_scope isolation, and transparent full-history rebuild on
// 409 ErrConversationLost and 1050 model mismatch (preserving turn_directive).
func TestBranchPokaYokeScopeIsolationAndRebuild(t *testing.T) {
	t.Run("rejects-over-256-or-out-of-bounds-resume_candidates-before-factory", func(t *testing.T) {
		factoryCalled := false
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) {
			factoryCalled = true
			return &fakeWebClient{}, nil
		})
		defer w.closeAll()

		tooMany := make([]map[string]any, 257)
		for i := range tooMany {
			tooMany[i] = map[string]any{"index": 0, "key": "k"}
		}
		badCases := []struct {
			name       string
			candidates []map[string]any
		}{
			{"257-candidates", tooMany},
			{"negative-index", []map[string]any{{"index": -1, "key": "k"}}},
			{"index-equals-len", []map[string]any{{"index": 2, "key": "k"}}},
			{"index-above-len", []map[string]any{{"index": 99, "key": "k"}}},
		}
		for _, tc := range badCases {
			rec := postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"resume_candidates": tc.candidates,
				"messages": []map[string]any{
					{"role": "system", "content": "S"},
					{"role": "user", "content": "U1"},
				},
			})
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s: expected 400, got %d: %s", tc.name, rec.Code, rec.Body.String())
			}
		}
		if factoryCalled {
			t.Fatal("clientFactory must never be invoked for invalid resume_candidates")
		}

		// Boundary: exactly 256 in-bounds candidates MUST be accepted.
		exact256 := make([]map[string]any, 256)
		for i := range exact256 {
			exact256[i] = map[string]any{"index": 0, "key": "k"}
		}
		okFake := &fakeWebClient{
			email: "a@example.test", tier: "pro",
			streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{CID: "c_256", RID: "r1", RCID: "rc1", Turns: 1}, "OK_256")
			},
		}
		w2 := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return okFake, nil })
		defer w2.closeAll()
		recOK := postJSON(t, w2, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "u1",
			"resume_candidates": exact256,
			"messages": []map[string]any{
				{"role": "system", "content": "S"},
				{"role": "user", "content": "U1"},
			},
		})
		if recOK.Code != http.StatusOK {
			t.Fatalf("256 candidates boundary expected 200, got %d: %s", recOK.Code, recOK.Body.String())
		}
	})

	t.Run("cross-user-scope-isolation-blocks-shared-resume_candidates", func(t *testing.T) {
		var calls []recordedStreamCall
		fake := &fakeWebClient{
			email: "alice@example.test", tier: "ultra",
			streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
				calls = append(calls, recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch})
				return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
					CID: "c_user_a", RID: "r_1", RCID: "rc_1", Token: "t_1", Turns: 1,
				}, "A1")
			},
		}
		w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
		defer w.closeAll()

		recA := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "user-a",
			"messages": []map[string]any{
				{"role": "system", "content": "S"},
				{"role": "user", "content": "SECRET_A"},
			},
		})
		turnID := extractSSEID(t, recA.Body.String())
		_ = postJSON(t, w, "/bind-session", map[string]any{
			"turnId": turnID, "handle": "acct-handle-1", "sessionScope": "user-a", "key": "shared-alias",
		})

		recB := postJSON(t, w, "/chat", map[string]any{
			"account": fixtureAccount(), "model": "gemini-4-hydrogen",
			"continue_session": true, "session_scope": "user-b",
			"resume_candidates": []map[string]any{{"index": 2, "key": "shared-alias"}},
			"messages": []map[string]any{
				{"role": "system", "content": "S"},
				{"role": "user", "content": "SECRET_A"},
				{"role": "assistant", "content": "A1"},
				{"role": "user", "content": "STEAL_CONTEXT"},
			},
		})
		if recB.Code != http.StatusOK {
			t.Fatalf("user-b failed: %d", recB.Code)
		}
		if calls[1].snap.CID != "" || calls[1].branch || !strings.Contains(calls[1].prompt, "SECRET_A") {
			t.Fatalf("user-b leaked user-a session: snap=%+v branch=%v prompt=%q",
				calls[1].snap, calls[1].branch, calls[1].prompt)
		}
	})

	t.Run("branch-409-and-1050-clear-key-and-rebuild-full-prompt-with-directive", func(t *testing.T) {
		rebuildErrors := []struct {
			name string
			err  error
		}{
			{"409-conversation-lost", &gemini.ProtocolError{HTTPStatus: 409, Code: 1097, Cause: gemini.ErrConversationLost, Message: "lost"}},
			{"1050-model-mismatch", &gemini.ProtocolError{HTTPStatus: 400, Code: 1050, Message: "model mismatch (1050)"}},
		}
		for _, tc := range rebuildErrors {
			t.Run(tc.name, func(t *testing.T) {
				var calls []recordedStreamCall
				fake := &fakeWebClient{
					email: "alice@example.test", tier: "ultra",
					streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
						calls = append(calls, recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch})
						switch len(calls) {
						case 1:
							return emitSimpleReply(req, emit, gemini.ConversationSnapshot{CID: "c_old", RID: "r_1", RCID: "rc_1", Turns: 1}, "A1")
						case 2:
							return emitSimpleReply(req, emit, gemini.ConversationSnapshot{CID: "c_old", RID: "r_2", RCID: "rc_2", Turns: 2}, "A2")
						case 3:
							return tc.err
						case 4:
							return emitSimpleReply(req, emit, gemini.ConversationSnapshot{CID: "c_rebuilt", RID: "r_new", RCID: "rc_new", Turns: 1}, "REBUILT")
						default:
							return emitSimpleReply(req, emit, gemini.ConversationSnapshot{CID: "c_fresh2", RID: "r_f2", RCID: "rc_f2", Turns: 1}, "AFTER_CLEAR")
						}
					},
				}
				w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
				defer w.closeAll()

				_ = postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS_R"},
						{"role": "user", "content": "U1_R"},
					},
				})
				_ = postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS_R"},
						{"role": "user", "content": "U1_R"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U2_R"},
					},
				})

				rec := postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-carbon",
					"continue_session": true, "session_scope": "u1",
					"turn_directive": "KEEP_DIRECTIVE_ON_REBUILD",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS_R"},
						{"role": "user", "content": "U1_R"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U3_BRANCH"},
					},
				})
				if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "REBUILT") {
					t.Fatalf("rebuild failed: %d %s", rec.Code, rec.Body.String())
				}
				if len(calls) != 4 {
					t.Fatalf("expected 4 calls (T1, T2, failed branch, rebuild), got %d", len(calls))
				}
				if !calls[2].branch || calls[2].snap.CID != "c_old" || calls[2].snap.RCID != "rc_1" {
					t.Fatalf("call 3 expected branch on c_old/rc_1, got branch=%v snap=%+v", calls[2].branch, calls[2].snap)
				}
				if calls[3].branch || calls[3].snap.CID != "" {
					t.Fatalf("call 4 rebuild must be fresh CID=\"\" Branch=false, got branch=%v snap=%+v", calls[3].branch, calls[3].snap)
				}
				for _, want := range []string{"SYS_R", "U1_R", "A1", "U3_BRANCH", "KEEP_DIRECTIVE_ON_REBUILD"} {
					if !strings.Contains(calls[3].prompt, want) {
						t.Errorf("call 4 rebuild prompt missing %q: %q", want, calls[3].prompt)
					}
				}

				recAfter := postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "system", "content": "SYS_R"},
						{"role": "user", "content": "U1_R"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U4_AFTER"},
					},
				})
				if recAfter.Code != http.StatusOK {
					t.Fatalf("post-clear request failed: %d", recAfter.Code)
				}
				if calls[4].snap.CID != "" {
					t.Fatalf("stale key was not evicted after %s; reused CID=%q", tc.name, calls[4].snap.CID)
				}
			})
		}
	})
}

// TestBranchConcurrentSameCIDRevalidatesHeadAfterLock verifies both:
// (1) when the first concurrent request succeeds, the waiter sees latest!=rc_1 and switches to Branch=true;
// (2) when the first concurrent request fails, the waiter sees dirtyHead[cid]==true and switches to Branch=true.
func TestBranchConcurrentSameCIDRevalidatesHeadAfterLock(t *testing.T) {
	cases := []struct {
		name      string
		failFirst bool
	}{
		{"first-succeeds-advancing-head", false},
		{"first-fails-dirtying-head", true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			firstEntered := make(chan struct{})
			releaseFirst := make(chan struct{})

			var mu sync.Mutex
			var reqA, reqB recordedStreamCall
			seq := 0

			fake := &fakeWebClient{
				email: "alice@example.test",
				tier:  "ultra",
				streamFn: func(_ context.Context, req gemini.GenerateRequest, emit func(gemini.Event) error) error {
					mu.Lock()
					seq++
					cur := seq
					mu.Unlock()
					switch cur {
					case 1:
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_race", RID: "r_1", RCID: "rc_1", Token: "t_1", Turns: 1,
						}, "A1")
					case 2:
						mu.Lock()
						reqA = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
						mu.Unlock()
						close(firstEntered)
						<-releaseFirst
						if tc.failFirst {
							return gemini.ErrInputBlocked
						}
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_race", RID: "r_2a", RCID: "rc_2a", Token: "t_2a", Turns: 2,
						}, "A2A")
					case 3:
						mu.Lock()
						reqB = recordedStreamCall{prompt: req.Prompt, snap: req.Conversation.Snapshot(), branch: req.Branch}
						mu.Unlock()
						return emitSimpleReply(req, emit, gemini.ConversationSnapshot{
							CID: "c_race", RID: "r_2b", RCID: "rc_2b", Token: "t_2b", Turns: 2,
						}, "A2B")
					default:
						t.Fatalf("unexpected call %d", cur)
						return nil
					}
				},
			}
			w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
			defer w.closeAll()

			_ = postJSON(t, w, "/chat", map[string]any{
				"account": fixtureAccount(), "model": "gemini-4-hydrogen",
				"continue_session": true, "session_scope": "u1",
				"messages": []map[string]any{{"role": "user", "content": "U1"}},
			})

			var wg sync.WaitGroup
			wg.Add(2)
			var recA, recB *httptest.ResponseRecorder
			go func() {
				defer wg.Done()
				recA = postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "user", "content": "U1"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U2_A"},
					},
				})
			}()
			<-firstEntered
			go func() {
				defer wg.Done()
				recB = postJSON(t, w, "/chat", map[string]any{
					"account": fixtureAccount(), "model": "gemini-4-hydrogen",
					"continue_session": true, "session_scope": "u1",
					"messages": []map[string]any{
						{"role": "user", "content": "U1"},
						{"role": "assistant", "content": "A1"},
						{"role": "user", "content": "U2_B"},
					},
				})
			}()
			time.Sleep(40 * time.Millisecond)
			close(releaseFirst)
			wg.Wait()

			if !tc.failFirst && recA.Code != http.StatusOK {
				t.Fatalf("first request failed unexpectedly: %d", recA.Code)
			}
			if recB.Code != http.StatusOK {
				t.Fatalf("second request failed: %d %s", recB.Code, recB.Body.String())
			}
			if reqA.branch || reqA.snap.RCID != "rc_1" {
				t.Fatalf("first winner expected linear continuation on rc_1, got branch=%v snap=%+v", reqA.branch, reqA.snap)
			}
			if reqB.branch || reqB.snap.CID != "" {
				t.Fatalf("concurrent request on busy CID MUST fall back non-blockingly to a fresh session; got branch=%v snap=%+v",
					reqB.branch, reqB.snap)
			}
			if !strings.Contains(reqB.prompt, "U1") || !strings.Contains(reqB.prompt, "A1") || !strings.Contains(reqB.prompt, "U2_B") {
				t.Fatalf("fresh fallback session must send full history, got prompt=%q", reqB.prompt)
			}
		})
	}
}
