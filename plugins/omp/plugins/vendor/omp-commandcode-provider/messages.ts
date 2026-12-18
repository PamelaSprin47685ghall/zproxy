/**
 * Message conversion: harness `Message[]` → the gateway's Vercel AI SDK
 * ModelMessage schema.
 *
 * The gateway speaks Vercel AI SDK's ModelMessage schema (not Anthropic's
 * content-block shape). Verified by reading the CLI bundle's own converter
 * and by hitting the gateway with both shapes — the Anthropic shape errors
 * with "messages do not match the ModelMessage[] schema."
 *
 * Shape:
 *   user:      { role: "user",      content: [{ type: "text", text }, { type: "image", image, mediaType }] }
 *   assistant: { role: "assistant", content: [{ type: "text", text }, { type: "reasoning", text }, { type: "tool-call", toolCallId, toolName, input }] }
 *   tool:      { role: "tool",      content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value } }] }
 *
 * Grouping is by turn, not by message: a harness assistant message opens a
 * turn, the toolResult messages that follow it fill that turn's single
 * `role:"tool"` message, and any images those results carry ride in one
 * `role:"user"` message after it. The gateway validates exactly this unit
 * (wire.ts `findModelMessageViolations`), so the grouping is emitted as a
 * unit rather than reconstructed from flat-list adjacency.
 *
 * The ModelMessage schema has no `developer` role. The harness sends synthetic
 * prompts as developer messages (auto-continue after compaction, empty-stop and
 * stream-stall continuations, todo and checkpoint reminders), so they go out as
 * `role:"user"` turns; dropping them leaves the previous prompt as the last
 * message, which the model then answers again.
 *
 * Assistant thinking blocks ride back as `reasoning` parts, exactly like the
 * CLI (1.95.0 `toWireMessages` maps `thinking` → `{type:"reasoning"}`). Most
 * reasoning models preserve earlier reasoning server-side, but some (e.g.
 * `reflection/beam:free`) 400 with "Missing required parameter:
 * 'messages[N].reasoning_content'" without it — so the extension always
 * sends the parts, matching the CLI.
 */
import type { Message } from "@oh-my-pi/pi-ai";
import type {
	ModelMessage,
	WireAssistantMessage,
	WireImagePart,
	WireTextPart,
	WireToolCallPart,
	WireToolResultPart,
} from "./wire.ts";

type UserContent = WireTextPart | WireImagePart;

type ToolTurn = {
	results: WireToolResultPart[];
	attachments: UserContent[];
};

export function convertMessages(messages: Message[], textOnly = false): ModelMessage[] {
	const out: ModelMessage[] = [];
	// Track tool call names by id so tool-result messages can fill `toolName`
	const toolNameById = new Map<string, string>();

	// For text-only models: find the index of the last message (user or toolResult)
	// that carries images, so only that one keeps image placeholders.
	let lastImageMsgIdx = -1;
	if (textOnly) {
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			if (
				(m.role === "user" || m.role === "developer") &&
				Array.isArray(m.content) &&
				m.content.some((b: { type?: string }) => b.type === "image")
			) {
				lastImageMsgIdx = i;
			} else if (
				m.role === "toolResult" &&
				Array.isArray(m.content) &&
				m.content.some((b: { type?: string }) => b.type === "image")
			) {
				lastImageMsgIdx = i;
			}
		}
	}

	// A turn's tool results must reach the wire in one `role:"tool"` message,
	// and tool-result images (which have no tool-result output form) must come
	// after all of them: the gateway pairs every tool call against that single
	// adjacent message and reports the rest as missing otherwise.
	let turn: ToolTurn | null = null;
	const flushTurn = () => {
		if (!turn) return;
		out.push({ role: "tool", content: turn.results });
		if (turn.attachments.length > 0) out.push({ role: "user", content: turn.attachments });
		turn = null;
	};

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === "user" || msg.role === "developer") {
			flushTurn();
			const content: UserContent[] = [];
			const hasImages =
				Array.isArray(msg.content) && msg.content.some((b: { type?: string }) => b.type === "image");
			const isLastImage = textOnly && i === lastImageMsgIdx;
			if (typeof msg.content === "string") {
				content.push({ type: "text", text: msg.content });
			} else {
				for (const block of msg.content) {
					if (block.type === "text") content.push({ type: "text", text: block.text });
					else {
						if (!textOnly) {
							content.push({
								type: "image",
								image: `data:${block.mimeType};base64,${block.data}`,
								mediaType: block.mimeType,
							});
						} else if (isLastImage) {
							content.push({
								type: "text",
								text: `<attached_image index="${content.length}" mediaType="${block.mimeType}" />`,
							});
						}
						// else: drop the image (older message)
					}
				}
			}
			if (content.length === 0 && hasImages && textOnly) {
				content.push({ type: "text", text: "[image omitted: the active model is text-only]" });
			}
			if (content.length > 0) out.push({ role: "user", content });
		} else if (msg.role === "assistant") {
			flushTurn();
			const content: WireAssistantMessage["content"] = [];
			for (const block of msg.content) {
				if (block.type === "text") {
					if (block.text) content.push({ type: "text", text: block.text });
				} else if (block.type === "thinking") {
					if (block.thinking) content.push({ type: "reasoning", text: block.thinking });
				} else if (block.type === "toolCall") {
					toolNameById.set(block.id, block.name);
					const call: WireToolCallPart = {
						type: "tool-call",
						toolCallId: block.id,
						toolName: block.name,
						input: block.arguments,
					};
					content.push(call);
				}
			}
			if (content.length > 0) out.push({ role: "assistant", content });
		} else {
			const text = msg.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("");
			const block: WireToolResultPart = {
				type: "tool-result",
				toolCallId: msg.toolCallId,
				toolName: toolNameById.get(msg.toolCallId) ?? msg.toolName,
				output: { type: msg.isError ? "error-text" : "text", value: text },
			};
			if (!turn) turn = { results: [], attachments: [] };
			const activeTurn = turn;
			activeTurn.results.push(block);
			const images = msg.content.filter(
				(c): c is { type: "image"; data: string; mimeType: string } => c.type === "image",
			);
			images.forEach((c, index) => {
				if (!textOnly) {
					activeTurn.attachments.push({
						type: "image",
						image: `data:${c.mimeType};base64,${c.data}`,
						mediaType: c.mimeType,
					});
				} else if (i === lastImageMsgIdx) {
					activeTurn.attachments.push({
						type: "text",
						text: `<attached_image index="${index}" mediaType="${c.mimeType}" />`,
					});
				} else {
					activeTurn.attachments.push({
						type: "text",
						text: "[image omitted: the active model is text-only]",
					});
				}
			});
		}
	}
	flushTurn();
	return out;
}
