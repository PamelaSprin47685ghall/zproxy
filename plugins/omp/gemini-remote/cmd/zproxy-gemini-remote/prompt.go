package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

const (
	maxInlineImageBytes  = 4 << 20 // 4 MiB per image
	maxInlineImages      = 16
	maxPrefixChunks      = 256
	defaultContextWindow = 32768
	paidContextWindow    = 1048576
)

type fileAttachment struct {
	Data     []byte
	FileName string
	MimeType string
}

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

	// Native AgentTask + MCP tool bridge controls.
	NativeTools      bool               `json:"native_tools,omitempty"`
	Tools            json.RawMessage    `json:"tools,omitempty"`
	ToolChoice       json.RawMessage    `json:"tool_choice,omitempty"`
	ParkedTurnID     string             `json:"parked_turn_id,omitempty"`
	ToolResults      []nativeToolResult `json:"tool_results,omitempty"`
	AllowSybillRetry bool               `json:"allow_sybill_retry,omitempty"`

	// Protocol-level options.
	ReasoningEffort string `json:"reasoning_effort,omitempty"`
	IncludeUsage    bool   `json:"include_usage,omitempty"`
	ClientTools     bool   `json:"client_tools,omitempty"`
	// ToolDialect selects the in-band client tool syntax for client_tools turns:
	// empty/"xml" (mac-xml) or "hermes" (mac-hermes).
	ToolDialect  string `json:"tool_dialect,omitempty"`
	SessionTTLMs int64  `json:"session_ttl_ms,omitempty"`
}

func isNonEmptyJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func parseThinkingLevel(effort string, supportsThinking bool) (int32, bool) {
	normalized := strings.ToLower(strings.TrimSpace(effort))
	if !supportsThinking {
		return proto.ThinkingLevelUnspecified, false
	}
	switch normalized {
	case "none", "off", "disable", "disabled":
		return proto.ThinkingLevelUnspecified, true
	case "low", "minimal":
		return proto.ThinkingLevelLow, false
	case "medium":
		return proto.ThinkingLevelMedium, false
	case "high", "xhigh", "max":
		return proto.ThinkingLevelHigh, false
	default:
		return proto.ThinkingLevelLow, false
	}
}

func decodeInlineImage(dataURL string, index int) (fileAttachment, error) {
	if !strings.HasPrefix(dataURL, "data:") {
		return fileAttachment{}, errors.New("only inline data:image/* attachments are accepted")
	}
	comma := strings.IndexByte(dataURL, ',')
	if comma < 0 {
		return fileAttachment{}, errors.New("malformed data URL")
	}
	header := dataURL[5:comma]
	encoded := dataURL[comma+1:]
	if !strings.HasSuffix(strings.ToLower(header), ";base64") {
		return fileAttachment{}, errors.New("inline image must be base64 encoded")
	}
	mimeType := strings.ToLower(strings.TrimSpace(header[:len(header)-len(";base64")]))
	var ext string
	switch mimeType {
	case "image/png":
		ext = ".png"
	case "image/jpeg":
		ext = ".jpg"
	case "image/webp":
		ext = ".webp"
	case "image/gif":
		ext = ".gif"
	default:
		return fileAttachment{}, fmt.Errorf("unsupported inline image type %q", mimeType)
	}
	if base64.StdEncoding.DecodedLen(len(encoded)) > maxInlineImageBytes+4 {
		return fileAttachment{}, errors.New("inline image exceeds 4 MiB limit")
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return fileAttachment{}, errors.New("invalid base64 image payload")
	}
	if len(raw) == 0 || len(raw) > maxInlineImageBytes {
		return fileAttachment{}, errors.New("inline image is empty or exceeds 4 MiB limit")
	}
	return fileAttachment{
		Data:     raw,
		FileName: fmt.Sprintf("image-%d%s", index, ext),
		MimeType: mimeType,
	}, nil
}

func decodeRequestImages(urls []string) ([]fileAttachment, error) {
	if len(urls) > maxInlineImages {
		return nil, fmt.Errorf("too many inline images (max %d)", maxInlineImages)
	}
	files := make([]fileAttachment, 0, len(urls))
	for i, u := range urls {
		img, err := decodeInlineImage(u, i+1)
		if err != nil {
			return nil, err
		}
		files = append(files, img)
	}
	return files, nil
}

func validateChatRequest(req chatRequest) ([]fileAttachment, error) {
	if strings.TrimSpace(req.Model) == "" {
		return nil, errors.New("model is required")
	}
	if len(req.PrefixChunks) > maxPrefixChunks {
		return nil, errors.New("too many prefix_chunks")
	}
	if !req.NativeTools && (isNonEmptyJSON(req.Tools) || isNonEmptyJSON(req.ToolChoice)) {
		return nil, errors.New("native OpenAI tool fields are not accepted in XML mode")
	}
	if req.NativeTools && strings.TrimSpace(req.ParkedTurnID) != "" {
		if len(req.ToolResults) == 0 {
			return nil, errors.New("tool_results are required when resuming a parked turn")
		}
		return nil, nil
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

// estimateTokens provides a lightweight deterministic token estimate since
// Robin ProcessQuery responses do not include per-turn token counts.
func estimateTokens(text string) int {
	if text == "" {
		return 0
	}
	asciiChars := 0
	nonASCIIRunes := 0
	for _, r := range text {
		if r < utf8.RuneSelf {
			asciiChars++
		} else {
			nonASCIIRunes++
		}
	}
	est := (asciiChars+3)/4 + (nonASCIIRunes*2+2)/3
	if est < 1 {
		return 1
	}
	return est
}

func estimateFileTokens(files []fileAttachment) int {
	total := 0
	for _, f := range files {
		if len(f.Data) == 0 {
			continue
		}
		mime := strings.ToLower(strings.TrimSpace(f.MimeType))
		if strings.HasPrefix(mime, "image/") {
			total += 258
		} else {
			total += estimateTokens(string(f.Data))
		}
	}
	return total
}
