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
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/Mag1cFall/Gemini-Web2API/internal/auth"
	"github.com/Mag1cFall/Gemini-Web2API/internal/chromeauth"
	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
	"github.com/Mag1cFall/Gemini-Web2API/internal/logging"
)

// upstreamVersion names the fetched Gemini-Web2API revision; set via -ldflags at build time.
var upstreamVersion = "dev"

const (
	maxRequestBytes = 32 << 20 // 32 MiB bounded private IPC payload
	maxAccounts     = 128
	// defaultAccountConcurrency is how many upstream generations one Gemini Web
	// account runs at once. 0 means unlimited concurrency (no slot gating).
	defaultAccountConcurrency = 0
	initTimeout               = 45 * time.Second
	rotateTimeout             = 45 * time.Second
	deleteChatTimeout         = 10 * time.Second
	defaultFirstEventTimeout  = 300 * time.Second
)

// webClient abstracts *gemini.Client so unit tests exercise the full IPC and SSE
// pipeline deterministically without touching live Google endpoints.
type webClient interface {
	Init(ctx context.Context) error
	FetchUsage(ctx context.Context) (gemini.UsageInfo, error)
	CachedUsage() *gemini.UsageInfo
	ObserveCatalog()
	AcquireRequest(ctx context.Context) (func(), error)
	Stream(ctx context.Context, request gemini.GenerateRequest, emit func(gemini.Event) error) error
	Models() []gemini.Model
	ResolveModel(id string) (gemini.Model, error)
	TemporaryChats() bool
	DeleteConversation(ctx context.Context, cid string, mode int, variant string, level gemini.ThinkingLevel) error
	Email() string
	Tier() string
	ContextWindow() int
	CloseIdleConnections()
	Rotate(ctx context.Context) (time.Duration, error)
}

type realWebClient struct {
	*gemini.Client
	rotator *gemini.CookieRotator
	rotMu   sync.Mutex
}

func (r *realWebClient) Rotate(ctx context.Context) (time.Duration, error) {
	r.rotMu.Lock()
	defer r.rotMu.Unlock()
	if r.rotator == nil {
		r.rotator = gemini.NewCookieRotator(r.Client)
	}
	return r.rotator.Rotate(ctx)
}

type clientFactory func(source gemini.AccountSource, proxyURL string, saveHistory bool) (webClient, error)

func defaultClientFactory(source gemini.AccountSource, proxyURL string, saveHistory bool) (webClient, error) {
	client, err := gemini.NewClient(source, proxyURL, saveHistory)
	if err != nil {
		return nil, err
	}
	return &realWebClient{Client: client}, nil
}

type accountCredentials struct {
	Handle      string          `json:"handle"`
	Cookies     []gemini.Cookie `json:"cookies"`
	AuthUser    int             `json:"authUser"`
	Language    string          `json:"language"`
	Chrome      int             `json:"chrome"`
	RotatedAt   int64           `json:"rotatedAt,omitempty"`
	Proxy       string          `json:"proxy"`
	Concurrency int             `json:"concurrency,omitempty"`
	SaveHistory bool            `json:"saveHistory"`
}

type managedAccount struct {
	mu          sync.Mutex
	initMu      sync.Mutex
	handle      string
	fingerprint string
	client      webClient
	concurrency int
	initialized bool
	rotCancel   context.CancelFunc
	cookies     []gemini.Cookie
	version     atomic.Uint64
	lastWait    time.Duration
	lastUsed    time.Time
}

func (a *managedAccount) saveCookies(updated []gemini.Cookie) error {
	copied := append([]gemini.Cookie(nil), updated...)
	a.mu.Lock()
	a.cookies = copied
	a.mu.Unlock()
	a.version.Add(1)
	return nil
}

func (a *managedAccount) snapshot() ([]gemini.Cookie, uint64) {
	a.mu.Lock()
	copied := append([]gemini.Cookie(nil), a.cookies...)
	a.mu.Unlock()
	return copied, a.version.Load()
}

func (a *managedAccount) isInitialized() bool {
	a.initMu.Lock()
	defer a.initMu.Unlock()
	return a.initialized
}

func (a *managedAccount) currentWait() time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.lastWait >= time.Minute {
		return a.lastWait
	}
	return 10 * time.Minute
}

func (a *managedAccount) stop() {
	a.initMu.Lock()
	cancel := a.rotCancel
	a.rotCancel = nil
	a.initMu.Unlock()
	if cancel != nil {
		cancel()
	}
	a.client.CloseIdleConnections()
}

// isRotationTooSoon mirrors upstream accounts.rotationTooSoon: a 429 from
// Google's RotateCookies endpoint (excluding ErrCaptcha) means the session was
// already rotated moments ago and is healthy, not failed.
func isRotationTooSoon(err error) bool {
	if err == nil || errors.Is(err, gemini.ErrCaptcha) {
		return false
	}
	var protocolErr *gemini.ProtocolError
	if errors.As(err, &protocolErr) &&
		(protocolErr.Code == http.StatusTooManyRequests || protocolErr.HTTPStatus == http.StatusTooManyRequests) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "HTTP 429") || strings.Contains(msg, "Too Many Requests")
}

func (a *managedAccount) rotateOnce(ctx context.Context) (time.Duration, error) {
	rotCtx, cancel := context.WithTimeout(ctx, rotateTimeout)
	defer cancel()
	next, err := a.client.Rotate(rotCtx)
	if err == nil {
		a.client.ObserveCatalog()
		wait := 10 * time.Minute
		if next >= time.Minute {
			wait = next
		}
		a.mu.Lock()
		a.lastWait = wait
		a.mu.Unlock()
		return wait, nil
	}
	if isRotationTooSoon(err) {
		// Retry sooner (2m) after a rapid-restart 429 so RotateCookies + ListAccounts
		// complete as soon as Google's short rotation cooldown window clears.
		wait := 2 * time.Minute
		a.mu.Lock()
		a.lastWait = wait
		a.mu.Unlock()
		return wait, nil
	}
	return next, err
}

func (a *managedAccount) runRotator(ctx context.Context, initialWait time.Duration) {
	// Follow upstream accounts.Manager: rotate __Secure-1PSIDTS on the interval
	// returned by Google's RotateCookiesPage and keep the session warm.
	wait := initialWait
	for {
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		next, err := a.rotateOnce(ctx)
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			wait = next
			continue
		}
		if gemini.IsAuthenticationError(err) {
			wait = time.Hour
		} else if next >= time.Minute {
			wait = next
		} else {
			wait = 2 * time.Minute
		}
	}
}

func (a *managedAccount) ensureInit(ctx context.Context) error {
	a.initMu.Lock()
	defer a.initMu.Unlock()
	if a.initialized {
		return nil
	}
	initCtx, cancel := context.WithTimeout(ctx, initTimeout)
	defer cancel()
	if err := a.client.Init(initCtx); err != nil {
		return err
	}
	// Upstream accounts.Manager always fetches usage during init so headerTier()
	// uses the real subscription tier code (required for Pro/Ultra models).
	if _, err := a.client.FetchUsage(initCtx); err != nil && !errors.Is(err, gemini.ErrUsageUnavailable) {
		return err
	}
	a.client.ObserveCatalog()
	// Upstream accounts.Manager always runs CookieRotator.Rotate() (which loads
	// RotateCookiesPage, posts RotateCookies, and verifies ListAccounts?source=ogb)
	// before serving requests on a new *gemini.Client.
	initialWait, rotErr := a.rotateOnce(ctx)
	if rotErr != nil {
		if gemini.IsAuthenticationError(rotErr) {
			return rotErr
		}
		initialWait = 2 * time.Minute
	}
	a.initialized = true
	if a.rotCancel == nil {
		bgCtx, bgCancel := context.WithCancel(context.Background())
		a.rotCancel = bgCancel
		go a.runRotator(bgCtx, initialWait)
	}
	return nil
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
		if account == nil || !account.isInitialized() {
			continue
		}
		delCtx, cancel := context.WithTimeout(ctx, deleteChatTimeout)
		err := account.client.DeleteConversation(delCtx, cid, chat.mode, chat.variant, chat.level)
		cancel()
		if err != nil {
			logging.Warn(chat.accountHandle, "删除网页会话失败", "会话", cid, "错误", err)
			if retryOnFailure && ctx.Err() == nil {
				w.sessions.requeueTemporary(cid, chat)
			}
			continue
		}
		logging.Info(chat.accountHandle, "已删除网页会话", "会话", cid)
	}
}

func (w *worker) closeAll() {
	if w.cleanupCancel != nil {
		w.cleanupCancel()
		<-w.cleanupDone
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

// credentialFingerprint identifies a login session without busting the live
// client cache whenever __Secure-1PSIDTS or rotatedAt updates in the background.
func credentialFingerprint(cred accountCredentials) string {
	var psid string
	for _, c := range cred.Cookies {
		if c.Name == "__Secure-1PSID" {
			psid = c.Value
			break
		}
	}
	concurrency := cred.Concurrency
	if concurrency < 0 {
		concurrency = 0
	}
	data, _ := json.Marshal(struct {
		PSID        string `json:"s"`
		AuthUser    int    `json:"u"`
		Language    string `json:"l"`
		Proxy       string `json:"p"`
		Concurrency int    `json:"c"`
		SaveHistory bool   `json:"h"`
	}{psid, cred.AuthUser, cred.Language, cred.Proxy, concurrency, cred.SaveHistory})
	return string(data)
}

func (w *worker) getOrCreateAccount(cred accountCredentials) (*managedAccount, error) {
	handle := strings.TrimSpace(cred.Handle)
	if handle == "" || len(handle) > 128 {
		return nil, errors.New("invalid account handle")
	}
	if len(cred.Cookies) == 0 {
		return nil, errors.New("account cookies are required")
	}
	fp := credentialFingerprint(cred)
	w.mu.Lock()
	defer w.mu.Unlock()
	if existing, ok := w.accounts[handle]; ok {
		if existing.fingerprint == fp {
			existing.lastUsed = time.Now()
			return existing, nil
		}
		// Login identity or proxy changed (e.g. re-login); recycle the client.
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
	lang := strings.TrimSpace(cred.Language)
	if lang == "" {
		lang = "en-US,en;q=0.9"
	}
	concurrency := cred.Concurrency
	if concurrency < 0 {
		concurrency = 0
	}
	sourceConcurrency := concurrency
	if sourceConcurrency <= 0 {
		sourceConcurrency = 1000000
	}
	// Follow upstream auth.File.Account() + accounts.Manager: always derive the
	// Chrome build from the rolling pool via gemini.ChromeVersion(handle) so saved
	// accounts automatically advance when upstream updates chromeBuilds.
	chromeVer := gemini.ChromeVersion(handle)
	account := &managedAccount{
		handle:      handle,
		fingerprint: fp,
		concurrency: concurrency,
		cookies:     append([]gemini.Cookie(nil), cred.Cookies...),
		lastUsed:    time.Now(),
	}
	source := gemini.AccountSource{
		ID:               handle,
		Cookies:          append([]gemini.Cookie(nil), cred.Cookies...),
		Language:         lang,
		AuthUser:         cred.AuthUser,
		Chrome:           chromeVer,
		Save:             account.saveCookies,
		Concurrency:      sourceConcurrency,
		DisableTelemetry: false,
	}
	client, err := w.factory(source, strings.TrimSpace(cred.Proxy), cred.SaveHistory)
	if err != nil {
		return nil, err
	}
	account.client = client
	w.accounts[handle] = account
	return account, nil
}

// chunkedWriter flushes response headers immediately so SSE streams never buffer.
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
	clean := logging.SanitizeError(message)
	if clean == "" {
		clean = "Gemini Web request failed."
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

type advertisedModel struct {
	ID             string   `json:"id"`
	DisplayName    string   `json:"displayName"`
	Description    string   `json:"description,omitempty"`
	Default        bool     `json:"default,omitempty"`
	ThinkingLevels []string `json:"thinkingLevels,omitempty"`
	Capabilities   []string `json:"capabilities,omitempty"`
	ContextWindow  int      `json:"contextWindow"`
}

func filterChatModels(models []gemini.Model, contextWindow int) []advertisedModel {
	if contextWindow <= 0 {
		contextWindow = 32768
	}
	out := make([]advertisedModel, 0, len(models))
	for _, m := range models {
		// Expose only conversational text/multimodal models; skip web-only feature
		// tools (image/video/music/canvas/deep-research/task) and predefined gems.
		if m.Feature != 0 || m.PredefinedGem || m.Gem != "" || m.ID == "" {
			continue
		}
		levels := make([]string, 0, len(m.ThinkingLevels))
		for _, lvl := range m.ThinkingLevels {
			if name := lvl.String(); name != "" {
				levels = append(levels, name)
			}
		}
		out = append(out, advertisedModel{
			ID:             m.ID,
			DisplayName:    m.DisplayName,
			Description:    m.Description,
			Default:        m.Default,
			ThinkingLevels: levels,
			Capabilities:   m.Capabilities,
			ContextWindow:  contextWindow,
		})
	}
	return out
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
	// Never reset an already-initialized active account on periodic catalog
	// refreshes: clearing `initialized` forces Init+FetchUsage+Rotate under
	// initMu and stalls concurrent /chat traffic while triggering Rotate 429s.
	// The background runRotator keeps the live session and cookies fresh.
	if account.isInitialized() {
		if input.Refresh {
			account.client.ObserveCatalog()
		}
	} else if err := account.ensureInit(r.Context()); err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	cookies, version := account.snapshot()
	writeJSON(rw, http.StatusOK, map[string]any{
		"email":         account.client.Email(),
		"tier":          account.client.Tier(),
		"usage":         account.client.CachedUsage(),
		"contextWindow": account.client.ContextWindow(),
		"models":        filterChatModels(account.client.Models(), account.client.ContextWindow()),
		"cookies":       cookies,
		"cookieVersion": version,
	})
}

func (w *worker) handleCookies(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Handle string `json:"handle"`
	}
	if err := readJSONBody(r.Body, 4096, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	w.mu.Lock()
	account := w.accounts[strings.TrimSpace(input.Handle)]
	w.mu.Unlock()
	if account == nil {
		writeErrorJSON(rw, http.StatusNotFound, "invalid_request_error", "not_found", "Unknown Gemini Web account handle.")
		return
	}
	cookies, version := account.snapshot()
	writeJSON(rw, http.StatusOK, map[string]any{
		"cookies":       cookies,
		"cookieVersion": version,
	})
}

func (w *worker) handleBindSession(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		TurnID       string   `json:"turnId"`
		Handle       string   `json:"handle"`
		SessionScope string   `json:"sessionScope"`
		Key          string   `json:"key,omitempty"`
		Keys         []string `json:"keys,omitempty"`
		SessionTTLMs int64    `json:"sessionTtlMs,omitempty"`
	}
	if err := readJSONBody(r.Body, 32768, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	turnID := strings.TrimSpace(input.TurnID)
	handle := strings.TrimSpace(input.Handle)
	seen := make(map[string]struct{}, len(input.Keys)+1)
	scopedKeys := make([]string, 0, len(input.Keys)+1)
	addRaw := func(raw string) {
		scoped := scopedResumeKey(input.SessionScope, handle, raw)
		if scoped == "" {
			return
		}
		if _, dup := seen[scoped]; dup {
			return
		}
		seen[scoped] = struct{}{}
		scopedKeys = append(scopedKeys, scoped)
	}
	addRaw(input.Key)
	for _, raw := range input.Keys {
		addRaw(raw)
	}
	if turnID == "" || handle == "" || len(scopedKeys) == 0 {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "turnId, handle, and key(s) are required")
		return
	}
	bound := w.sessions.aliasMany(turnID, handle, scopedKeys, clampSessionTTL(input.SessionTTLMs))
	writeJSON(rw, http.StatusOK, map[string]any{"bound": bound})
}

func (w *worker) handleRotate(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Account accountCredentials `json:"account"`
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
	wasInit := account.isInitialized()
	if err := account.ensureInit(r.Context()); err != nil {
		status, errType, code := classifyUpstreamError(err)
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	// If ensureInit already rotated during this call (!wasInit), do not hammer
	// Google's RotateCookies endpoint a second time in the same millisecond.
	nextWait := account.currentWait()
	if wasInit {
		nextWait, err = account.rotateOnce(r.Context())
		if err != nil {
			status, errType, code := classifyUpstreamError(err)
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
	}
	cookies, version := account.snapshot()
	writeJSON(rw, http.StatusOK, map[string]any{
		"ok":            true,
		"nextWaitMs":    nextWait.Milliseconds(),
		"email":         account.client.Email(),
		"tier":          account.client.Tier(),
		"cookies":       cookies,
		"cookieVersion": version,
	})
}

func (w *worker) handleImport(rw http.ResponseWriter, r *http.Request) {
	var input struct {
		Cookies    string `json:"cookies"`
		CDPAddress string `json:"cdpAddress"`
		AuthUser   int    `json:"authUser"`
		Proxy      string `json:"proxy"`
		Discover   bool   `json:"discover"`
	}
	if err := readJSONBody(r.Body, 4<<20, &input); err != nil {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	if input.AuthUser < 0 {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "invalid_request", "authUser must be non-negative")
		return
	}
	rawCookies := strings.TrimSpace(input.Cookies)
	if rawCookies == "" && strings.TrimSpace(input.CDPAddress) != "" {
		browser, err := chromeauth.ReadBrowserCookies(r.Context(), strings.TrimSpace(input.CDPAddress))
		if err != nil {
			writeErrorJSON(rw, http.StatusBadGateway, "upstream_error", "cdp_read_failed", err.Error())
			return
		}
		rawCookies = browser.Cookies
	}
	if rawCookies == "" {
		writeErrorJSON(rw, http.StatusBadRequest, "invalid_request_error", "missing_cookies", "cookies or cdpAddress is required")
		return
	}
	if input.Discover {
		accounts, err := chromeauth.DiscoverCookieAccounts(r.Context(), rawCookies, strings.TrimSpace(input.Proxy), "")
		if err != nil {
			status, errType, code := classifyUpstreamError(err)
			if status == http.StatusBadGateway && !gemini.IsAuthenticationError(err) {
				status = http.StatusBadRequest
				errType = "invalid_request_error"
			}
			writeErrorJSON(rw, status, errType, code, err.Error())
			return
		}
		writeJSON(rw, http.StatusOK, map[string]any{"accounts": accounts})
		return
	}

	// Delegate parsing, validation, OSID issuance, and email discovery to the
	// pristine upstream chromeauth package inside a short-lived private temp dir;
	// nothing is persisted by the Go worker itself.
	tmpDir, err := os.MkdirTemp("", "zproxy-gw-import-")
	if err != nil {
		writeErrorJSON(rw, http.StatusInternalServerError, "server_error", "temp_dir_failed", err.Error())
		return
	}
	defer os.RemoveAll(tmpDir)
	_ = os.Chmod(tmpDir, 0o700)

	statePath, _, err := chromeauth.ImportCookies(r.Context(), chromeauth.CookieImportOptions{
		Cookies:  rawCookies,
		Output:   tmpDir,
		Proxy:    strings.TrimSpace(input.Proxy),
		AuthUser: input.AuthUser,
	})
	if err != nil {
		status, errType, code := classifyUpstreamError(err)
		if !gemini.IsAuthenticationError(err) && status == http.StatusBadGateway {
			status = http.StatusBadRequest
			errType = "invalid_request_error"
		}
		writeErrorJSON(rw, status, errType, code, err.Error())
		return
	}
	loadedFile, err := auth.Load(statePath)
	if err != nil {
		writeErrorJSON(rw, http.StatusInternalServerError, "server_error", "state_read_failed", err.Error())
		return
	}
	loaded := loadedFile.Account()
	meta := loadedFile.Metadata()
	email := strings.ToLower(strings.TrimSpace(meta.Email))
	accountID := loaded.ID
	if accountID == "" && email != "" {
		accountID = chromeauth.AccountID(email)
	}

	// Fetch the live chat model catalog for the newly verified account.
	var models []advertisedModel
	var tier string
	var contextWindow int
	var latestCookies []gemini.Cookie
	latestCookies = append([]gemini.Cookie(nil), loaded.Source.Cookies...)
	probeSource := gemini.AccountSource{
		ID:               accountID,
		Cookies:          append([]gemini.Cookie(nil), loaded.Source.Cookies...),
		Language:         loaded.Source.Language,
		AuthUser:         loaded.Source.AuthUser,
		Chrome:           loaded.Source.Chrome,
		DisableTelemetry: true,
		Save: func(updated []gemini.Cookie) error {
			latestCookies = append([]gemini.Cookie(nil), updated...)
			return nil
		},
	}
	if probeClient, err := w.factory(probeSource, strings.TrimSpace(input.Proxy), false); err == nil {
		defer probeClient.CloseIdleConnections()
		probeCtx, cancel := context.WithTimeout(r.Context(), initTimeout)
		if initErr := probeClient.Init(probeCtx); initErr == nil {
			_, _ = probeClient.FetchUsage(probeCtx)
			if e := strings.ToLower(strings.TrimSpace(probeClient.Email())); e != "" {
				email = e
			}
			tier = probeClient.Tier()
			contextWindow = probeClient.ContextWindow()
			models = filterChatModels(probeClient.Models(), contextWindow)
		}
		cancel()
	}

	writeJSON(rw, http.StatusOK, map[string]any{
		"email":         email,
		"accountId":     accountID,
		"tier":          tier,
		"contextWindow": contextWindow,
		"cookies":       latestCookies,
		"authUser":      loaded.Source.AuthUser,
		"language":      loaded.Source.Language,
		"chrome":        loaded.Source.Chrome,
		"models":        models,
	})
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
	case "POST /import":
		w.handleImport(cw, r)
	case "POST /models":
		w.handleModels(cw, r)
	case "POST /rotate":
		w.handleRotate(cw, r)
	case "POST /cookies":
		w.handleCookies(cw, r)
	case "POST /bind-session":
		w.handleBindSession(cw, r)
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
	// Keep stdout reserved exclusively for the single "READY\n" handshake line.
	logLevel := strings.TrimSpace(os.Getenv("ZPROXY_GEMINI_WEB_LOG_LEVEL"))
	if logLevel == "" {
		logLevel = "warn"
	}
	logging.Setup(logging.Options{Level: logLevel, Format: "text", Writer: os.Stderr})

	socketPath := flag.String("socket", "", "absolute path to the private Unix socket")
	showVersion := flag.Bool("version", false, "print the upstream revision and exit")
	flag.Parse()

	if *showVersion {
		fmt.Printf("zproxy-gemini-web %s\n", upstreamVersion)
		return
	}
	if *socketPath == "" || !filepath.IsAbs(*socketPath) {
		fmt.Fprintln(os.Stderr, "Usage: zproxy-gemini-web --socket ABSOLUTE_PATH")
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
