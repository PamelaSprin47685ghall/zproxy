package main

import (
	"sync"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const (
	defaultSessionTTL = 30 * time.Minute
	minSessionTTL     = time.Minute
	maxSessionTTL     = 24 * time.Hour
	tempChatGrace     = time.Minute
	maxDeleteRetries  = 3
)

func clampSessionTTL(ttlMs int64) time.Duration {
	if ttlMs <= 0 {
		return defaultSessionTTL
	}
	d := time.Duration(ttlMs) * time.Millisecond
	if d < minSessionTTL {
		return minSessionTTL
	}
	if d > maxSessionTTL {
		return maxSessionTTL
	}
	return d
}

type sessionAnchor struct {
	CID           string `json:"cid"`
	RID           string `json:"rid"`
	RCID          string `json:"rcid"`
	Token         string `json:"token,omitempty"`
	ModelMode     int    `json:"model_mode,omitempty"`
	Branch        bool   `json:"branch,omitempty"`
	ContextTokens int    `json:"context_tokens,omitempty"`
}

func (a *sessionAnchor) snapshot() gemini.ConversationSnapshot {
	if a == nil {
		return gemini.ConversationSnapshot{}
	}
	return gemini.ConversationSnapshot{
		CID:       a.CID,
		RID:       a.RID,
		RCID:      a.RCID,
		Token:     a.Token,
		ModelMode: a.ModelMode,
	}
}

func (a *sessionAnchor) valid() bool {
	return a != nil && a.CID != "" && a.RCID != ""
}

func canBranchFrom(snap gemini.ConversationSnapshot) bool {
	return snap.CID != "" && snap.RID != "" && snap.RCID != ""
}

type temporaryChatEntry struct {
	accountHandle string
	mode          int
	variant       string
	level         gemini.ThinkingLevel
	touched       time.Time
	retries       int
}

type cidLock struct {
	ch   chan struct{}
	refs int
}

// sessionStore holds only protocol-local runtime state that cannot live in JS:
//   - non-blocking CID concurrency locks
//   - temporary saved-chat delayed-deletion registry
//
// All conversation history indexing, Prefix Trie routing, Pug compression, and
// alias edges live solely in JS (`lib/prefix-trie.mjs`, `features/gemini-common/session-driver.mjs`).
type sessionStore struct {
	mu        sync.Mutex
	cidLocks  map[string]*cidLock
	active    map[string]int
	temporary map[string]temporaryChatEntry
}

func newSessionStore() *sessionStore {
	return &sessionStore{
		cidLocks:  make(map[string]*cidLock),
		active:    make(map[string]int),
		temporary: make(map[string]temporaryChatEntry),
	}
}

func (s *sessionStore) tryAcquireCID(cid string) (func(), bool) {
	if cid == "" {
		return func() {}, true
	}
	s.mu.Lock()
	lock := s.cidLocks[cid]
	if lock == nil {
		lock = &cidLock{ch: make(chan struct{}, 1)}
		s.cidLocks[cid] = lock
	}
	lock.refs++
	s.mu.Unlock()

	releaseRef := func() {
		s.mu.Lock()
		lock.refs--
		if lock.refs == 0 {
			delete(s.cidLocks, cid)
		}
		s.mu.Unlock()
	}

	select {
	case lock.ch <- struct{}{}:
	default:
		releaseRef()
		return nil, false
	}

	s.mu.Lock()
	s.active[cid]++
	s.mu.Unlock()

	released := false
	return func() {
		if released {
			return
		}
		released = true
		s.mu.Lock()
		if s.active[cid] <= 1 {
			delete(s.active, cid)
		} else {
			s.active[cid]--
		}
		s.mu.Unlock()
		<-lock.ch
		releaseRef()
	}, true
}

func (s *sessionStore) markTemporary(snapshot gemini.ConversationSnapshot, accountHandle string, mode int, variant string, level gemini.ThinkingLevel) {
	if snapshot.CID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	existing := s.temporary[snapshot.CID]
	if mode == 0 {
		mode = existing.mode
	}
	if variant == "" {
		variant = existing.variant
	}
	if level == 0 {
		level = existing.level
	}
	s.temporary[snapshot.CID] = temporaryChatEntry{
		accountHandle: accountHandle,
		mode:          mode,
		variant:       variant,
		level:         level,
		touched:       time.Now(),
	}
}

func (s *sessionStore) isTemporary(cid string) bool {
	if cid == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.temporary[cid]
	return ok
}

func (s *sessionStore) takeTemporary(now time.Time, all bool) map[string]temporaryChatEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	taken := make(map[string]temporaryChatEntry)
	for cid, chat := range s.temporary {
		if all || (s.active[cid] == 0 && now.Sub(chat.touched) > tempChatGrace) {
			taken[cid] = chat
			delete(s.temporary, cid)
		}
	}
	return taken
}

func (s *sessionStore) requeueTemporary(cid string, chat temporaryChatEntry) {
	if cid == "" || chat.retries >= maxDeleteRetries {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.temporary[cid]; !exists {
		chat.retries++
		chat.touched = time.Now()
		s.temporary[cid] = chat
	}
}
