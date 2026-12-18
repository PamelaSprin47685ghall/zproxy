package main

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const prefixChunkHeader = "[History context chunk — record silently without answering. Reply with a single ASCII period `.` and nothing else.]\n"

// ingestPrefixChunks streams JS-prechunked prefix blocks sequentially into
// Robin with SkipThinking=true and AgentTask=true (toolless local target).
// Each chunk uses the full native AgentTask turn path (including the
// ExecuteRemoteTools bidi session) so Robin completes the AgentTask turn and
// emits a ResponseID; StreamQuery without bidi only returns CID/RID and leaves
// the snapshot incomplete. Chunks chain onto the preceding turn's
// (CID, RID, RCID) so the final active turn sees the entire context inline.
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
		if final == nil || final.ConversationID == "" || final.RequestID == "" || final.ResponseID == "" {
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
// native session (with ExecuteRemoteTools bidi) and waits for its terminal
// event or error. It never surfaces tool calls: with nil tools every Robin
// function call is answered internally.
func runNativePrefixChunk(ctx context.Context, client robinClient, params proto.ChatQueryParams) (*streamFinal, error) {
	turn, err := client.StartNativeTurn(ctx, params, nil)
	if err != nil {
		return nil, err
	}
	defer turn.markClosed()

	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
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
