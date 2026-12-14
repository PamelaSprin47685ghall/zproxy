// GitHub Copilot Auto: pure host, alias, and prompt extraction helpers.

import { matchHttpsHost } from "./contracts.mjs";

/** Exact Copilot API hosts. No substring match is allowed. */
export const COPILOT_HOSTS = Object.freeze(["api.githubcopilot.com", "api.individual.githubcopilot.com"]);

/** Extract a prompt string from a chat/completions or responses payload. */
export function extractPrompt(parsedBody) {
  if (!parsedBody || typeof parsedBody !== "object") return "";

  if (typeof parsedBody.prompt === "string" && parsedBody.prompt.trim()) {
    return parsedBody.prompt;
  }
  if (typeof parsedBody.input === "string" && parsedBody.input.trim()) {
    return parsedBody.input;
  }
  if (Array.isArray(parsedBody.input)) {
    for (let i = parsedBody.input.length - 1; i >= 0; i--) {
      const item = parsedBody.input[i];
      if (item && typeof item === "object") {
        if (typeof item.content === "string" && item.content.trim()) return item.content;
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part && typeof part.text === "string" && part.text.trim()) return part.text;
          }
        }
      }
    }
  }
  if (Array.isArray(parsedBody.messages)) {
    for (let i = parsedBody.messages.length - 1; i >= 0; i--) {
      const message = parsedBody.messages[i];
      if (message && typeof message === "object") {
        if (typeof message.content === "string" && message.content.trim()) return message.content;
        if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part && typeof part.text === "string" && part.text.trim()) return part.text;
          }
        }
      }
    }
  }
  return "hello";
}

/** True for one of the two exact Copilot hosts. */
export function isCopilotEndpoint(url) {
  return matchHttpsHost(url, COPILOT_HOSTS).matched;
}

/** True when a model name is an Auto alias. */
export function isAutoModel(modelName) {
  if (typeof modelName !== "string") return false;
  const name = modelName.trim().toLowerCase();
  return (
    name === "auto" ||
    name === "copilot-auto" ||
    name === "copilot/auto" ||
    name === "github-copilot/auto" ||
    name === "github-copilot/copilot-auto" ||
    name.startsWith("auto/") ||
    name.startsWith("copilot-auto/") ||
    name.startsWith("copilot/auto/")
  );
}
