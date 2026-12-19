// An explicit shortcut for server-configured providers that already speak the caller's OpenAI wire.
import { createHash, randomUUID } from "node:crypto";
import { seedApiKeyResolver, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { recordGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { transportFetch } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { descriptorFor, mapRequestToolIds, serializeRecipe } from "./contract.mjs";
import { extractErrorText, inspectJson200Error, MAX_ERROR_DETAIL_CHARS, openaiErrorResponse } from "./lib/errors.mjs";
import { pickForwardedRequestHeaders, pickSafeHeaders, PRIVATE_HEADERS, sanitizeModelAlias } from "./lib/headers.mjs";
import { rebuildResponse, transformSseStream } from "./lib/sse.mjs";
import { wrapManagedStream } from "./lib/streams.mjs";
import { createByteUsageTap as usageTap, createUsageTap } from "./lib/usage.mjs";
import { admit, framed, rejectedResponse } from "./remote-handoff.mjs";
import { traceContext, traceHeaders, traceStream } from "./trace.mjs";
import { createTextDialectGuard, prepareTextDialectRequest } from "./text-dialect.mjs";
import { sanitizeOutboundRequest } from "./lib/thinking-sanitize.mjs";

function dialectFailure(status, message) {
  return openaiErrorResponse(status, message, { type: status < 500 ? "invalid_request_error" : "upstream_error" });
}

function guardDialectStream(response) {
  const guard = createTextDialectGuard();
  return rebuildResponse(response, transformSseStream(response.body, {
    onFrame(frame, emit) {
      guard.check(frame);
      emit(frame.raw + "\n\n");
    },
    onFlush() { guard.finish(); },
  }));
}

export function createPassthrough({ config, storage, registry, resolveModel, fetch: baseFetch = fetch,
  observeTurn = () => ({}), usesCustomTransport = () => false }) {
  const providers = new Set(config.passthroughProviders ?? []);
  const dialects = new Set(config.textDialectProviders ?? []);
  return async (request, scope) => {
    if ((!providers.size && !dialects.size) || (!dialects.size && scope.completionPath === "/v1/completions")) return undefined;
    const body = await request.clone().json();
    const model = resolveModel(body.model);
    if (!model) return undefined;
    const dialect = dialects.has(model.provider);
    if (!dialect && !providers.has(model.provider)) return undefined;
    if (scope.completionPath === "/v1/completions") return dialect
      ? dialectFailure(400, "Text dialect providers require chat completions.") : undefined;
    if (!scope.allows(model)) return dialect ? dialectFailure(403, "The model is not allowed.") : undefined;
    if (model.api !== "openai-completions" || getProviderDefinition(model.provider)
      || usesCustomTransport(model) || storage.credentials.hasOAuth(model.provider)
      || (dialect && storage.credentials.list(model.provider).length !== 0)) return dialect
      ? dialectFailure(502, "Text dialect providers require a custom endpoint with a server-owned key, not an account pool or custom transport.") : undefined;
    let outgoing;
    let bufferedRecipe;
    if (dialect) {
      try {
        outgoing = prepareTextDialectRequest(body, model, scope.name);
        // Always request usage from text-dialect upstreams and forward it downstream
        // so neither routing telemetry nor clients fly blind.
        outgoing.stream_options = { ...(outgoing.stream_options ?? {}), include_usage: true };
      }
      catch (error) { return dialectFailure(400, error.message); }
      if (body.stream !== true) {
        try {
          // No native tool markup healing for client-owned dialects.
          bufferedRecipe = serializeRecipe(descriptorFor({ ...model, compat: { streamMarkupHealingPattern: null } }));
        } catch { return dialectFailure(502, "The text dialect model cannot be decoded locally."); }
      }
    }
    const url = new URL(model.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || (dialect && url.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return dialect
      ? dialectFailure(502, "Text dialect endpoints require HTTPS or direct loopback.") : undefined;
    url.pathname = `${url.pathname.replace(/\/$/, "")}/chat/completions`;
    const key = createHash("sha256").update(JSON.stringify([model.id, body.prompt_cache_key ?? body.messages?.[0]])).digest("hex");
    const session = scope.credentialSessionId(model.provider, key);
    const initial = await registry.getApiKeyWithCredentialForProvider(model.provider, session, {
      modelId: model.id, baseUrl: model.baseUrl, signal: request.signal,
    });
    if (!initial || initial.oauthAccess || (dialect && initial.credentialId != null)) return dialect
      ? dialectFailure(401, "A configured endpoint credential is required.") : undefined;
    let resolver;
    if (!dialect) {
      const resolveKey = registry.resolver(model, session);
      resolver = seedApiKeyResolver(initial, async context => {
        const resolved = await resolveKey(context);
        return typeof resolved === "object" && resolved?.oauthAccess ? undefined : resolved;
      });
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(request.signal.reason);
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
    const release = scope.retain();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      controller.abort();
      request.signal.removeEventListener("abort", onAbort);
      release();
    };
    const observer = observeTurn(model);
    if (!dialect) {
      outgoing = { ...body, model: model.id };
      for (const name of ["omp", "headers", "apiKey", "baseUrl", "transport", "billing"]) delete outgoing[name];
      if (scope.toolIds) mapRequestToolIds(outgoing, id => scope.toolIds.get(id) ?? id);
    }
    const trace = traceContext.getStore();
    trace?.write("resolved_route", { model: body.model, provider: model.provider, api: model.api, upstreamModel: model.id, rawHandoffEligible: false });
    const json = JSON.stringify(sanitizeOutboundRequest(outgoing));
    let failure;
    try {
      const fetch = dialect ? baseFetch : transportFetch(model, baseFetch);
      const send = async apiKey => {
        const configuredHeaders = await registry.resolveModelHeaders(model, controller.signal);
        const headers = new Headers(pickForwardedRequestHeaders(request.headers, { stripAccept: true }));
        for (const [name, value] of new Headers(configuredHeaders).entries()) headers.set(name, value);
        for (const name of ["host", "connection", "content-length", "content-encoding", "transfer-encoding"]) headers.delete(name);
        headers.set("content-type", "application/json");
        headers.set("accept", outgoing.stream === true ? "text/event-stream" : "application/json");
        headers.set("accept-encoding", "identity");
        if (apiKey !== "N/A") headers.set("authorization", `Bearer ${apiKey}`);
        const deadline = setTimeout(() => controller.abort(new Error("The OpenAI shortcut timed out.")), config.headerTimeoutMs);
        try {
          observer.onContact?.(url);
          trace?.write("upstream_request", { url: url.href, method: "POST", headers: traceHeaders(headers), body: json });
          let response = await fetch(url, { method: "POST", headers, body: json, signal: controller.signal, timeout: false,
            ...(dialect ? { redirect: "error" } : {}) });
          if (trace) {
            trace.write("upstream_response_head", { status: response.status, statusText: response.statusText, headers: traceHeaders(response.headers) });
            if (response.body) response = new Response(traceStream(response.body, trace, "upstream_raw_chunk"), { status: response.status, statusText: response.statusText, headers: response.headers });
          }
          let quotaResponse = false;
          if (response.ok && /text\/event-stream/i.test(response.headers.get("content-type") ?? "")) {
            if (dialect && response.body) response = guardDialectStream(response);
            const checked = await admit(response, controller.signal, config.headerTimeoutMs, undefined, observer.classifyError);
            if (checked.error) {
              response = checked.error;
              quotaResponse = checked.quota === true;
            } else {
              response = checked.response;
            }
          } else {
            const disguised = await inspectJson200Error(response, { limit: 65536, classifyError: observer.classifyError });
            if (disguised?.kind === "quota") {
              await response.body?.cancel().catch(() => {});
              quotaResponse = true;
              const detail = disguised.detail;
              response = openaiErrorResponse(429, detail || "The upstream response returned a quota error.", {
                type: "insufficient_quota",
                detail,
              });
            }
          }
          if (response.ok) {
            if (dialect && !/text\/event-stream/i.test(response.headers.get("content-type") ?? "")) {
              await response.body?.cancel();
              throw new Error("The text dialect provider did not return an event stream.");
            }
            return response;
          }
          const rejected = await rejectedResponse(response, controller.signal, config.headerTimeoutMs);
          const type = quotaResponse || observer.classifyError?.(rejected.text) === "quota" ? "insufficient_quota" : "upstream_error";
          const detail = extractErrorText(rejected.text, MAX_ERROR_DETAIL_CHARS);
          failure = { status: response.status, type, retryAfter: response.headers.get("retry-after"), ...(detail ? { detail } : {}) };
          throw Object.assign(new Error(rejected.text), { status: response.status, headers: response.headers });
        } finally { clearTimeout(deadline); }
      };
      // A dialect endpoint has one configured identity. Never retry a refusal.
      const response = dialect ? await send(initial.apiKey) : await withAuth(resolver, send,
        { signal: controller.signal, isAuthError: error => [401, 402, 403, 429].includes(error?.status) });
      const recordUsage = usage => {
        usage.cost = calculateCost(model, usage);
        recordGatewayUsage(storage, model, { installId: scope.name, app: "zproxy" }, usage);
      };
      if (bufferedRecipe) {
        const headers = pickSafeHeaders(response.headers, { [PRIVATE_HEADERS.DECODE]: "1" });
        const alias = sanitizeModelAlias(body.model);
        const metadata = { decoder: "omp-response", version: 2, modelAlias: alias,
          requestId: trace?.requestId ?? randomUUID().replaceAll("-", ""), attempt: 1,
          isStreaming: false, recipe: bufferedRecipe };
        try {
          const stream = framed(metadata, response.body, finish, controller.signal,
            config.idleTimeoutMs, usageTap(recordUsage, "openai-completions"));
          return new Response(stream, { status: response.status, headers });
        } catch (error) {
          await response.body?.cancel().catch(() => {});
          throw error;
        }
      }
      const observed = createUsageTap(response, { onUsage(value) {
        const usage = { input: value.uncachedInput ?? 0, output: value.output ?? 0, cacheRead: value.cachedInput ?? 0,
          cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        usage.totalTokens = usage.input + usage.output + usage.cacheRead;
        recordUsage(usage);
      } });
      const headers = pickSafeHeaders(response.headers, { [PRIVATE_HEADERS.PASSTHROUGH]: "1" });
      if (!observed.body) { finish(); return new Response(null, { status: response.status, headers }); }
      return new Response(wrapManagedStream(observed.body, {
        onFinish: finish,
        signal: controller.signal,
        idleTimeoutMs: config.idleTimeoutMs,
        errorMessage: "The OpenAI shortcut response stopped.",
      }), { status: response.status, headers });
    } catch (error) {
      finish();
      const headers = new Headers({ "content-type": "application/json" });
      if (failure?.retryAfter?.length <= 128) headers.set("retry-after", failure.retryAfter);
      const status = failure?.status >= 400 && failure.status <= 599
        ? failure.status
        : (error?.status >= 400 && error.status <= 599 ? error.status : 502);
      const detail = failure?.detail
        || (error instanceof Error && error.message ? extractErrorText(error.message, MAX_ERROR_DETAIL_CHARS) : "")
        || undefined;
      const message = detail || "The OpenAI shortcut request failed.";
      return Response.json({ error: { type: failure?.type ?? "upstream_error", message, ...(detail ? { detail } : {}) } },
        { status, headers });
    }
  };
}
