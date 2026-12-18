package main

import (
	"sync"
	"time"
)

const (
	defaultSessionTTL     = 30 * time.Minute
	minSessionTTL         = time.Minute
	maxSessionTTL         = 24 * time.Hour
	tempDeleteGracePeriod = time.Minute
	maxTempDeleteRetries  = 3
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

type conversationSnapshot struct {
	CID  string `json:"cid"`
	RID  string `json:"rid"`
	RCID string `json:"rcid"`
}

type sessionAnchor struct {
	CID           string `json:"cid"`
	RID           string `json:"rid"`
	RCID          string `json:"rcid"`
	Branch        bool   `json:"branch,omitempty"`
	ContextTokens int    `json:"context_tokens,omitempty"`
}

func (a *sessionAnchor) snapshot() conversationSnapshot {
	if a == nil {
		return conversationSnapshot{}
	}
	return conversationSnapshot{CID: a.CID, RID: a.RID, RCID: a.RCID}
}

func (a *sessionAnchor) valid() bool {
	return a != nil && a.CID != "" && a.RID != "" && a.RCID != ""
}

type parkedEntry struct {
	accountHandle string
	modelID       string
	contextTokens int
	expiresAt     time.Time
	batch         *nativeBatch
}

type temporaryChatEntry struct {
	accountHandle string
	expiresAt     time.Time
	attempts      int
}

// sessionStore holds only protocol-local runtime state that cannot live in JS:
//   - non-blocking CID concurrency locks
//   - live parked native Robin ExecuteRemoteTools bidi streams
//   - temporary conversation delayed-deletion registry
//
// All conversation history indexing, prefix trie routing (continue/fork/fresh),
// alias edges, and LRU/TTL eviction live solely in JS (`lib/prefix-trie.mjs`).
type sessionStore struct {
	mu        sync.Mutex
	parked    map[string]parkedEntry
	active    map[string]int
	cidLocks  map[string]bool
	temporary map[string]temporaryChatEntry
}

func newSessionStore() *sessionStore {
	return &sessionStore{
		parked:    make(map[string]parkedEntry),
		active:    make(map[string]int),
		cidLocks:  make(map[string]bool),
		temporary: make(map[string]temporaryChatEntry),
	}
}

func (s *sessionStore) putParked(turnID string, entry parkedEntry, ttl time.Duration) {
	if turnID == "" || entry.batch == nil {
		return
	}
	now := time.Now()
	entry.expiresAt = now.Add(ttl)
	s.mu.Lock()
	s.cleanupParkedLocked(now)
	s.parked[turnID] = entry
	s.mu.Unlock()
}

func (s *sessionStore) peekParked(turnID, accountHandle, modelID string) (parkedEntry, bool) {
	if turnID == "" {
		return parkedEntry{}, false
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupParkedLocked(now)
	entry, ok := s.parked[turnID]
	if !ok || entry.accountHandle != accountHandle || entry.modelID != modelID || !entry.expiresAt.After(now) {
		return parkedEntry{}, false
	}
	if entry.batch == nil || !entry.batch.turn.isAlive() || entry.batch.claimed.Load() {
		return parkedEntry{}, false
	}
	copied := entry
	copied.batch = &nativeBatch{turn: entry.batch.turn, calls: append([]nativeToolCall(nil), entry.batch.calls...)}
	return copied, true
}

func (s *sessionStore) claimParked(turnID, accountHandle, modelID string) (parkedEntry, bool) {
	if turnID == "" {
		return parkedEntry{}, false
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupParkedLocked(now)
	entry, ok := s.parked[turnID]
	if !ok || entry.accountHandle != accountHandle || entry.modelID != modelID || !entry.expiresAt.After(now) {
		return parkedEntry{}, false
	}
	if entry.batch == nil || !entry.batch.turn.isAlive() {
		delete(s.parked, turnID)
		return parkedEntry{}, false
	}
	if !entry.batch.claimed.CompareAndSwap(false, true) {
		return parkedEntry{}, false
	}
	delete(s.parked, turnID)
	return entry, true
}

func (s *sessionStore) deleteByParked(p *nativeTurnSession) {
	if p == nil {
		return
	}
	s.mu.Lock()
	for k, e := range s.parked {
		if e.batch != nil && e.batch.turn == p {
			delete(s.parked, k)
		}
	}
	s.mu.Unlock()
}

func (s *sessionStore) cleanupParkedLocked(now time.Time) {
	for k, e := range s.parked {
		if !e.expiresAt.After(now) || e.batch == nil || !e.batch.turn.isAlive() {
			delete(s.parked, k)
		}
	}
}

// tryAcquireCID attempts a non-blocking exclusive lock on a conversation ID.
// When another request is actively streaming on the same CID, callers signal
// HTTP 409 `cid_busy` so JS falls back to a fresh conversation immediately.
func (s *sessionStore) tryAcquireCID(cid string) (func(), bool) {
	if cid == "" {
		return func() {}, true
	}
	s.mu.Lock()
	if s.cidLocks[cid] {
		s.mu.Unlock()
		return nil, false
	}
	s.cidLocks[cid] = true
	s.active[cid]++
	s.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			delete(s.cidLocks, cid)
			if s.active[cid] <= 1 {
				delete(s.active, cid)
			} else {
				s.active[cid]--
			}
			s.mu.Unlock()
		})
	}, true
}

func (s *sessionStore) markTemporary(cid, accountHandle string, ttl time.Duration) {
	if cid == "" || accountHandle == "" {
		return
	}
	s.mu.Lock()
	s.temporary[cid] = temporaryChatEntry{
		accountHandle: accountHandle,
		expiresAt:     time.Now().Add(ttl),
	}
	s.mu.Unlock()
}

func (s *sessionStore) takeTemporary(now time.Time, all bool) map[string]temporaryChatEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupParkedLocked(now)
	due := make(map[string]temporaryChatEntry)
	for cid, item := range s.temporary {
		if !all {
			if s.active[cid] > 0 || s.cidLocks[cid] {
				continue
			}
			if now.Before(item.expiresAt.Add(tempDeleteGracePeriod)) {
				continue
			}
		}
		due[cid] = item
		delete(s.temporary, cid)
	}
	return due
}

func (s *sessionStore) requeueTemporary(cid string, item temporaryChatEntry) {
	item.attempts++
	if item.attempts >= maxTempDeleteRetries {
		return
	}
	s.mu.Lock()
	if _, exists := s.temporary[cid]; !exists {
		s.temporary[cid] = item
	}
	s.mu.Unlock()
}
