package main

import (
	"errors"
	"regexp"
	"strings"
)

const (
	openingHoldBytes               = 600
	maxToolClaimHoldBytes          = 4096
	maxLeadingWhitespaceBytes      = 256
	maxConsecutiveBlankDeltaBytes  = 512
	maxVisibleTrailingNewlines     = 2
	maxPendingIndentBytes          = 64
	maxInvokeSignatureBytes        = 64 << 10
	maxConsecutiveDuplicateInvokes = 5
)

var errStreamWhitespaceRunaway = errors.New("upstream entered a runaway whitespace degeneration loop")

var (
	clientPromptBillingLinePattern = regexp.MustCompile(`(?im)^[ \t]*x-anthropic-billing-header:[^\n]*\n?`)
	clientPromptSystemConvBlock    = regexp.MustCompile(`(?is)<system-conventions>\s*.*?</system-conventions>\s*`)
	clientPromptAgentIdentityRe    = regexp.MustCompile(`(?i)\bYou are (?:Claude Code|Anthropic's official CLI|OpenAI Codex|Cursor|Windsurf)[^.\n]*\.?`)
	clientPromptExcessBlankLines   = regexp.MustCompile(`\n{3,}`)

	quotaClaimRe  = regexp.MustCompile(`(?i)\b(?:quota|usage\s+limit|rate\s+limit|tool\s+limit|call\s+limit)\b.*\b(?:exhausted|exceeded|reached|hit|remaining)\b`)
	toolRefusalRe = regexp.MustCompile(`(?i)\b(?:i\s+(?:cannot|can't|do\s+not\s+have\s+access\s+to|don't\s+have\s+access\s+to|am\s+unable\s+to)\s+(?:run|execute|use|invoke|call|access)\s+(?:local\s+)?(?:tools?|commands?|files?|shell|bash|the\s+filesystem)|no\s+tools?\s+(?:are\s+)?available)\b`)
	barePromiseRe = regexp.MustCompile(`(?i)^\s*(?:i(?:'ll|\s+will)\s+(?:now\s+)?(?:check|inspect|read|run|search|look\s+at|open|execute)\b|let\s+me\s+(?:check|inspect|read|run|search|look\s+at|open|execute)\b)[^<\n]{0,160}[.:]?\s*$`)
)

func sanitizeClientPromptText(text string) string {
	if text == "" {
		return ""
	}
	cleaned := strings.ReplaceAll(text, "\r\n", "\n")
	cleaned = clientPromptBillingLinePattern.ReplaceAllString(cleaned, "")
	cleaned = clientPromptSystemConvBlock.ReplaceAllString(cleaned, "")
	cleaned = clientPromptAgentIdentityRe.ReplaceAllString(cleaned, "")
	cleaned = clientPromptExcessBlankLines.ReplaceAllString(cleaned, "\n\n")
	return strings.TrimSpace(cleaned)
}

// Card handles are internal to Gemini's UI, not links the caller can open.
var actionCardPattern = regexp.MustCompile(`(?i)^https?://googleusercontent\.com/action_card_content/[a-z0-9-]+`)
var errorCardPattern = regexp.MustCompile(`(?i)^https?://googleusercontent\.com/card_content/[a-z0-9-]+`)

func isActionCard(text string) bool {
	return actionCardPattern.MatchString(strings.TrimSpace(text))
}

// isPermissionActionCard reports whether text is a Robin-generated confirmation
// card whose prose is solely a system permission notice followed by a trailing
// action_card_content URL (e.g. network-access permission confirmation for
// client:run_command). Unlike model-authored prose followed by a trailing card,
// this notice must be suppressed completely rather than leaked to the user
// before the session driver auto-confirms the card.
func isPermissionActionCard(text string) bool {
	trimmed := strings.TrimSpace(text)
	start := trailingActionCardStart(trimmed)
	if start < 0 {
		return false
	}
	prefix := strings.TrimSpace(trimmed[:start])
	if prefix == "" || len(prefix) > openingHoldBytes {
		return false
	}
	low := strings.ToLower(prefix)
	markers := []string{
		"support.google.com/gemini",
		"requires network access",
		"需要网络访问权限",
		"gemini may make mistakes or share personal data",
		"gemini 可能会犯错或共享个人数据",
	}
	for _, marker := range markers {
		if strings.Contains(low, marker) {
			return true
		}
	}
	return false
}

// isSuppressedActionCard reports whether an entire un-flushed turn should be
// withheld as an internal Gemini action card (no visible delta.content emitted,
// only the action_card SSE signal for automatic confirmation).
func isSuppressedActionCard(text string) bool {
	return isActionCard(text) || isPermissionActionCard(text)
}

func isSybillRefusalText(text string) bool {
	return strings.Contains(text, "POLICY_DECISION_DENY") || strings.Contains(text, "3p_tool_sybill_policy")
}

const cancelledCard = "[Action card cancelled]"

func looksLikeFailureReply(text string) bool {
	trimmed := strings.TrimSpace(text)
	if errorCardPattern.MatchString(trimmed) {
		return true
	}
	if isActionCard(trimmed) || trailingActionCardStart(trimmed) >= 0 {
		return false
	}
	if trimmed == "" || len(trimmed) > 600 {
		return false
	}
	low := strings.ToLower(trimmed)
	canned := []string{
		"something went wrong",
		"i'm unable to help with that",
		"i cannot help with that right now",
		"there was an error generating a response",
		"couldn't generate a response",
		"this request couldn't be completed",
		"support.google.com/gemini",
	}
	for _, marker := range canned {
		if strings.Contains(low, marker) {
			return true
		}
	}
	return false
}

func hasXMLInvokeTag(text string) bool {
	return strings.Contains(text, "<invoke") || strings.Contains(text, "<tool_call")
}

// detectToolClaimIssue inspects buffered opening text when client_tools=true.
// Returns (reason, shouldWait) where reason!="" signals a retryable hallucinated
// tool refusal/quota claim or bare promise without an XML tool invocation.
func detectToolClaimIssue(text string, final bool) (string, bool) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return "", !final
	}
	if hasXMLInvokeTag(trimmed) {
		return "", false
	}
	if quotaClaimRe.MatchString(trimmed) {
		return "model falsely claimed tool quota exhaustion", false
	}
	if toolRefusalRe.MatchString(trimmed) {
		return "model falsely claimed local tools are unavailable", false
	}
	if barePromiseRe.MatchString(trimmed) {
		if !final && len(trimmed) < maxToolClaimHoldBytes {
			return "", true
		}
		return "model promised a tool action without emitting an invocation", false
	}
	if !final && len(trimmed) < openingHoldBytes {
		return "", true
	}
	return "", false
}

func xmlToolCorrectionDirective(issue string) string {
	return toolCorrectionDirective(issue, false)
}

func toolCorrectionDirective(issue string, hermes bool) string {
	call := `<invoke name="..."><parameter name="...">...</parameter></invoke>`
	block := "<invoke>"
	kind := "XML "
	if hermes {
		call = `<tool_call>
{"name":"...","arguments":{...}}
</tool_call>`
		block = "<tool_call>"
		kind = ""
	}
	low := strings.ToLower(issue)
	switch {
	case strings.Contains(low, "promised a tool action"):
		return `Your previous draft announced an action without emitting any ` + kind + `tool call. Immediately emit the required tool call(s) using ` + call + ` now—do not narrate without invoking.`
	case strings.Contains(low, "quota") || strings.Contains(low, "unavailable"):
		return `Your previous draft mistakenly claimed tool call limits/quotas were reached or that local tools are unavailable. All tools declared in <tools> execute on the user's client with NO built-in quota or call-count limit. Immediately emit valid ` + kind + `tool call(s) using ` + call + ` to continue.`
	case strings.Contains(low, "whitespace") || strings.Contains(low, "empty"):
		return `Respond directly with visible content or valid ` + kind + call + ` tool call(s) without leading blank lines.`
	case strings.Contains(low, "duplicate") || strings.Contains(low, "repetition"):
		return `Emit each distinct tool call at most once for this step and then stop; never repeat identical ` + block + ` blocks.`
	default:
		return ""
	}
}

// blankRunFilter strips leading blank lines, suppresses excess consecutive
// newline-only SSE frames (preventing "receiving 1.3K events" blank-frame floods),
// and trips errStreamWhitespaceRunaway when the model degenerates into an
// unbounded whitespace loop.
type blankRunFilter struct {
	atStart               bool
	emittedNewlines       int
	consecutiveBlankBytes int
	pendingIndent         strings.Builder
}

func newBlankRunFilter() blankRunFilter {
	return blankRunFilter{
		atStart:         true,
		emittedNewlines: maxVisibleTrailingNewlines,
	}
}

func (f *blankRunFilter) filter(delta string) (string, error) {
	if delta == "" {
		return "", nil
	}
	var out strings.Builder
	for i := range len(delta) {
		ch := delta[i]
		switch ch {
		case '\r':
			f.consecutiveBlankBytes++
			if f.consecutiveBlankBytes >= maxConsecutiveBlankDeltaBytes {
				return "", errStreamWhitespaceRunaway
			}
		case '\n':
			f.consecutiveBlankBytes++
			if f.consecutiveBlankBytes >= maxConsecutiveBlankDeltaBytes {
				return "", errStreamWhitespaceRunaway
			}
			f.pendingIndent.Reset()
			if !f.atStart && f.emittedNewlines < maxVisibleTrailingNewlines {
				out.WriteByte('\n')
				f.emittedNewlines++
			}
		case ' ', '\t':
			f.consecutiveBlankBytes++
			if f.consecutiveBlankBytes >= maxConsecutiveBlankDeltaBytes {
				return "", errStreamWhitespaceRunaway
			}
			if f.atStart || f.emittedNewlines >= maxVisibleTrailingNewlines {
				if f.pendingIndent.Len() < maxPendingIndentBytes {
					f.pendingIndent.WriteByte(ch)
				}
			} else {
				out.WriteByte(ch)
			}
		default:
			f.atStart = false
			f.consecutiveBlankBytes = 0
			f.emittedNewlines = 0
			if f.pendingIndent.Len() > 0 {
				out.WriteString(f.pendingIndent.String())
				f.pendingIndent.Reset()
			}
			out.WriteByte(ch)
		}
	}
	return out.String(), nil
}

// invokeLoopGuard detects runaway consecutive identical <invoke>...</invoke>
// tool-call repetition loops in O(1) bounded memory.
type invokeLoopGuard struct {
	buf         string
	inInvoke    bool
	open        string
	close       string
	oversized   bool
	lastSig     string
	repeatCount int
}

func newInvokeLoopGuard(dialect string) invokeLoopGuard {
	if dialect == "hermes" {
		return invokeLoopGuard{open: "<tool_call>", close: "</tool_call>"}
	}
	return invokeLoopGuard{open: "<invoke", close: "</invoke>"}
}

func (g *invokeLoopGuard) openTag() string {
	if g.open == "" {
		return "<invoke"
	}
	return g.open
}

func (g *invokeLoopGuard) closeTag() string {
	if g.close == "" {
		return "</invoke>"
	}
	return g.close
}

func (g *invokeLoopGuard) feed(delta string) bool {
	if delta == "" {
		return false
	}
	g.buf += delta
	for {
		if !g.inInvoke {
			idx := strings.Index(g.buf, g.openTag())
			if idx < 0 {
				// Keep at most the tail that could prefix the opening tag. A partial
				// opening tag split across deltas is not intervening content, so it
				// must not reset the duplicate run.
				keep := 0
				for n := min(len(g.buf), len(g.openTag())-1); n > 0; n-- {
					if strings.HasPrefix(g.openTag(), g.buf[len(g.buf)-n:]) {
						keep = n
						break
					}
				}
				if strings.TrimSpace(g.buf[:len(g.buf)-keep]) != "" {
					g.lastSig = ""
					g.repeatCount = 0
				}
				g.buf = g.buf[len(g.buf)-keep:]
				return false
			}
			if strings.TrimSpace(g.buf[:idx]) != "" {
				g.lastSig = ""
				g.repeatCount = 0
			}
			g.buf = g.buf[idx:]
			g.inInvoke = true
			g.oversized = false
		}

		closeIdx := strings.Index(g.buf, g.closeTag())
		if closeIdx < 0 {
			if len(g.buf) > maxInvokeSignatureBytes {
				g.oversized = true
				// Retain only the last 16 bytes to match a split "</invoke>".
				g.buf = g.buf[len(g.buf)-16:]
			}
			return false
		}

		end := closeIdx + len(g.closeTag())
		block := g.buf[:end]
		g.buf = g.buf[end:]
		g.inInvoke = false

		if g.oversized {
			g.oversized = false
			g.lastSig = ""
			g.repeatCount = 0
			continue
		}
		sig := strings.Join(strings.Fields(block), " ")
		if sig != "" && sig == g.lastSig {
			g.repeatCount++
			if g.repeatCount >= maxConsecutiveDuplicateInvokes {
				return true
			}
		} else {
			g.lastSig = sig
			g.repeatCount = 1
		}
	}
}

// Action cards may also arrive after visible prose, e.g.
//
//	<prose>\n\nhttp://googleusercontent.com/action_card_content/<id>
//
// and the URL can be split across streamed deltas. Trailing detection treats a
// card as a standalone token that starts the text or follows whitespace and
// runs to the end of the text, so a URL quoted inside a sentence is left alone.
var trailingActionCardPattern = regexp.MustCompile(`(?i)(?:^|\s)((?:https?://)?googleusercontent\.com/action_card_content/[a-z0-9-]+)\s*$`)

var actionCardURLPrefixes = []string{
	"http://googleusercontent.com/action_card_content/",
	"https://googleusercontent.com/action_card_content/",
	"googleusercontent.com/action_card_content/",
}

func isActionCardIDByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '-'
}

func isASCIISpaceByte(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r'
}

// trailingActionCardStart returns the byte offset where the trailing action card
// token (including the whitespace that separates it from preceding prose)
// begins, or -1 when text does not end with a standalone action card.
func trailingActionCardStart(text string) int {
	loc := trailingActionCardPattern.FindStringSubmatchIndex(text)
	if loc == nil {
		return -1
	}
	start := loc[2]
	for start > 0 && isASCIISpaceByte(text[start-1]) {
		start--
	}
	return start
}

// couldBecomeTrailingActionCard reports whether suffix, which begins at the
// start of text or right after whitespace, may still grow into a trailing
// standalone action card.
func couldBecomeTrailingActionCard(suffix string) bool {
	i := 0
	for i < len(suffix) && isASCIISpaceByte(suffix[i]) {
		i++
	}
	rest := strings.ToLower(suffix[i:])
	if rest == "" {
		return true
	}
	for _, p := range actionCardURLPrefixes {
		if len(rest) < len(p) {
			if strings.HasPrefix(p, rest) {
				return true
			}
			continue
		}
		if !strings.HasPrefix(rest, p) {
			continue
		}
		j := len(p)
		for j < len(rest) && isActionCardIDByte(rest[j]) {
			j++
		}
		for j < len(rest) && isASCIISpaceByte(rest[j]) {
			j++
		}
		if j == len(rest) {
			return true
		}
	}
	return false
}

// actionCardTailFilter withholds the shortest suffix of streamed content that
// could still become a trailing action card, so a card URL is never forwarded
// to the caller before the turn ends. finish releases the held tail, dropping
// it when it is a trailing action card.
type actionCardTailFilter struct {
	pending  strings.Builder
	detected bool
}

func (f *actionCardTailFilter) push(delta string) string {
	if delta == "" {
		return ""
	}
	f.pending.WriteString(delta)
	s := f.pending.String()
	hold := 0
	for i := 0; i < len(s); i++ {
		if i > 0 && !isASCIISpaceByte(s[i-1]) {
			continue
		}
		if couldBecomeTrailingActionCard(s[i:]) {
			hold = len(s) - i
			break
		}
	}
	out := s[:len(s)-hold]
	tail := s[len(s)-hold:]
	f.pending.Reset()
	f.pending.WriteString(tail)
	return out
}

// finish returns the held tail that is safe to emit and whether a trailing
// action card was withheld. Leading-card responses (handled by isActionCard)
// are reported as card only when prose precedes the card as well.
func (f *actionCardTailFilter) finish() (string, bool) {
	s := f.pending.String()
	f.pending.Reset()
	if start := trailingActionCardStart(s); start >= 0 {
		f.detected = true
		return s[:start], true
	}
	return s, false
}
