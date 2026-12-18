package main

import (
	"context"
	"fmt"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const webPrefixChunkHeader = "[History context chunk — record silently without answering. Reply with a single ASCII period `.` and nothing else.]\n"

func ingestWebPrefixChunks(
	ctx context.Context,
	client webClient,
	modelID string,
	conv *gemini.ConversationState,
	branchFirst bool,
	prefixChunks []string,
) (gemini.ConversationSnapshot, []gemini.ConversationSnapshot, error) {
	if conv == nil {
		conv = gemini.NewConversationState()
	}
	var created []gemini.ConversationSnapshot
	var lastSnap gemini.ConversationSnapshot
	for i, chunk := range prefixChunks {
		var chunkSnap gemini.ConversationSnapshot
		req := gemini.GenerateRequest{
			Prompt:        webPrefixChunkHeader + chunk,
			Model:         modelID,
			ThinkingLevel: gemini.ThinkingLow,
			Conversation:  conv,
			Branch:        branchFirst && i == 0,
			OnSession: func(s gemini.ConversationSnapshot) {
				if s.CID != "" {
					created = append(created, s)
					chunkSnap = s
				}
			},
		}
		if err := client.Stream(ctx, req, func(ev gemini.Event) error {
			if ev.Kind == gemini.EventSession && ev.Session.CID != "" {
				chunkSnap = ev.Session
			}
			return nil
		}); err != nil {
			return lastSnap, created, fmt.Errorf("gemini-web prefix chunk %d ingestion failed: %w", i, err)
		}
		if snap := conv.Snapshot(); snap.CID != "" {
			chunkSnap = snap
		}
		if chunkSnap.CID == "" || chunkSnap.RID == "" || chunkSnap.RCID == "" {
			return lastSnap, created, fmt.Errorf("gemini-web prefix chunk %d returned incomplete session snapshot", i)
		}
		lastSnap = chunkSnap
	}
	return lastSnap, created, nil
}
