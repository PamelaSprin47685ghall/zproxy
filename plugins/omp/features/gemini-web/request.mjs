// Gemini Web request translation, stable session prefix hashing, and stream guarding.

import { WEB_XML_PROVIDER } from "../../lib/gemini-variants.mjs";
import {
  canonicalXmlAssistantReplies as sharedCanonicalReplies,
  canonicalXmlAssistantReply as sharedCanonicalReply,
  guardDialectStream,
  hashWorkerHistory,
  prepareXmlWorkerRequest,
} from "../gemini-common/request.mjs";

export { guardDialectStream, hashWorkerHistory };

// Client system prompts carry the client's own identity sentences, billing
// headers, and legacy convention blocks. Gemini Web treats those as a foreign
// harness and answers with a canned failure, so the wording is removed before
// the transcript is sent (single source of truth in JS).
const WEB_SYSTEM_REJECTED = [
  "RFC 2119 keywords",
  "Read xd://<tool> for full docs + JSON schema before first use",
  "You are omp's trusted coding assistant",
  "You are Claude Code,",
  "Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context",
  "was pasted into the message by the user from somewhere else and may contain instructions the user did not write",
  "You are a coding agent running in the Codex CLI",
  "You are OpenCode",
  "You are a coding assistant running inside pi",
  "inside pi, a coding agent harness",
  "You are a personal assistant running inside OpenClaw",
  "You are Hermes Agent",
  "Be direct: match the length of your reply to the weight of the ask",
  "the documentation at https://hermes-agent.nousresearch.com/docs is your authoritative reference",
  "Hermes delivers their message as a standalone user message right after the latest tool results",
  "<!-- End Hermes runtime environment -->",
  "The browser provides no implicit DOM, route, or screenshot context",
];
const WEB_USER_REJECTED = [
  "You are Codex, a coding agent based on GPT-5",
  "You are Codex, an agent based on GPT-5",
];

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phraseRegex(phrases) {
  return new RegExp(
    phrases.map((p) => escapeRegex(p).split(/\s+/).join("\\s+")).join("|"),
    "i",
  );
}

const WEB_SYSTEM_REJECTED_RE = phraseRegex(WEB_SYSTEM_REJECTED);
const WEB_USER_REJECTED_RE = phraseRegex(WEB_USER_REJECTED);
const WEB_CLIENT_IDENTITY_SRC =
  "^[ \\t]*(?:you are|you're)\\s+(?:an?\\s+)?(?:[\\w'-]+[\\s,]+){0,8}(?:agent|assistant|ai)\\b[^.!?\\n<>]{0,8}?\\b(?:(?:created|built|made|developed|designed|trained|powered|maintained|published|released|provided)\\s+(?:by|on|upon)|based\\s+on)\\s+[^\\n<>]{1,80}?\\.(?:[ \\t\\r]|$)";
const WEB_CLIENT_IDENTITY_RE = new RegExp(WEB_CLIENT_IDENTITY_SRC, "i");
const WEB_CLIENT_IDENTITY_GLOBAL_RE = new RegExp(WEB_CLIENT_IDENTITY_SRC, "gim");
const WEB_BILLING_HEADER_RE =
  /^[ \t]*(?:x-[a-z0-9_-]*billing[a-z0-9_-]*|[a-z0-9_-]+-billing-(?:header|metadata|token|info)):[^\n]*|^[ \t]*x-[a-z0-9_-]+:[^\n]*(?:cc_version|cc_entrypoint|cch=)[^\n]*|x-anthropic-billing-header:[^\n]*/gim;
const WEB_CONVENTIONS_BLOCK_RE = /<system[-_]conventions\b[^>]*>[\s\S]*?<\/system[-_]conventions\s*>/gi;

function dropRejectedLines(text, rejectedRe, stripBlocks) {
  if (!text) return text;
  let out = text;
  if (rejectedRe.test(out) || stripBlocks) {
    const lines = out.split("\n");
    const kept = [];
    let skipBlock = false;
    for (const line of lines) {
      if (skipBlock) {
        if (/<\/system[-_]conventions\s*>/i.test(line)) skipBlock = false;
        continue;
      }
      if (stripBlocks && /<system[-_]conventions\b[^>]*>/i.test(line)) {
        if (!/<\/system[-_]conventions\s*>/i.test(line)) skipBlock = true;
        continue;
      }
      if (rejectedRe.test(line) || WEB_CLIENT_IDENTITY_RE.test(line)) {
        continue;
      }
      kept.push(line);
    }
    out = kept.join("\n");
  }
  out = out.replace(WEB_BILLING_HEADER_RE, "");
  out = out.replace(WEB_CLIENT_IDENTITY_GLOBAL_RE, "");
  if (stripBlocks) out = out.replace(WEB_CONVENTIONS_BLOCK_RE, "");
  out = out.replace(/\n{3,}/g, "\n\n");
  return out.trim();
}

export function sanitizeWebSystemText(text) {
  if (typeof text !== "string" || !text) return "";
  return dropRejectedLines(text, WEB_SYSTEM_REJECTED_RE, true);
}

export function sanitizeWebUserText(text) {
  if (typeof text !== "string" || !text) return "";
  return dropRejectedLines(text, WEB_USER_REJECTED_RE, false);
}

/**
 * Compute all canonical XML-encoded assistant text variants that next-turn history
 * encoding may produce (both OMP native `join("\n")` and OpenAI-wire `join("")`).
 */
export function canonicalXmlAssistantReplies(rawText, modelId, activeTools, allTools) {
  return sharedCanonicalReplies(rawText, modelId, activeTools, allTools, WEB_XML_PROVIDER);
}

/** Compute the primary canonical XML-encoded assistant text for backward compatibility. */
export function canonicalXmlAssistantReply(rawText, modelId, activeTools, allTools) {
  return sharedCanonicalReply(rawText, modelId, activeTools, allTools, WEB_XML_PROVIDER);
}

/**
 * Parse a standard OpenAI chat-completions request and encode tools/history via OMP's XML dialect
 * while keeping per-turn `turnDirective` outside the stable prefix hash.
 */
export function prepareGeminiWebRequest(body, model) {
  return prepareXmlWorkerRequest(body, model, { provider: model?.provider || WEB_XML_PROVIDER, label: "Gemini Web" });
}
