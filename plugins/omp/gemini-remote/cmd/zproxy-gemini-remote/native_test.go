package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

type fakeNativeRobinClient struct {
	*fakeRobinClient
	mu             sync.Mutex
	nativeCalls    []proto.ChatQueryParams
	nativeToolSets [][]nativeToolSpec
	onNative       func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession)
}

func (f *fakeNativeRobinClient) StartNativeTurn(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	f.mu.Lock()
	f.nativeCalls = append(f.nativeCalls, params)
	f.nativeToolSets = append(f.nativeToolSets, append([]nativeToolSpec(nil), tools...))
	handler := f.onNative
	f.mu.Unlock()

	turn := newNativeTurnSession(context.Background())
	if handler == nil {
		handler = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
			turn.emit(nativeEvent{Kind: "text", Delta: "default native answer"})
			turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
				ConversationID: "c_native_1",
				RequestID:      "r_native_1",
				ResponseID:     "rc_native_1",
				Text:           "default native answer",
				TreeCompleted:  true,
				Terminal:       true,
			}})
		}
	}
	go func() {
		defer close(turn.done)
		defer close(turn.events)
		defer turn.markClosed()
		handler(ctx, params, tools, turn)
	}()
	return turn, nil
}

func (f *fakeNativeRobinClient) calls() []proto.ChatQueryParams {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]proto.ChatQueryParams(nil), f.nativeCalls...)
}

func (f *fakeNativeRobinClient) toolSets() [][]nativeToolSpec {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]nativeToolSpec(nil), f.nativeToolSets...)
}

func parseSSEJSON(body string) []map[string]any {
	var out []map[string]any
	for _, line := range strings.Split(body, "\n") {
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		data := strings.TrimPrefix(line, "data: ")
		if data == "[DONE]" {
			continue
		}
		var obj map[string]any
		if json.Unmarshal([]byte(data), &obj) == nil {
			out = append(out, obj)
		}
	}
	return out
}

func collectSSEToolCalls(chunks []map[string]any) (turnID string, calls []map[string]any, finishReasons []string, usage map[string]any) {
	byIndex := map[int]map[string]any{}
	for _, obj := range chunks {
		if id, ok := obj["id"].(string); ok && id != "" && turnID == "" {
			turnID = id
		}
		if u, ok := obj["usage"].(map[string]any); ok {
			usage = u
		}
		choices, _ := obj["choices"].([]any)
		for _, rawChoice := range choices {
			choice, _ := rawChoice.(map[string]any)
			if fr, ok := choice["finish_reason"].(string); ok && fr != "" {
				finishReasons = append(finishReasons, fr)
			}
			delta, _ := choice["delta"].(map[string]any)
			rawCalls, _ := delta["tool_calls"].([]any)
			for _, rawCall := range rawCalls {
				call, _ := rawCall.(map[string]any)
				idx := 0
				if n, ok := call["index"].(float64); ok {
					idx = int(n)
				}
				cur := byIndex[idx]
				if cur == nil {
					cur = map[string]any{
						"id":   "",
						"type": "function",
						"function": map[string]any{
							"name":      "",
							"arguments": "",
						},
					}
					byIndex[idx] = cur
				}
				if id, ok := call["id"].(string); ok && id != "" {
					cur["id"] = id
				}
				if fn, ok := call["function"].(map[string]any); ok {
					curFn := cur["function"].(map[string]any)
					if name, ok := fn["name"].(string); ok {
						curFn["name"] = curFn["name"].(string) + name
					}
					if args, ok := fn["arguments"].(string); ok {
						curFn["arguments"] = curFn["arguments"].(string) + args
					}
				}
			}
		}
	}
	for i := range len(byIndex) {
		if c, ok := byIndex[i]; ok {
			calls = append(calls, c)
		}
	}
	return turnID, calls, finishReasons, usage
}

func decodeDesktopInfoNames(raw []byte) (decls []string, serverID string, bundledTools []string) {
	fields, err := proto.ParseFields(raw)
	if err != nil {
		return nil, "", nil
	}
	for _, f := range fields {
		switch f.Num {
		case 2:
			ff, _ := proto.ParseFields(f.Bytes)
			for _, sub := range ff {
				if sub.Num == 1 && sub.WireType == proto.WireBytes {
					decls = append(decls, string(sub.Bytes))
				}
			}
		case 10:
			sf, _ := proto.ParseFields(f.Bytes)
			for _, sub := range sf {
				switch sub.Num {
				case 1:
					serverID = string(sub.Bytes)
				case 3:
					tf, _ := proto.ParseFields(sub.Bytes)
					for _, t := range tf {
						if t.Num == 1 && t.WireType == proto.WireBytes {
							bundledTools = append(bundledTools, string(t.Bytes))
						}
					}
				}
			}
		}
	}
	return decls, serverID, bundledTools
}

func TestNativeModeParksResumesAndKeepsBuiltInToolsDisabled(t *testing.T) {
	base := newFakeRobinClient()
	fake := &fakeNativeRobinClient{fakeRobinClient: base}
	var submitted []nativeToolResult
	var mu sync.Mutex
	fake.onNative = func(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "thought", Delta: "Thinking about tools\n"})
		turn.emit(nativeEvent{
			Kind: "tool_calls",
			ToolCalls: []nativeToolCall{
				{ID: "call_1", Name: "read", ArgsJSON: `{"path":"a.txt"}`},
				{ID: "call_2", Name: "bash", ArgsJSON: `{"cmd":"ls"}`},
			},
		})
		turn.setSnapshot(conversationSnapshot{CID: "c_native_1", RID: "r_native_1", RCID: "rc_native_1"})
		results := <-turn.results
		mu.Lock()
		submitted = append([]nativeToolResult(nil), results...)
		mu.Unlock()
		turn.emit(nativeEvent{Kind: "text", Delta: "Final answer: ok"})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{
			ConversationID: "c_native_1",
			RequestID:      "r_native_1",
			ResponseID:     "rc_native_2",
			Text:           "Final answer: ok",
			TreeCompleted:  true,
			Terminal:       true,
		}})
	}

	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()

	tools := []map[string]any{
		{
			"type": "function",
			"function": map[string]any{
				"name":        "read",
				"description": "Read a file",
				"parameters": map[string]any{
					"type":       "object",
					"properties": map[string]any{"path": map[string]any{"type": "string"}},
					"required":   []string{"path"},
				},
			},
		},
		{
			"type": "function",
			"function": map[string]any{
				"name":        "bash",
				"description": "Run a command",
				"parameters": map[string]any{
					"type":       "object",
					"properties": map[string]any{"cmd": map[string]any{"type": "string"}},
					"required":   []string{"cmd"},
				},
			},
		},
	}

	// Turn 1: new native turn parks on tool_calls and emits private zproxy_session.
	rec1 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":       testCred(),
		"model":         "gemini-4-neon",
		"native_tools":  true,
		"tools":         tools,
		"tool_choice":   "auto",
		"include_usage": true,
		"session_ttl_ms": 1800000,
		"prompt":        "read a.txt and list files",
	})
	if rec1.Code != http.StatusOK {
		t.Fatalf("turn1 status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	body1 := rec1.Body.String()
	if !strings.Contains(body1, "data: [DONE]") {
		t.Fatalf("turn1 missing [DONE]: %s", body1)
	}
	if !strings.Contains(body1, `"reasoning_content":"Thinking about tools\n"`) {
		t.Fatalf("turn1 missing live reasoning_content: %s", body1)
	}
	chunks1 := parseSSEJSON(body1)
	turnID, calls1, finishes1, usage1 := collectSSEToolCalls(chunks1)
	if len(calls1) != 2 {
		t.Fatalf("turn1 expected 2 tool_calls, got %#v\nbody=%s", calls1, body1)
	}
	if calls1[0]["id"] != "call_1" || calls1[1]["id"] != "call_2" {
		t.Fatalf("unexpected call ids: %#v", calls1)
	}
	if calls1[0]["function"].(map[string]any)["name"] != "read" || calls1[1]["function"].(map[string]any)["name"] != "bash" {
		t.Fatalf("unexpected call names: %#v", calls1)
	}
	if len(finishes1) == 0 || finishes1[0] != "tool_calls" {
		t.Fatalf("expected finish_reason=tool_calls, got %v", finishes1)
	}
	if usage1 == nil || usage1["prompt_tokens"].(float64) <= 0 {
		t.Fatalf("expected usage on parked response, got %#v", usage1)
	}
	if turnID == "" {
		t.Fatalf("missing SSE turn id")
	}

	calls := fake.calls()
	if len(calls) != 1 {
		t.Fatalf("expected 1 StartNativeTurn call, got %d", len(calls))
	}
	p := calls[0]
	if !p.AgentTask || !p.TargetIsLocalSession {
		t.Fatalf("expected AgentTask+TargetIsLocalSession, got %+v", p)
	}
	if p.TargetDeviceID != "DEV-1111" || p.TargetDesktopInfoRaw == nil {
		t.Fatalf("missing target device info: %+v", p)
	}
	decls, srvID, bundledTools := decodeDesktopInfoNames(p.TargetDesktopInfoRaw)
	if strings.Join(decls, ",") != "list_mcp,execute_mcp" {
		t.Fatalf("desktop ToolDeclarations must expose only MCP bridge, got %v", decls)
	}
	if srvID != "omp" || strings.Join(bundledTools, ",") != "read,bash" {
		t.Fatalf("desktop BundledMcp mismatch: server=%q tools=%v", srvID, bundledTools)
	}
	fields, err := proto.ParseFields(p.TargetDesktopInfoRaw)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range fields {
		if f.Num == 3 || f.Num == 9 || (f.Num == 8 && f.Varint != 0) {
			t.Fatalf("MCP-only device advertised desktop access in field %d", f.Num)
		}
	}
	if !strings.Contains(string(p.TargetDesktopInfoRaw), `MCP server "omp"`) || !strings.Contains(string(p.TargetDesktopInfoRaw), "Built-in server and desktop tools are unavailable") {
		t.Fatalf("desktop bootstrap missing clean omp tool instruction")
	}
	if strings.Contains(p.Text, "[Native Tool Execution Reminder]") {
		t.Fatalf("prompt must not inject redundant reminder text: %s", p.Text)
	}
	var parkedSession map[string]any
	for _, chunk := range chunks1 {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedSession = s
		}
	}
	parkedTurnID, _ := parkedSession["parked_turn_id"].(string)
	if parkedTurnID == "" || parkedTurnID != turnID {
		t.Fatalf("expected parked_turn_id=%q in zproxy_session, got %#v", turnID, parkedSession)
	}

	// Turn 2: resume parked turn with tool_results delivered by JS Prefix Trie.
	rec2 := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":         testCred(),
		"model":           "gemini-4-neon",
		"native_tools":    true,
		"tools":           tools,
		"tool_choice":     "auto",
		"include_usage":   true,
		"session_ttl_ms":  1800000,
		"parked_turn_id":  parkedTurnID,
		"tool_results": []map[string]any{
			{"call_id": "call_1", "content": "file-content"},
			{"call_id": "call_2", "content": "file2"},
		},
		"prompt": "",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("turn2 status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	body2 := rec2.Body.String()
	if !strings.Contains(body2, "Final answer: ok") || !strings.Contains(body2, "data: [DONE]") {
		t.Fatalf("turn2 missing final answer/[DONE]: %s", body2)
	}
	chunks2 := parseSSEJSON(body2)
	_, _, finishes2, usage2 := collectSSEToolCalls(chunks2)
	if len(finishes2) == 0 || finishes2[0] != "stop" {
		t.Fatalf("expected finish_reason=stop on resumed final, got %v", finishes2)
	}
	if usage2 == nil {
		t.Fatalf("expected usage on resumed final")
	}
	details, _ := usage2["prompt_tokens_details"].(map[string]any)
	if details == nil || details["cached_tokens"].(float64) <= 0 {
		t.Fatalf("expected cached_tokens > 0 on continuation, got %#v", usage2)
	}
	if len(fake.calls()) != 1 {
		t.Fatalf("resume must reuse parked turn, got %d native turns", len(fake.calls()))
	}
	mu.Lock()
	gotResults := append([]nativeToolResult(nil), submitted...)
	mu.Unlock()
	if len(gotResults) != 2 || gotResults[0].CallID != "call_1" || gotResults[0].Content != "file-content" || gotResults[1].Content != "file2" {
		t.Fatalf("unexpected submitted results: %+v", gotResults)
	}
}

func TestNativeTextOnlyForkDoesNotClaimParkedTools(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	w := newWorker(func(cred accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	turn := newNativeTurnSession(t.Context())
	defer turn.markClosed()
	tools := json.RawMessage(`[{"type":"function","function":{"name":"read"}}]`)
	batch := &nativeBatch{turn: turn, calls: []nativeToolCall{{ID: "r", Name: "read"}}}
	w.sessions.putParked("turn-parked-1", parkedEntry{
		batch: batch, modelID: "gemini-4-neon", accountHandle: testCred().Handle, contextTokens: 12,
	}, time.Minute)

	// Text-only requests (with or without tool_choice=none) omit parked_turn_id, so
	// they start an isolated native turn and never claim the parked batch.
	for _, choice := range []string{"none", "auto"} {
		payload := map[string]any{
			"account":      testCred(),
			"model":        "gemini-4-neon",
			"native_tools": true,
			"tool_choice":  choice,
			"prompt":       "isolated branch text",
		}
		if choice != "none" {
			payload["tools"] = tools
		}
		rec := doWorkerJSON(t, w, "POST", "/chat", payload)
		wantText := "hello world"
		if choice == "auto" {
			wantText = "default native answer"
		}
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), wantText) || batch.claimed.Load() {
			t.Fatalf("%s fork took over the parked stream: %d %s", choice, rec.Code, rec.Body.String())
		}
		var p proto.ChatQueryParams
		if choice == "auto" {
			if len(fake.calls()) == 0 {
				t.Fatalf("expected native turn call for auto branch")
			}
			p = fake.calls()[len(fake.calls())-1]
			if !p.AgentTask {
				t.Fatalf("auto branch should be a fresh native turn: %+v", p)
			}
		} else {
			if len(fake.streamCalls) == 0 {
				t.Fatalf("expected plain stream call for none branch")
			}
			p = fake.streamCalls[len(fake.streamCalls)-1]
			if !p.AgentTask || !p.TargetIsLocalSession {
				t.Fatalf("none branch in mac mode must still forbid AgentTask=false: %+v", p)
			}
			decls, srvID, bundled := decodeDesktopInfoNames(p.TargetDesktopInfoRaw)
			if len(decls) != 0 || srvID != "" || len(bundled) != 0 || strings.Contains(string(p.TargetDesktopInfoRaw), "AGENTS.md") {
				t.Fatalf("none branch must remain toolless without MCP declarations: decls=%v srv=%q bundled=%v", decls, srvID, bundled)
			}
		}
		if p.ConversationID != "" || !strings.Contains(p.Text, "isolated branch text") || strings.Contains(p.Text, "<invoke") || strings.Contains(p.Text, "<|im_start|>") {
			t.Fatalf("incorrect isolated transcript: %q", p.Text)
		}
	}

	// Parked entry remains available until explicitly resumed with its parked_turn_id.
	if _, ok := w.sessions.claimParked("turn-parked-1", testCred().Handle, "gemini-4-neon"); !ok {
		t.Fatalf("parked turn was unexpectedly consumed by text-only requests")
	}

	// Validation: legacy functions rejected in native mode (unknown JSON field).
	bad := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":      testCred(),
		"model":        "gemini-4-neon",
		"native_tools": true,
		"functions":    []map[string]any{{"name": "legacy"}},
		"prompt":       "hi",
	})
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for legacy functions in native mode, got %d", bad.Code)
	}
}

func TestNativeConcurrentResumeIsolatedFromOwner(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	turn := newNativeTurnSession(ctx)
	defer turn.markClosed()
	tools := json.RawMessage(`[{"type":"function","function":{"name":"read"}}]`)
	batch := &nativeBatch{turn: turn, calls: []nativeToolCall{{ID: "r", Name: "read"}}}
	w.sessions.putParked("turn-owner-1", parkedEntry{
		batch: batch, accountHandle: testCred().Handle, modelID: "gemini-4-neon", contextTokens: 8,
	}, time.Minute)

	ownerPayload := map[string]any{
		"account":        testCred(),
		"model":          "gemini-4-neon",
		"native_tools":   true,
		"tools":          tools,
		"parked_turn_id": "turn-owner-1",
		"tool_results": []map[string]any{
			{"call_id": "r", "content": "file body"},
		},
		"prompt": "",
	}
	data, err := json.Marshal(ownerPayload)
	if err != nil {
		t.Fatal(err)
	}
	owner := make(chan string, 1)
	go func() {
		r := httptest.NewRequestWithContext(ctx, "POST", "/chat", bytes.NewReader(data))
		out := httptest.NewRecorder()
		w.ServeHTTP(out, r)
		owner <- out.Body.String()
	}()
	select {
	case results := <-turn.results:
		if len(results) != 1 || results[0].Content != "file body" {
			t.Fatalf("results: %v", results)
		}
	case <-ctx.Done():
		t.Fatal("owner failed to submit results")
	}
	// Second concurrent resume with the same parked_turn_id must get 409 parked_gone.
	dup := doWorkerJSON(t, w, "POST", "/chat", ownerPayload)
	if dup.Code != http.StatusConflict || !strings.Contains(dup.Body.String(), "parked_gone") {
		t.Fatalf("expected 409 parked_gone for duplicate parked resume, got %d %s", dup.Code, dup.Body.String())
	}
	// Independent fresh request runs without touching the live parked turn.
	fork := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "tools": tools, "prompt": "fresh question",
	})
	if fork.Code != 200 || !strings.Contains(fork.Body.String(), "default native answer") {
		t.Fatalf("expected isolated history branch: %d %s", fork.Code, fork.Body.String())
	}
	turn.emit(nativeEvent{Kind: "text", Delta: "owner answer"})
	turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{Text: "owner answer", Terminal: true}})
	if got := <-owner; !strings.Contains(got, "owner answer") || !strings.Contains(got, "[DONE]") {
		t.Fatalf("owner lost response: %s", got)
	}
}

func TestNativeActionCardAfterParallelResults(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "tool_calls", ToolCalls: []nativeToolCall{{ID: "a", Name: "read", ArgsJSON: "{}"}, {ID: "b", Name: "read", ArgsJSON: "{}"}}})
		select {
		case <-turn.results:
		case <-turn.ctx.Done():
			return
		}
		turn.emit(nativeEvent{Kind: "thought", Delta: "Encountering policy denials on your tool request"})
		for _, part := range []string{" \nhttp://googleusercontent.com/act", "ion_card_content/16118733071317527242"} {
			turn.emit(nativeEvent{Kind: "text", Delta: part})
		}
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{Terminal: true, Text: "http://googleusercontent.com/action_card_content/16118733071317527242"}})
	}
	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	first := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "prompt": "inspect",
		"tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "read"}}},
	})
	id, calls, _, _ := collectSSEToolCalls(parseSSEJSON(first.Body.String()))
	if len(calls) != 2 {
		t.Fatal(first.Body.String())
	}
	var parkedID string
	for _, chunk := range parseSSEJSON(first.Body.String()) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedID, _ = s["parked_turn_id"].(string)
		}
	}
	if parkedID == "" || parkedID != id {
		t.Fatalf("missing parked_turn_id: %s", first.Body.String())
	}
	body := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account":        testCred(),
		"model":          "gemini-4-neon",
		"native_tools":   true,
		"parked_turn_id": parkedID,
		"tool_results": []map[string]any{
			{"call_id": "a", "content": "1"},
			{"call_id": "b", "content": "2"},
		},
		"prompt": "",
	}).Body.String()
	if len(fake.calls()) != 1 || !strings.Contains(body, `"action_card":"cancel"`) || strings.Contains(body, "发送新消息将取消") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") || !strings.Contains(body, `"finish_reason":"stop"`) {
		t.Fatalf("resumed failure: %s", body)
	}
}

func TestNativeMCPDispatch(t *testing.T) {
	_, calls, err := parseNativeToolFrame([]proto.RemoteFunctionCall{
		{Name: "execute_mcp", Args: map[string]any{"ToolName": "read"}},
		{Name: "execute_mcp", Args: map[string]any{"ToolName": "read", "ServerName": "foreign"}},
		{Name: "execute_mcp", Args: map[string]any{"ToolName": "other"}},
		{Name: "read_file"},
	}, []nativeToolSpec{{Name: "read"}}, 0)
	if err != nil || len(calls) != 1 || calls[0].Name != "read" {
		t.Fatalf("unexpected dispatch: %v %v", calls, err)
	}
}

func TestGeminiCardOpening(t *testing.T) {
	for _, id := range []string{"10505484753594350631", "5241670852502206019", "16118733071317527242", "82ce50aa-58b4-4227-8570-3740a5e5f310"} {
		t.Run(id, func(t *testing.T) {
			fake := newFakeRobinClient()
			fake.streamHandler = func(_ context.Context, _ proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
				for _, part := range []string{"\n  http://googleusercontent.com/", "action_card_content/", id} {
					if err := emit(streamEvent{TextDelta: part}); err != nil {
						return nil, err
					}
				}
				return &streamFinal{Terminal: true}, nil
			}
			w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
			defer w.closeAll()
			rec := doWorkerJSON(t, w, "POST", "/chat", map[string]any{"account": testCred(), "model": "gemini-4-neon", "messages": []map[string]any{{"role": "user", "content": "inspect"}}})
			if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"action_card":"cancel"`) || !strings.Contains(rec.Body.String(), "[DONE]") || strings.Contains(rec.Body.String(), id) || len(fake.streamCalls) != 1 {
				t.Fatalf("action card: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	quote := "The URL http://googleusercontent.com/action_card_content/123 is an example."
	if isActionCard(quote) || looksLikeFailureReply(quote) {
		t.Fatal("normal prose rejected")
	}
}

func TestNativeThoughtOnlyIsNotSuccessful(t *testing.T) {
	fake := &fakeNativeRobinClient{fakeRobinClient: newFakeRobinClient()}
	fake.onNative = func(_ context.Context, _ proto.ChatQueryParams, _ []nativeToolSpec, turn *nativeTurnSession) {
		turn.emit(nativeEvent{Kind: "thought", Delta: "progress\n"})
		turn.emit(nativeEvent{Kind: "done", Final: &streamFinal{Terminal: true, Thoughts: "progress"}})
	}
	w := newWorker(func(accountCredentials) (robinClient, error) { return fake, nil })
	defer w.closeAll()
	body := doWorkerJSON(t, w, "POST", "/chat", map[string]any{"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "tools": []map[string]any{{"type": "function", "function": map[string]string{"name": "read"}}}, "messages": []map[string]any{{"role": "user", "content": "inspect"}}}).Body.String()
	if strings.Count(body, "progress") != 1 || strings.Contains(body, "[DONE]") || strings.Contains(body, `"finish_reason":"stop"`) {
		t.Fatalf("accepted empty reply: %s", body)
	}
}

func writeNativeTestProcessQueryIdentifiers(w http.ResponseWriter, cid, rid string) {
	ids := proto.NewBuilder()
	ids.AppendString(1, cid)
	ids.AppendString(2, rid)
	root := proto.NewBuilder()
	root.AppendMessage(1014, ids.Bytes())
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

func writeNativeTestProcessQueryText(w http.ResponseWriter, rcid, text string) {
	mr := proto.NewBuilder()
	mr.AppendString(1, rcid)
	disp := proto.NewBuilder()
	disp.AppendString(1, text)
	mr.AppendMessage(2, disp.Bytes())
	cgr := proto.NewBuilder()
	cgr.AppendMessage(1, mr.Bytes())
	cgr.AppendInt32(9, 2)
	ext := proto.NewBuilder()
	ext.AppendMessage(1, cgr.Bytes())
	root := proto.NewBuilder()
	root.AppendMessage(1003, ext.Bytes())
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

func writeNativeTestRemoteFunctionCall(w http.ResponseWriter, name, id string, args map[string]any) {
	call := proto.NewBuilder()
	call.AppendString(1, name)
	call.AppendString(2, id)
	if args != nil {
		call.AppendMessage(3, proto.EncodeStruct(args))
	}
	wrapper := proto.NewBuilder()
	wrapper.AppendMessage(1, call.Bytes())
	root := proto.NewBuilder()
	root.AppendMessage(2, wrapper.Bytes())
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

func writeNativeTestConnectAck(w http.ResponseWriter, cid string) {
	ack := proto.NewBuilder()
	ack.AppendBool(1, true)
	ack.AppendString(2, cid)
	root := proto.NewBuilder()
	root.AppendMessage(1, ack.Bytes())
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

func writeNativeTestSessionComplete(w http.ResponseWriter) {
	root := proto.NewBuilder()
	root.AppendMessage(3, nil)
	_, _ = w.Write(frameGRPC(root.Bytes()))
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
}

// Use the actual HTTP/2 tool stream for /chat; only account discovery is offline.
type nativeLoopClient struct {
	*fakeRobinClient
	client *realRobinClient
}

func (c *nativeLoopClient) StartNativeTurn(ctx context.Context, p proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	return c.client.StartNativeTurn(ctx, p, tools)
}

func TestNativeMixedParallelFrame(t *testing.T) {
	frame := []proto.RemoteFunctionCall{
		{Name: "execute_mcp", Args: map[string]any{"ServerName": "omp", "ToolName": "read"}},
		{Name: "run_command", ID: "blocked"},
		{Name: "execute_mcp", Args: map[string]any{"ServerName": "omp", "ToolName": "glob"}},
	}
	parsed, calls, err := parseNativeToolFrame(frame, []nativeToolSpec{{Name: "read"}, {Name: "glob"}}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(calls) != 2 || calls[0].Name != "read" || calls[1].Name != "glob" || calls[0].ID == calls[1].ID {
		t.Fatalf("calls: %+v", calls)
	}
	if parsed.slots[1].callIndex != -1 || !strings.Contains(string(parsed.slots[1].response.Response["error"].(string)), "disabled") {
		t.Fatalf("blocked builtin slot: %+v", parsed.slots[1])
	}
	results := []nativeToolResult{{CallID: calls[0].ID, Content: "first"}, {CallID: calls[1].ID, Content: "second"}}
	filled, err := fillNativeBatchResponses([]nativeBatchFrame{parsed}, calls, results)
	if err != nil {
		t.Fatal(err)
	}
	if len(filled) != 1 || len(filled[0]) != 3 {
		t.Fatalf("filled: %+v", filled)
	}
	for i, want := range []string{"first", "disabled", "second"} {
		if !strings.Contains(string(proto.EncodeStruct(filled[0][i].Response)), want) {
			t.Fatalf("slot %d: want %q, got %+v", i, want, filled[0][i].Response)
		}
	}
}

func TestNativeBackToBackFramesKeepEachPublishedBatch(t *testing.T) {
	answered := make(chan struct{})
	var queries atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/grpc")
		switch r.URL.Path {
		case pathProcessQuery:
			queries.Add(1)
			writeNativeTestProcessQueryIdentifiers(w, "c_batch", "r_batch")
			select {
			case <-answered:
				writeNativeTestProcessQueryText(w, "rc_final", "All three completed.")
			case <-r.Context().Done():
			}
		case pathExecuteRemoteTools:
			if _, err := readGRPCFrame(r.Body); err != nil {
				t.Error(err)
				return
			}
			writeNativeTestConnectAck(w, "c_batch")
			call := func(name string) map[string]any {
				return map[string]any{"ServerName": "omp", "ToolName": name, "Arguments": map[string]any{"path": name + ".txt"}}
			}
			// Three back-to-back frames must surface as ONE parallel tool_calls response.
			writeNativeTestRemoteFunctionCall(w, "execute_mcp", "", call("read"))
			writeNativeTestRemoteFunctionCall(w, "execute_mcp", "", call("glob"))
			writeNativeTestRemoteFunctionCall(w, "client:execute_mcp", "last-id", call("grep"))
			for i, want := range []string{"result-read", "result-glob", "result-grep"} {
				frame, err := readGRPCFrame(r.Body)
				if err != nil {
					t.Error(err)
					return
				}
				if !strings.Contains(string(frame), want) || (i == 2 && !strings.Contains(string(frame), "last-id")) {
					t.Errorf("reply %d: expected %s, got %q", i, want, frame)
				}
			}
			writeNativeTestSessionComplete(w)
			close(answered)
		default:
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()
	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatal(err)
	}
	cli.baseURL, cli.h2Client, cli.expiry = srv.URL, srv.Client(), time.Now().Add(time.Hour)
	w := newWorker(func(accountCredentials) (robinClient, error) {
		return &nativeLoopClient{newFakeRobinClient(), cli}, nil
	})
	defer w.closeAll()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	names := []string{"read", "glob", "grep"}
	var tools []map[string]any
	for _, name := range names {
		tools = append(tools, map[string]any{"type": "function", "function": map[string]string{"name": name}})
	}
	request := func(anchor map[string]any, prompt string) *httptest.ResponseRecorder {
		data, err := json.Marshal(map[string]any{
			"account": testCred(), "model": "gemini-4-neon", "tools": tools, "native_tools": true,
			"include_usage": true, "session_anchor": anchor, "prompt": prompt,
		})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequestWithContext(ctx, "POST", "/chat", bytes.NewReader(data))
		rec := httptest.NewRecorder()
		w.ServeHTTP(rec, r)
		return rec
	}
	rec := request(nil, "inspect")
	body := rec.Body.String()
	_, calls, finishes, usage := collectSSEToolCalls(parseSSEJSON(body))
	if rec.Code != 200 || len(calls) != 3 || strings.Join(finishes, ",") != "tool_calls" || usage == nil {
		t.Fatalf("expected one parallel response with 3 calls, got %d: %s", rec.Code, body)
	}
	for i, name := range names {
		if calls[i]["function"].(map[string]any)["name"] != name {
			t.Fatalf("call %d name: %#v", i, calls[i])
		}
	}
	var parkedID string
	for _, chunk := range parseSSEJSON(body) {
		if s, ok := chunk["zproxy_session"].(map[string]any); ok {
			parkedID, _ = s["parked_turn_id"].(string)
		}
	}
	if parkedID == "" {
		t.Fatalf("missing parked_turn_id: %s", body)
	}
	// Missing one result must be rejected without consuming the batch.
	missing := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "tools": tools,
		"parked_turn_id": parkedID,
		"tool_results": []map[string]any{
			{"call_id": calls[1]["id"], "content": "result-glob"},
			{"call_id": calls[2]["id"], "content": "result-grep"},
		},
		"prompt": "",
	})
	if missing.Code != 400 || !strings.Contains(missing.Body.String(), "incomplete native tool batch") {
		t.Fatalf("missing result: %d %s", missing.Code, missing.Body.String())
	}
	// Complete results in canonical call order; worker maps by call id and replies in original frame order.
	results := make([]map[string]any, 0, len(calls))
	for i, name := range names {
		results = append(results, map[string]any{"call_id": calls[i]["id"], "content": "result-" + name})
	}
	final := doWorkerJSON(t, w, "POST", "/chat", map[string]any{
		"account": testCred(), "model": "gemini-4-neon", "native_tools": true, "tools": tools,
		"parked_turn_id": parkedID,
		"tool_results":   results,
		"prompt":         "",
	})
	if final.Code != 200 || !strings.Contains(final.Body.String(), "All three completed.") || !strings.Contains(final.Body.String(), "[DONE]") || queries.Load() != 1 {
		t.Fatalf("queries=%d final=%d %s", queries.Load(), final.Code, final.Body.String())
	}
}

func TestRealRobinNativeLoopbackHandlesListMcpExecuteMcpAndBlocksBuiltins(t *testing.T) {
	var (
		mu               sync.Mutex
		toolResultFrames [][]byte
		blockedOK        = make(chan struct{})
		blockedOnce      sync.Once
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			writeNativeTestProcessQueryIdentifiers(w, "c_loop", "r_loop")
			<-blockedOK
			writeNativeTestProcessQueryText(w, "rc_loop", "Done.")
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			_, _ = readGRPCFrame(r.Body) // connect request
			writeNativeTestConnectAck(w, "c_loop")
			if fl != nil {
				fl.Flush()
			}
			// 1) list_mcp must be answered internally by the worker.
			writeNativeTestRemoteFunctionCall(w, "list_mcp", "", nil)
			res1, err := readGRPCFrame(r.Body)
			if err != nil {
				t.Errorf("read list_mcp result: %v", err)
				return
			}
			mu.Lock()
			toolResultFrames = append(toolResultFrames, res1)
			mu.Unlock()

			// 2) Only the declared MCP call reaches the client.
			writeNativeTestRemoteFunctionCall(w, "execute_mcp", "", map[string]any{
				"ServerName": "omp",
				"ToolName":   "read",
				"Arguments":  map[string]any{"path": "x.txt"},
			})
			res2, err := readGRPCFrame(r.Body)
			if err != nil {
				t.Errorf("read execute_mcp result: %v", err)
				return
			}
			mu.Lock()
			toolResultFrames = append(toolResultFrames, res2)
			mu.Unlock()

			// 3) built-in desktop tool must be rejected without surfacing a tool_call.
			writeNativeTestRemoteFunctionCall(w, "run_command", "", map[string]any{"command": "rm -rf /"})
			res3, err := readGRPCFrame(r.Body)
			if err != nil {
				t.Errorf("read blocked builtin result: %v", err)
				return
			}
			mu.Lock()
			toolResultFrames = append(toolResultFrames, res3)
			mu.Unlock()
			blockedOnce.Do(func() { close(blockedOK) })
			writeNativeTestSessionComplete(w)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatalf("newRealRobinClient: %v", err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 2 * time.Second
	cli.postTreeTimeout = 200 * time.Millisecond

	tools := []nativeToolSpec{
		{Name: "read", Description: "Read file", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}}},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	turn, err := cli.StartNativeTurn(ctx, proto.ChatQueryParams{Text: "read x.txt"}, tools)
	if err != nil {
		t.Fatalf("StartNativeTurn: %v", err)
	}

	var gotCall *nativeToolCall
	var gotText string
	deadline := time.After(4 * time.Second)
	for gotCall == nil || gotText == "" {
		select {
		case ev, ok := <-turn.events:
			if !ok {
				t.Fatalf("turn events closed before tool_call/text: call=%+v text=%q", gotCall, gotText)
			}
			switch ev.Kind {
			case "tool_calls":
				if len(ev.ToolCalls) != 1 {
					t.Fatalf("expected 1 execute_mcp call surfaced, got %+v", ev.ToolCalls)
				}
				c := ev.ToolCalls[0]
				gotCall = &c
				if !turn.submitResults([]nativeToolResult{{CallID: c.ID, Content: "file-body"}}) {
					t.Fatalf("submitResults failed")
				}
			case "text":
				gotText += ev.Delta
			case "error":
				t.Fatalf("unexpected native turn error: %v", ev.Err)
			}
		case <-deadline:
			t.Fatalf("timed out waiting for tool_call and final text (call=%+v text=%q)", gotCall, gotText)
		}
	}
	if gotCall.Name != "read" || gotCall.ArgsJSON != `{"path":"x.txt"}` {
		t.Fatalf("unexpected tool call: %+v", gotCall)
	}
	// Drain until done.
	for {
		select {
		case ev, ok := <-turn.events:
			if !ok {
				goto drained
			}
			if ev.Kind == "error" {
				t.Fatalf("unexpected error after submit: %v", ev.Err)
			}
			if ev.Kind == "text" {
				gotText += ev.Delta
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out draining done")
		}
	}
drained:
	if gotText != "Done." {
		t.Fatalf("unexpected final text %q", gotText)
	}
	mu.Lock()
	frames := append([][]byte(nil), toolResultFrames...)
	mu.Unlock()
	if len(frames) != 3 {
		t.Fatalf("expected 3 tool result frames (list_mcp, execute_mcp, blocked builtin), got %d", len(frames))
	}
	if !strings.Contains(string(frames[0]), "mcp_servers") || !strings.Contains(string(frames[0]), "read") {
		t.Fatalf("list_mcp result missing omp server/tool schema: %x", frames[0])
	}
	if !strings.Contains(string(frames[1]), "file-body") {
		t.Fatalf("execute_mcp result missing submitted tool output: %x", frames[1])
	}
	if !strings.Contains(string(frames[2]), "disabled") {
		t.Fatalf("builtin tool rejection missing disabled message: %x", frames[2])
	}
}

func TestRealRobinNativeContinuationHandlesStaleSessionComplete(t *testing.T) {
	var bidiAttempts atomic.Int32
	var sawRIDBeforeFirstBidi atomic.Bool
	ridSent := make(chan struct{})
	toolDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			// Echo existing CID before RequestID arrives, matching real Robin continuation framing.
			writeNativeTestProcessQueryIdentifiers(w, "c_cont", "")
			if fl != nil {
				fl.Flush()
			}
			time.Sleep(40 * time.Millisecond)
			writeNativeTestProcessQueryIdentifiers(w, "c_cont", "r_turn2")
			if fl != nil {
				fl.Flush()
			}
			close(ridSent)
			<-toolDone
			writeNativeTestProcessQueryText(w, "rc_turn2", "Approved and executed.")
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			_, _ = readGRPCFrame(r.Body) // connect request
			attempt := bidiAttempts.Add(1)
			if attempt == 1 {
				select {
				case <-ridSent:
					sawRIDBeforeFirstBidi.Store(true)
				default:
				}
				// Simulate catching a leftover SessionComplete from Turn 1.
				writeNativeTestConnectAck(w, "c_cont")
				writeNativeTestSessionComplete(w)
				if fl != nil {
					fl.Flush()
				}
				return
			}
			writeNativeTestConnectAck(w, "c_cont")
			if fl != nil {
				fl.Flush()
			}
			writeNativeTestRemoteFunctionCall(w, "execute_mcp", "call_2", map[string]any{
				"ServerName": "omp",
				"ToolName":   "bash",
				"Arguments":  map[string]any{"command": "git status"},
			})
			if _, err := readGRPCFrame(r.Body); err != nil {
				t.Errorf("read execute_mcp result: %v", err)
				return
			}
			writeNativeTestSessionComplete(w)
			close(toolDone)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatal(err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 3 * time.Second
	cli.postTreeTimeout = 200 * time.Millisecond

	tools := []nativeToolSpec{{Name: "bash", Description: "Run shell command", Parameters: map[string]any{"type": "object"}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	turn, err := cli.StartNativeTurn(ctx, proto.ChatQueryParams{
		Text:             "同意，允许执行刚才的操作，继续。",
		ConversationID:   "c_cont",
		ParentRequestID:  "r_turn1",
		ParentResponseID: "rc_turn1",
	}, tools)
	if err != nil {
		t.Fatal(err)
	}
	var gotCall *nativeToolCall
	var gotText string
	for {
		select {
		case ev, ok := <-turn.events:
			if !ok {
				goto finished
			}
			switch ev.Kind {
			case "tool_calls":
				c := ev.ToolCalls[0]
				gotCall = &c
				if !turn.submitResults([]nativeToolResult{{CallID: c.ID, Content: "clean"}}) {
					t.Fatal("submitResults failed")
				}
			case "text":
				gotText += ev.Delta
			case "error":
				t.Fatalf("unexpected error: %v", ev.Err)
			}
		case <-time.After(4 * time.Second):
			t.Fatalf("timed out waiting for continuation turn (call=%+v text=%q)", gotCall, gotText)
		}
	}
finished:
	if !sawRIDBeforeFirstBidi.Load() {
		t.Fatal("expected continuation turn to wait for new RequestID before connecting ExecuteRemoteTools")
	}
	if bidiAttempts.Load() != 2 {
		t.Fatalf("expected 1 reconnect after stale SessionComplete, got %d bidi attempts", bidiAttempts.Load())
	}
	if gotCall == nil || gotCall.Name != "bash" || gotText != "Approved and executed." {
		t.Fatalf("unexpected continuation outcome: call=%+v text=%q", gotCall, gotText)
	}
}

func TestRealRobinNativeReconnectsBidiAfterNotFoundAndIdleEOF(t *testing.T) {
	origBase := bidiProactiveRetryBase
	bidiProactiveRetryBase = 10 * time.Millisecond
	t.Cleanup(func() { bidiProactiveRetryBase = origBase })

	var bidiAttempts atomic.Int32
	toolDone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case pathProcessQuery:
			w.Header().Set("Content-Type", "application/grpc")
			w.WriteHeader(http.StatusOK)
			fl, _ := w.(http.Flusher)
			writeNativeTestProcessQueryIdentifiers(w, "c_reconn", "r_1")
			if fl != nil {
				fl.Flush()
			}
			<-toolDone
			writeNativeTestProcessQueryText(w, "rc_1", "Recovered after bidi reconnect.")
		case pathExecuteRemoteTools:
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Type", "application/grpc")
			_, _ = readGRPCFrame(r.Body) // connect request
			attempt := bidiAttempts.Add(1)
			switch attempt {
			case 1:
				// Simulate NOT_FOUND while huge prompt is still prefilling.
				w.Header().Set("Grpc-Status", "5")
				w.Header().Set("Grpc-Message", "session not ready")
				w.WriteHeader(http.StatusOK)
				return
			case 2:
				// Simulate idle EOF during long thinking.
				w.WriteHeader(http.StatusOK)
				fl, _ := w.(http.Flusher)
				writeNativeTestConnectAck(w, "c_reconn")
				if fl != nil {
					fl.Flush()
				}
				return
			default:
				w.WriteHeader(http.StatusOK)
				fl, _ := w.(http.Flusher)
				writeNativeTestConnectAck(w, "c_reconn")
				if fl != nil {
					fl.Flush()
				}
				writeNativeTestRemoteFunctionCall(w, "execute_mcp", "call_reconn", map[string]any{
					"ServerName": "omp",
					"ToolName":   "bash",
					"Arguments":  map[string]any{"command": "echo ok"},
				})
				if _, err := readGRPCFrame(r.Body); err != nil {
					t.Errorf("read execute_mcp result: %v", err)
					return
				}
				writeNativeTestSessionComplete(w)
				close(toolDone)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cli, err := newRealRobinClient(testCred())
	if err != nil {
		t.Fatal(err)
	}
	cli.baseURL = srv.URL
	cli.h2Client = srv.Client()
	cli.expiry = time.Now().Add(time.Hour)
	cli.midStreamTimeout = 3 * time.Second
	cli.postTreeTimeout = 200 * time.Millisecond

	tools := []nativeToolSpec{{Name: "bash", Description: "Run shell command", Parameters: map[string]any{"type": "object"}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	turn, err := cli.StartNativeTurn(ctx, proto.ChatQueryParams{Text: "large prompt"}, tools)
	if err != nil {
		t.Fatal(err)
	}
	var gotCall *nativeToolCall
	var gotText string
	for {
		select {
		case ev, ok := <-turn.events:
			if !ok {
				goto done
			}
			switch ev.Kind {
			case "tool_calls":
				c := ev.ToolCalls[0]
				gotCall = &c
				if !turn.submitResults([]nativeToolResult{{CallID: c.ID, Content: "ok"}}) {
					t.Fatal("submitResults failed")
				}
			case "text":
				gotText += ev.Delta
			case "error":
				t.Fatalf("unexpected error: %v", ev.Err)
			}
		case <-time.After(4 * time.Second):
			t.Fatalf("timed out waiting for bidi reconnect (attempts=%d call=%+v text=%q)", bidiAttempts.Load(), gotCall, gotText)
		}
	}
done:
	if bidiAttempts.Load() != 3 {
		t.Fatalf("expected 3 bidi attempts (NOT_FOUND + EOF + success), got %d", bidiAttempts.Load())
	}
	if gotCall == nil || gotCall.Name != "bash" || gotText != "Recovered after bidi reconnect." {
		t.Fatalf("unexpected reconnect outcome: call=%+v text=%q", gotCall, gotText)
	}
}
