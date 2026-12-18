package main

import (
	"errors"
	"regexp"
	"strings"

	"github.com/Mag1cFall/Gemini-Web2API/internal/gemini"
)

// errCannedFailure is the worker's own verdict for a canned refusal.
var errCannedFailure = errors.New("Gemini Web returned a canned failure reply")

var actionCardPattern = regexp.MustCompile(`(?i)^https?://googleusercontent\.com/action_card_content/[a-z0-9-]+`)

// A plain error card, unlike an interactive action, is a failed generation.
var errorCardPattern = regexp.MustCompile(`(?i)https?://googleusercontent\.com/card_content/[a-z0-9-]+`)

var errorCardPrefixes = []string{
	"http://googleusercontent.com/card_content/",
	"https://googleusercontent.com/card_content/",
	"http://googleusercontent.com/action_card_content/",
	"https://googleusercontent.com/action_card_content/",
}

// cannedFailures are the refusal wordings Google substitutes for an answer.
// They mirror the upstream library's list; the upstream file stays untouched.
var cannedFailures = []string{
	"Sorry, something went wrong. Please try your request again.",
	"Something went wrong. Please try again.",
	"Something went wrong. Please try again later.",
	"I encountered an error doing what you asked. Could you try again?",
	"I seem to be encountering an error. Can I try something else for you?",
	"I'm having a hard time fulfilling your request. Can I help you with something else instead?",
	"Normally I can help with things like this, but I don't seem to have access to that content. You can try again or ask me for something else.",
	"Our servers are at capacity. Please try again later.",
	"Our servers are currently overloaded. Please try again later.",
	"我们的服务器已达负载上限。请稍后再试。",
	"我們的伺服器已達負載上限。請稍後再試。",
	"请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。",
	"身为一个语言模型，我没办法提供这方面的帮助。",
	"我只会生成文本，你提出的问题超出了我的程序逻辑范畴。",
	"我只是一个语言模型，理解不了这个问题，因此没法帮上忙。",
	"我是一个语言模型，这超出了我的设计用途。",
	"我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。",
	"我是一个文本 AI，这超出了我的能力范围。",
	"我无法提供这方面的帮助，因为我只是一个语言模型。",
	"我只是一个文本 AI，在这方面没法帮到你。",
	"由于程序代码的局限，我没法办到。",
	"我只是一个语言模型，无法提供这方面的帮助。",
	"我是語言模型，這件事恐怕幫不上忙。",
	"我是語言模型，沒有能力幫這個忙。",
	"我只是個語言模型，這件事幫不上忙。",
	"這件事我幫不了忙，我只是個語言模型。",
	"我只是個語言模型，無法理解或回覆這個問題。",
	"我只是個語言模型，沒辦法幫你處理這件事。",
	"我沒辦法提供這方面的協助，因為我只是個語言模型。",
}

func normalizeFailureText(text string) string {
	replacer := strings.NewReplacer("\u2019", "'", "\u2018", "'")
	return strings.Join(strings.Fields(replacer.Replace(text)), " ")
}

// leadingCannedFailure reports the refusal wording or error card that begins text.
//
// Google appends its own echo after the wording (tool calls, file paths). A
// whole-body comparison misses that shape, so the failure would be delivered as
// a normal answer and the echo would ride along in the error text.
func leadingCannedFailure(text string) (string, bool) {
	normalized := normalizeFailureText(text)
	if normalized == "" {
		return "", false
	}
	for _, failure := range cannedFailures {
		if normalized == failure || strings.HasPrefix(normalized, failure) {
			return failure, true
		}
	}
	if loc := errorCardPattern.FindStringIndex(normalized); loc != nil && loc[0] == 0 {
		return normalized[loc[0]:loc[1]], true
	}
	return "", false
}

// isCannedFailurePrefix reports whether text could still grow into a refusal
// or error card URL, so a stream stays held until the wording is decided.
func isCannedFailurePrefix(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return true
	}
	normalized := strings.ToLower(normalizeFailureText(trimmed))
	for _, failure := range cannedFailures {
		lowered := strings.ToLower(normalizeFailureText(failure))
		if strings.HasPrefix(lowered, normalized) || strings.HasPrefix(normalized, lowered) {
			return true
		}
	}
	for _, prefix := range errorCardPrefixes {
		if strings.HasPrefix(prefix, normalized) || strings.HasPrefix(normalized, prefix) {
			return true
		}
	}
	return false
}

// cannedFailureError builds the caller-facing failure for a canned refusal.
//
// The body stays whatever Google sent: a caller may want to see the refusal.
// Only the status is corrected, so a refusal is never reported as a success.
func cannedFailureError(text string) error {
	message := "官网返回了固定的失败回复"
	if matched, ok := leadingCannedFailure(text); ok {
		if !errorCardPattern.MatchString(matched) {
			message += "：" + matched
		}
	}
	return &gemini.ProtocolError{
		HTTPStatus: 502,
		Code:       502,
		Message:    message,
		Retryable:  true,
		Cause:      errCannedFailure,
	}
}
