package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const (
	defaultSessionTTL = 30 * time.Minute
	minSessionTTL     = time.Minute
	maxSessionTTL     = 24 * time.Hour
	maxSessionEntries = 2048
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

type sessionEntry struct {
	snapshot      gemini.ConversationSnapshot
	accountHandle string
	modelID       string
	contextTokens int
	expiresAt     time.Time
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

// sessionStore mirrors upstream adapter.conversationRegistry in bounded memory:
// it maps user- and account-scoped history fingerprints to Gemini Web
// ConversationSnapshots, resolves longest matching prefixes for tree branching,
// tracks dirty CID heads after failed/cancelled turns so subsequent requests
// branch explicitly from the clean parent RCID, coordinates concurrent access to
// the same CID without deadlocking siblings, and tracks temporary saved chats.
type sessionStore struct {
	mu        sync.Mutex
	entries   map[string]sessionEntry
	latest    map[string]string
	dirtyHead map[string]bool
	cidLocks  map[string]*cidLock
	active    map[string]int
	temporary map[string]temporaryChatEntry
	lastGC    time.Time
}

func newSessionStore() *sessionStore {
	return &sessionStore{
		entries:   make(map[string]sessionEntry),
		latest:    make(map[string]string),
		dirtyHead: make(map[string]bool),
		cidLocks:  make(map[string]*cidLock),
		active:    make(map[string]int),
		temporary: make(map[string]temporaryChatEntry),
	}
}

func (s *sessionStore) lookup(keys []string, accountHandle string, ttl time.Duration) (string, sessionEntry, bool) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, key := range keys {
		if key == "" {
			continue
		}
		entry, ok := s.entries[key]
		if !ok {
			continue
		}
		if now.After(entry.expiresAt) {
			delete(s.entries, key)
			continue
		}
		if entry.accountHandle != accountHandle {
			continue
		}
		entry.expiresAt = now.Add(ttl)
		s.entries[key] = entry
		return key, entry, true
	}
	return "", sessionEntry{}, false
}

// markHeadDirty records that an upstream generation attempt was started on cid.
// Until a turn completes cleanly and advances latest[cid], any follow-up on cid
// must branch explicitly from its parent (CID, RID, RCID) rather than assuming
// linear continuation onto the upstream head.
func (s *sessionStore) markHeadDirty(cid string) {
	if cid == "" {
		return
	}
	s.mu.Lock()
	s.dirtyHead[cid] = true
	s.mu.Unlock()
}

// canLinearContinue reports whether snapshot is known to be the clean, current
// head of its Gemini Web conversation. If any sibling branch or failed/cancelled
// turn has touched cid, callers must branch explicitly instead.
func (s *sessionStore) canLinearContinue(snapshot gemini.ConversationSnapshot) bool {
	if snapshot.CID == "" || snapshot.RCID == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dirtyHead[snapshot.CID] {
		return false
	}
	latestRCID, ok := s.latest[snapshot.CID]
	return ok && latestRCID != "" && latestRCID == snapshot.RCID
}

// canBranchFrom reports whether snapshot carries the complete (CID, RID, RCID)
// anchor required by Gemini Web's inner[2]/inner[72]=2 branch payload.
func canBranchFrom(snapshot gemini.ConversationSnapshot) bool {
	return snapshot.CID != "" && snapshot.RID != "" && snapshot.RCID != ""
}

func (s *sessionStore) isLatest(snapshot gemini.ConversationSnapshot) bool {
	return s.canLinearContinue(snapshot)
}

func (s *sessionStore) put(entry sessionEntry, ttl time.Duration, keys ...string) {
	if entry.snapshot.CID == "" {
		return
	}
	now := time.Now()
	entry.expiresAt = now.Add(ttl)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cleanupLocked(now)
	if entry.snapshot.RCID != "" {
		s.latest[entry.snapshot.CID] = entry.snapshot.RCID
		delete(s.dirtyHead, entry.snapshot.CID)
	}
	for _, key := range keys {
		if key != "" {
			s.entries[key] = entry
		}
	}
	s.evictLocked()
}

func (s *sessionStore) alias(sourceKey, accountHandle, newKey string, ttl time.Duration) bool {
	return s.aliasMany(sourceKey, accountHandle, []string{newKey}, ttl)
}

func (s *sessionStore) aliasMany(sourceKey, accountHandle string, newKeys []string, ttl time.Duration) bool {
	if sourceKey == "" || len(newKeys) == 0 {
		return false
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[sourceKey]
	if !ok || now.After(entry.expiresAt) || entry.accountHandle != accountHandle {
		return false
	}
	entry.expiresAt = now.Add(ttl)
	s.entries[sourceKey] = entry
	bound := false
	for _, key := range newKeys {
		if key != "" {
			s.entries[key] = entry
			bound = true
		}
	}
	if !bound {
		return false
	}
	s.evictLocked()
	return true
}

func (s *sessionStore) deleteKey(key string) {
	if key == "" {
		return
	}
	s.mu.Lock()
	delete(s.entries, key)
	s.mu.Unlock()
}

// tryAcquireCID claims exclusive access to cid without waiting if another turn
// is already running on cid, allowing concurrent callers to fall back cleanly
// to an independent session instead of queueing behind a slow sibling.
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

func (s *sessionStore) acquireCID(ctx context.Context, cid string) (func(), error) {
	if cid == "" {
		return func() {}, nil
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
	case <-ctx.Done():
		releaseRef()
		return nil, ctx.Err()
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
	}, nil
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
	live := make(map[string]bool)
	for key, entry := range s.entries {
		if now.Before(entry.expiresAt) {
			live[entry.snapshot.CID] = true
		} else {
			delete(s.entries, key)
		}
	}
	taken := make(map[string]temporaryChatEntry)
	for cid, chat := range s.temporary {
		if all || (!live[cid] && s.active[cid] == 0 && now.Sub(chat.touched) > tempChatGrace) {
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

func (s *sessionStore) cleanupLocked(now time.Time) {
	if !s.lastGC.IsZero() && now.Sub(s.lastGC) < time.Minute {
		return
	}
	liveCIDs := make(map[string]bool)
	for key, entry := range s.entries {
		if now.After(entry.expiresAt) {
			delete(s.entries, key)
		} else {
			liveCIDs[entry.snapshot.CID] = true
		}
	}
	for cid := range s.latest {
		if !liveCIDs[cid] && s.active[cid] == 0 {
			delete(s.latest, cid)
		}
	}
	for cid := range s.dirtyHead {
		if !liveCIDs[cid] && s.active[cid] == 0 {
			delete(s.dirtyHead, cid)
		}
	}
	s.lastGC = now
}

func (s *sessionStore) evictLocked() {
	for len(s.entries) > maxSessionEntries {
		var oldestKey string
		var oldestExp time.Time
		for key, entry := range s.entries {
			if oldestKey == "" || entry.expiresAt.Before(oldestExp) {
				oldestKey = key
				oldestExp = entry.expiresAt
			}
		}
		if oldestKey == "" {
			return
		}
		delete(s.entries, oldestKey)
	}
}

type canonicalHistoryMessage struct {
	Role   string   `json:"r"`
	Name   string   `json:"n,omitempty"`
	Text   string   `json:"t,omitempty"`
	Images []string `json:"i,omitempty"`
}

func canonicalizeHistoryMessage(msg chatMessage) canonicalHistoryMessage {
	role := msg.Role
	if role == "developer" {
		role = "system"
	}
	out := canonicalHistoryMessage{Role: role, Name: strings.TrimSpace(msg.Name)}
	trimmed := strings.TrimSpace(string(msg.Content))
	if trimmed == "" || trimmed == "null" {
		return out
	}
	var plain string
	if json.Unmarshal(msg.Content, &plain) == nil {
		out.Text = strings.TrimSpace(plain)
		return out
	}
	var parts []messagePart
	if json.Unmarshal(msg.Content, &parts) == nil {
		var textBuilder strings.Builder
		for _, part := range parts {
			switch part.Type {
			case "text":
				if textBuilder.Len() > 0 && part.Text != "" {
					textBuilder.WriteByte('\n')
				}
				textBuilder.WriteString(part.Text)
			case "image_url":
				if part.ImageURL != nil && part.ImageURL.URL != "" {
					sum := sha256.Sum256([]byte(part.ImageURL.URL))
					out.Images = append(out.Images, hex.EncodeToString(sum[:16]))
				}
			}
		}
		out.Text = strings.TrimSpace(textBuilder.String())
		return out
	}
	out.Text = trimmed
	return out
}

func hashHistoryMessages(scope, accountHandle string, items []canonicalHistoryMessage) string {
	encoded, _ := json.Marshal(struct {
		Version int                       `json:"v"`
		Scope   string                    `json:"s"`
		Account string                    `json:"a"`
		Items   []canonicalHistoryMessage `json:"m"`
	}{1, scope, accountHandle, items})
	sum := sha256.Sum256(encoded)
	return "hist_" + hex.EncodeToString(sum[:16])
}

func lastAssistantIndex(messages []chatMessage) int {
	for i := len(messages) - 1; i > 0; i-- {
		if messages[i].Role == "assistant" {
			if i+1 < len(messages) {
				return i
			}
			return -1
		}
	}
	return -1
}

// continuationTail returns the messages after the last assistant turn when the
// request is eligible for multi-turn incremental continuation.
func continuationTail(messages []chatMessage) ([]chatMessage, bool) {
	idx := lastAssistantIndex(messages)
	if idx < 0 {
		return nil, false
	}
	return messages[idx+1:], true
}

// historyPrefixKeyAt hashes the conversation up to and including messages[assistantIdx]
// when assistantIdx is a valid assistant boundary (index > 0) with a non-empty trailing tail.
func historyPrefixKeyAt(scope, accountHandle string, messages []chatMessage, assistantIdx int) string {
	if assistantIdx <= 0 || assistantIdx+1 >= len(messages) || messages[assistantIdx].Role != "assistant" {
		return ""
	}
	items := make([]canonicalHistoryMessage, 0, assistantIdx+1)
	for _, msg := range messages[:assistantIdx+1] {
		items = append(items, canonicalizeHistoryMessage(msg))
	}
	return hashHistoryMessages(scope, accountHandle, items)
}

// historyPrefixKey hashes the conversation up to and including the last
// assistant turn so a follow-up request matches the stored Gemini Web session.
func historyPrefixKey(scope, accountHandle string, messages []chatMessage) string {
	idx := lastAssistantIndex(messages)
	if idx < 0 {
		return ""
	}
	return historyPrefixKeyAt(scope, accountHandle, messages, idx)
}

// historyFullKey hashes the full request messages plus the completed assistant
// reply text so the next turn's historyPrefixKeyAt resolves directly to it.
func historyFullKey(scope, accountHandle string, messages []chatMessage, replyText string) string {
	items := make([]canonicalHistoryMessage, 0, len(messages)+1)
	for _, msg := range messages {
		items = append(items, canonicalizeHistoryMessage(msg))
	}
	items = append(items, canonicalHistoryMessage{Role: "assistant", Text: strings.TrimSpace(replyText)})
	return hashHistoryMessages(scope, accountHandle, items)
}

func scopedResumeKey(scope, accountHandle, rawKey string) string {
	rawKey = strings.TrimSpace(rawKey)
	if rawKey == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("ext\x00" + scope + "\x00" + accountHandle + "\x00" + rawKey))
	return "ext_" + hex.EncodeToString(sum[:16])
}

// findLongestPrefixMatch scans assistant boundaries from newest to oldest and
// returns the deepest stored conversation prefix together with the unsent tail
// messages[k+1:]. This implements tree-branching semantics whenever middle turns
// were edited, retried, or interleaved with another provider's replies.
func (s *sessionStore) findLongestPrefixMatch(
	scope, accountHandle string,
	messages []chatMessage,
	candidates []resumeCandidate,
	legacyResumeKey string,
	ttl time.Duration,
) (string, sessionEntry, []chatMessage, bool) {
	if len(messages) < 2 {
		return "", sessionEntry{}, nil, false
	}
	candByIndex := make(map[int][]string, len(candidates)+1)
	for _, c := range candidates {
		if c.Index <= 0 || c.Index+1 >= len(messages) || messages[c.Index].Role != "assistant" {
			continue
		}
		if ext := scopedResumeKey(scope, accountHandle, c.Key); ext != "" {
			candByIndex[c.Index] = append(candByIndex[c.Index], ext)
		}
	}
	if lastIdx := lastAssistantIndex(messages); lastIdx > 0 {
		if ext := scopedResumeKey(scope, accountHandle, legacyResumeKey); ext != "" {
			candByIndex[lastIdx] = append(candByIndex[lastIdx], ext)
		}
	}
	for i := len(messages) - 2; i > 0; i-- {
		if messages[i].Role != "assistant" {
			continue
		}
		extKeys := candByIndex[i]
		keys := make([]string, 0, len(extKeys)+1)
		keys = append(keys, extKeys...)
		if hist := historyPrefixKeyAt(scope, accountHandle, messages, i); hist != "" {
			keys = append(keys, hist)
		}
		if key, entry, ok := s.lookup(keys, accountHandle, ttl); ok {
			return key, entry, messages[i+1:], true
		}
	}
	return "", sessionEntry{}, nil, false
}
