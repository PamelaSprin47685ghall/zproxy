package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const (
	maxInlineImageBytes = 4 * 1024 * 1024
	maxInlineImages     = 16
	maxPrefixChunks     = 256
)

// chatRequest is the thin protocol envelope sent from JS after JS has already
// run Prefix Trie routing, Pug-like multi-turn compression, and deterministic
// chunking.
type chatRequest struct {
	Account accountCredentials `json:"account"`
	Model   string             `json:"model"`

	// Pre-rendered prompt + optional prefix chunks + inline data:image/* URLs.
	Prompt       string   `json:"prompt,omitempty"`
	PrefixChunks []string `json:"prefix_chunks,omitempty"`
	Images       []string `json:"images,omitempty"`

	// Explicit session cursor resolved by JS Prefix Trie (nil for fresh).
	Anchor *sessionAnchor `json:"session_anchor,omitempty"`

	ReasoningEffort string `json:"reasoning_effort,omitempty"`
	IncludeUsage    bool   `json:"include_usage,omitempty"`
	ClientTools     bool   `json:"client_tools,omitempty"`
	SessionTTLMs    int64  `json:"session_ttl_ms,omitempty"`

	// Native tool fields remain rejected here; OMP owns tool dialects.
	Tools             json.RawMessage `json:"tools,omitempty"`
	Functions         json.RawMessage `json:"functions,omitempty"`
	ToolChoice        json.RawMessage `json:"tool_choice,omitempty"`
	FunctionCall      json.RawMessage `json:"function_call,omitempty"`
	ParallelToolCalls json.RawMessage `json:"parallel_tool_calls,omitempty"`
}

func isNonEmptyJSON(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null" && trimmed != "[]" && trimmed != `"none"` && trimmed != "false"
}

func parseThinkingLevel(effort string) gemini.ThinkingLevel {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "medium":
		return gemini.ThinkingMedium
	case "high", "xhigh", "max":
		return gemini.ThinkingHigh
	default:
		return gemini.ThinkingLow
	}
}

func decodeInlineImage(dataURL string, index int) (gemini.FileData, error) {
	if !strings.HasPrefix(dataURL, "data:") {
		return gemini.FileData{}, errors.New("only bounded inline data:image/* URLs are accepted")
	}
	meta, encoded, ok := strings.Cut(strings.TrimPrefix(dataURL, "data:"), ",")
	if !ok {
		return gemini.FileData{}, errors.New("inline image data URL is missing base64 data")
	}
	mimeType, encoding, hasEncoding := strings.Cut(meta, ";")
	if !hasEncoding || strings.ToLower(strings.TrimSpace(encoding)) != "base64" {
		return gemini.FileData{}, errors.New("inline images must be base64 encoded")
	}
	var ext string
	switch strings.ToLower(strings.TrimSpace(mimeType)) {
	case "image/png":
		ext = ".png"
	case "image/jpeg":
		ext = ".jpg"
	case "image/webp":
		ext = ".webp"
	case "image/gif":
		ext = ".gif"
	default:
		return gemini.FileData{}, fmt.Errorf("unsupported inline image media type %q", mimeType)
	}
	if len(encoded) > ((maxInlineImageBytes+2)/3)*4+8 {
		return gemini.FileData{}, errors.New("inline image exceeds the 4 MiB limit")
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return gemini.FileData{}, errors.New("inline image has invalid base64 encoding")
	}
	if len(decoded) == 0 || len(decoded) > maxInlineImageBytes {
		return gemini.FileData{}, errors.New("inline image exceeds the 4 MiB limit")
	}
	return gemini.FileData{
		Data:     decoded,
		FileName: fmt.Sprintf("image_%d%s", index, ext),
		MimeType: strings.ToLower(strings.TrimSpace(mimeType)),
	}, nil
}

func decodeRequestImages(urls []string) ([]gemini.FileData, error) {
	if len(urls) > maxInlineImages {
		return nil, errors.New("too many inline images in one request")
	}
	files := make([]gemini.FileData, 0, len(urls))
	for i, u := range urls {
		file, err := decodeInlineImage(u, i+1)
		if err != nil {
			return nil, err
		}
		files = append(files, file)
	}
	return files, nil
}

func validateChatRequest(req chatRequest) ([]gemini.FileData, error) {
	if strings.TrimSpace(req.Model) == "" {
		return nil, errors.New("model is required")
	}
	if isNonEmptyJSON(req.Tools) || isNonEmptyJSON(req.Functions) || isNonEmptyJSON(req.ToolChoice) ||
		isNonEmptyJSON(req.FunctionCall) || isNonEmptyJSON(req.ParallelToolCalls) {
		return nil, errors.New("native tool fields are not supported; use the OMP client text dialect")
	}
	if len(req.PrefixChunks) > maxPrefixChunks {
		return nil, errors.New("too many prefix_chunks")
	}
	files, err := decodeRequestImages(req.Images)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.Prompt) == "" && len(req.PrefixChunks) == 0 && len(files) == 0 {
		return nil, errors.New("prompt has no text or image content")
	}
	return files, nil
}
