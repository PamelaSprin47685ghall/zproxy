package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const prefixChunkHeader = "[History context chunk — record silently without answering. Reply with a single ASCII period `.` and nothing else.]\n"

// prefixChunkAbortTimeout bounds the early AbortGeneration RPC issued as soon
// as a prefix chunk receives its first (CID, RID) frame.
var prefixChunkAbortTimeout = nativeSteerAbortTimeout

// ingestPrefixChunks streams JS-prechunked prefix blocks sequentially into
// Robin with SkipThinking=true and AgentTask=true (toolless local target).
// As soon as each chunk receives its first (CID, RID) frame on ProcessQuery,
// runNativePrefixChunk issues AbortGeneration(CID, RID) and closes the turn
// immediately so Robin persists the user chunk without spending generation time
// producing `.`. Chunks chain onto the preceding turn's (CID, RID, RCID) where
// RCID may be empty after an early abort; if AbortGeneration fails or times
// out, runNativePrefixChunk falls back seamlessly to waiting for normal `.`
// terminal completion.
func ingestPrefixChunks(
	ctx context.Context,
	client robinClient,
	model advertisedModel,
	saveHistory bool,
	base conversationSnapshot,
	prefixChunks []string,
) (conversationSnapshot, int, error) {
	snap := base
	var totalTokens int
	for i, chunk := range prefixChunks {
		text := prefixChunkHeader + chunk
		totalTokens += estimateTokens(text)
		params := proto.ChatQueryParams{
			Text:          text,
			Temporary:     !saveHistory,
			ModeVariantID: model.ModeVariantID,
			ModeCategory:  model.ModeCategory,
			ThinkingLevel: proto.ThinkingLevelLow,
			SkipThinking:  true,
		}
		applyAgentTargetParams(&params, client.DeviceID(), "", nil)
		if snap.CID != "" {
			params.ConversationID = snap.CID
			params.ParentRequestID = snap.RID
			params.ParentResponseID = snap.RCID
		}
		final, err := runNativePrefixChunk(ctx, client, params)
		if err != nil {
			return snap, totalTokens, fmt.Errorf("gemini-remote prefix chunk %d ingestion failed: %w", i, err)
		}
		if final == nil || final.ConversationID == "" || final.RequestID == "" {
			return snap, totalTokens, fmt.Errorf(
				"gemini-remote prefix chunk %d returned incomplete conversation snapshot (cid=%q rid=%q rcid=%q)",
				i,
				snapshotField(final, func(f *streamFinal) string { return f.ConversationID }),
				snapshotField(final, func(f *streamFinal) string { return f.RequestID }),
				snapshotField(final, func(f *streamFinal) string { return f.ResponseID }),
			)
		}
		snap = conversationSnapshot{
			CID:  final.ConversationID,
			RID:  final.RequestID,
			RCID: final.ResponseID,
		}
	}
	return snap, totalTokens, nil
}

func snapshotField(final *streamFinal, field func(*streamFinal) string) string {
	if final == nil {
		return ""
	}
	return strings.TrimSpace(field(final))
}

// runNativePrefixChunk executes one toolless AgentTask turn through the full
// native session (with ExecuteRemoteTools bidi). On the first frame carrying
// both ConversationID and RequestID, it calls AbortGeneration(CID, RID) and
// closes the turn immediately; if AbortGeneration fails or times out, it falls
// back to waiting for the turn's normal terminal event. It never surfaces tool
// calls: with nil tools every Robin function call is answered internally.
func runNativePrefixChunk(ctx context.Context, client robinClient, params proto.ChatQueryParams) (*streamFinal, error) {
	turn, err := client.StartNativeTurn(ctx, params, nil)
	if err != nil {
		return nil, err
	}
	defer turn.markClosed()

	startedAt := time.Now()
	idsReady := turn.idsReady
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-idsReady:
			idsReady = nil
			snap := turn.snapshotState()
			if snap.CID != "" && snap.RID != "" {
				firstFrameDur := time.Since(startedAt)
				turn.markAbortSent()
				abortCtx, abortCancel := context.WithTimeout(ctx, prefixChunkAbortTimeout)
				t0 := time.Now()
				abortErr := client.AbortGeneration(abortCtx, snap.CID, snap.RID)
				abortDur := time.Since(t0)
				abortCancel()
				if abortErr == nil {
					fmt.Fprintf(os.Stderr,
						"zproxy-gemini-remote: prefix-chunk early-abort ok cid=%s rid=%s rcid=%q firstFrameMs=%d abortMs=%d\n",
						snap.CID, snap.RID, snap.RCID, firstFrameDur.Milliseconds(), abortDur.Milliseconds())
					turn.markClosed()
					turn.waitTeardown(ctx, 2*time.Second)
					return &streamFinal{
						ConversationID: snap.CID,
						RequestID:      snap.RID,
						ResponseID:     snap.RCID,
						Terminal:       true,
					}, nil
				}
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				fmt.Fprintf(os.Stderr,
					"zproxy-gemini-remote: prefix-chunk early-abort failed, falling back to terminal completion cid=%s rid=%s firstFrameMs=%d abortMs=%d err=%v\n",
					snap.CID, snap.RID, firstFrameDur.Milliseconds(), abortDur.Milliseconds(), abortErr)
			}
		case ev, ok := <-turn.events:
			if !ok {
				snap := turn.snapshotState()
				if snap.CID == "" && snap.RID == "" && snap.RCID == "" {
					return nil, errors.New("gemini-remote prefix chunk turn ended without a terminal event")
				}
				return &streamFinal{ConversationID: snap.CID, RequestID: snap.RID, ResponseID: snap.RCID, Terminal: true}, nil
			}
			switch ev.Kind {
			case "done":
				snap := turn.snapshotState()
				out := &streamFinal{}
				if ev.Final != nil {
					*out = *ev.Final
				}
				if out.ConversationID == "" {
					out.ConversationID = snap.CID
				}
				if out.RequestID == "" {
					out.RequestID = snap.RID
				}
				if out.ResponseID == "" {
					out.ResponseID = snap.RCID
				}
				out.Terminal = true
				return out, nil
			case "error":
				if ev.Err != nil {
					return nil, ev.Err
				}
				return nil, errors.New("gemini-remote prefix chunk turn failed")
			case "tool_calls":
				if len(ev.ToolCalls) > 0 {
					return nil, errors.New("gemini-remote prefix chunk turn unexpectedly requested client tools")
				}
			}
		}
	}
}
