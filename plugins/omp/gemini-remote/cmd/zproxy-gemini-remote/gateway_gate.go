package main

import (
	"context"
	"strings"
	"sync"
	"time"
)

// The Gemini Mac upstream gateway (Robin, serving both mac-xml and mac-native
// for every account) admits at most 15 concurrent generations. The worker is a
// single process per server, so one FIFO gate here covers the whole gateway.
const defaultGatewayConcurrency = 15

type gateWaiter struct {
	ready   chan struct{}
	granted bool
}

type gatewayGate struct {
	mu      sync.Mutex
	limit   int
	active  int
	waiters []*gateWaiter
}

func newGatewayGate(limit int) *gatewayGate {
	if limit <= 0 {
		limit = defaultGatewayConcurrency
	}
	return &gatewayGate{limit: limit}
}

// configure applies geminiRemote.concurrency when it is positive; 0 (unset)
// keeps the gateway default of 15.
func (g *gatewayGate) configure(limit int) {
	if limit <= 0 {
		return
	}
	g.mu.Lock()
	changed := g.limit != limit
	g.limit = limit
	g.grantLocked()
	g.mu.Unlock()
	if changed {
		logf(logLevelWarn, "gemini-mac gateway concurrency limit=%d", limit)
	}
}

func (g *gatewayGate) grantLocked() {
	for len(g.waiters) > 0 && g.active < g.limit {
		w := g.waiters[0]
		g.waiters[0] = nil
		g.waiters = g.waiters[1:]
		w.granted = true
		g.active++
		close(w.ready)
	}
}

func (g *gatewayGate) snapshot() (active, queued, limit int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.active, len(g.waiters), g.limit
}

// acquire takes one gateway slot, waiting in FIFO order while the gateway is
// full. A cancelled context leaves the queue without consuming a slot.
func (g *gatewayGate) acquire(ctx context.Context) (*slotHold, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	g.mu.Lock()
	if g.active < g.limit && len(g.waiters) == 0 {
		g.active++
		g.mu.Unlock()
		return &slotHold{gate: g}, nil
	}
	w := &gateWaiter{ready: make(chan struct{})}
	g.waiters = append(g.waiters, w)
	active, queued, limit := g.active, len(g.waiters), g.limit
	g.mu.Unlock()
	logf(logLevelWarn, "gemini-mac gateway busy, request queued active=%d queued=%d limit=%d", active, queued, limit)
	started := time.Now()
	select {
	case <-w.ready:
		if err := ctx.Err(); err != nil {
			g.release()
			return nil, err
		}
		active, queued, limit = g.snapshot()
		logf(logLevelWarn, "gemini-mac gateway slot acquired after wait waitedMs=%d active=%d queued=%d limit=%d",
			time.Since(started).Milliseconds(), active, queued, limit)
		return &slotHold{gate: g}, nil
	case <-ctx.Done():
		g.mu.Lock()
		if w.granted {
			g.mu.Unlock()
			g.release()
			return nil, ctx.Err()
		}
		for i, q := range g.waiters {
			if q == w {
				copy(g.waiters[i:], g.waiters[i+1:])
				g.waiters[len(g.waiters)-1] = nil
				g.waiters = g.waiters[:len(g.waiters)-1]
				break
			}
		}
		g.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (g *gatewayGate) release() {
	g.mu.Lock()
	if g.active > 0 {
		g.active--
	}
	g.grantLocked()
	g.mu.Unlock()
}

// slotHold is one acquired gateway slot. It may be handed from the HTTP
// request to a parked native turn and back; release happens exactly once.
type slotHold struct {
	gate *gatewayGate
	once sync.Once
}

func (h *slotHold) release() {
	if h == nil {
		return
	}
	h.once.Do(h.gate.release)
}

// requestSlot tracks the slot owned by one /chat request.
type requestSlot struct {
	hold *slotHold
}

func (s *requestSlot) releaseIfOwned() {
	if s != nil {
		s.hold.release()
	}
}

func (t *nativeTurnSession) attachHold(h *slotHold) {
	if h == nil {
		return
	}
	t.mu.Lock()
	closed := t.closed
	if !closed {
		t.hold = h
	}
	t.mu.Unlock()
	if closed {
		h.release()
	}
}

func (t *nativeTurnSession) hasHold() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.hold != nil
}

// detachHold removes the parked turn's slot without releasing it, so a steer
// continuation can keep using it after the parked turn is closed.
func (t *nativeTurnSession) detachHold() *slotHold {
	t.mu.Lock()
	defer t.mu.Unlock()
	h := t.hold
	t.hold = nil
	return h
}

// parkedResumeKeepsSlot reports whether a parked native resume continues a turn
// that still owns its gateway slot. Such a resume must not queue for a new slot:
// with every slot held by parked turns, waiting would deadlock their resumes.
func (w *worker) parkedResumeKeepsSlot(req chatRequest, account *managedAccount, model advertisedModel) bool {
	parkedTurnID := strings.TrimSpace(req.ParkedTurnID)
	if !req.NativeTools || parkedTurnID == "" {
		return false
	}
	entry, ok := w.sessions.peekParked(parkedTurnID, account.handle, model.ID)
	return ok && entry.batch != nil && entry.batch.turn.hasHold()
}
