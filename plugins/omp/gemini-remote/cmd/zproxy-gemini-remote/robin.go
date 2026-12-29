package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/sam/gemini-remote-linux/internal/proto"
	"github.com/sam/gemini-remote-linux/internal/scotty"
	"golang.org/x/net/http2"
	xproxy "golang.org/x/net/proxy"
)

const (
	defaultRobinHost        = "robinfrontend-pa.googleapis.com"
	robinBundleID           = "com.google.gemini.macos"
	robinUserAgent          = "grpc-c++/1.62.0 grpc-objc/1.62.0"
	defaultOAuthTokenURL    = "https://www.googleapis.com/oauth2/v4/token"
	defaultUserInfoURL      = "https://www.googleapis.com/oauth2/v3/userinfo"
	maxGRPCFrameBytes       = 64 << 20
	defaultMidStreamTimeout               = 120 * time.Second
	defaultContinuationFirstOutputTimeout = 60 * time.Second
	defaultPostTreeTimeout                = 8 * time.Second
	pathGetUserStatus       = "/assistant.mobile.robin.RobinService/GetUserStatus"
	pathListConversations   = "/assistant.mobile.robin.RobinService/ListConversations"
	pathDeleteConversation  = "/assistant.mobile.robin.RobinService/DeleteConversation"
	pathProcessQuery        = "/assistant.mobile.robin.RobinService/ProcessQuery"
	pathAbortGeneration     = "/assistant.mobile.robin.RobinService/AbortGeneration"
	pathExecuteRemoteTools  = "/assistant.mobile.robin.notify.GeminiNotifyService/ExecuteRemoteTools"
)

var errMidStreamIdleTimeout = errors.New("upstream stream stalled mid-response without completing")

var (
	secretBearerRe       = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`)
	secretAccessTokenRe  = regexp.MustCompile(`\bya29\.[A-Za-z0-9._~+/=-]+`)
	secretRefreshTokenRe = regexp.MustCompile(`1//[A-Za-z0-9._~+/=-]+`)
	secretClientSecretRe = regexp.MustCompile(`GOCSPX-[A-Za-z0-9_-]+`)
	secretFormParamRe    = regexp.MustCompile(`(?i)\b(client_secret|refresh_token|access_token)=[^&\s"']+`)
	nonSlugRe            = regexp.MustCompile(`[^a-z0-9]+`)
)

func sanitizeErrorText(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if idx := strings.Index(s, ";StartTimeMs="); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	if idx := strings.Index(s, " <eye3-"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	s = secretBearerRe.ReplaceAllString(s, "Bearer [redacted]")
	s = secretAccessTokenRe.ReplaceAllString(s, "[redacted-access-token]")
	s = secretRefreshTokenRe.ReplaceAllString(s, "[redacted-refresh-token]")
	s = secretClientSecretRe.ReplaceAllString(s, "[redacted-client-secret]")
	s = secretFormParamRe.ReplaceAllString(s, "$1=[redacted]")
	if len(s) > 512 {
		s = s[:512] + "..."
	}
	return s
}

type grpcStatusError struct {
	prefix  string
	status  string
	message string
}

func (e *grpcStatusError) Error() string {
	prefix := e.prefix
	if prefix == "" {
		prefix = "gRPC error"
	}
	msg := sanitizeErrorText(e.message)
	if msg == "" {
		return fmt.Sprintf("%s (status=%s)", prefix, e.status)
	}
	return fmt.Sprintf("%s (status=%s, msg=%s)", prefix, e.status, msg)
}

func (e *grpcStatusError) isTransient() bool {
	switch e.status {
	case "4", "14":
		return true
	case "13":
		low := strings.ToLower(e.message)
		return strings.Contains(low, "deadline_exceeded") ||
			strings.Contains(low, "unavailable") ||
			strings.Contains(low, "dependency rpc failed")
	default:
		return false
	}
}

func decodeGRPCMessage(raw string) string {
	if raw == "" {
		return ""
	}
	if unescaped, err := url.PathUnescape(raw); err == nil {
		return unescaped
	}
	return raw
}

func newGRPCStatusError(prefix, status, rawMsg string) *grpcStatusError {
	return &grpcStatusError{
		prefix:  prefix,
		status:  strings.TrimSpace(status),
		message: decodeGRPCMessage(rawMsg),
	}
}

type httpStatusError struct {
	status  int
	message string
}

func (e *httpStatusError) Error() string {
	return fmt.Sprintf("HTTP %d: %s", e.status, sanitizeErrorText(e.message))
}

func frameGRPC(payload []byte) []byte {
	out := make([]byte, 5+len(payload))
	out[0] = 0
	binary.BigEndian.PutUint32(out[1:5], uint32(len(payload)))
	copy(out[5:], payload)
	return out
}

func readGRPCFrame(r io.Reader) ([]byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	compressed := hdr[0]
	length := binary.BigEndian.Uint32(hdr[1:5])
	if length > maxGRPCFrameBytes {
		return nil, fmt.Errorf("gRPC frame exceeds %d bytes: %d", maxGRPCFrameBytes, length)
	}
	raw := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(r, raw); err != nil {
			return nil, err
		}
	}
	if compressed == 0 {
		return raw, nil
	}
	if compressed != 1 {
		return nil, fmt.Errorf("unsupported gRPC compression flag %d", compressed)
	}
	return decompressGRPCFrame(raw)
}

func decompressGRPCFrame(raw []byte) ([]byte, error) {
	if len(raw) == 0 {
		return raw, nil
	}
	if gr, err := gzip.NewReader(bytes.NewReader(raw)); err == nil {
		defer gr.Close()
		out, rerr := io.ReadAll(io.LimitReader(gr, maxGRPCFrameBytes+1))
		if rerr == nil && len(out) <= maxGRPCFrameBytes {
			return out, nil
		}
	}
	if zr, err := zlib.NewReader(bytes.NewReader(raw)); err == nil {
		defer zr.Close()
		out, rerr := io.ReadAll(io.LimitReader(zr, maxGRPCFrameBytes+1))
		if rerr == nil && len(out) <= maxGRPCFrameBytes {
			return out, nil
		}
	}
	fr := flate.NewReader(bytes.NewReader(raw))
	defer fr.Close()
	out, err := io.ReadAll(io.LimitReader(fr, maxGRPCFrameBytes+1))
	if err != nil {
		return nil, fmt.Errorf("decompress gRPC frame: %w", err)
	}
	if len(out) > maxGRPCFrameBytes {
		return nil, fmt.Errorf("decompressed gRPC frame exceeds %d bytes", maxGRPCFrameBytes)
	}
	return out, nil
}

func isStreamEOFError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "eof") ||
		strings.Contains(low, "stream error:") ||
		strings.Contains(low, "stream terminated") ||
		strings.Contains(low, "internal_error") ||
		strings.Contains(low, "connection reset") ||
		strings.Contains(low, "broken pipe")
}

func dialViaProxy(ctx context.Context, proxyRaw, network, targetAddr string) (net.Conn, error) {
	baseDialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	if strings.TrimSpace(proxyRaw) == "" {
		return baseDialer.DialContext(ctx, network, targetAddr)
	}
	parsed, err := url.Parse(strings.TrimSpace(proxyRaw))
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL: %w", err)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "socks5", "socks5h":
		d, err := xproxy.FromURL(parsed, baseDialer)
		if err != nil {
			return nil, fmt.Errorf("configure socks5 proxy: %w", err)
		}
		if cd, ok := d.(xproxy.ContextDialer); ok {
			return cd.DialContext(ctx, network, targetAddr)
		}
		return d.Dial(network, targetAddr)
	case "http", "https":
		proxyAddr := parsed.Host
		if !strings.Contains(proxyAddr, ":") {
			if strings.EqualFold(parsed.Scheme, "https") {
				proxyAddr += ":443"
			} else {
				proxyAddr += ":80"
			}
		}
		conn, err := baseDialer.DialContext(ctx, "tcp", proxyAddr)
		if err != nil {
			return nil, fmt.Errorf("dial HTTP proxy: %w", err)
		}
		if strings.EqualFold(parsed.Scheme, "https") {
			tlsConn := tls.Client(conn, &tls.Config{
				ServerName: parsed.Hostname(),
				MinVersion: tls.VersionTLS12,
			})
			if err := tlsConn.HandshakeContext(ctx); err != nil {
				_ = conn.Close()
				return nil, fmt.Errorf("TLS handshake with HTTPS proxy: %w", err)
			}
			conn = tlsConn
		}
		connectReq := &http.Request{
			Method: http.MethodConnect,
			URL:    &url.URL{Opaque: targetAddr},
			Host:   targetAddr,
			Header: make(http.Header),
		}
		if parsed.User != nil {
			pw, _ := parsed.User.Password()
			cred := base64.StdEncoding.EncodeToString([]byte(parsed.User.Username() + ":" + pw))
			connectReq.Header.Set("Proxy-Authorization", "Basic "+cred)
		}
		if err := connectReq.Write(conn); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("write proxy CONNECT: %w", err)
		}
		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, connectReq)
		if err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("read proxy CONNECT response: %w", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			_ = conn.Close()
			return nil, fmt.Errorf("proxy CONNECT rejected with HTTP %d", resp.StatusCode)
		}
		return conn, nil
	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q", parsed.Scheme)
	}
}

func newRobinH2Client(host, proxyRaw string) *http.Client {
	if host == "" {
		host = defaultRobinHost
	}
	tr := &http2.Transport{
		TLSClientConfig: &tls.Config{
			ServerName: host,
			NextProtos: []string{"h2"},
			MinVersion: tls.VersionTLS12,
		},
		DialTLSContext: func(ctx context.Context, network, addr string, cfg *tls.Config) (net.Conn, error) {
			rawConn, err := dialViaProxy(ctx, proxyRaw, network, addr)
			if err != nil {
				return nil, err
			}
			tlsConn := tls.Client(rawConn, cfg)
			if err := tlsConn.HandshakeContext(ctx); err != nil {
				_ = rawConn.Close()
				return nil, err
			}
			return tlsConn, nil
		},
		ReadIdleTimeout: 30 * time.Second,
		PingTimeout:     15 * time.Second,
	}
	return &http.Client{Transport: tr}
}

func newRobinHTTPClient(proxyRaw string, timeout time.Duration, checkRedirect func(*http.Request, []*http.Request) error) *http.Client {
	baseDialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
		DialContext:         baseDialer.DialContext,
	}
	if strings.TrimSpace(proxyRaw) != "" {
		if parsed, err := url.Parse(strings.TrimSpace(proxyRaw)); err == nil {
			switch strings.ToLower(parsed.Scheme) {
			case "http", "https":
				tr.Proxy = http.ProxyURL(parsed)
			case "socks5", "socks5h":
				tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
					return dialViaProxy(ctx, proxyRaw, network, addr)
				}
			}
		}
	}
	return &http.Client{
		Timeout:       timeout,
		Transport:     tr,
		CheckRedirect: checkRedirect,
	}
}

func isAllowedScottyHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	return h == "google.com" || strings.HasSuffix(h, ".google.com") ||
		h == "googleapis.com" || strings.HasSuffix(h, ".googleapis.com")
}

func checkScottyRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 5 {
		return errors.New("Scotty upload redirect limit exceeded")
	}
	if !strings.EqualFold(req.URL.Scheme, "https") || !isAllowedScottyHost(req.URL.Hostname()) {
		req.Header.Del("Authorization")
		return fmt.Errorf("disallowed Scotty redirect target %q", req.URL.Hostname())
	}
	if len(via) > 0 && !strings.EqualFold(req.URL.Hostname(), via[len(via)-1].URL.Hostname()) {
		req.Header.Del("Authorization")
	}
	return nil
}

// Model catalog definitions matching Robin GetUserStatus variant hashes.
type advertisedModel struct {
	ID               string   `json:"id"`
	DisplayName      string   `json:"displayName"`
	ModeVariantID    string   `json:"modeVariantId"`
	ModeCategory     int32    `json:"modeCategory"`
	ThinkingLevels   []string `json:"thinkingLevels"`
	ContextWindow    int      `json:"contextWindow"`
	RequiresAdvanced bool     `json:"requiresAdvanced"`
}

type knownModelSpec struct {
	ID               string
	DisplayName      string
	ModeVariantID    string
	ModeCategory     int32
	SupportsThinking bool
	RequiresAdvanced bool
	Aliases          []string
}

var knownRobinModels = []knownModelSpec{
	{
		ID:               "gemini-auto",
		DisplayName:      "Gemini Auto",
		ModeVariantID:    "1d44b34bcaa1c04d",
		ModeCategory:     6,
		SupportsThinking: false,
		Aliases:          []string{"auto", "gemini-default", "default"},
	},
	{
		ID:               "gemini-helium",
		DisplayName:      "Gemini Helium",
		ModeVariantID:    "56fdd199312815e2",
		ModeCategory:     1,
		SupportsThinking: true,
		Aliases:          []string{"helium", "4-helium", "4 helium", "gemini-4-helium", "gemini-4-hydrogen", "hydrogen", "4-hydrogen", "4 hydrogen"},
	},
	{
		ID:               "gemini-4-neon",
		DisplayName:      "Gemini 4 Neon",
		ModeVariantID:    "797f3d0293f288ad",
		ModeCategory:     3,
		SupportsThinking: true,
		RequiresAdvanced: true,
		Aliases:          []string{"neon", "4-neon", "4 neon"},
	},
	{
		ID:               "gemini-4-carbon",
		DisplayName:      "Gemini 4 Carbon",
		ModeVariantID:    "95a4c0abcba24364",
		ModeCategory:     8,
		SupportsThinking: true,
		RequiresAdvanced: true,
		Aliases:          []string{"carbon", "4-carbon", "4 carbon"},
	},
}

func (k knownModelSpec) advertised(ctxWin int) advertisedModel {
	levels := []string{}
	if k.SupportsThinking {
		levels = []string{"low", "medium", "high"}
	}
	return advertisedModel{
		ID: k.ID, DisplayName: k.DisplayName, ModeVariantID: k.ModeVariantID,
		ModeCategory: k.ModeCategory, ThinkingLevels: levels,
		ContextWindow: ctxWin, RequiresAdvanced: k.RequiresAdvanced,
	}
}

func contextWindowForTier(tier string) int {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case "ultra", "pro", "advanced":
		return paidContextWindow
	default:
		return defaultContextWindow
	}
}

func slugifyModelName(name, fallbackID string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	slug := strings.Trim(nonSlugRe.ReplaceAllString(lower, "-"), "-")
	if slug == "" {
		slug = strings.ToLower(strings.TrimSpace(fallbackID))
	}
	if !strings.HasPrefix(slug, "gemini-") {
		slug = "gemini-" + slug
	}
	return slug
}

func toAdvertisedModels(status *proto.UserStatusResult) []advertisedModel {
	ctxWin := defaultContextWindow
	if status != nil {
		ctxWin = contextWindowForTier(status.Tier)
	}
	knownByVariant := make(map[string]knownModelSpec, len(knownRobinModels))
	for _, k := range knownRobinModels {
		knownByVariant[strings.ToLower(k.ModeVariantID)] = k
	}
	var out []advertisedModel
	seen := make(map[string]bool)
	if status != nil {
		for _, opt := range status.Models {
			variant := strings.TrimSpace(opt.ID)
			if variant == "" {
				continue
			}
			var item advertisedModel
			if known, ok := knownByVariant[strings.ToLower(variant)]; ok {
				item = known.advertised(ctxWin)
				item.ModeVariantID = variant
				item.RequiresAdvanced = opt.RequiresAdvanced || known.RequiresAdvanced
				if opt.ModeCategory != 0 {
					item.ModeCategory = opt.ModeCategory
				}
			} else {
				name := strings.TrimSpace(opt.FullModeName)
				if name == "" {
					name = strings.TrimSpace(opt.ModeName)
				}
				if name == "" {
					name = strings.TrimSpace(opt.Title)
				}
				id := slugifyModelName(name, variant)
				if name == "" {
					name = id
				}
				levels := []string{}
				if opt.SupportsThinking && opt.ModeCategory != 6 {
					levels = []string{"low", "medium", "high"}
				}
				item = advertisedModel{
					ID:               id,
					DisplayName:      name,
					ModeVariantID:    variant,
					ModeCategory:     opt.ModeCategory,
					ThinkingLevels:   levels,
					ContextWindow:    ctxWin,
					RequiresAdvanced: opt.RequiresAdvanced,
				}
			}
			if seen[item.ID] {
				continue
			}
			seen[item.ID] = true
			out = append(out, item)
		}
	}
	// Some paid accounts return only the Auto picker. Keep its actual variant,
	// but let the gateway route explicit model IDs just as ResolveModel does.
	// Never substitute Auto for an explicit mode; Robin may reject that mode.
	autoOnly := len(out) == 1 && out[0].ModeCategory == 6 && ctxWin == paidContextWindow
	if len(out) == 0 || autoOnly {
		for _, known := range knownRobinModels {
			if autoOnly && (known.ModeCategory == 6 || seen[known.ID]) {
				continue
			}
			out = append(out, known.advertised(ctxWin))
		}
	}
	return out
}

func normalizeRequestedModelID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	for _, prefix := range []string{"mac-xml/", "mac-hermes/", "mac-native/", "gemini-remote/", "gemini-native/", "models/", "google/"} {
		s = strings.TrimPrefix(s, prefix)
	}
	s = strings.TrimSuffix(s, "[1m]")
	return strings.TrimSpace(s)
}

func resolveModelFromList(requested string, models []advertisedModel) (advertisedModel, error) {
	norm := normalizeRequestedModelID(requested)
	if norm == "" {
		return advertisedModel{}, errors.New("model is required")
	}
	// Map well-known aliases to canonical IDs first.
	for _, known := range knownRobinModels {
		if norm == known.ID || norm == strings.ToLower(known.ModeVariantID) {
			norm = known.ID
			break
		}
		for _, alias := range known.Aliases {
			if norm == alias {
				norm = known.ID
				break
			}
		}
	}
	for _, m := range models {
		if strings.EqualFold(m.ID, norm) || strings.EqualFold(m.ModeVariantID, norm) {
			return m, nil
		}
	}
	// Explicit built-in mode IDs can be absent from the picker.
	for _, known := range knownRobinModels {
		if strings.EqualFold(known.ID, norm) || strings.EqualFold(known.ModeVariantID, norm) {
			return known.advertised(defaultContextWindow), nil
		}
	}
	return advertisedModel{}, fmt.Errorf("unknown Gemini Remote model %q", requested)
}

type tokenSnapshot struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
	ExpiryMs     int64  `json:"expiryMs"`
	TokenVersion uint64 `json:"tokenVersion"`
}

type streamEvent struct {
	ConversationID string
	RequestID      string
	ResponseID     string
	TextDelta      string
	ThoughtsDelta  string
	TreeCompleted  bool
	Terminal       bool
}

type streamFinal struct {
	ConversationID string
	RequestID      string
	ResponseID     string
	Text           string
	Thoughts       string
	TreeCompleted  bool
	Terminal       bool
}

type robinClient interface {
	Init(ctx context.Context, forceRefresh bool) error
	RefreshToken(ctx context.Context, force bool) (tokenSnapshot, error)
	TokenSnapshot() tokenSnapshot
	Models() []advertisedModel
	ResolveModel(id string) (advertisedModel, error)
	Email() string
	Tier() string
	ContextWindow() int
	DeviceID() string
	AcceptTermsOfService(ctx context.Context, checkOnly bool, versionNo int32) (*acceptTermsResult, error)
	UploadAttachment(ctx context.Context, att fileAttachment) (proto.ChatAttachment, error)
	StreamQuery(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error)
	StartNativeTurn(ctx context.Context, params proto.ChatQueryParams, tools []nativeToolSpec) (*nativeTurnSession, error)
	AbortGeneration(ctx context.Context, cid, rid string) error
	DeleteConversation(ctx context.Context, cid string) error
	CloseIdleConnections()
}

type refreshFlight struct {
	done chan struct{}
	snap tokenSnapshot
	err  error
}

type realRobinClient struct {
	mu            sync.Mutex
	accessToken   string
	refreshToken  string
	expiry        time.Time
	clientID      string
	clientSecret  string
	deviceID      string
	locale        string
	timeZone      string
	autoAcceptTOS bool
	email         string
	tier          string
	models        []advertisedModel
	version       atomic.Uint64

	refreshMu  sync.Mutex
	refreshing *refreshFlight

	baseURL          string // e.g. https://robinfrontend-pa.googleapis.com
	tokenURL         string
	userInfoURL      string
	uploadEndpoint   string
	h2Client         *http.Client
	httpClient       *http.Client
	uploadClient     *http.Client
	midStreamTimeout               time.Duration
	continuationFirstOutputTimeout time.Duration
	postTreeTimeout                time.Duration
}

func randomDeviceUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08X-%04X-%04X-%04X-%012X", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// normalizeRobinMetadataLocale avoids Robin's stalled-stream behavior when the
// ChatRequestMetadata locale (interface_locale field 2 + language_code field 7)
// is en-US/en: the server emits the answer bytes then never sends end_of_data.
// Non-en locales pass through unchanged; empty/en* locales are normalized to
// zh-CN, which closes cleanly in live probes. The metadata locale does not
// control answer language. Accept-Language and UserQuery locale remain the
// caller's configured values.
func normalizeRobinMetadataLocale(locale string) string {
	trimmed := strings.TrimSpace(locale)
	lower := strings.ToLower(trimmed)
	if lower == "" || lower == "en" || strings.HasPrefix(lower, "en-") || strings.HasPrefix(lower, "en_") {
		return "zh-CN"
	}
	return trimmed
}

func newRealRobinClient(cred accountCredentials) (*realRobinClient, error) {
	devID := strings.ToUpper(strings.TrimSpace(cred.DeviceID))
	if devID == "" {
		devID = randomDeviceUUID()
	}
	locale := strings.TrimSpace(cred.Locale)
	if locale == "" {
		locale = "en-US"
	}
	tz := strings.TrimSpace(cred.TimeZone)
	if tz == "" {
		tz = "UTC"
	}
	var expiry time.Time
	if cred.ExpiryMs > 0 {
		expiry = time.UnixMilli(cred.ExpiryMs)
	}
	c := &realRobinClient{
		accessToken:    strings.TrimSpace(cred.AccessToken),
		refreshToken:   strings.TrimSpace(cred.RefreshToken),
		expiry:         expiry,
		clientID:       strings.TrimSpace(cred.ClientID),
		clientSecret:   strings.TrimSpace(cred.ClientSecret),
		deviceID:       devID,
		locale:         locale,
		timeZone:       tz,
		autoAcceptTOS:  cred.AutoAcceptTOS,
		baseURL:        "https://" + defaultRobinHost,
		tokenURL:       defaultOAuthTokenURL,
		userInfoURL:    defaultUserInfoURL,
		uploadEndpoint: scotty.UploadEndpoint,
		h2Client:       newRobinH2Client(defaultRobinHost, cred.Proxy),
		httpClient:     newRobinHTTPClient(cred.Proxy, 20*time.Second, nil),
		uploadClient:   newRobinHTTPClient(cred.Proxy, 60*time.Second, checkScottyRedirect),
	}
	return c, nil
}

func (c *realRobinClient) CloseIdleConnections() {
	if c.h2Client != nil {
		c.h2Client.CloseIdleConnections()
	}
	if c.httpClient != nil {
		c.httpClient.CloseIdleConnections()
	}
	if c.uploadClient != nil {
		c.uploadClient.CloseIdleConnections()
	}
}

func (c *realRobinClient) chatMetadata() []byte {
	return proto.EncodeChatRequestMetadata(normalizeRobinMetadataLocale(c.locale), c.timeZone, c.deviceID)
}

func (c *realRobinClient) requestMetadata() []byte {
	return proto.EncodeRequestMetadata(normalizeRobinMetadataLocale(c.locale), c.timeZone, nativeAppVersion, "", c.deviceID)
}

func (c *realRobinClient) DeviceID() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.deviceID
}

func (c *realRobinClient) TokenSnapshot() tokenSnapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	var expMs int64
	if !c.expiry.IsZero() {
		expMs = c.expiry.UnixMilli()
	}
	return tokenSnapshot{
		AccessToken:  c.accessToken,
		RefreshToken: c.refreshToken,
		ExpiryMs:     expMs,
		TokenVersion: c.version.Load(),
	}
}

func (c *realRobinClient) Email() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.email
}

func (c *realRobinClient) Tier() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.tier
}

func (c *realRobinClient) ContextWindow() int {
	return contextWindowForTier(c.Tier())
}

func (c *realRobinClient) Models() []advertisedModel {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]advertisedModel(nil), c.models...)
}

func (c *realRobinClient) ResolveModel(id string) (advertisedModel, error) {
	return resolveModelFromList(id, c.Models())
}

func (c *realRobinClient) getAccessToken(ctx context.Context, force bool) (string, error) {
	c.mu.Lock()
	tok := c.accessToken
	ref := c.refreshToken
	exp := c.expiry
	c.mu.Unlock()

	if !force && tok != "" && (exp.IsZero() || time.Until(exp) > 2*time.Minute) {
		return tok, nil
	}
	if ref == "" {
		if !force && tok != "" {
			return tok, nil
		}
		return "", &httpStatusError{status: http.StatusUnauthorized, message: "missing refresh_token; re-authentication required"}
	}
	snap, err := c.RefreshToken(ctx, force)
	if err != nil {
		return "", err
	}
	return snap.AccessToken, nil
}

func (c *realRobinClient) RefreshToken(ctx context.Context, force bool) (tokenSnapshot, error) {
	c.refreshMu.Lock()
	if fl := c.refreshing; fl != nil {
		c.refreshMu.Unlock()
		select {
		case <-fl.done:
			return fl.snap, fl.err
		case <-ctx.Done():
			return tokenSnapshot{}, ctx.Err()
		}
	}
	if !force {
		c.mu.Lock()
		valid := c.accessToken != "" && !c.expiry.IsZero() && time.Until(c.expiry) > 2*time.Minute
		c.mu.Unlock()
		if valid {
			c.refreshMu.Unlock()
			return c.TokenSnapshot(), nil
		}
	}
	fl := &refreshFlight{done: make(chan struct{})}
	c.refreshing = fl
	c.refreshMu.Unlock()

	go func() {
		defer func() {
			c.refreshMu.Lock()
			if c.refreshing == fl {
				c.refreshing = nil
			}
			c.refreshMu.Unlock()
			close(fl.done)
		}()
		reqCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 25*time.Second)
		defer cancel()
		fl.snap, fl.err = c.doRefreshHTTP(reqCtx)
	}()

	select {
	case <-fl.done:
		return fl.snap, fl.err
	case <-ctx.Done():
		return tokenSnapshot{}, ctx.Err()
	}
}

func (c *realRobinClient) doRefreshHTTP(ctx context.Context) (tokenSnapshot, error) {
	c.mu.Lock()
	ref := c.refreshToken
	cid := c.clientID
	csec := c.clientSecret
	c.mu.Unlock()
	if ref == "" {
		return tokenSnapshot{}, &httpStatusError{status: http.StatusUnauthorized, message: "refresh_token is missing"}
	}
	if cid == "" || csec == "" {
		return tokenSnapshot{}, &httpStatusError{status: http.StatusUnauthorized, message: "OAuth clientId and clientSecret are required to refresh tokens"}
	}
	form := url.Values{
		"client_id":     {cid},
		"client_secret": {csec},
		"refresh_token": {ref},
		"grant_type":    {"refresh_token"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return tokenSnapshot{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return tokenSnapshot{}, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		status := resp.StatusCode
		if status == http.StatusBadRequest && strings.Contains(strings.ToLower(string(body)), "invalid_grant") {
			status = http.StatusUnauthorized
		}
		return tokenSnapshot{}, &httpStatusError{status: status, message: "OAuth token refresh failed: " + string(body)}
	}
	var raw struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int    `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return tokenSnapshot{}, fmt.Errorf("parse OAuth refresh response: %w", err)
	}
	if strings.TrimSpace(raw.AccessToken) == "" {
		return tokenSnapshot{}, &httpStatusError{status: http.StatusUnauthorized, message: "OAuth refresh returned empty access_token"}
	}
	if raw.ExpiresIn <= 0 {
		raw.ExpiresIn = 3600
	}
	c.mu.Lock()
	c.accessToken = strings.TrimSpace(raw.AccessToken)
	if strings.TrimSpace(raw.RefreshToken) != "" {
		c.refreshToken = strings.TrimSpace(raw.RefreshToken)
	}
	c.expiry = time.Now().Add(time.Duration(raw.ExpiresIn) * time.Second)
	c.mu.Unlock()
	c.version.Add(1)
	return c.TokenSnapshot(), nil
}

func (c *realRobinClient) exchangeAuthCode(ctx context.Context, code, codeVerifier, redirectURI string) (tokenSnapshot, error) {
	c.mu.Lock()
	cid := c.clientID
	csec := c.clientSecret
	c.mu.Unlock()
	if cid == "" || csec == "" {
		return tokenSnapshot{}, errors.New("clientId and clientSecret are required")
	}
	form := url.Values{
		"client_id":     {cid},
		"client_secret": {csec},
		"code":          {strings.TrimSpace(code)},
		"code_verifier": {strings.TrimSpace(codeVerifier)},
		"redirect_uri":  {strings.TrimSpace(redirectURI)},
		"grant_type":    {"authorization_code"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return tokenSnapshot{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return tokenSnapshot{}, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		status := resp.StatusCode
		if status == http.StatusBadRequest {
			status = http.StatusUnauthorized
		}
		return tokenSnapshot{}, &httpStatusError{status: status, message: "OAuth code exchange failed: " + string(body)}
	}
	var raw struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int    `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		return tokenSnapshot{}, fmt.Errorf("parse OAuth exchange response: %w", err)
	}
	if strings.TrimSpace(raw.AccessToken) == "" {
		return tokenSnapshot{}, &httpStatusError{status: http.StatusUnauthorized, message: "OAuth code exchange returned empty access_token"}
	}
	if raw.ExpiresIn <= 0 {
		raw.ExpiresIn = 3600
	}
	c.mu.Lock()
	c.accessToken = strings.TrimSpace(raw.AccessToken)
	if strings.TrimSpace(raw.RefreshToken) != "" {
		c.refreshToken = strings.TrimSpace(raw.RefreshToken)
	}
	c.expiry = time.Now().Add(time.Duration(raw.ExpiresIn) * time.Second)
	c.mu.Unlock()
	c.version.Add(1)
	return c.TokenSnapshot(), nil
}

func (c *realRobinClient) fetchUserInfo(ctx context.Context) (string, error) {
	token, err := c.getAccessToken(ctx, false)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.userInfoURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	if resp.StatusCode == http.StatusUnauthorized {
		return "", &httpStatusError{status: http.StatusUnauthorized, message: "userinfo unauthorized"}
	}
	if resp.StatusCode != http.StatusOK {
		return "", &httpStatusError{status: resp.StatusCode, message: "userinfo failed"}
	}
	var ui struct {
		Email string `json:"email"`
	}
	if err := json.Unmarshal(body, &ui); err != nil {
		return "", err
	}
	email := strings.ToLower(strings.TrimSpace(ui.Email))
	if email != "" {
		c.mu.Lock()
		c.email = email
		c.mu.Unlock()
	}
	return email, nil
}

func (c *realRobinClient) setRobinHeaders(req *http.Request, token string) {
	req.Header.Set("Content-Type", "application/grpc")
	req.Header.Set("TE", "trailers")
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-Ios-Bundle-Identifier", robinBundleID)
	req.Header.Set("Accept-Language", c.locale)
	req.Header.Set("User-Agent", robinUserAgent)
}

func isIdempotentReadRPC(path string) bool {
	switch path {
	case pathGetUserStatus, pathListConversations, pathGetTermsOfServiceVersion:
		return true
	default:
		return false
	}
}

func (c *realRobinClient) invokeUnaryOnce(ctx context.Context, path string, payload []byte, token string) ([]byte, bool, error) {
	reqURL := c.baseURL + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, bytes.NewReader(frameGRPC(payload)))
	if err != nil {
		return nil, false, err
	}
	c.setRobinHeaders(req, token)

	resp, err := c.h2Client.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, true, &httpStatusError{status: http.StatusUnauthorized, message: "Robin unary unauthorized"}
	}
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusUnsupportedMediaType {
		// Fallback to /$rpc endpoint as in upstream robin/client.go.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		fallbackURL := c.baseURL + "/$rpc" + path
		freq, ferr := http.NewRequestWithContext(ctx, http.MethodPost, fallbackURL, bytes.NewReader(payload))
		if ferr != nil {
			return nil, false, ferr
		}
		freq.Header.Set("Content-Type", "application/x-protobuf")
		freq.Header.Set("Authorization", "Bearer "+token)
		freq.Header.Set("X-Ios-Bundle-Identifier", robinBundleID)
		freq.Header.Set("Accept-Language", c.locale)
		fresp, ferr := c.httpClient.Do(freq)
		if ferr != nil {
			return nil, false, ferr
		}
		defer fresp.Body.Close()
		fbody, _ := io.ReadAll(io.LimitReader(fresp.Body, maxGRPCFrameBytes))
		if fresp.StatusCode == http.StatusUnauthorized {
			return nil, true, &httpStatusError{status: http.StatusUnauthorized, message: "Robin /$rpc unauthorized"}
		}
		if fresp.StatusCode != http.StatusOK {
			return nil, false, &httpStatusError{status: fresp.StatusCode, message: string(fbody)}
		}
		return fbody, false, nil
	}
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return nil, false, &httpStatusError{status: resp.StatusCode, message: string(raw)}
	}

	frame, rerr := readGRPCFrame(resp.Body)
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 8192))
	grpcStatus := resp.Trailer.Get("Grpc-Status")
	if grpcStatus == "" {
		grpcStatus = resp.Header.Get("Grpc-Status")
	}
	grpcMsg := resp.Trailer.Get("Grpc-Message")
	if grpcMsg == "" {
		grpcMsg = resp.Header.Get("Grpc-Message")
	}
	if grpcStatus != "" && grpcStatus != "0" {
		return nil, grpcStatus == "16", newGRPCStatusError("Robin gRPC error", grpcStatus, grpcMsg)
	}
	if rerr != nil && !errors.Is(rerr, io.EOF) {
		return nil, false, rerr
	}
	return frame, false, nil
}

func (c *realRobinClient) invokeUnary(ctx context.Context, path string, payload []byte) ([]byte, error) {
	token, err := c.getAccessToken(ctx, false)
	if err != nil {
		return nil, err
	}
	refreshed := false
	maxAttempts := 1
	if isIdempotentReadRPC(path) {
		maxAttempts = 2
	}
	for attempt := range maxAttempts {
		data, needRefresh, uerr := c.invokeUnaryOnce(ctx, path, payload, token)
		if uerr == nil {
			return data, nil
		}
		if needRefresh && !refreshed {
			refreshed = true
			newTok, rerr := c.getAccessToken(ctx, true)
			if rerr != nil {
				return nil, rerr
			}
			token = newTok
			data, _, uerr = c.invokeUnaryOnce(ctx, path, payload, token)
			if uerr == nil {
				return data, nil
			}
		}
		var gerr *grpcStatusError
		if attempt+1 < maxAttempts && errors.As(uerr, &gerr) && gerr.isTransient() && ctx.Err() == nil {
			select {
			case <-time.After(300 * time.Millisecond):
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return nil, uerr
	}
	return nil, errors.New("Robin unary RPC failed")
}

func (c *realRobinClient) fetchUserStatus(ctx context.Context) (*proto.UserStatusResult, error) {
	reqBytes := proto.EncodeGetUserStatusRequest(c.chatMetadata())
	respBytes, err := c.invokeUnary(ctx, pathGetUserStatus, reqBytes)
	if err != nil {
		return nil, err
	}
	return proto.DecodeGetUserStatusResponse(respBytes)
}

func (c *realRobinClient) Init(ctx context.Context, forceRefresh bool) error {
	if forceRefresh {
		if _, err := c.getAccessToken(ctx, true); err != nil {
			return err
		}
	}
	status, err := c.fetchUserStatus(ctx)
	if err != nil && c.autoAcceptTOS && isTermsOfServiceRequiredError(err) {
		if _, terr := c.AcceptTermsOfService(ctx, false, 0); terr == nil {
			status, err = c.fetchUserStatus(ctx)
		}
	}
	if err != nil {
		return err
	}
	models := toAdvertisedModels(status)
	c.mu.Lock()
	if status != nil {
		c.tier = status.Tier
	}
	c.models = models
	c.mu.Unlock()

	if c.Email() == "" {
		_, _ = c.fetchUserInfo(ctx)
	}
	return nil
}

func (c *realRobinClient) AcceptTermsOfService(ctx context.Context, checkOnly bool, versionNo int32) (*acceptTermsResult, error) {
	meta := c.chatMetadata()
	var info *tosVersionResult
	tosVer := versionNo
	tosVerNo := versionNo

	if checkOnly || tosVerNo <= 0 {
		reqBytes := encodeGetTermsOfServiceVersionRequest(c.locale, meta)
		respBytes, err := c.invokeUnary(ctx, pathGetTermsOfServiceVersion, reqBytes)
		if err != nil {
			if !checkOnly {
				// Account may already have accepted TOS when GetTermsOfServiceVersion rejects.
				if _, lerr := c.invokeUnary(ctx, pathListConversations, proto.EncodeListConversationsRequest(meta, 1, "")); lerr == nil {
					return &acceptTermsResult{Accepted: true, AlreadyAccepted: true}, nil
				}
			}
			return nil, fmt.Errorf("fetch Terms of Service version: %w", err)
		}
		decoded, derr := decodeGetTermsOfServiceVersionResponse(respBytes)
		if derr != nil {
			return nil, derr
		}
		info = decoded
		tosVer = decoded.TosVersion
		tosVerNo = decoded.effectiveVersionNo()
	}

	if checkOnly {
		res := &acceptTermsResult{
			Accepted:  false,
			VersionNo: tosVerNo,
		}
		if info != nil {
			res.Title = info.Data.Title
			res.PrivacyURL = info.Data.RobinPrivacyURL
		}
		return res, nil
	}

	if tosVerNo <= 0 {
		if _, lerr := c.invokeUnary(ctx, pathListConversations, proto.EncodeListConversationsRequest(meta, 1, "")); lerr == nil {
			res := &acceptTermsResult{Accepted: true, AlreadyAccepted: true}
			if info != nil {
				res.Title = info.Data.Title
				res.PrivacyURL = info.Data.RobinPrivacyURL
			}
			return res, nil
		}
		return nil, errors.New("unable to determine Terms of Service version")
	}
	if tosVer <= 0 {
		tosVer = tosVerNo
	}
	acceptBytes := encodeAcceptTermsOfServiceRequest(tosVer, tosVerNo, c.locale, meta, time.Now().UTC())
	if _, err := c.invokeUnary(ctx, pathAcceptTermsOfService, acceptBytes); err != nil {
		return nil, fmt.Errorf("accept Terms of Service (version=%d): %w", tosVerNo, err)
	}
	res := &acceptTermsResult{
		Accepted:  true,
		VersionNo: tosVerNo,
	}
	if info != nil {
		res.Title = info.Data.Title
		res.PrivacyURL = info.Data.RobinPrivacyURL
	}
	return res, nil
}

func (c *realRobinClient) UploadAttachment(ctx context.Context, att fileAttachment) (proto.ChatAttachment, error) {
	token, err := c.getAccessToken(ctx, false)
	if err != nil {
		return proto.ChatAttachment{}, err
	}
	mimeType := att.MimeType
	if mimeType == "" {
		mimeType = scotty.DetectMimeType(att.FileName, att.Data)
	}
	fileName := att.FileName
	if fileName == "" {
		fileName = "file"
	}

	startReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.uploadEndpoint, strings.NewReader("File name: "+fileName))
	if err != nil {
		return proto.ChatAttachment{}, err
	}
	startReq.Header.Set("Authorization", "Bearer "+token)
	startReq.Header.Set("Push-ID", scotty.PushID)
	startReq.Header.Set("X-Tenant-Id", scotty.TenantID)
	startReq.Header.Set("X-Goog-Upload-Protocol", "resumable")
	startReq.Header.Set("X-Goog-Upload-Command", "start")
	startReq.Header.Set("X-Goog-Upload-Header-Content-Length", fmt.Sprintf("%d", len(att.Data)))
	startReq.Header.Set("X-Goog-Upload-Header-Content-Type", mimeType)
	startReq.Header.Set("Content-Type", "application/x-www-form-urlencoded;charset=utf-8")

	startResp, err := c.uploadClient.Do(startReq)
	if err != nil {
		return proto.ChatAttachment{}, fmt.Errorf("Scotty upload start failed: %w", err)
	}
	uploadURL := strings.TrimSpace(startResp.Header.Get("X-Goog-Upload-URL"))
	if startResp.StatusCode != http.StatusOK || uploadURL == "" {
		raw, _ := io.ReadAll(io.LimitReader(startResp.Body, 4096))
		_ = startResp.Body.Close()
		return proto.ChatAttachment{}, &httpStatusError{status: startResp.StatusCode, message: "Scotty upload start: " + string(raw)}
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(startResp.Body, 4096))
	_ = startResp.Body.Close()

	// Allow loopback test servers when uploadEndpoint is overridden in unit tests;
	// in production strictly require HTTPS + google.com/googleapis.com.
	if c.uploadEndpoint == scotty.UploadEndpoint {
		parsed, perr := url.Parse(uploadURL)
		if perr != nil || !strings.EqualFold(parsed.Scheme, "https") || !isAllowedScottyHost(parsed.Hostname()) {
			return proto.ChatAttachment{}, fmt.Errorf("disallowed Scotty upload URL host")
		}
	}

	upReq, err := http.NewRequestWithContext(ctx, http.MethodPost, uploadURL, bytes.NewReader(att.Data))
	if err != nil {
		return proto.ChatAttachment{}, err
	}
	upReq.Header.Set("Authorization", "Bearer "+token)
	upReq.Header.Set("Push-ID", scotty.PushID)
	upReq.Header.Set("X-Tenant-Id", scotty.TenantID)
	upReq.Header.Set("X-Goog-Upload-Command", "upload, finalize")
	upReq.Header.Set("X-Goog-Upload-Offset", "0")
	upReq.Header.Set("Content-Type", mimeType)

	upResp, err := c.uploadClient.Do(upReq)
	if err != nil {
		return proto.ChatAttachment{}, fmt.Errorf("Scotty upload finalize failed: %w", err)
	}
	defer upResp.Body.Close()
	respBytes, err := io.ReadAll(io.LimitReader(upResp.Body, 64<<10))
	if err != nil {
		return proto.ChatAttachment{}, err
	}
	if upResp.StatusCode != http.StatusOK {
		return proto.ChatAttachment{}, &httpStatusError{status: upResp.StatusCode, message: "Scotty finalize: " + string(respBytes)}
	}
	blobID := strings.TrimSpace(string(respBytes))
	if blobID == "" {
		return proto.ChatAttachment{}, errors.New("Scotty returned empty blob_id")
	}
	return proto.ChatAttachment{
		BlobID:     blobID,
		FileType:   scotty.ClassifyFileType(mimeType, fileName),
		MimeType:   mimeType,
		FileSource: 1, // standard user attachment
		Name:       fileName,
	}, nil
}

func (c *realRobinClient) AbortGeneration(ctx context.Context, cid, rid string) error {
	if strings.TrimSpace(cid) == "" || strings.TrimSpace(rid) == "" {
		return nil
	}
	reqBytes := proto.EncodeAbortGenerationRequest(c.chatMetadata(), cid, rid)
	_, err := c.invokeUnary(ctx, pathAbortGeneration, reqBytes)
	return err
}

func (c *realRobinClient) DeleteConversation(ctx context.Context, cid string) error {
	if strings.TrimSpace(cid) == "" {
		return nil
	}
	reqBytes := proto.EncodeDeleteConversationRequest(c.chatMetadata(), cid)
	_, err := c.invokeUnary(ctx, pathDeleteConversation, reqBytes)
	return err
}

// cumulativeSnapshotDelta compares two cumulative upstream snapshots.
//
// Robin streams ModelResponse display text as cumulative snapshots. Those
// snapshots are not strictly prefix-monotonic: when a Markdown display-math
// block ($$...$$) is recognised, Robin re-flows the whitespace in front of the
// opening $$ (for example "：  $$f(-x)" becomes "：\n\n$$f(-x) = f(x)$$")
// while appending the rest of the block. The non-whitespace runes of the
// previous snapshot are still an exact prefix of the new snapshot.
//
// accepted reports whether cur continues prev (either as a plain extension or
// as such a whitespace re-flow). When accepted, the caller must advance its
// baseline to cur even if delta is empty, otherwise every later snapshot keeps
// being compared against the stale pre-reflow text and is dropped.
func cumulativeSnapshotDelta(prev, cur string) (delta string, accepted bool) {
	if cur == "" || cur == prev {
		return "", false
	}
	if prev == "" {
		return cur, true
	}
	if strings.HasPrefix(cur, prev) {
		return cur[len(prev):], true
	}
	if d, ok := whitespaceReflowDelta(prev, cur); ok {
		return d, true
	}
	// Monotonic rune overlap fallback when Robin slightly normalizes prefix text.
	pRunes := []rune(prev)
	cRunes := []rune(cur)
	if len(cRunes) <= len(pRunes) {
		return "", false
	}
	common := 0
	for common < len(pRunes) && pRunes[common] == cRunes[common] {
		common++
	}
	if common >= len(pRunes)-8 {
		return string(cRunes[len(pRunes):]), true
	}
	return "", false
}

// whitespaceReflowDelta aligns prev against cur while allowing whitespace runs
// to differ (inserted, removed, or replaced by other whitespace, e.g. two
// spaces re-flowed into a blank line before a $$ display-math block).
// Non-whitespace runes must match exactly and in order. On success it returns
// the part of cur that follows the content already covered by prev. It only
// succeeds when at least one whitespace run actually differed, so plain prefix
// extensions keep going through the exact HasPrefix path.
func whitespaceReflowDelta(prev, cur string) (string, bool) {
	p := 0
	c := 0
	reflowed := false
	for p < len(prev) {
		pr, pSize := utf8.DecodeRuneInString(prev[p:])
		if unicode.IsSpace(pr) {
			pEnd := p
			for pEnd < len(prev) {
				r, n := utf8.DecodeRuneInString(prev[pEnd:])
				if !unicode.IsSpace(r) {
					break
				}
				pEnd += n
			}
			cEnd := c
			for cEnd < len(cur) {
				r, n := utf8.DecodeRuneInString(cur[cEnd:])
				if !unicode.IsSpace(r) {
					break
				}
				cEnd += n
			}
			if prev[p:pEnd] != cur[c:cEnd] {
				reflowed = true
			}
			p = pEnd
			c = cEnd
			continue
		}
		if c >= len(cur) {
			return "", false
		}
		cr, cSize := utf8.DecodeRuneInString(cur[c:])
		if pr != cr {
			return "", false
		}
		p += pSize
		c += cSize
	}
	if !reflowed {
		return "", false
	}
	return cur[c:], true
}

func incrementalDelta(prev, cur string) string {
	delta, _ := cumulativeSnapshotDelta(prev, cur)
	return delta
}

// robinThoughtTracker extracts streaming reasoning deltas from Robin chunks
// (both full ModelResponse.Thoughts and Gemini 4 StatusUpdateResponse thinking
// step headlines) while enforcing strict monotonic phase gating:
//   - Duplicate or blank StatusText frames are suppressed so event counts stay lean.
//   - StatusText frames that echo the user's own prompt (such as Remy
//     goal_title echoing raw params.Text on AgentTask turns) are suppressed so
//     upstream prompt transcripts never leak into downstream reasoning_content.
//   - Once any visible assistant text arrives, thinking emission is permanently
//     closed for the turn so trailing status/title echoes never split text or
//     in-band XML <invoke> blocks downstream.
type robinThoughtTracker struct {
	promptTrimmed    string
	promptNorm       string
	promptNormReady  bool
	thoughtsEchoed   bool
	prevFullThoughts string
	lastStatusStep   string
	seenStatusSteps  map[string]struct{}
	statusAcc        strings.Builder
	sawVisibleText   bool
}

const (
	maxStatusHeadlineBytes = 512
	promptFragmentMinLen   = 32
)

func newRobinThoughtTracker(promptText string) robinThoughtTracker {
	return robinThoughtTracker{promptTrimmed: strings.TrimSpace(promptText)}
}

func normalizePromptWhitespace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

// normalizedPrompt lazily computes the whitespace-normalized prompt once.
// Robin echoes often collapse Pug indentation/newlines, so containment must
// run on normalized text rather than the raw prompt.
func (t *robinThoughtTracker) normalizedPrompt() string {
	if !t.promptNormReady {
		t.promptNorm = normalizePromptWhitespace(t.promptTrimmed)
		t.promptNormReady = true
	}
	return t.promptNorm
}

// Robin sends cumulative Thoughts. Withhold an ambiguous initial fragment
// until it either diverges (then send the whole thought) or becomes a clear
// echo. The final paragraph can be a retry instruction, not user content.
func (t *robinThoughtTracker) isPromptEchoFragment(candidate string) bool {
	core := strings.TrimSpace(candidate)
	core = strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(core, "..."), "…"))
	if core == "" || t.promptTrimmed == "" {
		return false
	}
	if strings.HasPrefix(t.promptTrimmed, core) {
		return true
	}
	if i := strings.LastIndex(t.promptTrimmed, "\n\n"); i >= 0 && strings.HasPrefix(t.promptTrimmed[i+2:], core) {
		return true
	}
	normPrompt := t.normalizedPrompt()
	norm := normalizePromptWhitespace(core)
	if strings.HasPrefix(normPrompt, norm) {
		return true
	}
	// Check the leading sample as well as a labelled copy ("Title: ...").
	// A long echo can already have a generated suffix in the first frame.
	if len(norm) >= promptFragmentMinLen && strings.Contains(normPrompt, norm[:promptFragmentMinLen]) {
		return true
	}
	if label, rest, ok := strings.Cut(norm, ": "); ok && len(label) < promptFragmentMinLen && rest != "" {
		return strings.HasPrefix(normPrompt, rest) || (len(rest) >= promptFragmentMinLen && strings.Contains(normPrompt, rest[:promptFragmentMinLen]))
	}
	return false
}

func (t *robinThoughtTracker) isEchoedPromptStatus(status string) bool {
	if status == "" {
		return true
	}
	// Genuine Robin StatusUpdateResponse headlines are always short single-line
	// summaries; multi-line or oversized StatusText values come from raw
	// remy_processing_state.goal_title echoing multi-line user prompts.
	if strings.ContainsAny(status, "\r\n") || len(status) > maxStatusHeadlineBytes {
		return true
	}
	return t.isPromptEchoFragment(status)
}

// filterRetryThoughtDelta deduplicates thought lines across retries without
// emitting bare blank-line runs left behind after duplicate lines are skipped.
func filterRetryThoughtDelta(attempt int, emittedAnyThoughts, endsWithNewline bool, seen map[string]struct{}, delta string) string {
	if strings.TrimSpace(delta) == "" {
		return ""
	}
	retrying := attempt > 0 && emittedAnyThoughts
	if !retrying && !strings.ContainsAny(delta, "\r\n") {
		seen[strings.TrimSpace(delta)] = struct{}{}
		return delta
	}
	// Keep the initial paragraph spacing, but never write unbounded or
	// orphaned whitespace left behind when retry lines are removed.
	maxBlank := 1
	if !emittedAnyThoughts {
		maxBlank = 2
	}
	var filtered strings.Builder
	blank := 0
	for rawLine := range strings.SplitAfterSeq(delta, "\n") {
		key := strings.TrimSpace(rawLine)
		if key == "" {
			if blank < maxBlank && (filtered.Len() > 0 || (!retrying && emittedAnyThoughts)) {
				blank++
			}
			continue
		}
		if _, dup := seen[key]; retrying && dup {
			continue
		}
		seen[key] = struct{}{}
		if retrying && filtered.Len() == 0 && !endsWithNewline {
			filtered.WriteByte('\n')
		}
		for ; blank > 0; blank-- {
			filtered.WriteByte('\n')
		}
		filtered.WriteString(rawLine)
	}
	return filtered.String()
}

func (t *robinThoughtTracker) observeChunk(ch proto.ChatStreamChunk) (thoughtDelta string, totalThoughts string) {
	hasVisibleText := strings.TrimSpace(ch.Text) != ""
	if !t.sawVisibleText {
		echoedThoughts := t.thoughtsEchoed || (ch.Thoughts != "" && t.isPromptEchoFragment(ch.Thoughts))
		if echoedThoughts && len(strings.TrimSpace(ch.Thoughts)) >= promptFragmentMinLen {
			t.thoughtsEchoed = true
		}
		if ch.Thoughts != "" && !echoedThoughts {
			if delta, accepted := cumulativeSnapshotDelta(t.prevFullThoughts, ch.Thoughts); accepted {
				t.prevFullThoughts = ch.Thoughts
				thoughtDelta = delta
			}
			totalThoughts = t.prevFullThoughts
		} else if t.prevFullThoughts == "" && !hasVisibleText && ch.StatusText != "" {
			status := strings.TrimSpace(ch.StatusText)
			if status != "" && status != t.lastStatusStep && !t.isEchoedPromptStatus(status) {
				if t.seenStatusSteps == nil {
					t.seenStatusSteps = make(map[string]struct{}, 8)
				}
				if _, dup := t.seenStatusSteps[status]; !dup {
					t.seenStatusSteps[status] = struct{}{}
					t.lastStatusStep = status
					line := status + "\n"
					t.statusAcc.WriteString(line)
					thoughtDelta = line
				}
			}
			totalThoughts = t.statusAcc.String()
		}
	}
	if hasVisibleText {
		t.sawVisibleText = true
	}
	if totalThoughts == "" {
		if t.prevFullThoughts != "" {
			totalThoughts = t.prevFullThoughts
		} else {
			totalThoughts = t.statusAcc.String()
		}
	}
	return thoughtDelta, totalThoughts
}

func (c *realRobinClient) effectiveMidStreamTimeout() time.Duration {
	if c.midStreamTimeout > 0 {
		return c.midStreamTimeout
	}
	return defaultMidStreamTimeout
}

func (c *realRobinClient) effectiveContinuationFirstOutputTimeout() time.Duration {
	if c.continuationFirstOutputTimeout > 0 {
		return c.continuationFirstOutputTimeout
	}
	return defaultContinuationFirstOutputTimeout
}

func (c *realRobinClient) effectivePostTreeTimeout() time.Duration {
	if c.postTreeTimeout > 0 {
		return c.postTreeTimeout
	}
	return defaultPostTreeTimeout
}

func (c *realRobinClient) StreamQuery(ctx context.Context, params proto.ChatQueryParams, emit func(streamEvent) error) (*streamFinal, error) {
	if strings.TrimSpace(params.Text) == "" && len(params.Attachments) == 0 {
		return nil, errors.New("query prompt is empty")
	}
	// Strictly forbid AgentTask=false in Mac mode: every AgentTask=true turn on
	// Robin requires an ExecuteRemoteTools bidi session even when no client tools
	// are advertised; without bidi, Robin stalls ~30s and ends without text or RCID.
	runOnce := func() (*streamFinal, bool, bool, error) {
		turn, err := c.StartNativeTurn(ctx, params, nil)
		if err != nil {
			return nil, false, false, err
		}
		defer turn.markClosed()

		receivedAny := false
		for {
			select {
			case <-ctx.Done():
				return nil, receivedAny, false, ctx.Err()
			case ev, ok := <-turn.events:
				if !ok {
					if ctx.Err() != nil {
						return nil, receivedAny, false, ctx.Err()
					}
					return nil, receivedAny, false, io.ErrUnexpectedEOF
				}
				switch ev.Kind {
				case "thought":
					receivedAny = true
					if emit != nil && ev.Delta != "" {
						snap := turn.snapshotState()
						if cbErr := emit(streamEvent{
							ConversationID: snap.CID,
							RequestID:      snap.RID,
							ResponseID:     snap.RCID,
							ThoughtsDelta:  ev.Delta,
						}); cbErr != nil {
							return nil, receivedAny, false, cbErr
						}
					}
				case "text":
					receivedAny = true
					if emit != nil && ev.Delta != "" {
						snap := turn.snapshotState()
						if cbErr := emit(streamEvent{
							ConversationID: snap.CID,
							RequestID:      snap.RID,
							ResponseID:     snap.RCID,
							TextDelta:      ev.Delta,
						}); cbErr != nil {
							return nil, receivedAny, false, cbErr
						}
					}
				case "done":
					receivedAny = true
					final := &streamFinal{}
					if ev.Final != nil {
						*final = *ev.Final
					}
					snap := turn.snapshotState()
					if final.ConversationID == "" {
						final.ConversationID = snap.CID
					}
					if final.RequestID == "" {
						final.RequestID = snap.RID
					}
					if final.ResponseID == "" {
						final.ResponseID = snap.RCID
					}
					final.Terminal = true
					if emit != nil {
						if cbErr := emit(streamEvent{
							ConversationID: final.ConversationID,
							RequestID:      final.RequestID,
							ResponseID:     final.ResponseID,
							TreeCompleted:  final.TreeCompleted,
							Terminal:       true,
						}); cbErr != nil {
							return final, receivedAny, false, cbErr
						}
					}
					return final, receivedAny, false, nil
				case "error":
					err := ev.Err
					if err == nil {
						err = errors.New("ProcessQuery stream failed")
					}
					var ge *grpcStatusError
					needRefresh := errors.As(err, &ge) && ge.status == "16"
					return nil, receivedAny, needRefresh, err
				}
			}
		}
	}

	refreshed := false
	for attempt := range 2 {
		final, receivedAny, needRefresh, runErr := runOnce()
		if runErr == nil {
			return final, nil
		}
		if needRefresh && !receivedAny && !refreshed {
			refreshed = true
			if _, rerr := c.getAccessToken(ctx, true); rerr != nil {
				return final, rerr
			}
			final, _, _, runErr = runOnce()
			return final, runErr
		}
		if attempt == 0 && !receivedAny && ctx.Err() == nil && isStreamEOFError(runErr) {
			select {
			case <-time.After(250 * time.Millisecond):
				continue
			case <-ctx.Done():
				return final, ctx.Err()
			}
		}
		return final, runErr
	}
	return nil, errors.New("ProcessQuery stream failed")
}
