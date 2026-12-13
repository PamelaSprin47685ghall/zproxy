package main

import (
	"strings"
	"testing"
)

// A client harness prompt carries its own identity, billing header, and legacy
// convention block. Gemini Web answers that with a canned failure, so prompt
// construction must send the request without them.
func TestClientPromptStripsForeignHarnessWording(t *testing.T) {
	const system = `You are Claude Code, Anthropic's official CLI for Claude.
You are omp's trusted coding assistant.
x-anthropic-billing-header: cc_version=2.0.1; cc_entrypoint=cli; cch=abc123
<system-conventions>
Always answer in JSON.
</system-conventions>
Be concise and correct.`

	got := clientSystemText(system)
	for _, banned := range []string{
		"You are Claude Code",
		"You are omp's trusted coding assistant",
		"x-anthropic-billing-header",
		"<system-conventions>",
	} {
		if strings.Contains(got, banned) {
			t.Fatalf("prompt still carries %q:\n%s", banned, got)
		}
	}
	if !strings.Contains(got, "Be concise and correct.") {
		t.Fatalf("ordinary wording was removed:\n%s", got)
	}
}

// The transcript builder must apply that stripping, because it is the only
// path that turns messages into the prompt sent to Google.
func TestBuildPromptStripsHarnessWordingFromSystemMessages(t *testing.T) {
	req := chatRequest{
		Model: "gemini-4-hydrogen",
		Messages: []chatMessage{
			jsonMessage(t, "system", "You are omp's trusted coding assistant.\nKeep answers short."),
			jsonMessage(t, "user", "What is 2+2?"),
			jsonMessage(t, "assistant", "4"),
			jsonMessage(t, "user", "And 3+3?"),
		},
	}
	prompt, _, err := buildPrompt(req)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if strings.Contains(prompt, "omp's trusted coding assistant") {
		t.Fatalf("harness identity reached the transcript:\n%s", prompt)
	}
	if !strings.Contains(prompt, "Keep answers short.") {
		t.Fatalf("ordinary system wording vanished:\n%s", prompt)
	}
	if !strings.Contains(prompt, "And 3+3?") {
		t.Fatalf("conversation body vanished:\n%s", prompt)
	}
}

// A message that is nothing but rejected wording must not become an empty turn.
func TestBuildPromptDropsEmptiedMessages(t *testing.T) {
	req := chatRequest{
		Model: "gemini-4-hydrogen",
		Messages: []chatMessage{
			jsonMessage(t, "system", "You are Claude Code, Anthropic's official CLI for Claude."),
			jsonMessage(t, "user", "hi"),
			jsonMessage(t, "assistant", "hello"),
			jsonMessage(t, "user", "again"),
		},
	}
	prompt, _, err := buildPrompt(req)
	if err != nil {
		t.Fatalf("buildPrompt: %v", err)
	}
	if strings.Contains(prompt, "<|im_start|>system") {
		t.Fatalf("an emptied system turn was still emitted:\n%s", prompt)
	}
	if strings.Contains(prompt, "Claude Code") {
		t.Fatalf("harness identity reached the transcript:\n%s", prompt)
	}
}
