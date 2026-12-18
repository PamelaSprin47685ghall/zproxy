/**
 * The outbound wire contract for `/v1/generate`: the ModelMessage schema the
 * gateway validates, the request envelope, and the message-shape invariants
 * the gateway enforces server-side (field-by-field contract:
 * docs/wire-protocol.md).
 *
 * The gateway's schema is only documented, never generated, so these types
 * are the single source of truth for what the extension sends. Conversion
 * (messages.ts) and envelope construction (stream.ts) both target them, and
 * `findModelMessageViolations` turns the gateway's structural rules into a
 * local check — gateway rejections of our own output are bugs, and must
 * surface as failing tests rather than as remote server_error events.
 */

export type WireTextPart = { type: "text"; text: string };
export type WireImagePart = { type: "image"; image: string; mediaType?: string };
export type WireReasoningPart = { type: "reasoning"; text: string };
export type WireToolCallPart = {
	type: "tool-call";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
};
export type WireToolResultPart = {
	type: "tool-result";
	toolCallId: string;
	toolName: string;
	output: { type: "text"; value: string } | { type: "error-text"; value: string };
};

export type WireUserMessage = { role: "user"; content: (WireTextPart | WireImagePart)[] };
export type WireAssistantMessage = {
	role: "assistant";
	content: (WireTextPart | WireReasoningPart | WireToolCallPart)[];
};
export type WireToolMessage = { role: "tool"; content: WireToolResultPart[] };
export type ModelMessage = WireUserMessage | WireAssistantMessage | WireToolMessage;

export type GenerateRequest = {
	config: {
		workingDir: string;
		date: string;
		environment: string;
		structure: unknown[];
		isGitRepo: boolean;
		currentBranch: string;
		mainBranch: string;
		gitStatus: string;
		recentCommits: unknown[];
	};
	memory: string;
	taste: null;
	skills: null;
	permissionMode: string;
	params: {
		model: string;
		system: string;
		messages: ModelMessage[];
		tools: { name: string; description: string; input_schema: unknown }[];
		max_tokens: number;
		temperature?: number;
		reasoning_effort?: string;
		stream: boolean;
	};
	threadId: string;
};

// The gateway matches each assistant turn's tool calls against the single
// `role:"tool"` message immediately after it. A user message in between
// hides the later results and the request fails with
// `server_error: Tool result is missing for tool call <id>` (verified live
// 2026-12-12). Everything else here (unique ids, no orphan results) is the
// same pairing rule stated in the other direction.
export function findModelMessageViolations(messages: ModelMessage[]): string[] {
	const problems: string[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.content.length === 0) problems.push(`messages[${i}] (${message.role}): empty content`);
		if (message.role === "user") continue;
		if (message.role === "tool") {
			const previous = messages[i - 1];
			if (previous?.role !== "assistant") {
				problems.push(`messages[${i}] (tool): tool results not preceded by an assistant message`);
			}
			const seen = new Set<string>();
			for (const part of message.content) {
				if (seen.has(part.toolCallId)) {
					problems.push(`messages[${i}] (tool): duplicate tool result for ${part.toolCallId}`);
				}
				seen.add(part.toolCallId);
			}
			continue;
		}
		const callIds: string[] = [];
		for (const part of message.content) {
			if (part.type !== "tool-call") continue;
			if (callIds.includes(part.toolCallId)) {
				problems.push(`messages[${i}] (assistant): duplicate tool call id ${part.toolCallId}`);
			}
			callIds.push(part.toolCallId);
		}
		if (callIds.length === 0) continue;
		const next = messages[i + 1];
		if (next?.role !== "tool") {
			problems.push(
				`messages[${i}] (assistant): ${callIds.length} tool call(s) with no role:"tool" message immediately after`,
			);
			continue;
		}
		const resultIds = next.content.map((part) => part.toolCallId);
		const resultSet = new Set(resultIds);
		for (const id of callIds) {
			if (!resultSet.has(id)) {
				problems.push(`messages[${i + 1}] (tool): tool result missing for tool call ${id}`);
			}
		}
		for (const id of resultIds) {
			if (!callIds.includes(id)) {
				problems.push(`messages[${i + 1}] (tool): tool result for unknown tool call ${id}`);
			}
		}
	}
	return problems;
}

export function assertModelMessages(messages: ModelMessage[]): void {
	const problems = findModelMessageViolations(messages);
	if (problems.length > 0) {
		throw new Error(`Command Code request is not wire-valid:\n${problems.join("\n")}`);
	}
}
