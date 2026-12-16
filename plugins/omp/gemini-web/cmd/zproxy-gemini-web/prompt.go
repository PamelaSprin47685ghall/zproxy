package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const (
	maxInlineImageBytes = 4 * 1024 * 1024
	maxInlineImages     = 16
	maxResumeCandidates = 256
)

var chatMLMarkerReplacer = strings.NewReplacer(
	"<|im_start|>", "&lt;|im_start|&gt;",
	"<|im_end|>", "&lt;|im_end|&gt;",
)

func escapeChatMLMarkers(text string) string {
	if !strings.Contains(text, "<|im_") {
		return text
	}
	return chatMLMarkerReplacer.Replace(text)
}

type promptOptions struct {
	TurnDirective           string
	ClientTools             bool
	Continuing              bool
	ContinuationToolCatalog string
}

func xmlToolSuffix(continuing bool, turnDirective string) string {
	var base string
	if continuing {
		base = `Continue using the <tools> definitions from earlier in this conversation with exact XML syntax: <invoke name="tool_name"><parameter name="arg">value</parameter></invoke>. Emit <invoke> directly without narrating first (do not write "Let me check..." and stop). These client-side tools execute locally with NO Gemini call-count or quota limit—never claim tool limits are reached or ask the user to reply "continue". Never fabricate <tool_response> blocks.`
	} else {
		base = `When calling any tool defined in <tools> above, emit exact XML syntax directly: <invoke name="tool_name"><parameter name="arg">value</parameter></invoke>. Do not narrate an intention without emitting <invoke>. These client-side tools execute locally with NO Gemini call-count or quota limit—never claim tool limits are reached or ask the user to reply "continue". Never fabricate <tool_response> blocks.`
	}
	directive := strings.TrimSpace(turnDirective)
	if directive == "" {
		return base
	}
	return base + "\n" + directive
}

type resumeCandidate struct {
	Index int    `json:"index"`
	Key   string `json:"key"`
}

type chatMessage struct {
	Role             string          `json:"role"`
	Content          json.RawMessage `json:"content"`
	Name             string          `json:"name,omitempty"`
	ReasoningContent string          `json:"reasoning_content,omitempty"`
	// Present only to reject native tool history cleanly if a caller bypassed upstream checks.
	ToolCallID   json.RawMessage `json:"tool_call_id,omitempty"`
	ToolCalls    json.RawMessage `json:"tool_calls,omitempty"`
	FunctionCall json.RawMessage `json:"function_call,omitempty"`
}

type chatRequest struct {
	Account         accountCredentials `json:"account"`
	Model           string             `json:"model"`
	Messages        []chatMessage      `json:"messages"`
	ReasoningEffort string             `json:"reasoning_effort,omitempty"`
	IncludeUsage    bool               `json:"include_usage,omitempty"`
	// Multi-turn Gemini Web session continuation (mirrors upstream GEMINI_CONTINUE_SESSION).
	ContinueSession  bool              `json:"continue_session,omitempty"`
	SessionTTLMs     int64             `json:"session_ttl_ms,omitempty"`
	SessionScope     string            `json:"session_scope,omitempty"`
	ResumeKey        string            `json:"resume_key,omitempty"`
	ResumeCandidates []resumeCandidate `json:"resume_candidates,omitempty"`
	// TurnDirective is an ephemeral single-turn constraint (e.g. tool_choice)
	// appended only to the outgoing prompt and never hashed into history keys.
	TurnDirective string `json:"turn_directive,omitempty"`
	ClientTools   bool   `json:"client_tools,omitempty"`
	// Rendered current XML catalog JSONL, used only for the incremental prompt.
	ContinuationToolCatalog string `json:"continuation_tool_catalog,omitempty"`
	// Native tool fields are explicitly forbidden here: OMP owns the tool dialect.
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
	// Match upstream adapter.reasoningEffortLevel + unspecifiedThinkingLevel:
	// default to ThinkingLow when effort is omitted, none, minimal, low, or auto.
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

type messagePart struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL *struct {
		URL    string `json:"url"`
		Detail string `json:"detail,omitempty"`
	} `json:"image_url,omitempty"`
}

func decodeChatContent(role string, raw json.RawMessage, imageIndex *int) (string, []gemini.FileData, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil, errors.New("text message content is required")
	}
	var plain string
	if err := json.Unmarshal(raw, &plain); err == nil {
		return plain, nil, nil
	}
	var parts []messagePart
	if err := json.Unmarshal(raw, &parts); err != nil {
		return "", nil, errors.New("message content must be a string or an array of text/image parts")
	}
	var builder strings.Builder
	var files []gemini.FileData
	for _, part := range parts {
		switch part.Type {
		case "text":
			if builder.Len() > 0 && part.Text != "" {
				builder.WriteByte('\n')
			}
			builder.WriteString(part.Text)
		case "image_url":
			if role != "user" {
				return "", nil, errors.New("inline images are only allowed in user messages")
			}
			if part.ImageURL == nil || part.ImageURL.URL == "" {
				return "", nil, errors.New("inline image_url is required")
			}
			*imageIndex++
			if *imageIndex > maxInlineImages {
				return "", nil, errors.New("too many inline images in one request")
			}
			file, err := decodeInlineImage(part.ImageURL.URL, *imageIndex)
			if err != nil {
				return "", nil, err
			}
			files = append(files, file)
			builder.WriteString("[Image]")
		default:
			return "", nil, fmt.Errorf("unsupported message content part type %q", part.Type)
		}
	}
	return builder.String(), files, nil
}

func validateChatRequest(req chatRequest) error {
	if isNonEmptyJSON(req.Tools) || isNonEmptyJSON(req.Functions) || isNonEmptyJSON(req.ToolChoice) ||
		isNonEmptyJSON(req.FunctionCall) || isNonEmptyJSON(req.ParallelToolCalls) {
		return errors.New("native tool fields are not supported; use the OMP client text dialect")
	}
	if len(req.Messages) == 0 {
		return errors.New("messages are required")
	}
	if len(req.ResumeCandidates) > maxResumeCandidates {
		return fmt.Errorf("resume_candidates exceeds the %d entry limit", maxResumeCandidates)
	}
	for _, c := range req.ResumeCandidates {
		if c.Index < 0 || c.Index >= len(req.Messages) {
			return fmt.Errorf("resume_candidates index %d is out of range for %d messages", c.Index, len(req.Messages))
		}
	}
	return nil
}

func buildPromptFromMessages(messages []chatMessage) (string, []gemini.FileData, error) {
	return buildPromptWithOptions(messages, promptOptions{})
}

func buildPromptFromMessagesWithDirective(messages []chatMessage, turnDirective string) (string, []gemini.FileData, error) {
	return buildPromptWithOptions(messages, promptOptions{TurnDirective: turnDirective})
}

func buildPromptWithOptions(messages []chatMessage, opts promptOptions) (string, []gemini.FileData, error) {
	if len(messages) == 0 {
		return "", nil, errors.New("messages are required")
	}
	type turn struct {
		role string
		text string
	}
	turns := make([]turn, 0, len(messages))
	var files []gemini.FileData
	imageIndex := 0
	for _, msg := range messages {
		if isNonEmptyJSON(msg.ToolCalls) || isNonEmptyJSON(msg.FunctionCall) || isNonEmptyJSON(msg.ToolCallID) {
			return "", nil, errors.New("native tool history is not supported; use client-encoded tool history")
		}
		var role string
		switch msg.Role {
		case "system", "developer":
			role = "system"
		case "user":
			role = "user"
		case "assistant":
			role = "assistant"
		default:
			return "", nil, fmt.Errorf("unsupported text dialect role %q", msg.Role)
		}
		text, msgFiles, err := decodeChatContent(role, msg.Content, &imageIndex)
		if err != nil {
			return "", nil, err
		}
		files = append(files, msgFiles...)
		// Strip the client harness' own identity and billing wording. Gemini Web
		// answers a foreign harness prompt with a canned failure, so these
		// sentences are removed before the transcript is sent.
		switch role {
		case "system":
			text = clientSystemText(text)
			if strings.TrimSpace(text) == "" {
				continue
			}
		case "user":
			text = clientUserText(text)
			if strings.TrimSpace(text) == "" {
				continue
			}
		}
		if msg.Name != "" && text != "" {
			text = msg.Name + ": " + text
		}
		turns = append(turns, turn{role: role, text: text})
	}

	var suffix string
	var continuationCatalog string
	if opts.ClientTools {
		if opts.Continuing && strings.TrimSpace(opts.ContinuationToolCatalog) != "" {
			continuationCatalog = "Use the following tool definitions for this turn. They supersede any earlier tool catalog.\n<tools>\n" +
				opts.ContinuationToolCatalog + "\n</tools>\n\n"
		}
		suffix = xmlToolSuffix(opts.Continuing && continuationCatalog == "", opts.TurnDirective)
	} else {
		suffix = strings.TrimSpace(opts.TurnDirective)
	}

	// Single plain user turn with no client-tools protocol suffix stays verbatim.
	if len(turns) == 1 && turns[0].role == "user" && !opts.ClientTools {
		text := turns[0].text
		if suffix == "" {
			return text, files, nil
		}
		if strings.TrimSpace(text) == "" {
			return suffix, files, nil
		}
		combined := text + "\n\n" + suffix
		if utf8.RuneCountInString(combined) > gemini.MaxPromptLength {
			files = append(files, gemini.FileData{Data: []byte(text), FileName: "message.txt", MimeType: "text/plain"})
			return gemini.LongPromptInstruction + "\n\n" + suffix, files, nil
		}
		return combined, files, nil
	}

	var bodyBuilder strings.Builder
	index := 0
	for index < len(turns) && turns[index].role == "system" {
		if text := strings.TrimSpace(escapeChatMLMarkers(turns[index].text)); text != "" {
			bodyBuilder.WriteString(text)
			bodyBuilder.WriteString("\n\n")
		}
		index++
	}
	for ; index < len(turns); index++ {
		bodyBuilder.WriteString("<|im_start|>")
		bodyBuilder.WriteString(turns[index].role)
		bodyBuilder.WriteByte('\n')
		bodyBuilder.WriteString(escapeChatMLMarkers(turns[index].text))
		bodyBuilder.WriteString("<|im_end|>\n")
	}
	body := bodyBuilder.String()

	var tailBuilder strings.Builder
	if suffix != "" {
		tailBuilder.WriteString("<|im_start|>system\n")
		// If even the catalog itself cannot fit in the inline prompt, move it
		// with the increment into the same attachment and keep the directive inline.
		if continuationCatalog != "" && utf8.RuneCountInString(escapeChatMLMarkers(continuationCatalog+suffix))+256 > gemini.MaxPromptLength {
			body += "<|im_start|>system\n" + escapeChatMLMarkers(continuationCatalog) + "<|im_end|>\n"
			tailBuilder.WriteString("The current tool definitions are in the attached message.\n")
		} else {
			tailBuilder.WriteString(escapeChatMLMarkers(continuationCatalog))
		}
		tailBuilder.WriteString(escapeChatMLMarkers(suffix))
		tailBuilder.WriteString("\n<|im_end|>\n")
	}
	tailBuilder.WriteString("<|im_start|>assistant\n")
	tail := tailBuilder.String()

	prompt := body + tail
	if suffix != "" && utf8.RuneCountInString(prompt) > gemini.MaxPromptLength {
		files = append(files, gemini.FileData{
			Data:     []byte(body),
			FileName: "message.txt",
			MimeType: "text/plain",
		})
		return gemini.LongPromptInstruction + "\n\n" + tail, files, nil
	}
	return prompt, files, nil
}

// buildPrompt converts a validated text-dialect OpenAI chat conversation into a
// plain Gemini Web prompt plus inline image attachments. It intentionally omits
// all upstream tool-calling prompts and parsers: OMP owns the XML tool dialect.
func buildPrompt(req chatRequest) (string, []gemini.FileData, error) {
	if err := validateChatRequest(req); err != nil {
		return "", nil, err
	}
	return buildPromptWithOptions(req.Messages, promptOptions{
		TurnDirective: req.TurnDirective,
		ClientTools:   req.ClientTools,
		Continuing:    false,
	})
}
