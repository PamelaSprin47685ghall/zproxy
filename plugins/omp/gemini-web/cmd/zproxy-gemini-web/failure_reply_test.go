package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

const echoedRefusal = "I'm having a hard time fulfilling your request. Can I help you with something else instead?" +
	`<invoke name="read"><parameter name="path">features/secret/src/kernel.hip:630-740:raw</parameter></invoke>`

func TestLeadingCannedFailureMatchesWithEcho(t *testing.T) {
	matched, ok := leadingCannedFailure(echoedRefusal)
	if !ok {
		t.Fatal("a refusal followed by Google's echo must be recognized")
	}
	if !strings.HasPrefix(echoedRefusal, matched) {
		t.Fatalf("matched wording %q must be the prefix Google sent", matched)
	}
	if _, ok := leadingCannedFailure("Here is the answer you asked for."); ok {
		t.Fatal("an ordinary answer must not be treated as a refusal")
	}
}

func TestCannedFailureErrorNamesWordingWithoutEcho(t *testing.T) {
	err := cannedFailureError(echoedRefusal)
	var protocolErr *gemini.ProtocolError
	if !errors.As(err, &protocolErr) || protocolErr.HTTPStatus != http.StatusBadGateway {
		t.Fatalf("refusal must be a 502 protocol error, got %v", err)
	}
	if strings.Contains(err.Error(), "secret/src/kernel.hip") || strings.Contains(err.Error(), "<invoke") {
		t.Fatalf("error text leaked Google's echo: %s", err.Error())
	}
	if !strings.Contains(err.Error(), "I'm having a hard time") {
		t.Fatalf("error text must name the refusal wording: %s", err.Error())
	}
}

// The body is forwarded unchanged, and the turn is reported as a failure rather
// than a successful empty answer.
func TestChatReportsCannedRefusalAsFailureAndStillForwardsBody(t *testing.T) {
	fake := &fakeWebClient{
		email: "alice@example.test",
		streamFn: func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
			if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: echoedRefusal}); err != nil {
				return err
			}
			return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	rec := postJSON(t, w, "/chat", map[string]any{
		"account":  fixtureAccount(),
		"model":    "gemini-4-hydrogen",
		"messages": []map[string]any{{"role": "user", "content": "answer me"}},
	})
	body := rec.Body.String()
	// The refusal body is still delivered on the stream.
	if !strings.Contains(body, "having a hard time") {
		t.Fatalf("the refusal body must still be forwarded, got %q", body)
	}
	// But no successful termination is fabricated after it.
	if strings.Contains(body, `"finish_reason":"stop"`) || strings.Contains(body, "data: [DONE]") {
		t.Fatalf("a canned refusal must not end as a successful answer: %q", body)
	}
}

func TestActionCardAfterThoughtSignalsCancellation(t *testing.T) {
	fake := newRootfixClient()
	fake.streamFn = func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
		if err := emit(gemini.Event{Kind: gemini.EventThought, Delta: "progress"}); err != nil {
			return err
		}
		for _, part := range []string{" \nhttps://googleusercontent.com/act", "ion_card_content/82ce50aa-58b4-4227-8570-3740a5e5f310"} {
			if err := emit(gemini.Event{Kind: gemini.EventText, Delta: part}); err != nil {
				return err
			}
		}
		return emit(gemini.Event{Kind: gemini.EventDone})
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()
	rec := postJSON(t, w, "/chat", map[string]any{"account": fixtureAccount(), "model": "gemini-4-neon", "messages": []map[string]any{{"role": "user", "content": "inspect"}}})
	body := rec.Body.String()
	if len(fake.requests) != 1 || !strings.Contains(body, `"action_card":"cancel"`) || !strings.Contains(body, "progress") || strings.Contains(body, "googleusercontent") || !strings.Contains(body, "[DONE]") {
		t.Fatalf("attempts=%d, body=%s", len(fake.requests), body)
	}
}

func TestChatLeavesOrdinaryAnswerAsSuccess(t *testing.T) {
	fake := &fakeWebClient{
		email: "alice@example.test",
		streamFn: func(_ context.Context, _ gemini.GenerateRequest, emit func(gemini.Event) error) error {
			if err := emit(gemini.Event{Kind: gemini.EventText, Operation: gemini.SnapshotAppend, Delta: "The answer is 4."}); err != nil {
				return err
			}
			return emit(gemini.Event{Kind: gemini.EventDone, FinishReason: gemini.FinishStop})
		},
	}
	w := newWorker(func(gemini.AccountSource, string, bool) (webClient, error) { return fake, nil })
	defer w.closeAll()

	rec := postJSON(t, w, "/chat", map[string]any{
		"account":  fixtureAccount(),
		"model":    "gemini-4-hydrogen",
		"messages": []map[string]any{{"role": "user", "content": "2+2?"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("ordinary answer: %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"finish_reason":"stop"`) {
		t.Fatalf("ordinary answer must terminate normally: %q", rec.Body.String())
	}
}
