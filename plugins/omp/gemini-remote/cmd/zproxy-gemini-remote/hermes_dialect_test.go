package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestHermesToolDialectFieldAccepted(t *testing.T) {
	var req chatRequest
	body := `{"account":{"handle":"h","accessToken":"tok"},"model":"gemini-4-neon","prompt":"hi","client_tools":true,"tool_dialect":"hermes"}`
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if req.ToolDialect != "hermes" || !req.ClientTools {
		t.Fatalf("unexpected request: %+v", req)
	}
}

func TestHermesCorrectionDirectivesUseToolCallSyntax(t *testing.T) {
	for _, issue := range []string{
		"model promised a tool action without emitting an invocation",
		"model falsely claimed tool quota exhaustion",
		"model falsely claimed local tools are unavailable",
		"whitespace degeneration",
		"duplicate invoke repetition",
	} {
		xml := toolCorrectionDirective(issue, false)
		hermes := toolCorrectionDirective(issue, true)
		if xml == "" || hermes == "" {
			t.Fatalf("missing directive for %q: xml=%q hermes=%q", issue, xml, hermes)
		}
		if xml != xmlToolCorrectionDirective(issue) {
			t.Fatalf("xml directive changed for %q", issue)
		}
		if !strings.Contains(hermes, "<tool_call>") || strings.Contains(hermes, "<invoke") || strings.Contains(hermes, "XML") {
			t.Fatalf("hermes directive for %q not hermes-specific: %q", issue, hermes)
		}
	}
}

func TestHermesLoopGuardDetectsRepeatedToolCalls(t *testing.T) {
	block := `<tool_call>
{"name":"read","arguments":{"path":"a"}}
</tool_call>
`
	g := newInvokeLoopGuard("hermes")
	tripped := false
	for i := 0; i < maxConsecutiveDuplicateInvokes+1; i++ {
		// Feed in small fragments to exercise split tags.
		for j := 0; j < len(block); j += 3 {
			end := j + 3
			if end > len(block) {
				end = len(block)
			}
			if g.feed(block[j:end]) {
				tripped = true
			}
		}
	}
	if !tripped {
		t.Fatal("hermes loop guard did not trip on repeated identical <tool_call> blocks")
	}

	xml := newInvokeLoopGuard("")
	if xml.openTag() != "<invoke" || xml.closeTag() != "</invoke>" {
		t.Fatalf("default loop guard tags changed: %q %q", xml.openTag(), xml.closeTag())
	}
}

func TestHermesModelPrefixNormalized(t *testing.T) {
	if got := normalizeRequestedModelID("mac-hermes/gemini-4-neon"); got != "gemini-4-neon" {
		t.Fatalf("normalizeRequestedModelID = %q", got)
	}
}

func TestMacHermesSharesGatewayConcurrencyGate(t *testing.T) {
	w := newWorker(nil)
	defer w.closeAll()
	w.gateway.configure(0)
	if _, _, limit := w.gateway.snapshot(); limit != 15 {
		t.Fatalf("limit=%d", limit)
	}
	// Every Gemini Mac dialect enters handleChat, which acquires from w.gateway;
	// fill the gate and confirm a mac-hermes style request would have to queue.
	holds := make([]*slotHold, 0, 15)
	for i := 0; i < 15; i++ {
		h, err := w.gateway.acquire(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		holds = append(holds, h)
	}
	if a, _, _ := w.gateway.snapshot(); a != 15 {
		t.Fatalf("active=%d", a)
	}
	for _, h := range holds {
		h.release()
	}
}
