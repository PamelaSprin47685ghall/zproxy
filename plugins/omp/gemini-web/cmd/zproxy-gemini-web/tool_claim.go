package main

import (
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	openingHoldBytes      = 600
	maxToolClaimHoldBytes = 4096
)

var errToolMisreport = errors.New("Gemini Web misreported client tool availability or skipped an announced XML tool call")

// xmlInvokeOpenPattern matches an OMP XML tool invocation opening tag.
var xmlInvokeOpenPattern = regexp.MustCompile(`(?i)<\s*(?:[a-z_][\w.-]*:)?invoke\b`)

// toolQuotaPattern matches hallucinated Gemini built-in tool call count/quota limits.
var toolQuotaPattern = regexp.MustCompile(`(?i)(?:` +
	`工具调用(?:次数|额度|配额)(?:已|已经)?(?:达(?:到)?上限|用尽|用完|耗尽|满)|` +
	`(?:本轮|单轮|当前|本次)(?:的)?工具调用(?:次数|额度|配额)(?:已|已经)?(?:达(?:到)?上限|用尽|用完|耗尽|受限|上限)?|` +
	`调用(?:工具)?(?:的)?次数(?:已|已经)?(?:达(?:到)?上限|用尽|用完|耗尽)|` +
	`工具(?:次数|额度|配额)(?:已|已经)?(?:用完|用尽|耗尽|达(?:到)?上限)|` +
	`tool[- ]?(?:call|invocation|use)s?\s+(?:limit|quota|cap)\s+(?:has\s+been\s+)?(?:reached|exceeded|exhausted|hit|used\s+up)|` +
	`reached\s+(?:the\s+)?(?:maximum|max)\s+(?:number\s+of\s+)?tool[- ]?(?:call|invocation)s?|` +
	`(?:out\s+of|exhausted(?:\s+my|\s+the|\s+all)?)\s+tool[- ]?(?:call|invocation|quota)s?|` +
	`tool\s+(?:call\s+)?quota\s+(?:is\s+)?(?:exhausted|reached|depleted|empty|exceeded)` +
	`)`)

var continuePromptPattern = regexp.MustCompile(`(?i)(?:(?:回复|输入|发送|发个|发一条)\s*[“"'「【]?\s*继续\s*[”"'」】]?|(?:reply|respond|type|send|say)\s+[“"']?continue[”"']?)`)
var toolLimitContextPattern = regexp.MustCompile(`(?i)(?:工具|上限|配额|额度|次数|tool|limit|quota|cap)`)

var toolRefusalPredicatePattern = regexp.MustCompile(`(?i)(?:无法|不能|没办法|沒辦法|无权|無權|没有权限|沒有權限|不支持|不具备|做不到|作为(?:一个)?(?:文本|语言|ai)?模型|cannot|can't|unable\s+to|do\s+not\s+have\s+access|don't\s+have\s+access|no\s+access\s+to|not\s+able\s+to|as\s+an?\s+(?:ai|language\s+model))`)
var toolRefusalTargetPattern = regexp.MustCompile(`(?i)(?:本地文件|文件系统|本地环境|终端|命令行|执行(?:外部|本地|shell)?命令|运行(?:外部|本地|shell)?命令|调用(?:外部|本地)?工具|访问(?:你的|本地)?(?:文件|目录|代码|磁盘|系统)|local\s+file|file\s*system|local\s+environment|terminal|shell\s+command|run\s+(?:shell\s+)?commands?|execute\s+(?:shell\s+)?commands?|call\s+(?:external\s+)?tools?|invoke\s+tools?|access\s+(?:your\s+|the\s+)?local)`)

var barePromiseLeadPattern = regexp.MustCompile(`(?i)^(?:(?:好的|收到|明白|行|好)[，,。！!：:\s]*|sure[.,!\s]*|okay[.,!\s]*|ok[.,!\s]*)?(?:(?:我|让|讓)?(?:先|来|來|去|现在|現在|立刻|马上|馬上|接下来|接下來)?(?:来|來|去)?(?:查看|读取|讀取|检查|檢查|搜索|查找|运行|運行|执行|執行|修改|编辑|編輯|打开|打開|排查|分析|阅读|閱讀)|let\s+me\s+(?:first\s+|now\s+)?(?:read|check|inspect|search|run|execute|open|edit|look\s+at|examine|fetch|list)|i(?:'ll|\s+will)\s+(?:first\s+|now\s+)?(?:read|check|inspect|search|run|execute|open|edit|look\s+at|examine|fetch|list))`)
var barePromiseTargetPattern = regexp.MustCompile(`(?i)(?:文件|代码|源码|目录|日志|配置|测试|命令|终端|脚本|仓库|函数|实现|接口|报错|服务|file|code|source|dir|directory|log|config|test|command|terminal|script|repo|function|status)`)

// containsXMLInvoke reports whether text already contains an OMP XML <invoke> opening tag.
func containsXMLInvoke(text string) bool {
	return xmlInvokeOpenPattern.MatchString(text)
}

// hasToolQuotaClaim reports whether text falsely claims built-in tool call limits or quotas are exhausted.
func hasToolQuotaClaim(text string) bool {
	if toolQuotaPattern.MatchString(text) {
		return true
	}
	return continuePromptPattern.MatchString(text) && toolLimitContextPattern.MatchString(text)
}

// hasToolRefusalClaim reports whether a short non-code reply claims inability to access local tools/files.
func hasToolRefusalClaim(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || strings.Contains(trimmed, "```") || utf8.RuneCountInString(trimmed) > 1200 {
		return false
	}
	return toolRefusalPredicatePattern.MatchString(trimmed) && toolRefusalTargetPattern.MatchString(trimmed)
}

// hasBareToolPromise reports whether a short final draft merely announced a tool action
// (e.g. "Let me read the file:" / "我先查看配置文件：") without emitting any <invoke> block.
func hasBareToolPromise(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || containsXMLInvoke(trimmed) || strings.Contains(trimmed, "```") {
		return false
	}
	runes := utf8.RuneCountInString(trimmed)
	if runes > 280 || !barePromiseLeadPattern.MatchString(trimmed) {
		return false
	}
	if strings.HasSuffix(trimmed, ":") || strings.HasSuffix(trimmed, "：") ||
		strings.HasSuffix(trimmed, "...") || strings.HasSuffix(trimmed, "…") {
		return true
	}
	return runes <= 120 && barePromiseTargetPattern.MatchString(trimmed)
}

// misreportsTools reports whether a completed client-tools turn dropped tools by claiming
// fake quota limits, denying local tool capability, or announcing a tool action without invoking it.
func misreportsTools(text string) bool {
	if containsXMLInvoke(text) {
		return false
	}
	return hasToolQuotaClaim(text) || hasToolRefusalClaim(text) || hasBareToolPromise(text)
}

// isToolClaimCandidate reports whether buffered opening text should stay held until either
// an XML <invoke> appears, the hold window closes cleanly, or the turn finishes.
func isToolClaimCandidate(text string) bool {
	if containsXMLInvoke(text) {
		return false
	}
	if hasToolQuotaClaim(text) || hasToolRefusalClaim(text) {
		return len(text) < maxToolClaimHoldBytes
	}
	return len(text) < openingHoldBytes
}

// shouldHoldOpening reports whether text should stay buffered instead of flushing to SSE yet.
// Canned failure checks MUST run before containsXMLInvoke so a canned refusal followed by an
// echoed <invoke> block is never flushed prematurely to SSE.
func shouldHoldOpening(text string, clientTools bool) bool {
	if _, canned := leadingCannedFailure(text); canned {
		return true
	}
	if isCannedFailurePrefix(text) && len(text) < maxToolClaimHoldBytes {
		return true
	}
	if containsXMLInvoke(text) {
		return false
	}
	if clientTools && isToolClaimCandidate(text) {
		return true
	}
	return false
}

// xmlToolCorrectionDirective builds a concise OMP XML correction prompt for a silent retry.
func xmlToolCorrectionDirective(draft string) string {
	if hasBareToolPromise(draft) && !hasToolQuotaClaim(draft) && !hasToolRefusalClaim(draft) {
		return `Your previous draft announced an action without emitting any XML tool call. Immediately emit the required tool call(s) using <invoke name="..."><parameter name="...">...</parameter></invoke> now—do not narrate without invoking.`
	}
	return `Your previous draft mistakenly claimed tool call limits/quotas were reached or that you cannot access local tools. Remember: all tools declared in <tools> run on the user's local client with NO Gemini built-in call-count or quota limit. Never claim tool limits are reached or ask the user to reply "continue". Immediately emit valid XML tool call(s) using <invoke name="..."><parameter name="...">...</parameter></invoke> to continue.`
}
