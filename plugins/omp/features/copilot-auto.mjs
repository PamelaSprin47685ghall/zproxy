// GitHub Copilot Auto alias dispatch, /auto negotiation, and wire metadata tracking.

import { AsyncLocalStorage } from "node:async_hooks";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { parseRequest as parseChat } from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import { parseRequest as parseResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { descriptorFor } from "../contract.mjs";
import { readBoundedJson } from "../lib/streams.mjs";
import { extractPrompt, isAutoModel, isCopilotEndpoint } from "../shim/copilot-auto.mjs";

const infoByResponse = new WeakMap();
const MAX_NEGOTIATION_BYTES = 65536;
const encoder = new TextEncoder();

export function getWireInfo(response) {
  return infoByResponse.get(response);
}

function validToken(value) {
  return typeof value === "string" && value.trim() !== "" && value.trim() !== "undefined";
}

function boundedJson(response, limit) {
  return readBoundedJson(response, limit, { errorMessage: "The provider control response exceeds its byte limit." });
}

/** Ask the official request builder for the selected protocol without sending it. */
async function buildWireRequest(model, parsed, signal) {
  const controller = new AbortController();
  const capture = Promise.withResolvers();
  const abort = () => controller.abort(signal?.reason ?? new Error("The request stopped."));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const options = {
    ...parsed.options,
    maxTokens: parsed.options.maxOutputTokens,
    apiKey: "zproxy-request-shape",
    signal: controller.signal,
    maxHttpAttempts: 1,
    acceptEmptyResponse: true,
    transport: "sse",
    stateful: false,
    streamFirstEventTimeoutMs: 0,
    streamIdleTimeoutMs: 0,
    fetch: async (input, init) => {
      capture.resolve({ input, init });
      const stop = new DOMException("The request shape is complete.", "AbortError");
      controller.abort(stop);
      throw stop;
    },
    providerRetryWait: async () => {
      throw new Error("Request shaping cannot retry.");
    },
  };
  if (options.toolChoice && typeof options.toolChoice === "object" && !("type" in options.toolChoice)) {
    options.toolChoice = { type: "tool", name: options.toolChoice.name };
  }
  const stream = (model.api === "openai-responses" ? streamOpenAIResponses : streamOpenAICompletions)(
    model,
    parsed.context,
    options,
  );
  const ended = stream.result().then((message) => {
    throw new Error(message.errorMessage ?? "The provider request could not be shaped.");
  });
  try {
    return await Promise.race([capture.promise, ended]);
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}

/** Create the request-scoped Copilot Auto dispatcher and outbound fetch negotiator. */
export function createCopilotAuto({ config: copilot, registry }) {
  const scope = new AsyncLocalStorage();

  return {
    async wrapDispatch(request, peer, client, next) {
      if (!copilot?.enabled) return next(request, peer, client);
      const body = await request.clone().json();
      const auto = isAutoModel(body.model);
      let forwarded = request;
      if (auto) {
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        forwarded = new Request(request.url, {
          method: request.method,
          headers,
          body: JSON.stringify({ ...body, model: copilot.autoBootstrapModel }),
          signal: request.signal,
        });
      }
      return scope.run({ auto, body }, () => next(forwarded, peer, client));
    },

    isTarget(url) {
      if (!copilot?.enabled || !isCopilotEndpoint(url)) return false;
      try {
        return /\/(?:chat\/completions|responses)$/.test(new URL(url).pathname);
      } catch {
        return false;
      }
    },

    async interceptFetch({ url, outgoing, replay, next }) {
      const headers = new Headers(replay.init.headers);
      const parsedBody = JSON.parse(outgoing);
      const auto = scope.getStore()?.auto === true || isAutoModel(parsedBody.model);
      if (!auto && headers.has("Copilot-Session-Token")) return next(replay.target, replay.init);

      let rejected;
      if (!auto) {
        const response = await next(replay.target, replay.init);
        if (response.status !== 400) return response;
        const error = await boundedJson(response, MAX_NEGOTIATION_BYTES);
        rejected = new Response(JSON.stringify(error), { status: response.status, headers: response.headers });
        if (!JSON.stringify(error).includes("model_not_supported")) return rejected;
      }

      const negotiationHeaders = new Headers(headers);
      negotiationHeaders.delete("content-length");
      negotiationHeaders.delete("content-encoding");
      negotiationHeaders.set("content-type", "application/json");
      if (!negotiationHeaders.has("Copilot-Integration-Id")) {
        negotiationHeaders.set("Copilot-Integration-Id", "vscode-chat");
      }
      if (!negotiationHeaders.has("X-GitHub-Api-Version")) {
        negotiationHeaders.set("X-GitHub-Api-Version", copilot.apiVersion);
      }
      const signal = replay.init.signal;
      const negotiated = await next(
        `${new URL(url).origin}/auto?apiVersion=${encodeURIComponent(copilot.apiVersion)}`,
        {
          method: "POST",
          headers: negotiationHeaders,
          body: JSON.stringify({ prompt: extractPrompt(parsedBody) }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
        },
      );
      if (!negotiated.ok) {
        await negotiated.body?.cancel();
        return rejected ?? next(replay.target, replay.init);
      }
      const selected = await boundedJson(negotiated, MAX_NEGOTIATION_BYTES);
      const id = selected?.selected_model?.id;
      if (
        typeof id !== "string" ||
        id.length === 0 ||
        encoder.encode(id).length > 256 ||
        /[\u0000-\u001f\u007f-\u009f]/u.test(id) ||
        !validToken(selected.session_token) ||
        selected.session_token.length > 16384
      ) {
        throw new Error("The Copilot negotiation returned invalid public model data or session state.");
      }

      const endpoints = selected.selected_model.supported_endpoints ?? [];
      const api =
        endpoints.includes("/responses") && !endpoints.includes("/chat/completions")
          ? "openai-responses"
          : endpoints.includes("/chat/completions") && !endpoints.includes("/responses")
            ? "openai-completions"
            : new URL(url).pathname.endsWith("/responses")
              ? "openai-responses"
              : "openai-completions";
      const reference = registry.getAll("chat").find((model) => model.provider === "github-copilot" && model.id === id);
      const baseUrl = url.replace(/\/(?:chat\/completions|responses)$/, "");
      const model = buildModel({
        id,
        name: id,
        api,
        provider: "zproxy-copilot-request",
        baseUrl,
        reasoning: reference?.reasoning ?? false,
        input: reference?.input ?? ["text"],
        contextWindow: reference?.contextWindow ?? 128000,
        maxTokens: reference?.maxTokens ?? 16384,
        cost: reference?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: reference?.compatConfig,
      });
      const original = scope.getStore()?.body;
      const parsed = original
        ? parseChat(original)
        : new URL(url).pathname.endsWith("/responses")
          ? parseResponses(parsedBody)
          : parseChat(parsedBody);
      const captured = await buildWireRequest(model, parsed, signal);
      const targetHeaders = new Headers(captured.init.headers);
      for (const [name, value] of headers) {
        if (name !== "content-length" && name !== "content-encoding") targetHeaders.set(name, value);
      }
      targetHeaders.set("Copilot-Session-Token", selected.session_token);
      const result = await next(captured.input, { ...captured.init, headers: targetHeaders, signal });
      infoByResponse.set(result, { api, id, recipe: descriptorFor({ ...model, provider: "github-copilot" }) });
      return result;
    },
  };
}
