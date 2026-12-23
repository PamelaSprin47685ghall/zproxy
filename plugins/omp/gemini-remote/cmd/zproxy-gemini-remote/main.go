package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// upstreamVersion names the fetched gemini-desktop-linux revision; set via -ldflags at build time.
var upstreamVersion = "dev"

const (
	maxRequestBytes          = 32 << 20 // 32 MiB bounded private IPC payload
	maxAccounts              = 128
	initTimeout              = 45 * time.Second
	deleteChatTimeout        = 10 * time.Second
	defaultFirstEventTimeout = 300 * time.Second
)

type logLevel int

const (
	logLevelError logLevel = iota
	logLevelWarn
	logLevelInfo
	logLevelDebug
)

var activeLogLevel = logLevelWarn

func configureLogging() {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("ZPROXY_GEMINI_REMOTE_LOG_LEVEL"))) {
	case "debug":
		activeLogLevel = logLevelDebug
	case "info":
		activeLogLevel = logLevelInfo
	case "error":
		activeLogLevel = logLevelError
	default:
		activeLogLevel = logLevelWarn
	}
}

func logf(level logLevel, format string, args ...any) {
	if level > activeLogLevel {
		return
	}
	msg := sanitizeErrorText(fmt.Sprintf(format, args...))
	fmt.Fprintf(os.Stderr, "[zproxy-gemini-remote] %s\n", msg)
}

type accountCredentials struct {
	Handle        string `json:"handle"`
	AccessToken   string `json:"accessToken,omitempty"`
	RefreshToken  string `json:"refreshToken,omitempty"`
	ExpiryMs      int64  `json:"expiryMs,omitempty"`
	ClientID      string `json:"clientId,omitempty"`
	ClientSecret  string `json:"clientSecret,omitempty"`
	DeviceID      string `json:"deviceId,omitempty"`
	Locale        string `json:"locale,omitempty"`
	TimeZone      string `json:"timeZone,omitempty"`
	Proxy         string `json:"proxy,omitempty"`
	SaveHistory   bool   `json:"saveHistory,omitempty"`
	AutoAcceptTOS bool   `json:"autoAcceptTos,omitempty"`
	Concurrency   int    `json:"concurrency,omitempty"`
}

type clientFactory func(cred accountCredentials) (robinClient, error)

func defaultClientFactory(cred accountCredentials) (robinClient, error) {
	return newRealRobinClient(cred)
}

type managedAccount struct {
	initMu      sync.Mutex
	handle      string
	fingerprint string
	client      robinClient
	initialized bool
	sem         chan struct{}
	lastUsed    time.Time
}

func (a *managedAccount) isInitialized() bool {
	a.initMu.Lock()
	defer a.initMu.Unlock()
	return a.initialized
}

func (a *managedAccount) ensureInit(ctx context.Context) error {
	a.initMu.Lock()
	defer a.initMu.Unlock()
	if a.initialized {
		return nil
	}
	initCtx, cancel := context.WithTimeout(ctx, initTimeout)
	defer cancel()
	if err := a.client.Init(initCtx, false); err != nil {
		return err
	}
	a.initialized = true
	return nil
}

func (a *managedAccount) acquireSlot(ctx context.Context) (func(), error) {
	if a.sem == nil {
		return func() {}, nil
	}
	select {
	case a.sem <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() { <-a.sem })
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (a *managedAccount) stop() {
	if a.client != nil {
		a.client.CloseIdleConnections()
	}
}

type worker struct {
	mu                sync.Mutex
	accounts          map[string]*managedAccount
	factory           clientFactory
	sessions          *sessionStore
	firstEventTimeout time.Duration
	cleanupCancel     context.CancelFunc
	cleanupDone       chan struct{}
	stop              func()
	parkedMu          sync.Mutex
	parked            map[*nativeTurnSession]struct{}
	gateway           *gatewayGate
}

func (w *worker) trackNativeTurn(turn *nativeTurnSession) {
	if turn == nil {
		return
	}
	w.parkedMu.Lock()
	if w.parked == nil {
		w.parked = make(map[*nativeTurnSession]struct{})
	}
	w.parked[turn] = struct{}{}
	w.parkedMu.Unlock()
}

func (w *worker) untrackNativeTurn(turn *nativeTurnSession) {
	if turn == nil {
		return
	}
	w.parkedMu.Lock()
	delete(w.parked, turn)
	w.parkedMu.Unlock()
}

func newWorker(factory clientFactory) *worker {
	if factory == nil {
		factory = defaultClientFactory
	}
	ctx, cancel := context.WithCancel(context.Background())
	w := &worker{
		accounts:          make(map[string]*managedAccount),
		factory:           factory,
		sessions:          newSessionStore(),
		firstEventTimeout: defaultFirstEventTimeout,
		cleanupCancel:     cancel,
		cleanupDone:       make(chan struct{}),
		parked:            make(map[*nativeTurnSession]struct{}),
		gateway:           newGatewayGate(defaultGatewayConcurrency),
	}
	go w.runTemporaryCleanup(ctx)
	return w
}

func (w *worker) runTemporaryCleanup(ctx context.Context) {
	defer close(w.cleanupDone)
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			w.deleteTemporaryChats(ctx, w.sessions.takeTemporary(now, false), true)
		}
	}
}

func (w *worker) deleteTemporaryChats(ctx context.Context, chats map[string]temporaryChatEntry, retryOnFailure bool) {
	for cid, chat := range chats {
		w.mu.Lock()
		account := w.accounts[chat.accountHandle]
		w.mu.Unlock()
		if account == nil {
			continue
		}
		delCtx, cancel := context.WithTimeout(ctx, deleteChatTimeout)
		err := account.client.DeleteConversation(delCtx, cid)
		cancel()
		if err != nil {
			logf(logLevelWarn, "delete temporary chat %s failed: %v", cid, err)
			if retryOnFailure && ctx.Err() == nil {
				w.sessions.requeueTemporary(cid, chat)
			}
		}
	}
}

func (w *worker) closeAll() {
	if w.cleanupCancel != nil {
		w.cleanupCancel()
		<-w.cleanupDone
	}
	w.parkedMu.Lock()
	turns := make([]*nativeTurnSession, 0, len(w.parked))
	for t := range w.parked {
		turns = append(turns, t)
	}
	w.parkedMu.Unlock()
	for _, t := range turns {
		t.markClosed()
	}
	delCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	w.deleteTemporaryChats(delCtx, w.sessions.takeTemporary(time.Now(), true), false)
	cancel()

	w.mu.Lock()
	defer w.mu.Unlock()
	for id, account := range w.accounts {
		account.stop()
		delete(w.accounts, id)
	}
}

// credentialFingerprint keys the live HTTP/2 client by durable identity fields
// (excluding rotating accessToken/expiryMs) so token refreshes never churn pools.
func credentialFingerprint(cred accountCredentials) string {
	concurrency := cred.Concurrency
	if concurrency < 0 {
		concurrency = 0
	}
	data, _ := json.Marshal(struct {
		Refresh       string `json:"r"`
		ClientID      string `json:"c"`
		DeviceID      string `json:"d"`
		Locale        string `json:"l"`
		TimeZone      string `json:"t"`
		Proxy         string `json:"p"`
		SaveHistory   bool   `json:"h"`
		AutoAcceptTOS bool   `json:"a"`
		Concurrency   int    `json:"n"`
	}{
		Refresh:       strings.TrimSpace(cred.RefreshToken),
		ClientID:      strings.TrimSpace(cred.ClientID),
		DeviceID:      strings.ToUpper(strings.TrimSpace(cred.DeviceID)),
		Locale:        strings.TrimSpace(cred.Locale),
		TimeZone:      strings.TrimSpace(cred.TimeZone),
		Proxy:         strings.TrimSpace(cred.Proxy),
		SaveHistory:   cred.SaveHistory,
		AutoAcceptTOS: cred.AutoAcceptTOS,
		Concurrency:   concurrency,
	})
	return string(data)
}

func (w *worker) getOrCreateAccount(cred accountCredentials) (*managedAccount, error) {
	handle := strings.TrimSpace(cred.Handle)
	if handle == "" || len(handle) > 128 {
		return nil, errors.New("invalid account handle")
	}
	if strings.TrimSpace(cred.AccessToken) == "" && strings.TrimSpace(cred.RefreshToken) == "" {
		return nil, errors.New("account accessToken or refreshToken is required")
	}
	fp := credentialFingerprint(cred)
	w.mu.Lock()
	defer w.mu.Unlock()
	if existing, ok := w.accounts[handle]; ok {
		if existing.fingerprint == fp {
			existing.lastUsed = time.Now()
			return existing, nil
		}
		existing.stop()
		delete(w.accounts, handle)
	}
	if len(w.accounts) >= maxAccounts {
		var oldestKey string
		var oldestTime time.Time
		for k, v := range w.accounts {
			if oldestKey == "" || v.lastUsed.Before(oldestTime) {
				oldestKey = k
				oldestTime = v.lastUsed
			}
		}
		if oldestKey != "" {
			w.accounts[oldestKey].stop()
			delete(w.accounts, oldestKey)
		}
	}
	client, err := w.factory(cred)
	if err != nil {
		return nil, err
	}
	var sem chan struct{}
	if cred.Concurrency > 0 {
		sem = make(chan struct{}, cred.Concurrency)
	}
	account := &managedAccount{
		handle:      handle,
		fingerprint: fp,
		client:      client,
		sem:         sem,
		lastUsed:    time.Now(),
	}
	w.accounts[handle] = account
	return account, nil
}

type chunkedWriter struct {
	http.ResponseWriter
	wrote bool
}

func (cw *chunkedWriter) Unwrap() http.ResponseWriter { return cw.ResponseWriter }
func (cw *chunkedWriter) WriteHeader(status int) {
	if cw.wrote {
		return
	}
	cw.wrote = true
	cw.Header().Del("Content-Length")
	cw.ResponseWriter.WriteHeader(status)
	_ = http.NewResponseController(cw.ResponseWriter).Flush()
}
func (cw *chunkedWriter) Flush() {
	_ = http.NewResponseController(cw.ResponseWriter).Flush()
}
func (cw *chunkedWriter) Write(data []byte) (int, error) {
	if !cw.wrote {
		cw.WriteHeader(http.StatusOK)
	}
	return cw.ResponseWriter.Write(data)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeErrorJSON(w http.ResponseWriter, status int, errType, code, message string) {
	clean := sanitizeErrorText(message)
	if clean == "" {
		clean = "Gemini Remote request failed."
	}
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"type":    errType,
			"code":    code,
			"message": clean,
		},
	})
}

func readJSONBody(r io.Reader, limit int64, target any) error {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > limit || !utf8.Valid(data) {
		return errors.New("request body exceeds limit or is not valid UTF-8")
	}
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		return err
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

func (w *worker) verifyAndDescribeClient(ctx context.Context, cli robinClient, autoAcceptTOS bool) (map[string]any, error) {
	tosAccepted := false
	if autoAcceptTOS {
		if res, err := cli.AcceptTermsOfService(ctx, false, 0); err == nil && res != nil && res.Accepted && !res.AlreadyAccepted {
			tosAccepted = true
		}
	}
	if err := cli.Init(ctx, false); err != nil {
		return nil, err
	}
	snap := cli.TokenSnapshot()
	email := strings.ToLower(strings.TrimSpace(cli.Email()))
	return map[string]any{
		"accessToken":   snap.AccessToken,
		"refreshToken":  snap.RefreshToken,
		"expiryMs":      snap.ExpiryMs,
		"email":         email,
		"accountId":     email,
		"tier":          cli.Tier(),
		"contextWindow": cli.ContextWindow(),
		"models":        cli.Models(),
		"tosAccepted":   tosAccepted,
	}, nil
}

func (w *worker) handleExchange(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Code          string `json:"code"`
		CodeVerifier  string `json:"codeVerifier"`
		RedirectURI   string `json:"redirectUri"`
		ClientID      string `json:"clientId"`
		ClientSecret  string `json:"clientSecret"`
		DeviceID      string `json:"deviceId,omitempty"`
		Locale        string `json:"locale,omitempty"`
		TimeZone      string `json:"timeZone,omitempty"`
		Proxy         string `json:"proxy,omitempty"`
		AutoAcceptTOS bool   `json:"autoAcceptTos,omitempty"`
	}
	if err := readJSONBody(r.Body, 256<<10, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	if strings.TrimSpace(input.Code) == "" || strings.TrimSpace(input.CodeVerifier) == "" || strings.TrimSpace(input.RedirectURI) == "" {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "code, codeVerifier, and redirectUri are required")
		return
	}
	if strings.TrimSpace(input.ClientID) == "" || strings.TrimSpace(input.ClientSecret) == "" {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "clientId and clientSecret are required")
		return
	}
	cred := accountCredentials{
		Handle:        "exchange-probe",
		ClientID:      input.ClientID,
		ClientSecret:  input.ClientSecret,
		DeviceID:      input.DeviceID,
		Locale:        input.Locale,
		TimeZone:      input.TimeZone,
		Proxy:         input.Proxy,
		AutoAcceptTOS: input.AutoAcceptTOS,
	}
	cli, err := w.factory(cred)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	defer cli.CloseIdleConnections()

	if realCli, ok := cli.(*realRobinClient); ok {
		if _, err := realCli.exchangeAuthCode(r.Context(), input.Code, input.CodeVerifier, input.RedirectURI); err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	} else if ex, ok := cli.(interface {
		ExchangeCode(ctx context.Context, code, verifier, redirectURI string) error
	}); ok {
		if err := ex.ExchangeCode(r.Context(), input.Code, input.CodeVerifier, input.RedirectURI); err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	}

	out, err := w.verifyAndDescribeClient(r.Context(), cli, input.AutoAcceptTOS)
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	writeJSON(rw, http.StatusOK, out)
}

func (w *worker) handleImport(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		AccessToken   string `json:"accessToken,omitempty"`
		RefreshToken  string `json:"refreshToken,omitempty"`
		ExpiryMs      int64  `json:"expiryMs,omitempty"`
		ClientID      string `json:"clientId,omitempty"`
		ClientSecret  string `json:"clientSecret,omitempty"`
		DeviceID      string `json:"deviceId,omitempty"`
		Locale        string `json:"locale,omitempty"`
		TimeZone      string `json:"timeZone,omitempty"`
		Proxy         string `json:"proxy,omitempty"`
		AutoAcceptTOS bool   `json:"autoAcceptTos,omitempty"`
	}
	if err := readJSONBody(r.Body, 256<<10, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	if strings.TrimSpace(input.AccessToken) == "" && strings.TrimSpace(input.RefreshToken) == "" {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "missing_token", "accessToken or refreshToken is required")
		return
	}
	cred := accountCredentials{
		Handle:        "import-probe",
		AccessToken:   input.AccessToken,
		RefreshToken:  input.RefreshToken,
		ExpiryMs:      input.ExpiryMs,
		ClientID:      input.ClientID,
		ClientSecret:  input.ClientSecret,
		DeviceID:      input.DeviceID,
		Locale:        input.Locale,
		TimeZone:      input.TimeZone,
		Proxy:         input.Proxy,
		AutoAcceptTOS: input.AutoAcceptTOS,
	}
	cli, err := w.factory(cred)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	defer cli.CloseIdleConnections()

	// If only refresh_token was provided (or access token expired), refresh immediately.
	if strings.TrimSpace(input.AccessToken) == "" && strings.TrimSpace(input.RefreshToken) != "" {
		if _, err := cli.RefreshToken(r.Context(), true); err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	}
	out, err := w.verifyAndDescribeClient(r.Context(), cli, input.AutoAcceptTOS)
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	writeJSON(rw, http.StatusOK, out)
}

func (w *worker) handleModels(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Account accountCredentials `json:"account"`
		Refresh bool               `json:"refresh"`
	}
	if err := readJSONBody(r.Body, 2<<20, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	account, err := w.getOrCreateAccount(input.Account)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	if !account.isInitialized() {
		if err := account.ensureInit(r.Context()); err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	} else if input.Refresh {
		if err := account.client.Init(r.Context(), false); err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	}
	snap := account.client.TokenSnapshot()
	writeJSON(rw, http.StatusOK, map[string]any{
		"email":         account.client.Email(),
		"tier":          account.client.Tier(),
		"contextWindow": account.client.ContextWindow(),
		"models":        account.client.Models(),
		"accessToken":   snap.AccessToken,
		"refreshToken":  snap.RefreshToken,
		"expiryMs":      snap.ExpiryMs,
		"tokenVersion":  snap.TokenVersion,
	})
}

func (w *worker) handleRefresh(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Account accountCredentials `json:"account"`
		Force   bool               `json:"force"`
	}
	if err := readJSONBody(r.Body, 2<<20, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	account, err := w.getOrCreateAccount(input.Account)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	snap, err := account.client.RefreshToken(r.Context(), input.Force)
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	writeJSON(rw, http.StatusOK, map[string]any{
		"accessToken":  snap.AccessToken,
		"refreshToken": snap.RefreshToken,
		"expiryMs":     snap.ExpiryMs,
		"tokenVersion": snap.TokenVersion,
		"email":        account.client.Email(),
		"tier":         account.client.Tier(),
	})
}

func (w *worker) handleTokens(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Handle string `json:"handle"`
	}
	if err := readJSONBody(r.Body, 4096, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	handle := strings.TrimSpace(input.Handle)
	w.mu.Lock()
	account := w.accounts[handle]
	w.mu.Unlock()
	if account == nil {
		writeErrorJSON(rw, http.StatusNotFound, "invalid_request_error", "not_found", "Unknown Gemini Remote account handle.")
		return
	}
	snap := account.client.TokenSnapshot()
	writeJSON(rw, http.StatusOK, map[string]any{
		"handle":       handle,
		"accessToken":  snap.AccessToken,
		"refreshToken": snap.RefreshToken,
		"expiryMs":     snap.ExpiryMs,
		"tokenVersion": snap.TokenVersion,
	})
}

func (w *worker) handleAcceptTOS(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Account   accountCredentials `json:"account"`
		CheckOnly bool               `json:"checkOnly,omitempty"`
		VersionNo int32              `json:"versionNo,omitempty"`
	}
	if err := readJSONBody(r.Body, 2<<20, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	account, err := w.getOrCreateAccount(input.Account)
	if err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_credential", err.Error())
		return
	}
	res, err := account.client.AcceptTermsOfService(r.Context(), input.CheckOnly, input.VersionNo)
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	writeJSON(rw, http.StatusOK, res)
}

func (w *worker) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	if err := http.NewResponseController(rw).EnableFullDuplex(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		writeErrorJSON(&chunkedWriter{ResponseWriter: rw}, http.StatusInternalServerError, "server_error", "duplex_unavailable", "duplex IPC is unavailable")
		return
	}
	cw := &chunkedWriter{ResponseWriter: rw}
	defer func() {
		_ = http.NewResponseController(cw).Flush()
		_ = http.NewResponseController(cw).SetReadDeadline(time.Now())
		_ = r.Body.Close()
	}()
	if r.URL.RawQuery != "" {
		writeErrorJSON(cw, http.StatusNotFound, "invalid_request_error", "not_found", "unknown private route")
		return
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /health":
		writeJSON(cw, http.StatusOK, map[string]any{
			"ready": true, "version": upstreamVersion, "first_event_timeout_ms": w.firstEventTimeout.Milliseconds(),
		})
	case "POST /shutdown":
		writeJSON(cw, http.StatusOK, map[string]any{"stopping": true})
		if w.stop != nil {
			go w.stop()
		}
	case "POST /exchange":
		w.handleExchange(cw, r)
	case "POST /import":
		w.handleImport(cw, r)
	case "POST /models":
		w.handleModels(cw, r)
	case "POST /refresh":
		w.handleRefresh(cw, r)
	case "POST /tokens":
		w.handleTokens(cw, r)
	case "POST /accept-tos":
		w.handleAcceptTOS(cw, r)
	case "POST /chat":
		w.handleChat(cw, r)
	default:
		writeErrorJSON(cw, http.StatusNotFound, "invalid_request_error", "not_found", "unknown private route")
	}
}

func randomID(prefix string) string {
	var raw [12]byte
	_, _ = rand.Read(raw[:])
	return prefix + hex.EncodeToString(raw[:])
}

func main() {
	configureLogging()

	socketPath := flag.String("socket", "", "absolute path to the private Unix socket")
	showVersion := flag.Bool("version", false, "print the upstream revision and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("zproxy-gemini-remote %s\n", upstreamVersion)
		return
	}
	if *socketPath == "" || !filepath.IsAbs(*socketPath) {
		fmt.Fprintln(os.Stderr, "Usage: zproxy-gemini-remote --socket ABSOLUTE_PATH")
		os.Exit(2)
	}
	_ = os.Remove(*socketPath)
	listener, err := net.Listen("unix", *socketPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen unix socket: %v\n", err)
		os.Exit(1)
	}
	if err := os.Chmod(*socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(*socketPath)
		fmt.Fprintf(os.Stderr, "chmod unix socket: %v\n", err)
		os.Exit(1)
	}

	w := newWorker(defaultClientFactory)
	server := &http.Server{
		Handler:           w,
		ReadHeaderTimeout: 30 * time.Second,
	}

	var stopOnce sync.Once
	shutdown := func() {
		stopOnce.Do(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = server.Shutdown(ctx)
			w.closeAll()
			_ = os.Remove(*socketPath)
		})
	}
	w.stop = shutdown

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	go func() {
		<-signals
		shutdown()
	}()

	// Signal readiness only after the 0600 socket is accepting connections.
	fmt.Fprintln(os.Stdout, "READY")
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "serve unix socket: %v\n", err)
		shutdown()
		os.Exit(1)
	}
}
