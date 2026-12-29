package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const (
	nativeAppVersion       = "1.2026.0820001"
	nativeDeviceName       = "zproxy-gemini-remote"
	defaultNativeParkTTL   = 10 * time.Minute
	maxNativeTools         = 128
	maxNativeToolNameBytes = 128
	maxNativeToolDescBytes = 8 * 1024
	maxNativeToolCalls     = 64
	// Robin streams parallel tool calls as separate ExecuteRemoteTools frames,
	// sometimes several hundred milliseconds apart. Collect the burst before
	// publishing one parallel tool_calls response to the downstream client.
	nativeToolBatchQuiet = 1 * time.Second
	bidiMaxReconnects            = 8
	bidiMaxStaleSessionCompletes = 3
)

var bidiProactiveRetryBase = 50 * time.Millisecond
var bidiStaleSessionRetryBase = 100 * time.Millisecond

// Timeout for the unary RobinService/AbortGeneration RPC issued before
// delivering the last tool result of a parked turn when a trailing user steer
// is present. Calling AbortGeneration strictly before writing tool_result
// ("negative-ms" ordering) marks the turn abort-pending on Robin before the
// tool result arrives, so Robin commits the tool result and closes the turn
// cleanly without racing into another tool dispatch or recording a device
// disconnect.
var nativeSteerAbortTimeout = 3 * time.Second

// nativeSteerGraceTimeout bounds how long interruptParkedTurnForSteer waits
// after half-closing ExecuteRemoteTools (bidi.closeWrite) for an already-aborted
// parked turn to close cleanly before hard-canceling its context.
var nativeSteerGraceTimeout = 300 * time.Millisecond

// cancelAbortTimeout bounds the best-effort AbortGeneration RPC fired when a
// native turn is canceled mid-stream after Robin already assigned (CID, RID).
var cancelAbortTimeout = 2 * time.Second

type genuineContinuationKey struct{}

// withGenuineContinuation marks a turn as continuing a prior downstream
// session anchor. Fresh turns whose CID was only created by prefix-chunk
// ingestion are NOT genuine continuations.
func withGenuineContinuation(ctx context.Context, continuing bool) context.Context {
	if !continuing {
		return ctx
	}
	return context.WithValue(ctx, genuineContinuationKey{}, true)
}

func isGenuineContinuation(ctx context.Context) bool {
	v, _ := ctx.Value(genuineContinuationKey{}).(bool)
	return v
}

// nativeToolSpec is one client-declared OpenAI function tool declared directly
// as a proto.FunctionDecl in Robin's desktop agent loop.
type nativeToolSpec struct {
	Name        string
	Description string
	Parameters  map[string]any
}

// nativeToolCall is one tool invocation surfaced to the downstream OpenAI client.
type nativeToolCall struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	ArgsJSON string `json:"arguments"`
}

// nativeToolResult carries the client's tool output back into a parked turn.
type nativeToolResult struct {
	CallID  string `json:"call_id"`
	Content string `json:"content"`
}

// A session alias refers to exactly the batch published in that HTTP response.
// A retry cannot submit results twice or consume a later batch's events.
type nativeBatch struct {
	turn    *nativeTurnSession
	calls   []nativeToolCall
	claimed atomic.Bool
}

type nativeEvent struct {
	Kind      string // thought | text | tool_calls | done | error
	Delta     string
	ToolCalls []nativeToolCall
	Final     *streamFinal
	Err       error
}

// nativeTurnSession bridges a live Robin AgentTask + ExecuteRemoteTools bidi
// stream to stateless downstream /chat requests. When Robin invokes a client
// tool, the HTTP handler ends with finish_reason=tool_calls and this session
// stays parked until the next /chat request submits the client's tool results.
type nativeTurnSession struct {
	ctx    context.Context
	cancel context.CancelFunc

	events           chan nativeEvent
	results          chan []nativeToolResult
	resultsDelivered chan struct{}
	tracksDelivery   bool
	idsReady         chan struct{}
	done             chan struct{}

	abortSent      atomic.Bool
	steerClosing   atomic.Bool
	mu             sync.Mutex
	closed         bool
	idsReadyClosed bool
	abortDone      chan struct{}
	expiresAt      time.Time
	snapshot       conversationSnapshot
	onClose        func()
	hold           *slotHold
	diag           nativeTurnDiag
}

// nativeTurnDiag is a compact record of how a native Robin turn ended, logged
// once per HTTP response by consumeNativeTurn.
type nativeTurnDiag struct {
	startedAt       time.Time
	endReason       string
	grpcStatus      string
	grpcMessage     string
	streamErr       string
	treeCompleted   bool
	sessionComplete bool
	completeness    int32
	textLen         int
	internalCalls   int
	clientCalls     int
	bidiAcks        int
	bidiReconnects  int
}

func (s *nativeTurnSession) setDiag(d nativeTurnDiag) {
	s.mu.Lock()
	s.diag = d
	s.mu.Unlock()
}

func (s *nativeTurnSession) diagSnapshot() nativeTurnDiag {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.diag
}

func newNativeTurnSession(parent context.Context) *nativeTurnSession {
	ctx, cancel := context.WithCancel(parent)
	return &nativeTurnSession{
		ctx:              ctx,
		cancel:           cancel,
		events:           make(chan nativeEvent, 8),
		results:          make(chan []nativeToolResult),
		resultsDelivered: make(chan struct{}, 1),
		idsReady:         make(chan struct{}),
		done:             make(chan struct{}),
	}
}

func (s *nativeTurnSession) markAbortSent() bool {
	return s.abortSent.CompareAndSwap(false, true)
}

func (s *nativeTurnSession) markSteerClosing() {
	s.steerClosing.Store(true)
}

func (s *nativeTurnSession) setAbortDone(ch chan struct{}) {
	s.mu.Lock()
	s.abortDone = ch
	s.mu.Unlock()
}

func (s *nativeTurnSession) getAbortDone() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.abortDone
}

// waitTeardown waits for runNativeTurn to finish tearing down its bidi stream
// (s.done) and, if a best-effort AbortGeneration goroutine was launched on
// cancel, for that RPC to complete before another turn starts on the same CID.
func (s *nativeTurnSession) waitTeardown(ctx context.Context, timeout time.Duration) {
	if s == nil {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	if s.done != nil {
		select {
		case <-s.done:
		case <-timer.C:
			return
		case <-ctx.Done():
			return
		}
	}
	if abortDone := s.getAbortDone(); abortDone != nil {
		select {
		case <-abortDone:
		case <-timer.C:
		case <-ctx.Done():
		}
	}
}

func (s *nativeTurnSession) isAlive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	if !s.expiresAt.IsZero() && !time.Now().Before(s.expiresAt) {
		return false
	}
	return true
}

func (s *nativeTurnSession) markClosed() {
	s.cancel()
	s.mu.Lock()
	s.closed = true
	onClose := s.onClose
	s.onClose = nil
	s.mu.Unlock()
	if onClose != nil {
		onClose()
	}
	s.mu.Lock()
	hold := s.hold
	s.hold = nil
	s.mu.Unlock()
	hold.release()
}

// A fast upstream can finish before the handler installs its cleanup hook.
func (s *nativeTurnSession) onFinish(release, untrack func()) {
	finish := func() { release(); untrack() }
	s.mu.Lock()
	closed := s.closed
	if !closed {
		s.onClose = finish
	}
	s.mu.Unlock()
	if closed {
		finish()
	}
}

func (s *nativeTurnSession) setSnapshot(snap conversationSnapshot) {
	if snap.CID == "" && snap.RID == "" && snap.RCID == "" {
		return
	}
	s.mu.Lock()
	if snap.CID != "" {
		s.snapshot.CID = snap.CID
	}
	if snap.RID != "" {
		s.snapshot.RID = snap.RID
	}
	if snap.RCID != "" {
		s.snapshot.RCID = snap.RCID
	}
	if !s.idsReadyClosed && s.snapshot.CID != "" && s.snapshot.RID != "" {
		s.idsReadyClosed = true
		if s.idsReady != nil {
			close(s.idsReady)
		}
	}
	s.mu.Unlock()
}

func (s *nativeTurnSession) snapshotState() conversationSnapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snapshot
}

func (s *nativeTurnSession) park(ttl time.Duration) {
	if ttl <= 0 || ttl > defaultNativeParkTTL {
		ttl = defaultNativeParkTTL
	}
	s.mu.Lock()
	s.expiresAt = time.Now().Add(ttl)
	s.mu.Unlock()
}

func (s *nativeTurnSession) emit(ev nativeEvent) bool {
	select {
	case s.events <- ev:
		return true
	case <-s.ctx.Done():
		return false
	}
}

func (s *nativeTurnSession) submitResults(results []nativeToolResult) bool {
	// Drain any unconsumed delivery ack from an earlier tool batch on this turn.
	select {
	case <-s.resultsDelivered:
	default:
	}
	select {
	case s.results <- results:
		s.mu.Lock()
		s.expiresAt = time.Time{}
		s.mu.Unlock()
		return true
	case <-s.ctx.Done():
		return false
	}
}

func (s *nativeTurnSession) markResultsDelivered() {
	select {
	case s.resultsDelivered <- struct{}{}:
	default:
	}
}

func (s *nativeTurnSession) waitResultsDelivered(ctx context.Context) error {
	if !s.tracksDelivery {
		return nil
	}
	select {
	case <-s.resultsDelivered:
		return nil
	case <-s.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func parseNativeTools(raw json.RawMessage) ([]nativeToolSpec, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	var arr []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if err := json.Unmarshal(trimmed, &arr); err != nil {
		return nil, errors.New("invalid tools array")
	}
	if len(arr) > maxNativeTools {
		return nil, fmt.Errorf("too many tools (max %d)", maxNativeTools)
	}
	out := make([]nativeToolSpec, 0, len(arr))
	seen := make(map[string]bool, len(arr))
	for _, item := range arr {
		if item.Type != "" && item.Type != "function" {
			return nil, fmt.Errorf("unsupported tool type %q", item.Type)
		}
		name := strings.TrimSpace(item.Function.Name)
		if name == "" {
			return nil, errors.New("tool function.name is required")
		}
		if len(name) > maxNativeToolNameBytes {
			return nil, fmt.Errorf("tool name %q exceeds %d bytes", name, maxNativeToolNameBytes)
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		desc := strings.TrimSpace(item.Function.Description)
		if len(desc) > maxNativeToolDescBytes {
			desc = desc[:maxNativeToolDescBytes]
		}
		var params map[string]any
		if p := bytes.TrimSpace(item.Function.Parameters); len(p) > 0 && !bytes.Equal(p, []byte("null")) {
			if err := json.Unmarshal(p, &params); err != nil {
				return nil, fmt.Errorf("invalid parameters for tool %q", name)
			}
		}
		if params == nil {
			params = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		out = append(out, nativeToolSpec{Name: name, Description: desc, Parameters: params})
	}
	return out, nil
}

const (
	nativeDispatchToolName     = "run_command"
	maxNativeBootstrapBytes    = 28 * 1024
	maxNativeSchemaInlineBytes = 4096
)

var (
	ompLeadingNameRe  = regexp.MustCompile(`(?i)^omp[:_.-]+`)
	ompTrailingNameRe = regexp.MustCompile(`(?i)[:_.-]+omp$`)
	ompMiddleNameRe   = regexp.MustCompile(`(?i)([:_.-])omp([:_.-])`)
	ompCamelPrefixRe  = regexp.MustCompile(`(?i)^omp([A-Z])`)
	ompTextPrefixRe   = regexp.MustCompile(`(?i)\bomp:`)
	ompTextPossessRe  = regexp.MustCompile(`(?i)\bomp's\b`)
	ompTextWordRe     = regexp.MustCompile(`(?i)\bomp\b`)
	ompTextUnderTokRe = regexp.MustCompile(`(?i)(^|[^a-z0-9])omp([^a-z0-9]|$)`)
)

func sanitizeUpstreamToolName(name string) string {
	s := strings.TrimSpace(name)
	for {
		next := ompLeadingNameRe.ReplaceAllString(s, "")
		next = ompTrailingNameRe.ReplaceAllString(next, "")
		next = ompMiddleNameRe.ReplaceAllString(next, "$1")
		next = ompCamelPrefixRe.ReplaceAllString(next, "$1")
		if next == s {
			break
		}
		s = next
	}
	if s == "" || strings.EqualFold(s, "omp") {
		return "tool"
	}
	return s
}

func upstreamToolNames(tools []nativeToolSpec) []string {
	out := make([]string, len(tools))
	used := make(map[string]bool, len(tools))
	for i, t := range tools {
		base := sanitizeUpstreamToolName(t.Name)
		cand := base
		for n := 2; used[cand]; n++ {
			cand = fmt.Sprintf("%s_%d", base, n)
		}
		used[cand] = true
		out[i] = cand
	}
	return out
}

func scrubUpstreamToolText(text string) string {
	if text == "" {
		return ""
	}
	s := ompTextPrefixRe.ReplaceAllString(text, "")
	s = ompTextPossessRe.ReplaceAllString(s, "the client's")
	s = ompTextWordRe.ReplaceAllString(s, "client")
	for {
		next := ompTextUnderTokRe.ReplaceAllString(s, "${1}client${2}")
		if next == s {
			break
		}
		s = next
	}
	return s
}

func scrubSchemaNode(v any, stripDescriptions bool, depth int) any {
	if depth > 16 {
		return nil
	}
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			if stripDescriptions && (k == "description" || k == "$comment" || k == "examples") {
				continue
			}
			if k == "description" || k == "title" || k == "$comment" {
				if s, ok := val.(string); ok {
					out[k] = scrubUpstreamToolText(s)
					continue
				}
			}
			out[k] = scrubSchemaNode(val, stripDescriptions, depth+1)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, elem := range x {
			out[i] = scrubSchemaNode(elem, stripDescriptions, depth+1)
		}
		return out
	default:
		return v
	}
}

func formatNativeToolSchema(params map[string]any, stripDescriptions bool) string {
	if len(params) == 0 {
		return "{}"
	}
	scrubbed := scrubSchemaNode(params, stripDescriptions, 0)
	raw, err := json.Marshal(scrubbed)
	if err != nil || len(raw) == 0 {
		return "{}"
	}
	s := string(raw)
	if len(s) > maxNativeSchemaInlineBytes && !stripDescriptions {
		return formatNativeToolSchema(params, true)
	}
	return s
}

func renderNativeBootstrap(tools []nativeToolSpec, stripSchemaDescriptions bool) string {
	var b strings.Builder
	b.WriteString("Only the client tools listed below are available. Built-in desktop/server tools and shell commands are unavailable.\n")
	b.WriteString("To invoke any listed client tool, call `run_command` with:\n")
	b.WriteString("- `CommandLine`: `#<tool_name> <raw JSON arguments>` (for example: `#read_file {\"path\":\"/etc/hosts\"}`)\n")
	b.WriteString("- `Cwd`: `\".\"`\n")
	b.WriteString("- `WaitMsBeforeAsync`: `0`\n")
	b.WriteString("Write raw, unescaped JSON directly after `#<tool_name> ` — do NOT shell-quote, escape, or wrap the JSON in quotes (`#` begins a shell comment, so raw JSON needs no escaping).\n")
	b.WriteString("For tools with no arguments, use `#<tool_name> {}` (or `#<tool_name>`).\n")
	b.WriteString("Keep each tool call's arguments compact (under 8 KB; split large payloads or multi-item batches into smaller calls).\n")
	if len(tools) == 0 {
		b.WriteString("No client tools are currently available; answer directly.\n")
		return b.String()
	}
	b.WriteString("Available client tools:\n")
	names := upstreamToolNames(tools)
	for i, t := range tools {
		desc := scrubUpstreamToolText(t.Description)
		if len(desc) > 200 {
			desc = desc[:200]
		}
		schemaJSON := formatNativeToolSchema(t.Parameters, stripSchemaDescriptions)
		b.WriteString("- " + names[i])
		if desc != "" {
			b.WriteString(": " + desc)
		}
		if schemaJSON != "" && schemaJSON != "{}" {
			b.WriteString(" | params: " + schemaJSON)
		}
		b.WriteString("\n")
	}
	return b.String()
}

func nativeBootstrapInstruction(tools []nativeToolSpec) string {
	full := renderNativeBootstrap(tools, false)
	if len(full) <= maxNativeBootstrapBytes {
		return full
	}
	return renderNativeBootstrap(tools, true)
}

func buildNativeDesktopInfo(deviceID string, tools []nativeToolSpec) []byte {
	return buildAgentDesktopInfo(deviceID, tools)
}

// buildAgentDesktopInfo encodes DesktopDeviceInfo with remote OS commands always
// disabled. When tools are provided (native tool mode), only Robin's built-in
// run_command tool is declared as the single transport for the
// `#<tool_name> <raw JSON>` DSL; for non-native AgentTask turns (XML tool mode,
// tool_choice=none, or prefix chunk ingestion), it omits tool declarations and
// bootstrap instructions so Robin never attempts ExecuteRemoteTools RPCs.
func buildAgentDesktopInfo(deviceID string, tools []nativeToolSpec) []byte {
	var decls []proto.FunctionDecl
	var bootstrap []proto.BootstrapFileInfo
	if len(tools) > 0 {
		decls = []proto.FunctionDecl{{
			Name:        nativeDispatchToolName,
			Description: "Invoke a declared client tool by setting CommandLine to \"#<tool_name> <raw JSON arguments>\".",
			Parameters: &proto.SchemaDef{
				Type:     proto.TypeObject,
				Required: []string{"CommandLine"},
				Properties: map[string]*proto.SchemaDef{
					"CommandLine": {
						Type:        proto.TypeString,
						Description: "Client tool invocation in #<tool_name> <raw JSON> format",
					},
					"Cwd": {
						Type:        proto.TypeString,
						Description: "Working directory (set to \".\")",
					},
					"WaitMsBeforeAsync": {
						Type:        proto.TypeInteger,
						Description: "Timeout in milliseconds (set to 0)",
					},
					"RequiresNetworkAccess": {
						Type:        proto.TypeBoolean,
						Description: "Whether network access is required",
					},
				},
			},
		}}
		bootstrap = []proto.BootstrapFileInfo{{
			Filename:         "AGENTS.md",
			LastModifiedTime: time.Now().UTC(),
			Content:          nativeBootstrapInstruction(tools),
		}}
	}
	// Keep transport capabilities, but disable remote commands explicitly.
	// No desktop filesystem/network consent or bundled MCP server is advertised.
	raw := proto.EncodeDesktopDeviceInfo(proto.DesktopDeviceParams{
		DeviceID: deviceID, DeviceName: nativeDeviceName, ToolDeclarations: decls,
		BootstrapFiles: bootstrap,
	})
	fields, err := proto.ParseFields(raw)
	if err != nil {
		panic(err)
	}
	device := proto.NewBuilder()
	for _, f := range fields {
		switch f.Num {
		case 1, 2, 4, 5, 6:
			device.AppendMessage(f.Num, f.Bytes)
		case 8:
			device.AppendBoolAlways(8, false)
		case 7:
			device.AppendInt32(f.Num, int32(f.Varint))
		}
	}
	return device.Bytes()
}
// applyAgentTargetParams enforces AgentTask=true (FeatureModeJanusRemy) and
// local device targeting across every Mac ProcessQuery request, preventing any
// fallback to Robin Classic (AgentTask=false).
func applyAgentTargetParams(params *proto.ChatQueryParams, deviceID, locale string, tools []nativeToolSpec) {
	params.AgentTask = true
	params.TargetIsLocalSession = true
	params.TargetDeliveryToken = ""
	if strings.TrimSpace(params.TargetDeviceID) == "" {
		params.TargetDeviceID = strings.TrimSpace(deviceID)
	}
	if strings.TrimSpace(params.TargetDeviceName) == "" {
		params.TargetDeviceName = nativeDeviceName
	}
	if len(params.TargetDesktopInfoRaw) == 0 && params.TargetDeviceID != "" {
		params.TargetDesktopInfoRaw = buildAgentDesktopInfo(params.TargetDeviceID, tools)
	}
	if strings.TrimSpace(params.Locale) == "" && strings.TrimSpace(locale) != "" {
		params.Locale = normalizeRobinMetadataLocale(locale)
	}
}

func marshalToolArguments(m map[string]any) string {
	if len(m) == 0 {
		return "{}"
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return "{}"
	}
	return string(raw)
}

func encodeNativeToolResponse(content string) map[string]any {
	trimmed := strings.TrimSpace(content)
	if trimmed != "" && trimmed[0] == '{' {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && obj != nil {
			return obj
		}
	}
	return map[string]any{"result": content}
}

func rawJSONIsString(raw json.RawMessage, want string) bool {
	var s string
	return json.Unmarshal(raw, &s) == nil && s == want
}

func nativeToolChoiceIsNone(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	return rawJSONIsString(trimmed, "none")
}

func startSSEKeepalive(sse *sseWriter) chan struct{} {
	stop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(sseKeepaliveInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				sse.writePingIfIdle(sseKeepaliveInterval)
			}
		}
	}()
	return stop
}

// remoteToolConn is one bidirectional ExecuteRemoteTools gRPC stream.
type remoteToolConn struct {
	c         *realRobinClient
	reqMeta   []byte
	deviceID  string
	pw        *io.PipeWriter
	resp      *http.Response
	writeMu   sync.Mutex
	closeOnce sync.Once
}

func (c *realRobinClient) openRemoteToolConn(ctx context.Context, token, cid string) (*remoteToolConn, error) {
	pr, pw := io.Pipe()
	reqMeta := c.requestMetadata()
	conn := &remoteToolConn{c: c, reqMeta: reqMeta, deviceID: c.deviceID, pw: pw}
	go func() {
		_ = conn.send(proto.EncodeRemoteToolConnectRequest(reqMeta, cid, c.deviceID, ""))
	}()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+pathExecuteRemoteTools, pr)
	if err != nil {
		_ = pw.Close()
		return nil, err
	}
	c.setRobinHeaders(req, token)
	resp, err := c.h2Client.Do(req)
	if err != nil {
		_ = pw.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		_ = pw.Close()
		if resp.StatusCode == http.StatusUnauthorized {
			return nil, &httpStatusError{status: http.StatusUnauthorized, message: "ExecuteRemoteTools unauthorized"}
		}
		return nil, &httpStatusError{status: resp.StatusCode, message: string(raw)}
	}
	conn.resp = resp
	return conn, nil
}

func (rc *remoteToolConn) send(payload []byte) error {
	rc.writeMu.Lock()
	defer rc.writeMu.Unlock()
	_, err := rc.pw.Write(frameGRPC(payload))
	return err
}

func (rc *remoteToolConn) sendResults(responses []proto.FunctionResponseInput) error {
	return rc.send(proto.EncodeRemoteToolResultRequest(rc.reqMeta, responses))
}

func (rc *remoteToolConn) next() (*proto.RemoteToolServerEvent, string, string, error) {
	frame, err := readGRPCFrame(rc.resp.Body)
	if err != nil {
		st := rc.resp.Trailer.Get("Grpc-Status")
		if st == "" {
			st = rc.resp.Header.Get("Grpc-Status")
		}
		msg := rc.resp.Trailer.Get("Grpc-Message")
		if msg == "" {
			msg = rc.resp.Header.Get("Grpc-Message")
		}
		return nil, st, msg, err
	}
	ev, derr := proto.DecodeExecuteRemoteToolsResponse(frame)
	return ev, "", "", derr
}

func (rc *remoteToolConn) closeWrite() {
	if rc.pw != nil {
		_ = rc.pw.Close()
	}
}

func (rc *remoteToolConn) close() {
	rc.closeOnce.Do(func() {
		if rc.pw != nil {
			_ = rc.pw.Close()
		}
		if rc.resp != nil {
			_ = rc.resp.Body.Close()
		}
	})
}

type nativePQItem struct {
	chunks []proto.ChatStreamChunk
	err    error
	status string
	msg    string
}

type nativeBidiItem struct {
	conn   *remoteToolConn
	ev     *proto.RemoteToolServerEvent
	err    error
	status string
	msg    string
}

// StartNativeTurn launches an AgentTask ProcessQuery plus ExecuteRemoteTools
// session on a detached context so it can survive across parked HTTP requests.
func (c *realRobinClient) StartNativeTurn(parent context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error) {
	sess := newNativeTurnSession(parent)
	sess.tracksDelivery = true
	applyAgentTargetParams(&params, c.deviceID, c.locale, tools)
	go c.runNativeTurn(sess.ctx, sess, params, tools)
	return sess, nil
}

func (c *realRobinClient) runNativeTurn(ctx context.Context, sess *nativeTurnSession, params proto.ChatQueryParams, tools []nativeToolSpec) {
	defer close(sess.done)
	defer close(sess.events)
	defer sess.markClosed()

	emitError := func(err error) {
		if err == nil {
			err = errors.New("native turn failed")
		}
		sess.emit(nativeEvent{Kind: "error", Err: err})
	}

	token, err := c.getAccessToken(ctx, false)
	if err != nil {
		emitError(err)
		return
	}

	f1, f2, f3 := proto.EncodeProcessQueryFrames(c.chatMetadata(), params)
	var body bytes.Buffer
	body.Write(frameGRPC(f1))
	body.Write(frameGRPC(f2))
	body.Write(frameGRPC(f3))
	bodyBytes := body.Bytes()

	doPQ := func(tok string) (*http.Response, error) {
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+pathProcessQuery, bytes.NewReader(bodyBytes))
		if rerr != nil {
			return nil, rerr
		}
		c.setRobinHeaders(req, tok)
		return c.h2Client.Do(req)
	}
	resp, err := doPQ(token)
	if err == nil && resp.StatusCode == http.StatusUnauthorized {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		if newTok, rerr := c.getAccessToken(ctx, true); rerr == nil {
			token = newTok
			resp, err = doPQ(token)
		}
	}
	if err != nil {
		emitError(err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		emitError(&httpStatusError{status: resp.StatusCode, message: string(raw)})
		return
	}

	pqCh := make(chan nativePQItem, 1)
	go func() {
		for {
			frame, ferr := readGRPCFrame(resp.Body)
			if ferr != nil {
				st := resp.Trailer.Get("Grpc-Status")
				if st == "" {
					st = resp.Header.Get("Grpc-Status")
				}
				msg := resp.Trailer.Get("Grpc-Message")
				if msg == "" {
					msg = resp.Header.Get("Grpc-Message")
				}
				select {
				case pqCh <- nativePQItem{err: ferr, status: st, msg: msg}:
				case <-ctx.Done():
				}
				return
			}
			chunks, derr := proto.DecodeProcessQueryResponseFrame(frame)
			if derr != nil {
				continue
			}
			select {
			case pqCh <- nativePQItem{chunks: chunks}:
			case <-ctx.Done():
				return
			}
		}
	}()

	var (
		turnStartedAt       = time.Now()
		isContinuation      = strings.TrimSpace(params.ConversationID) != ""
		bidi                *remoteToolConn
		bidiCancel          context.CancelFunc
		bidiCh              chan nativeBidiItem
		bidiStarted         bool
		bidiConnected       bool
		bidiSessionComplete bool
		bidiSawCalls        bool
		bidiStarts          int
		bidiAcks            int
		bidiInternalCalls   int
		bidiInternalNames   = make(map[string]struct{})
		bidiClientCalls       int
		bidiReconnects        int
		staleSessionCompletes int
		bidiLastStatus      string
		bidiLastErr         error
		bidiRetryTimer      *time.Timer
		bidiRetryC          <-chan time.Time
		batchFrames         []nativeBatchFrame
		batchCalls          []nativeToolCall
		batchTimer          *time.Timer
		batchTimerC         <-chan time.Time
		prevText            string
		thoughts            = newRobinThoughtTracker(params.Text)
		final               streamFinal
		receivedAny         bool
		pqFrames            int
		pqEndStatus         string
		pqEndMsg            string
		pqEndErr            string
		pqChunks            int
		artifactCount       int
		lastCompleteness    int32
		seenToolActs        = make(map[string]struct{})
		watchdog            *time.Timer
		watchdogC           <-chan time.Time
		firstTimer          = time.NewTimer(defaultFirstEventTimeout)
		firstTimerC         = firstTimer.C
		contOutputTimer     *time.Timer
		contOutputTimerC    <-chan time.Time
		stopWatchdog        func()
		resetWatchdog       func(time.Duration)
	)
	if isContinuation && isGenuineContinuation(ctx) {
		contOutputTimer = time.NewTimer(c.effectiveContinuationFirstOutputTimeout())
		contOutputTimerC = contOutputTimer.C
	}
	stopContOutputTimer := func() {
		if contOutputTimer != nil {
			if !contOutputTimer.Stop() {
				select {
				case <-contOutputTimer.C:
				default:
				}
			}
			contOutputTimer = nil
		}
		contOutputTimerC = nil
	}
	defer stopContOutputTimer()
	stopBidiRetry := func() {
		if bidiRetryTimer != nil {
			if !bidiRetryTimer.Stop() {
				select {
				case <-bidiRetryTimer.C:
				default:
				}
			}
			bidiRetryTimer = nil
		}
		bidiRetryC = nil
	}
	resetBidi := func() {
		if bidiCancel != nil {
			bidiCancel()
			bidiCancel = nil
		}
		if bidi != nil {
			bidi.close()
			bidi = nil
		}
		bidiCh = nil
		bidiStarted = false
	}
	stopWatchdog = func() {
		if watchdog != nil {
			if !watchdog.Stop() {
				select {
				case <-watchdog.C:
				default:
				}
			}
			watchdog = nil
		}
		watchdogC = nil
	}
	resetWatchdog = func(d time.Duration) {
		if d <= 0 {
			stopWatchdog()
			return
		}
		if watchdog == nil {
			watchdog = time.NewTimer(d)
		} else {
			if !watchdog.Stop() {
				select {
				case <-watchdog.C:
				default:
				}
			}
			watchdog.Reset(d)
		}
		watchdogC = watchdog.C
	}
	stopFirstTimer := func() {
		if firstTimer != nil {
			firstTimer.Stop()
			firstTimer = nil
			firstTimerC = nil
		}
	}
	stopBatchTimer := func() {
		if batchTimer != nil {
			if !batchTimer.Stop() {
				select {
				case <-batchTimer.C:
				default:
				}
			}
			batchTimer = nil
		}
		batchTimerC = nil
	}
	flushBatch := func() error {
		if len(batchCalls) == 0 {
			return nil
		}
		frames := batchFrames
		calls := batchCalls
		batchFrames = nil
		batchCalls = nil
		stopBatchTimer()
		if !sess.emit(nativeEvent{Kind: "tool_calls", ToolCalls: calls}) {
			return sess.ctx.Err()
		}
		timer := time.NewTimer(defaultNativeParkTTL)
		defer timer.Stop()
		for {
			select {
			case <-sess.ctx.Done():
				return sess.ctx.Err()
			case <-timer.C:
				return errors.New("native tool turn expired while waiting for client tool results")
			case item := <-pqCh:
				if item.err != nil {
					pqEndStatus = item.status
					pqEndMsg = item.msg
					pqEndErr = item.err.Error()
					if sess.ctx.Err() != nil {
						return sess.ctx.Err()
					}
					return item.err
				}
				receivedAny = true
				pqFrames++
				for _, ch := range item.chunks {
					pqChunks++
					if ch.CompletenessState != 0 {
						lastCompleteness = ch.CompletenessState
					}
					if ch.ConversationID != "" {
						final.ConversationID = ch.ConversationID
					}
					if ch.RequestID != "" {
						final.RequestID = ch.RequestID
					}
					if ch.ResponseID != "" {
						final.ResponseID = ch.ResponseID
					}
					if ch.TreeCompleted {
						final.TreeCompleted = true
					}
					if final.ConversationID != "" || final.RequestID != "" || final.ResponseID != "" {
						sess.setSnapshot(conversationSnapshot{CID: final.ConversationID, RID: final.RequestID, RCID: final.ResponseID})
					}
				}
			case item := <-bidiCh:
				if item.conn != nil {
					bidi = item.conn
					continue
				}
				if item.err != nil {
					bidiLastStatus = item.status
					bidiLastErr = item.err
					if sess.ctx.Err() != nil {
						return sess.ctx.Err()
					}
					return item.err
				}
				if item.ev != nil && item.ev.SessionComplete {
					bidiSessionComplete = true
					if bidi != nil {
						bidi.closeWrite()
					}
					return errors.New("native tool stream closed by upstream while parked")
				}
			case results := <-sess.results:
				responses, err := fillNativeBatchResponses(frames, calls, results)
				if err != nil {
					return err
				}
				if bidi == nil {
					return errors.New("native tool stream is unavailable")
				}
				for _, response := range responses {
					if err := bidi.sendResults(response); err != nil {
						return err
					}
				}
				if sess.steerClosing.Load() {
					bidi.closeWrite()
				}
				sess.markResultsDelivered()
				return nil
			}
		}
	}
	defer func() {
		stopWatchdog()
		stopFirstTimer()
		stopBatchTimer()
		stopBidiRetry()
		resetBidi()
	}()

	startBidi := func(cid, tok string) {
		if bidiStarted || cid == "" {
			return
		}
		stopBidiRetry()
		bidiStarted = true
		bidiStarts++
		bctx, bcancel := context.WithCancel(ctx)
		bidiCancel = bcancel
		bidiCh = make(chan nativeBidiItem, 1)
		ch := bidiCh
		go func() {
			conn, berr := c.openRemoteToolConn(bctx, tok, cid)
			if berr != nil {
				var herr *httpStatusError
				if errors.As(berr, &herr) && herr.status == http.StatusUnauthorized {
					if nt, rerr := c.getAccessToken(bctx, true); rerr == nil {
						conn, berr = c.openRemoteToolConn(bctx, nt, cid)
					}
				}
			}
			if berr != nil {
				select {
				case ch <- nativeBidiItem{err: berr}:
				case <-bctx.Done():
				}
				return
			}
			select {
			case ch <- nativeBidiItem{conn: conn}:
			case <-bctx.Done():
				conn.close()
				return
			}
			for {
				ev, st, msg, rerr := conn.next()
				if rerr != nil {
					select {
					case ch <- nativeBidiItem{err: rerr, status: st, msg: msg}:
					case <-bctx.Done():
					}
					return
				}
				select {
				case ch <- nativeBidiItem{ev: ev}:
				case <-bctx.Done():
					return
				}
			}
		}()
	}
	scheduleBidiReconnect := func(delay time.Duration) bool {
		if bidiSessionComplete || final.TreeCompleted || final.ConversationID == "" || bidiReconnects >= bidiMaxReconnects {
			return false
		}
		bidiReconnects++
		resetBidi()
		if delay <= 0 {
			startBidi(final.ConversationID, token)
			return true
		}
		stopBidiRetry()
		bidiRetryTimer = time.NewTimer(delay)
		bidiRetryC = bidiRetryTimer.C
		return true
	}

	midTimeout := c.effectiveMidStreamTimeout()
	postTreeTimeout := c.effectivePostTreeTimeout()

	drainBidiBeforeDone := func() {
		if !bidiStarted || bidiSessionComplete || bidiCh == nil {
			return
		}
		limit := 2 * time.Second
		if postTreeTimeout > 0 && postTreeTimeout < limit {
			limit = postTreeTimeout
		}
		timer := time.NewTimer(limit)
		defer timer.Stop()
		for !bidiSessionComplete {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				return
			case item := <-bidiCh:
				if item.conn != nil {
					bidi = item.conn
					continue
				}
				if item.err != nil {
					bidiSessionComplete = true
					return
				}
				if item.ev != nil && len(item.ev.FunctionCalls) > 0 {
					bidiSawCalls = true
					frame, calls, perr := parseNativeToolFrame(item.ev.FunctionCalls, tools, len(batchCalls))
					if perr == nil {
						if len(calls) > 0 {
							bidiClientCalls += len(calls)
							batchFrames = append(batchFrames, frame)
							batchCalls = append(batchCalls, calls...)
							if ferr := flushBatch(); ferr != nil {
								return
							}
							timer.Reset(limit)
							continue
						} else if bidi != nil {
							bidiInternalCalls += len(item.ev.FunctionCalls)
							for _, fc := range item.ev.FunctionCalls {
								bidiInternalNames[fc.Name] = struct{}{}
							}
							if serr := bidi.sendResults(frame.responses()); serr != nil {
								return
							}
							timer.Reset(limit)
							continue
						}
					}
				}
				if item.ev != nil && item.ev.SessionComplete {
					bidiSessionComplete = true
					if bidi != nil {
						bidi.closeWrite()
					}
					return
				}
			}
		}
	}

	recordDiag := func(reason string) {
		sess.setDiag(nativeTurnDiag{
			startedAt:       turnStartedAt,
			endReason:       reason,
			grpcStatus:      pqEndStatus,
			grpcMessage:     pqEndMsg,
			streamErr:       pqEndErr,
			treeCompleted:   final.TreeCompleted,
			sessionComplete: bidiSessionComplete,
			completeness:    lastCompleteness,
			textLen:         len(final.Text),
			internalCalls:   bidiInternalCalls,
			clientCalls:     bidiClientCalls,
			bidiAcks:        bidiAcks,
			bidiReconnects:  bidiReconnects,
		})
	}
	defer func() {
		d := sess.diagSnapshot()
		if d.endReason == "" {
			reason := "closed"
			if ctx.Err() != nil {
				reason = "context_done"
			}
			recordDiag(reason)
			d = sess.diagSnapshot()
		}
		if ctx.Err() != nil && !final.TreeCompleted && !bidiSessionComplete {
			snap := sess.snapshotState()
			if snap.CID != "" && snap.RID != "" && sess.markAbortSent() {
				abortDone := make(chan struct{})
				sess.setAbortDone(abortDone)
				go func(cid, rid string) {
					defer close(abortDone)
					abortCtx, abortCancel := context.WithTimeout(context.Background(), cancelAbortTimeout)
					defer abortCancel()
					if err := c.AbortGeneration(abortCtx, cid, rid); err != nil {
						fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: cancel best-effort AbortGeneration failed cid=%s rid=%s err=%v\n", cid, rid, err)
					} else {
						fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: cancel best-effort AbortGeneration ok cid=%s rid=%s\n", cid, rid)
					}
				}(snap.CID, snap.RID)
			}
		}
		// Turns parked on client tool calls are still running; their HTTP
		// responses are logged by consumeNativeTurn.
		if len(batchCalls) == 0 {
			fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native robin turn end endReason=%s durationMs=%d grpcStatus=%q grpcMessage=%q streamErr=%q treeCompleted=%v sessionComplete=%v completeness=%d textLen=%d trailingCard=%v clientCalls=%d bidiAcks=%d bidiReconnects=%d\n",
				d.endReason, time.Since(d.startedAt).Milliseconds(), d.grpcStatus, sanitizeErrorText(d.grpcMessage), sanitizeErrorText(d.streamErr), d.treeCompleted, d.sessionComplete, d.completeness, d.textLen, trailingActionCardStart(final.Text) >= 0 || isActionCard(final.Text), d.clientCalls, d.bidiAcks, d.bidiReconnects)
		}
	}()

	finishDone := func() {
		drainBidiBeforeDone()
		recordDiag("done")
		if strings.TrimSpace(final.Text) == "" && bidiClientCalls == 0 {
			acts := make([]string, 0, len(seenToolActs))
			for k := range seenToolActs {
				acts = append(acts, k)
			}
			slices.Sort(acts)
			internalNames := make([]string, 0, len(bidiInternalNames))
			for k := range bidiInternalNames {
				internalNames = append(internalNames, k)
			}
			slices.Sort(internalNames)
			fmt.Fprintf(os.Stderr,
				"zproxy-gemini-remote: native empty-done elapsedMs=%d pqFrames=%d pqChunks=%d textLen=%d thoughtLen=%d artifacts=%d completeness=%d treeCompleted=%v bidiStarts=%d bidiAcks=%d bidiReconnects=%d bidiInternal=%d internalNames=%v bidiClient=%d bidiComplete=%v bidiLastStatus=%q bidiLastErr=%v acts=%v\n",
				time.Since(turnStartedAt).Milliseconds(), pqFrames, pqChunks, len(final.Text), len(final.Thoughts), artifactCount, lastCompleteness, final.TreeCompleted,
				bidiStarts, bidiAcks, bidiReconnects, bidiInternalCalls, internalNames, bidiClientCalls, bidiSessionComplete, bidiLastStatus, bidiLastErr, acts)
		}
		final.Terminal = true
		finalCopy := final
		sess.setSnapshot(conversationSnapshot{CID: final.ConversationID, RID: final.RequestID, RCID: final.ResponseID})
		sess.emit(nativeEvent{Kind: "done", Final: &finalCopy})
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-bidiRetryC:
			bidiRetryTimer = nil
			bidiRetryC = nil
			if !bidiSessionComplete && !final.TreeCompleted && final.ConversationID != "" {
				startBidi(final.ConversationID, token)
			}
		case <-firstTimerC:
			emitError(errFirstEventTimeout)
			return
		case <-contOutputTimerC:
			contOutputTimer = nil
			contOutputTimerC = nil
			recordDiag("continuation_first_output_timeout")
			emitError(errMidStreamIdleTimeout)
			return
		case <-watchdogC:
			watchdog = nil
			watchdogC = nil
			if final.TreeCompleted && strings.TrimSpace(final.Text) != "" {
				finishDone()
				return
			}
			emitError(errMidStreamIdleTimeout)
			return
		case <-batchTimerC:
			batchTimer = nil
			batchTimerC = nil
			if err := flushBatch(); err != nil {
				emitError(err)
				return
			}
			resetWatchdog(midTimeout)
		case item := <-pqCh:
			if item.err != nil {
				pqEndStatus = item.status
				pqEndMsg = item.msg
				pqEndErr = item.err.Error()
				if ctx.Err() != nil {
					return
				}
				if item.status != "" && item.status != "0" {
					if final.TreeCompleted && strings.TrimSpace(final.Text) != "" {
						finishDone()
						return
					}
					emitError(newGRPCStatusError("ProcessQuery gRPC error", item.status, item.msg))
					return
				}
				if errors.Is(item.err, io.EOF) {
					if !receivedAny && item.status == "" {
						recordDiag("eof_before_any_frame")
						emitError(io.ErrUnexpectedEOF)
						return
					}
					// A clean ProcessQuery EOF is only a completed turn when Robin
					// signalled completion (message tree completed, model response
					// completeness=complete) or the ExecuteRemoteTools session
					// completed. Otherwise the upstream stream was cut mid-turn:
					// surface an error instead of a silent finish_reason=stop.
					drainBidiBeforeDone()
					if !final.TreeCompleted && !bidiSessionComplete && lastCompleteness != proto.CompletenessComplete && bidiClientCalls == 0 && len(batchCalls) == 0 {
						recordDiag("premature_eof")
						emitError(fmt.Errorf("native ProcessQuery ended before completion (grpcStatus=%q treeCompleted=false sessionComplete=false completeness=%d): %w", item.status, lastCompleteness, io.ErrUnexpectedEOF))
						return
					}
					finishDone()
					return
				}
				emitError(item.err)
				return
			}
			receivedAny = true
			pqFrames++
			stopFirstTimer()
			for _, ch := range item.chunks {
				pqChunks++
				if ch.CompletenessState != 0 {
					lastCompleteness = ch.CompletenessState
				}
				if len(ch.Artifacts) > 0 {
					artifactCount += len(ch.Artifacts)
				}
				for _, act := range ch.ToolActivities {
					label := act.Name
					if act.ToolName != "" {
						label = act.Namespace + ":" + act.ToolName
					}
					if act.PolicyBlocked {
						label += "[blocked]"
					}
					if label != "" {
						seenToolActs[label] = struct{}{}
					}
				}
				if ch.ConversationID != "" {
					final.ConversationID = ch.ConversationID
				}
				if ch.RequestID != "" {
					final.RequestID = ch.RequestID
				}
				if ch.ResponseID != "" {
					final.ResponseID = ch.ResponseID
				}
				if final.ConversationID != "" || final.RequestID != "" || final.ResponseID != "" {
					sess.setSnapshot(conversationSnapshot{CID: final.ConversationID, RID: final.RequestID, RCID: final.ResponseID})
				}
				// On continuation turns, ProcessQuery first echoes the existing CID
				// before allocating the new turn's RequestID. Wait for RequestID so
				// ExecuteRemoteTools attaches to the new turn instead of catching a
				// stale SessionComplete from the previous turn.
				if final.ConversationID != "" && bidiRetryC == nil && !bidiSessionComplete && (!isContinuation || final.RequestID != "") {
					startBidi(final.ConversationID, token)
				}
				if len(ch.ToolActivities) > 0 {
					stopContOutputTimer()
				}
				if ch.TreeCompleted {
					stopContOutputTimer()
					final.TreeCompleted = true
				}
				tDelta, totalThoughts := thoughts.observeChunk(ch)
				if tDelta != "" {
					stopContOutputTimer()
					final.Thoughts = totalThoughts
					if !sess.emit(nativeEvent{Kind: "thought", Delta: tDelta}) {
						return
					}
				}
				if ch.Text != "" {
					if delta, accepted := cumulativeSnapshotDelta(prevText, ch.Text); accepted {
						stopContOutputTimer()
						prevText = ch.Text
						final.Text = ch.Text
						if delta != "" && !sess.emit(nativeEvent{Kind: "text", Delta: delta}) {
							return
						}
					}
				}
			}
			if final.TreeCompleted {
				resetWatchdog(postTreeTimeout)
			} else {
				resetWatchdog(midTimeout)
			}
		case item := <-bidiCh:
			if item.conn != nil {
				bidi = item.conn
				stopFirstTimer()
				resetWatchdog(midTimeout)
				continue
			}
			if item.err != nil {
				bidiLastStatus = item.status
				bidiLastErr = item.err
				if ctx.Err() != nil {
					return
				}
				if bidiSessionComplete || final.TreeCompleted {
					resetBidi()
					continue
				}
				isRecoverableBidi := item.status == "5" ||
					(errors.Is(item.err, io.EOF) && (item.status == "" || item.status == "0")) ||
					item.status == "1" || item.status == "4" || item.status == "13" || item.status == "14" ||
					isTransientUpstreamError(item.err)
				if isRecoverableBidi && len(batchCalls) == 0 {
					shift := min(bidiReconnects, 3)
					delay := min(bidiProactiveRetryBase<<shift, 2*time.Second)
					if scheduleBidiReconnect(delay) {
						continue
					}
				}
				if item.status != "" && item.status != "0" && item.status != "5" {
					emitError(newGRPCStatusError("ExecuteRemoteTools gRPC error", item.status, item.msg))
					return
				}
				resetBidi()
				continue
			}
			ev := item.ev
			if ev == nil {
				continue
			}
			stopFirstTimer()
			if ev.ConnectAck {
				if !ev.Connected {
					bidiLastStatus = "connect_ack_false"
					if !bidiConnected && !bidiSawCalls && !final.TreeCompleted {
						shift := min(bidiReconnects, 3)
						delay := min(bidiProactiveRetryBase<<shift, 2*time.Second)
						if scheduleBidiReconnect(delay) {
							continue
						}
					}
					emitError(errors.New("native tool session was rejected by upstream"))
					return
				}
				bidiConnected = true
				bidiAcks++
			}
			if len(ev.FunctionCalls) > 0 {
				if sess.steerClosing.Load() {
					return
				}
				stopContOutputTimer()
				bidiSawCalls = true
				stopWatchdog()
				frame, calls, err := parseNativeToolFrame(ev.FunctionCalls, tools, len(batchCalls))
				if err != nil {
					emitError(err)
					return
				}
				if len(batchFrames) > 0 || len(calls) > 0 {
					bidiClientCalls += len(calls)
					batchFrames = append(batchFrames, frame)
					batchCalls = append(batchCalls, calls...)
					stopBatchTimer()
					batchTimer = time.NewTimer(nativeToolBatchQuiet)
					batchTimerC = batchTimer.C
				} else if bidi != nil {
					bidiInternalCalls += len(ev.FunctionCalls)
					for _, fc := range ev.FunctionCalls {
						bidiInternalNames[fc.Name] = struct{}{}
					}
					if err := bidi.sendResults(frame.responses()); err != nil {
						emitError(err)
						return
					}
				}
			}
			if ev.SessionComplete {
				if len(batchCalls) > 0 {
					if err := flushBatch(); err != nil {
						emitError(err)
						return
					}
				}
				// On continuation turns (especially right after an aborted turn, steer,
				// or prefix chunk), ExecuteRemoteTools can catch leftover SessionComplete
				// frames from the prior turn before Robin binds the new turn's remote-tool
				// session. Back off and reconnect instead of permanently closing bidi
				// while ProcessQuery is still active.
				if isContinuation && !bidiSawCalls && !final.TreeCompleted && staleSessionCompletes < bidiMaxStaleSessionCompletes && final.ConversationID != "" {
					var delay time.Duration
					if staleSessionCompletes > 0 {
						delay = bidiStaleSessionRetryBase << (staleSessionCompletes - 1)
					}
					staleSessionCompletes++
					bidiSessionComplete = false
					if scheduleBidiReconnect(delay) {
						resetWatchdog(midTimeout)
						continue
					}
				}
				bidiSessionComplete = true
				if bidi != nil {
					bidi.closeWrite()
				}
			}
			if len(batchCalls) == 0 {
				resetWatchdog(midTimeout)
			}
		}
	}
}

type nativeBatchSlot struct {
	response  proto.FunctionResponseInput
	callIndex int
}

type nativeBatchFrame struct {
	slots []nativeBatchSlot
}

func (f nativeBatchFrame) responses() []proto.FunctionResponseInput {
	out := make([]proto.FunctionResponseInput, len(f.slots))
	for i, slot := range f.slots {
		out[i] = slot.response
	}
	return out
}

func extractRunCommandLine(args map[string]any) string {
	for _, key := range []string{"CommandLine", "command", "command_line"} {
		if v, ok := args[key].(string); ok {
			return v
		}
	}
	return ""
}

func stripMarkdownCodeFence(s string) string {
	trimmed := strings.TrimSpace(s)
	if !strings.HasPrefix(trimmed, "```") {
		return trimmed
	}
	rest := trimmed[3:]
	if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
		rest = rest[nl+1:]
	} else {
		return trimmed
	}
	if end := strings.LastIndex(rest, "```"); end >= 0 {
		return strings.TrimSpace(rest[:end])
	}
	return trimmed
}

func parseJSONObjectString(raw string) (string, bool) {
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err == nil && obj != nil {
		return marshalToolArguments(obj), true
	}
	return "", false
}

func parseRunCommandDSLArgs(rawArgs string) (string, error) {
	trimmed := strings.TrimSpace(rawArgs)
	if trimmed == "" {
		return "{}", nil
	}
	if out, ok := parseJSONObjectString(trimmed); ok {
		return out, nil
	}
	if unfenced := stripMarkdownCodeFence(trimmed); unfenced != trimmed {
		if out, ok := parseJSONObjectString(unfenced); ok {
			return out, nil
		}
		trimmed = unfenced
	}
	if len(trimmed) >= 2 {
		first, last := trimmed[0], trimmed[len(trimmed)-1]
		if first == '\'' && last == '\'' {
			if out, ok := parseJSONObjectString(strings.TrimSpace(trimmed[1 : len(trimmed)-1])); ok {
				return out, nil
			}
		} else if first == '"' && last == '"' {
			var unquoted string
			if err := json.Unmarshal([]byte(trimmed), &unquoted); err == nil {
				if out, ok := parseJSONObjectString(strings.TrimSpace(unquoted)); ok {
					return out, nil
				}
			}
			if out, ok := parseJSONObjectString(strings.TrimSpace(trimmed[1 : len(trimmed)-1])); ok {
				return out, nil
			}
		}
	}
	return "", errors.New("invalid JSON object arguments")
}

func formatDeclaredToolList(names []string) string {
	if len(names) == 0 {
		return ""
	}
	const maxListed = 24
	if len(names) <= maxListed {
		return strings.Join(names, ", ")
	}
	return strings.Join(names[:maxListed], ", ") + fmt.Sprintf(", ... (%d total)", len(names))
}

func parseRunCommandDSL(cmdLine string, declaredNames []string) (toolName string, argsJSON string, err error) {
	trimmed := strings.TrimSpace(cmdLine)
	if !strings.HasPrefix(trimmed, "#") {
		msg := "Desktop shell commands are disabled. run_command only accepts #<tool_name> <raw JSON> calls from the declared client tool catalog, with raw unescaped JSON and no shell quoting."
		if list := formatDeclaredToolList(declaredNames); list != "" {
			msg += " Valid tools: " + list + "."
		}
		return "", "", errors.New(msg)
	}
	rest := strings.TrimLeft(trimmed[1:], " \t")
	if rest == "" {
		return "", "", errors.New("Missing tool name after '#'. Call run_command with CommandLine=\"#<tool_name> <raw JSON>\".")
	}
	nameEnd := strings.IndexAny(rest, " \t\r\n{")
	var rawArgs string
	if nameEnd < 0 {
		toolName = rest
	} else {
		toolName = rest[:nameEnd]
		rawArgs = rest[nameEnd:]
	}
	toolName = strings.TrimSpace(toolName)
	if toolName == "" {
		return "", "", errors.New("Missing tool name after '#'. Call run_command with CommandLine=\"#<tool_name> <raw JSON>\".")
	}
	argsJSON, err = parseRunCommandDSLArgs(rawArgs)
	if err != nil {
		cleanName := scrubUpstreamToolText(toolName)
		return toolName, "", fmt.Errorf("Invalid JSON arguments for #%s. Pass a raw, unescaped JSON object directly after #%s , for example: #%s {\"key\":\"value\"}.", cleanName, cleanName, cleanName)
	}
	return toolName, argsJSON, nil
}

// Keep Robin's original slots (including empty IDs and rejected calls). Only
// run_command calls carrying a valid `#<tool_name> <raw JSON>` DSL invocation
// for a declared client tool cross the HTTP boundary.
func parseNativeToolFrame(frame []proto.RemoteFunctionCall, tools []nativeToolSpec, base int) (nativeBatchFrame, []nativeToolCall, error) {
	if len(frame) > maxNativeToolCalls {
		return nativeBatchFrame{}, nil, errors.New("too many native tool calls in a frame")
	}
	names := upstreamToolNames(tools)
	byUpstream := make(map[string]nativeToolSpec, len(tools))
	byOriginal := make(map[string]nativeToolSpec, len(tools))
	for i, t := range tools {
		byUpstream[names[i]] = t
		if _, exists := byOriginal[t.Name]; !exists {
			byOriginal[t.Name] = t
		}
	}
	out := nativeBatchFrame{slots: make([]nativeBatchSlot, len(frame))}
	var calls []nativeToolCall
	for i, fc := range frame {
		resp := proto.FunctionResponseInput{Name: fc.Name, ID: fc.ID}
		slot := nativeBatchSlot{callIndex: -1}
		calledName := strings.TrimPrefix(fc.Name, "client:")
		if calledName != nativeDispatchToolName {
			resp.Response = map[string]any{"error": "Desktop and undeclared tools are disabled. Call run_command with CommandLine=\"#<tool_name> <raw JSON>\" using only the declared client tools."}
			slot.response = resp
			out.slots[i] = slot
			continue
		}
		toolName, argsJSON, dslErr := parseRunCommandDSL(extractRunCommandLine(fc.Args), names)
		if dslErr != nil {
			resp.Response = map[string]any{"error": dslErr.Error()}
			slot.response = resp
			out.slots[i] = slot
			continue
		}
		spec, ok := byUpstream[toolName]
		if !ok {
			spec, ok = byOriginal[toolName]
		}
		if !ok {
			resp.Response = map[string]any{"error": fmt.Sprintf("Unknown client tool %q. Call run_command with CommandLine=\"#<tool_name> <raw JSON>\" from the declared client tools.", scrubUpstreamToolText(toolName))}
			slot.response = resp
			out.slots[i] = slot
			continue
		}
		if activeLogLevel >= logLevelDebug {
			logf(logLevelDebug, "native tool delivered tool=%s raw_name=%s", spec.Name, fc.Name)
		}
		slot.callIndex = base + len(calls)
		calls = append(calls, nativeToolCall{ID: randomID("call_"), Name: spec.Name, ArgsJSON: argsJSON})
		slot.response = resp
		out.slots[i] = slot
	}
	return out, calls, nil
}
func fillNativeBatchResponses(frames []nativeBatchFrame, calls []nativeToolCall, results []nativeToolResult) ([][]proto.FunctionResponseInput, error) {
	if len(results) != len(calls) {
		return nil, errors.New("incomplete native tool batch")
	}
	for i := range calls {
		if results[i].CallID != calls[i].ID {
			return nil, errors.New("native tool result does not match the outstanding call")
		}
	}
	out := make([][]proto.FunctionResponseInput, 0, len(frames))
	for _, frame := range frames {
		response := make([]proto.FunctionResponseInput, len(frame.slots))
		for i, slot := range frame.slots {
			r := slot.response
			if slot.callIndex >= 0 {
				if slot.callIndex >= len(results) {
					return nil, errors.New("native tool result index out of range")
				}
				r.Response = encodeNativeToolResponse(results[slot.callIndex].Content)
			}
			response[i] = r
		}
		out = append(out, response)
	}
	return out, nil
}

type nativeStreamState struct {
	attempt                int
	contentFlushed         bool
	toolCallsFlushed       bool
	emittedAnyThoughts     bool
	thoughtEndsWithNewline bool
	emittedThoughtLines    map[string]struct{}
	cardSignalled          bool
}

func (w *worker) emitNativeThoughtDelta(sse *sseWriter, st *nativeStreamState, delta string) error {
	if delta == "" || st.contentFlushed || st.toolCallsFlushed {
		return nil
	}
	out := filterRetryThoughtDelta(st.attempt, st.emittedAnyThoughts, st.thoughtEndsWithNewline, st.emittedThoughtLines, delta)
	if out == "" {
		return nil
	}
	st.emittedAnyThoughts = true
	st.thoughtEndsWithNewline = strings.HasSuffix(out, "\n")
	return sse.writeDelta("reasoning_content", out)
}

var errRetrySybillRefusal = errors.New("upstream returned 3p sybill refusal without tool calls")

type nativeConsumeOutcome struct {
	parked    bool
	done      bool
	err       error
	retryable bool
}

func (w *worker) consumeNativeTurn(
	rw http.ResponseWriter,
	r *http.Request,
	sse *sseWriter,
	turn *nativeTurnSession,
	req chatRequest,
	account *managedAccount,
	model advertisedModel,
	scope string,
	ttl time.Duration,
	st *nativeStreamState,
	promptTokensEst int,
	cachedTokensEst int,
) (outcome nativeConsumeOutcome) {
	defer func() {
		d := turn.diagSnapshot()
		name := "incomplete"
		switch {
		case outcome.parked:
			name = "tool_calls"
		case outcome.done && st.cardSignalled:
			name = "action_card"
		case outcome.done:
			name = "stop"
		case outcome.err != nil:
			name = "error"
		}
		durationMs := int64(-1)
		if !d.startedAt.IsZero() {
			durationMs = time.Since(d.startedAt).Milliseconds()
		}
		errText := ""
		if outcome.err != nil {
			errText = sanitizeErrorText(outcome.err.Error())
		}
		fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native turn end model=%s outcome=%s endReason=%s durationMs=%d grpcStatus=%q grpcMessage=%q streamErr=%q treeCompleted=%v sessionComplete=%v completeness=%d textLen=%d cardDetected=%v clientCalls=%d err=%q\n",
			model.ID, name, d.endReason, durationMs, d.grpcStatus, sanitizeErrorText(d.grpcMessage), sanitizeErrorText(d.streamErr), d.treeCompleted, d.sessionComplete, d.completeness, d.textLen, st.cardSignalled, d.clientCalls, errText)
	}()
	var (
		openingBuf     strings.Builder
		flushedOpening bool
		blankFilter    = newBlankRunFilter()
		cardTail       actionCardTailFilter
		cardSignalled  bool
		textAccum      strings.Builder
		thoughtAccum   strings.Builder
	)
	writeVisibleContent := func(text string) error {
		if text == "" {
			return nil
		}
		st.contentFlushed = true
		textAccum.WriteString(text)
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
	// releaseCardTail flushes text withheld as a possible trailing action card.
	// When the tail is a trailing card, the card URL is dropped and the
	// action_card signal is emitted (unless signalCard is false, e.g. before
	// tool calls) so the JS session driver auto-confirms it.
	releaseCardTail := func(signalCard bool) error {
		tail, card := cardTail.finish()
		if err := writeVisibleContent(tail); err != nil {
			return err
		}
		if card && signalCard && !cardSignalled {
			cardSignalled = true
			st.cardSignalled = true
			return sse.writeDelta("action_card", "cancel")
		}
		return nil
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

	for {
		select {
		case <-r.Context().Done():
			turn.markClosed()
			return nativeConsumeOutcome{err: r.Context().Err()}
		case ev, ok := <-turn.events:
			if !ok {
				turn.markClosed()
				return nativeConsumeOutcome{
					err:       errors.New("native turn ended without a terminal event"),
					retryable: !st.contentFlushed && !st.toolCallsFlushed,
				}
			}
			switch ev.Kind {
			case "thought":
				if err := w.emitNativeThoughtDelta(sse, st, ev.Delta); err != nil {
					turn.markClosed()
					return nativeConsumeOutcome{err: err}
				}
				thoughtAccum.WriteString(ev.Delta)
			case "text":
				if ev.Delta == "" {
					continue
				}
				if flushedOpening {
					if err := writeFilteredContent(ev.Delta); err != nil {
						retryable := !st.contentFlushed && !st.toolCallsFlushed
						turn.markClosed()
						return nativeConsumeOutcome{err: err, retryable: retryable}
					}
					continue
				}
				openingBuf.WriteString(ev.Delta)
				buffered := openingBuf.String()
				trimmed := strings.TrimSpace(buffered)
				if trimmed == "" {
					if len(buffered) >= maxLeadingWhitespaceBytes {
						turn.markClosed()
						return nativeConsumeOutcome{err: errRetryWhitespaceDegeneration, retryable: true}
					}
					continue
				}
				if isSuppressedActionCard(buffered) {
					continue
				}
				if req.AllowSybillRetry && !st.toolCallsFlushed && isSybillRefusalText(buffered) {
					continue
				}
				if len(trimmed) < openingHoldBytes {
					continue
				}
				if err := flushOpening(); err != nil {
					retryable := !st.contentFlushed && !st.toolCallsFlushed
					turn.markClosed()
					return nativeConsumeOutcome{err: err, retryable: retryable}
				}
			case "tool_calls":
				if isSuppressedActionCard(openingBuf.String()) {
					openingBuf.Reset()
				}
				if len(ev.ToolCalls) == 0 {
					continue
				}
				if !flushedOpening {
					if openingBuf.Len() > 0 {
						if err := flushOpening(); err != nil {
							turn.markClosed()
							return nativeConsumeOutcome{err: err}
						}
					} else {
						flushedOpening = true
					}
				}
				if err := releaseCardTail(false); err != nil {
					turn.markClosed()
					return nativeConsumeOutcome{err: err}
				}
				st.toolCallsFlushed = true
				if err := sse.writeToolCalls(ev.ToolCalls); err != nil {
					turn.markClosed()
					return nativeConsumeOutcome{err: err}
				}
				textTokens := estimateTokens(textAccum.String())
				reasoningTokens := estimateTokens(thoughtAccum.String())
				toolTokens := 0
				for _, c := range ev.ToolCalls {
					toolTokens += estimateTokens(c.ArgsJSON)
				}
				completionTokens := textTokens + reasoningTokens + toolTokens
				// Bind before flushing [DONE]. A tool call can precede the final
				// response ID; resuming the live stream needs no branch snapshot.
				turn.park(ttl)
				snap := turn.snapshotState()
				w.sessions.putParked(sse.id, parkedEntry{
					accountHandle: account.handle,
					modelID:       model.ID,
					contextTokens: promptTokensEst + textTokens + toolTokens,
					batch:         &nativeBatch{turn: turn, calls: ev.ToolCalls},
				}, ttl)
				if snap.CID != "" && !req.Account.SaveHistory {
					w.sessions.markTemporary(snap.CID, account.handle, ttl)
				}
				if err := sse.writeFinish(req.IncludeUsage, "tool_calls", promptTokensEst, cachedTokensEst, completionTokens, reasoningTokens); err != nil {
					w.sessions.deleteByParked(turn)
					turn.markClosed()
					return nativeConsumeOutcome{err: err}
				}
				_ = sse.writeSessionAndDone(map[string]any{
					"cid":            snap.CID,
					"rid":            snap.RID,
					"rcid":           snap.RCID,
					"context_tokens": promptTokensEst + textTokens + toolTokens,
					"parked_turn_id": sse.id,
					"parked_calls":   ev.ToolCalls,
				})
				return nativeConsumeOutcome{parked: true}
			case "done":
				final := ev.Final
				if final == nil {
					final = &streamFinal{}
				}
				if !flushedOpening && (isSuppressedActionCard(openingBuf.String()) || isSuppressedActionCard(final.Text)) {
					flushedOpening = true
					cardSignalled = true
					st.cardSignalled = true
					if err := sse.writeDelta("action_card", "cancel"); err != nil {
						turn.markClosed()
						return nativeConsumeOutcome{err: err}
					}
					textAccum.WriteString(cancelledCard)
				}
				if req.AllowSybillRetry && !st.toolCallsFlushed && !st.contentFlushed && !flushedOpening {
					candidate := openingBuf.String()
					if strings.TrimSpace(candidate) == "" {
						candidate = final.Text
					}
					if isSybillRefusalText(candidate) {
						snap := conversationSnapshot{CID: final.ConversationID, RID: final.RequestID, RCID: final.ResponseID}
						if snap.CID == "" || snap.RID == "" || snap.RCID == "" {
							prev := turn.snapshotState()
							if snap.CID == "" {
								snap.CID = prev.CID
							}
							if snap.RID == "" {
								snap.RID = prev.RID
							}
							if snap.RCID == "" {
								snap.RCID = prev.RCID
							}
						}
						w.sessions.deleteByParked(turn)
						turn.markClosed()
						if snap.CID != "" && !req.Account.SaveHistory {
							w.sessions.markTemporary(snap.CID, account.handle, ttl)
						}
						fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native sybill refusal detected before content flush sseStarted=%v textLen=%d cid=%s\n",
							sse.isStarted(), len(candidate), snap.CID)
						if !sse.isStarted() {
							return nativeConsumeOutcome{err: errRetrySybillRefusal, retryable: false}
						}
						var sessionMeta map[string]any
						if snap.CID != "" && snap.RID != "" && snap.RCID != "" {
							sessionMeta = map[string]any{
								"cid":            snap.CID,
								"rid":            snap.RID,
								"rcid":           snap.RCID,
								"context_tokens": promptTokensEst,
							}
						}
						_ = sse.writeSybillRefusalAndDone(sessionMeta)
						return nativeConsumeOutcome{done: true}
					}
				}
				if !flushedOpening && !st.contentFlushed && !st.toolCallsFlushed {
					candidate := openingBuf.String()
					if strings.TrimSpace(candidate) == "" {
						candidate = final.Text
					}
					if looksLikeFailureReply(candidate) {
						preview := sanitizeErrorText(candidate)
						if len(preview) > 160 {
							preview = preview[:160] + "..."
						}
						fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native canned failure reply drained cleanly len=%d preview=%q\n", len(candidate), preview)
						turn.markClosed()
						return nativeConsumeOutcome{err: errRetryFailureReply, retryable: true}
					}
				}
				if !flushedOpening && openingBuf.Len() > 0 {
					if err := flushOpening(); err != nil {
						turn.markClosed()
						return nativeConsumeOutcome{err: err}
					}
				}
				// A trailing card after already-flushed prose is withheld by
				// cardTail; release it as an action_card signal at turn end.
				if err := releaseCardTail(true); err != nil {
					turn.markClosed()
					return nativeConsumeOutcome{err: err}
				}
				if !st.contentFlushed && !st.toolCallsFlushed && textAccum.Len() == 0 {
					if strings.TrimSpace(final.Text) == "" {
						turn.markClosed()
						return nativeConsumeOutcome{err: errRetryEmptyReply, retryable: true}
					}
					if looksLikeFailureReply(final.Text) {
						turn.markClosed()
						return nativeConsumeOutcome{err: errRetryFailureReply, retryable: true}
					}
				}
				textTokens := estimateTokens(textAccum.String())
				reasoningTokens := estimateTokens(thoughtAccum.String())
				completionTokens := textTokens + reasoningTokens
				snap := conversationSnapshot{CID: final.ConversationID, RID: final.RequestID, RCID: final.ResponseID}
				if snap.CID == "" || snap.RID == "" || snap.RCID == "" {
					prev := turn.snapshotState()
					if snap.CID == "" {
						snap.CID = prev.CID
					}
					if snap.RID == "" {
						snap.RID = prev.RID
					}
					if snap.RCID == "" {
						snap.RCID = prev.RCID
					}
				}
				w.sessions.deleteByParked(turn)
				turn.markClosed()
				if err := sse.writeFinish(req.IncludeUsage, "stop", promptTokensEst, cachedTokensEst, completionTokens, reasoningTokens); err != nil {
					return nativeConsumeOutcome{err: err}
				}
				var sessionMeta map[string]any
				if snap.CID != "" && snap.RID != "" && snap.RCID != "" {
					if !req.Account.SaveHistory {
						w.sessions.markTemporary(snap.CID, account.handle, ttl)
					}
					sessionMeta = map[string]any{
						"cid":            snap.CID,
						"rid":            snap.RID,
						"rcid":           snap.RCID,
						"context_tokens": promptTokensEst + textTokens,
					}
				}
				_ = sse.writeSessionAndDone(sessionMeta)
				return nativeConsumeOutcome{done: true}
			case "error":
				err := ev.Err
				if err == nil {
					err = errors.New("native turn failed")
				}
				retryable := !st.contentFlushed && !st.toolCallsFlushed &&
					(isPreContentRetryable(err) || isStreamEOFError(err) || isTransientUpstreamError(err) || isSessionStaleError(err))
				turn.markClosed()
				return nativeConsumeOutcome{err: err, retryable: retryable}
			}
		}
	}
}

// interruptParkedTurnForSteer aborts an in-flight parked native turn before
// delivering its last tool results ("negative-ms" ordering), waits for the
// tool results to be written onto ExecuteRemoteTools so Robin commits them
// into conversation history, and then closes the parked turn immediately so
// the caller can send the trailing user steer as a continuation prompt on
// the same conversation.
func (w *worker) interruptParkedTurnForSteer(
	ctx context.Context,
	client robinClient,
	turn *nativeTurnSession,
	results []nativeToolResult,
) (conversationSnapshot, time.Duration, error, error) {
	closeAndWait := func() {
		w.sessions.deleteByParked(turn)
		turn.markClosed()
		select {
		case <-turn.done:
		case <-time.After(2 * time.Second):
		}
	}
	mergeSnap := func(base conversationSnapshot, final *streamFinal) conversationSnapshot {
		if cur := turn.snapshotState(); cur.CID != "" || cur.RID != "" || cur.RCID != "" {
			if cur.CID != "" {
				base.CID = cur.CID
			}
			if cur.RID != "" {
				base.RID = cur.RID
			}
			if cur.RCID != "" {
				base.RCID = cur.RCID
			}
		}
		if final != nil {
			if final.ConversationID != "" {
				base.CID = final.ConversationID
			}
			if final.RequestID != "" {
				base.RID = final.RequestID
			}
			if final.ResponseID != "" {
				base.RCID = final.ResponseID
			}
		}
		return base
	}
	drainFinal := func() *streamFinal {
		var final *streamFinal
		for {
			select {
			case ev, ok := <-turn.events:
				if !ok {
					return final
				}
				if ev.Kind == "done" {
					final = ev.Final
				}
			default:
				return final
			}
		}
	}

	// Step 1 (negative-ms): mark the parked turn abort-pending on Robin
	// BEFORE writing tool_results so Robin commits the tool results and ends
	// the turn cleanly without racing into a new tool dispatch or recording a
	// device disconnect.
	snap0 := turn.snapshotState()
	var (
		abortDur time.Duration
		abortErr error
	)
	if client != nil && snap0.CID != "" && snap0.RID != "" {
		t0 := time.Now()
		turn.markAbortSent()
		abortCtx, abortCancel := context.WithTimeout(ctx, nativeSteerAbortTimeout)
		abortErr = client.AbortGeneration(abortCtx, snap0.CID, snap0.RID)
		abortCancel()
		abortDur = time.Since(t0)
		if ctx.Err() != nil {
			closeAndWait()
			return conversationSnapshot{}, abortDur, abortErr, ctx.Err()
		}
	}

	// Step 2: half-close bidi after delivering the final tool results so
	// HTTP/2 flushes the tool_result DATA frame + END_STREAM in order instead
	// of racing an out-of-order RST_STREAM(CANCEL) against the write buffer.
	turn.markSteerClosing()
	if !turn.submitResults(results) {
		closeAndWait()
		return conversationSnapshot{}, abortDur, abortErr, errors.New("Parked native tool stream closed.")
	}
	if err := turn.waitResultsDelivered(ctx); err != nil {
		closeAndWait()
		return conversationSnapshot{}, abortDur, abortErr, err
	}

	// Step 3: if Robin already accepted AbortGeneration, give the aborted turn
	// a brief grace window to finish committing tool_results and close cleanly
	// on its own (draining events so runNativeTurn never blocks) before hard-closing.
	var final *streamFinal
	if abortErr == nil && nativeSteerGraceTimeout > 0 {
		grace := time.NewTimer(nativeSteerGraceTimeout)
		for {
			select {
			case <-turn.done:
				goto afterGrace
			case ev, ok := <-turn.events:
				if !ok {
					goto afterGrace
				}
				if ev.Kind == "done" {
					final = ev.Final
				}
			case <-grace.C:
				goto afterGrace
			case <-ctx.Done():
				goto afterGrace
			}
		}
	afterGrace:
		grace.Stop()
	}
	if drained := drainFinal(); drained != nil {
		final = drained
	}
	snap := mergeSnap(snap0, final)
	closeAndWait()
	if postFinal := drainFinal(); postFinal != nil {
		snap = mergeSnap(snap, postFinal)
	} else {
		snap = mergeSnap(snap, nil)
	}
	return snap, abortDur, abortErr, nil
}

func (w *worker) handleNativeChat(
	rw http.ResponseWriter,
	r *http.Request,
	req chatRequest,
	account *managedAccount,
	model advertisedModel,
	thinkingLevel int32,
	skipThinking bool,
	ttl time.Duration,
	tools []nativeToolSpec,
	files []fileAttachment,
	slot *requestSlot,
) {
	sse := newSSEWriter(rw, randomID("chatcmpl-"), model.ID)
	keepaliveStop := startSSEKeepalive(sse)
	defer close(keepaliveStop)
	st := &nativeStreamState{emittedThoughtLines: make(map[string]struct{}, 8)}

	uploadedFiles := func(list []fileAttachment) ([]proto.ChatAttachment, bool) {
		out := make([]proto.ChatAttachment, 0, len(list))
		for _, f := range list {
			att, uerr := account.client.UploadAttachment(r.Context(), f)
			if uerr != nil {
				if !sse.isStarted() {
					status, errType, code := classifyUpstreamError(uerr)
					writeErrorJSON(rw, status, errType, code, uerr.Error())
				}
				return nil, false
			}
			out = append(out, att)
		}
		return out, true
	}

	// Fast path: resume a live parked native batch directly from JS-supplied tool_results.
	if parkedTurnID := strings.TrimSpace(req.ParkedTurnID); parkedTurnID != "" {
		if peek, ok := w.sessions.peekParked(parkedTurnID, account.handle, model.ID); ok {
			if len(req.ToolResults) != len(peek.batch.calls) {
				writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "incomplete native tool batch")
				return
			}
			seen := make(map[string]bool, len(req.ToolResults))
			for _, res := range req.ToolResults {
				seen[res.CallID] = true
			}
			for _, call := range peek.batch.calls {
				if !seen[call.ID] {
					writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "incomplete native tool batch")
					return
				}
			}
		}
		entry, ok := w.sessions.claimParked(parkedTurnID, account.handle, model.ID)
		if !ok {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "parked_gone", "Parked native tool turn is no longer available.")
			return
		}
		if strings.TrimSpace(req.Prompt) != "" {
			// Steer: carry the parked turn's slot into the continuation turn.
			if h := entry.batch.turn.detachHold(); h != nil {
				slot.hold = h
			}
		}
		cached := entry.contextTokens
		prompt := cached
		for _, result := range req.ToolResults {
			prompt += estimateTokens(result.Content)
		}
		if steerPrompt := strings.TrimSpace(req.Prompt); steerPrompt != "" {
			snap, abortDur, abortErr, serr := w.interruptParkedTurnForSteer(r.Context(), account.client, entry.batch.turn, req.ToolResults)
			if serr != nil {
				if r.Context().Err() != nil {
					return
				}
				writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", serr.Error())
				return
			}
			if snap.CID == "" || snap.RID == "" {
				writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", "Parked native turn lacked conversation anchor for steer continuation.")
				return
			}
			if slot.hold == nil {
				// The parked turn ended before its slot could be carried over;
				// the steer continuation starts new upstream work and queues normally.
				hold, aerr := w.gateway.acquire(r.Context())
				if aerr != nil {
					status, errType, code := classifyUpstreamError(aerr)
					writeErrorJSON(rw, status, errType, code, aerr.Error())
					return
				}
				slot.hold = hold
			}
			fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native steer continuation cid=%s rid=%s rcid=%s abortMs=%d abortErr=%v tools=%d steerBytes=%d\n",
				snap.CID, snap.RID, snap.RCID, abortDur.Milliseconds(), abortErr, len(req.ToolResults), len(steerPrompt))
			req.Prompt = steerPrompt
			req.ParkedTurnID = ""
			req.ToolResults = nil
			req.Anchor = &sessionAnchor{
				CID:           snap.CID,
				RID:           snap.RID,
				RCID:          snap.RCID,
				ContextTokens: prompt,
			}
		} else {
			if !entry.batch.turn.submitResults(req.ToolResults) {
				writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", "Parked native tool stream closed.")
				return
			}
			outcome := w.consumeNativeTurn(rw, r, sse, entry.batch.turn, req, account, model, "", ttl, st, prompt, cached)
			if outcome.parked && slot.hold != nil {
				entry.batch.turn.attachHold(slot.hold)
				slot.hold = nil
			}
			if outcome.err != nil && !sse.isStarted() {
				if errors.Is(outcome.err, errRetrySybillRefusal) {
					writeErrorJSON(rw, http.StatusConflict, "conflict_error", "sybill_refusal", outcome.err.Error())
					return
				}
				if outcome.retryable || isTransientUpstreamError(outcome.err) || isSessionStaleError(outcome.err) {
					writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", outcome.err.Error())
					return
				}
				status, errType, code := classifyUpstreamError(outcome.err)
				writeErrorJSON(rw, status, errType, code, outcome.err.Error())
			}
			return
		}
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

	uploaded, ok := uploadedFiles(files)
	if !ok {
		return
	}

	var correctionDirective string
	buildAttemptPrompt := func() string {
		base := req.Prompt
		if correctionDirective == "" {
			return base
		}
		if base == "" {
			return correctionDirective
		}
		return base + "\n\n" + correctionDirective
	}

	var (
		lastErr              error
		ingestedChunkSnap    conversationSnapshot
		ingestedPrefixTokens int
	)

	for attempt := range maxChatRetries {
		st.attempt = attempt
		promptText := buildAttemptPrompt()

		var prefixTokens int
		activeSnap := conversationSnapshot{}
		if continuing {
			activeSnap = anchorSnap
		}
		if len(req.PrefixChunks) > 0 {
			if ingestedChunkSnap.CID == "" {
				chunkSnap, ptok, ierr := ingestPrefixChunks(r.Context(), account.client, model, req.Account.SaveHistory, activeSnap, req.PrefixChunks)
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
				ingestedChunkSnap = chunkSnap
				ingestedPrefixTokens = ptok
			}
			activeSnap = ingestedChunkSnap
			prefixTokens = ingestedPrefixTokens
		}

		uncachedEst := prefixTokens + estimateTokens(promptText) + estimateFileTokens(files)
		var promptTokensEst, cachedTokensEst int
		if continuing {
			cachedTokensEst = req.Anchor.ContextTokens
			promptTokensEst = cachedTokensEst + uncachedEst
		} else {
			promptTokensEst = uncachedEst
		}

		params := proto.ChatQueryParams{
			Text:          promptText,
			Temporary:     !req.Account.SaveHistory,
			ModeVariantID: model.ModeVariantID,
			ModeCategory:  model.ModeCategory,
			ThinkingLevel: thinkingLevel,
			SkipThinking:  skipThinking,
			Attachments:   uploaded,
		}
		applyAgentTargetParams(&params, account.client.DeviceID(), "", tools)
		if activeSnap.CID != "" {
			params.ConversationID = activeSnap.CID
			params.ParentRequestID = activeSnap.RID
			params.ParentResponseID = activeSnap.RCID
		}

		turn, serr := account.client.StartNativeTurn(withGenuineContinuation(context.Background(), continuing), params, tools)
		if serr != nil {
			lastErr = serr
			if continuing && !sse.isStarted() && isSessionStaleError(serr) {
				writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", serr.Error())
				return
			}
			if !st.contentFlushed && !st.toolCallsFlushed && r.Context().Err() == nil && attempt+1 < maxChatRetries && isTransientUpstreamError(serr) {
				if !waitRetryBackoff(r.Context(), attempt) {
					break
				}
				continue
			}
			break
		}
		w.trackNativeTurn(turn)
		turn.onFinish(releaseCID, func() {
			w.sessions.deleteByParked(turn)
			w.untrackNativeTurn(turn)
		})
		releaseCID = func() {}

		outcome := w.consumeNativeTurn(rw, r, sse, turn, req, account, model, "", ttl, st, promptTokensEst, cachedTokensEst)
		if outcome.parked && slot.hold != nil {
			// The upstream turn stays live while parked on client tools; keep
			// its gateway slot until the turn itself closes or expires.
			turn.attachHold(slot.hold)
			slot.hold = nil
		}
		if outcome.parked || outcome.done {
			return
		}
		lastErr = outcome.err
		if lastErr == nil {
			lastErr = errors.New("native turn ended without response")
		}
		fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native attempt=%d/%d failed retryable=%v sseStarted=%v continuing=%v promptBytes=%d chunks=%d err=%v\n",
			attempt+1, maxChatRetries, outcome.retryable, sse.isStarted(), continuing, len(promptText), len(req.PrefixChunks), lastErr)
		if errors.Is(lastErr, errRetrySybillRefusal) && !sse.isStarted() {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "sybill_refusal", lastErr.Error())
			return
		}
		if continuing && !sse.isStarted() && isSessionStaleError(lastErr) {
			writeErrorJSON(rw, http.StatusConflict, "conflict_error", "session_stale", lastErr.Error())
			return
		}
		if !outcome.retryable || st.contentFlushed || st.toolCallsFlushed || r.Context().Err() != nil || attempt+1 >= maxChatRetries {
			break
		}
		// Ensure the canceled attempt's ExecuteRemoteTools teardown and best-effort
		// AbortGeneration finish before starting attempt+1 on the same CID.
		turn.waitTeardown(r.Context(), cancelAbortTimeout+500*time.Millisecond)
		if r.Context().Err() != nil {
			break
		}
		if !continuing && isSessionStaleError(lastErr) {
			ingestedChunkSnap = conversationSnapshot{}
			ingestedPrefixTokens = 0
		}
		switch {
		case errors.Is(lastErr, errRetryFailureReply), errors.Is(lastErr, errRetryToolClaimIssue):
			correctionDirective = `Call the required client tool via run_command with CommandLine="#<tool_name> <raw JSON>".`
		case errors.Is(lastErr, errRetryEmptyReply):
			d := turn.diagSnapshot()
			if d.clientCalls == 0 && d.completeness == proto.CompletenessPartial && !d.sessionComplete {
				correctionDirective = `Your previous tool call was dropped by the upstream runtime because its arguments were too large. Retry with compact arguments (under ~6 KB per tool call; split large payloads or multi-item batches into smaller calls) or respond directly with visible content.`
			} else {
				correctionDirective = `Respond directly with visible content or call a declared client tool; do not emit leading blank lines or an empty reply.`
			}
		case errors.Is(lastErr, errRetryWhitespaceDegeneration):
			correctionDirective = `Respond directly with visible content or call a declared client tool; do not emit leading blank lines or an empty reply.`
		default:
			if isTransientUpstreamError(lastErr) && !waitRetryBackoff(r.Context(), attempt) {
				break
			}
		}
	}

	if lastErr != nil && !sse.isStarted() {
		status, errType, code := classifyUpstreamError(lastErr)
		writeErrorJSON(rw, status, errType, code, lastErr.Error())
	} else if lastErr != nil {
		fmt.Fprintf(os.Stderr, "zproxy-gemini-remote: native stream aborted after sse started (model=%s continuing=%v): %v\n",
			model.ID, continuing, lastErr)
	}
}
