// Remote Gemini Web provider: OMP owns accounts, refresh, model discovery,
// routing, usage, and XML tool-dialect encoding while the slim static Go worker
// owns only the upstream Mag1cFall/Gemini-Web2API protocol layer.
import { createHash, randomUUID } from "node:crypto";
import { seedApiKeyResolver, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { recordGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { descriptorFor, serializeRecipe } from "./contract.mjs";
import { createGeminiWebCatalog } from "./features/gemini-web/catalog.mjs";
import { accountPayload, normalizeGeminiWebConfig } from "./features/gemini-web/config.mjs";
import {
  canonicalXmlAssistantReplies,
  guardDialectStream,
  hashWorkerHistory,
  prepareGeminiWebRequest,
} from "./features/gemini-web/request.mjs";
import {
  GEMINI_WEB_PROVIDER,
  decodeGeminiWebCredential,
  geminiWebHandle,
} from "./gemini-web-auth.mjs";
import { createGeminiWebWorker, hasGeminiWebBinary } from "./gemini-web-worker.mjs";
import { classifyThrownError, extractErrorText, MAX_ERROR_DETAIL_CHARS, openaiErrorResponse } from "./lib/errors.mjs";
import { pickSafeHeaders, PRIVATE_HEADERS, sanitizeModelAlias } from "./lib/headers.mjs";
import { wrapManagedStream } from "./lib/streams.mjs";
import { createByteUsageTap as usageTap, createUsageTap } from "./lib/usage.mjs";
import { admit, framed, rejectedResponse } from "./remote-handoff.mjs";
import { traceContext } from "./trace.mjs";

export { prepareGeminiWebRequest };

function failureResponse(status, message, { type, retryAfter } = {}) {
  return openaiErrorResponse(status, message, { type, retryAfter });
}

function classifyFailure(error, fallback) {
  return classifyThrownError(error, {
    ...fallback,
    timeoutMessage: "The Gemini Web turn exceeded its deadline.",
    overflowMessage: "The Gemini Web conversation exceeds the model context window.",
  });
}

export function createRemoteGeminiWeb({
  config,
  storage,
  registry,
  resolveModel,
  observeTurn = () => ({}),
  worker: injectedWorker,
}) {
  const settings = normalizeGeminiWebConfig(config.geminiWeb);
  let worker = injectedWorker;
  const ownWorker = !injectedWorker;
  const seenCookieVersion = new Map();
  let closed = false;

  const getWorker = () => {
    if (closed) throw new Error("Gemini Web bridge is closed.");
    if (!worker) {
      worker = createGeminiWebWorker({
        binary: settings.binary,
        onExit: () => {
          if (!closed) {
            process.stderr.write("zproxy-gemini-web worker exited unexpectedly; it will restart on the next request.\n");
            worker = undefined;
            seenCookieVersion.clear();
          }
        },
      });
    }
    return worker;
  };

  if (settings.mode === "on" && !worker && !hasGeminiWebBinary(settings.binary)) {
    throw new Error(
      `Gemini Web is enabled in remote.json, but ${settings.binary} is missing. Run python3 scripts/prepare-gemini-web.py first.`,
    );
  }

  const catalog = createGeminiWebCatalog({
    config,
    settings,
    storage,
    registry,
    getWorker,
    hasWorker: () => Boolean(worker),
    seenCookieVersion,
    isClosed: () => closed,
    isInjectedWorker: Boolean(injectedWorker),
  });

  const handle = async (request, scope) => {
    if (!catalog.isEnabled()) return undefined;
    const body = await request.clone().json();
    const model = resolveModel(body.model);
    if (!model || model.provider !== GEMINI_WEB_PROVIDER) return undefined;
    if (scope.completionPath === "/v1/completions") {
      return failureResponse(400, "Gemini Web requires chat completions (/v1/chat/completions).");
    }
    if (!scope.allows(model)) return failureResponse(403, "The model is not allowed.");

    let prepared;
    try { prepared = prepareGeminiWebRequest(body, model); }
    catch (error) { return failureResponse(400, error.message); }

    const useLocalDecode = prepared.useXmlDecode || body.stream !== true;
    let decodeRecipe;
    if (useLocalDecode) {
      try {
        decodeRecipe = serializeRecipe(descriptorFor({
          ...model,
          compat: {
            streamMarkupHealingPattern: null,
            ...(prepared.useXmlDecode ? { inbandToolDialect: "xml" } : {}),
          },
        }));
      } catch {
        return failureResponse(502, "The Gemini Web model cannot be decoded locally.");
      }
    }

    const keyHash = createHash("sha256")
      .update(JSON.stringify([model.id, body.prompt_cache_key ?? body.messages?.[0]]))
      .digest("hex");
    const session = scope.credentialSessionId(GEMINI_WEB_PROVIDER, keyHash);
    const initial = await registry.getApiKeyWithCredentialForProvider(GEMINI_WEB_PROVIDER, session, {
      modelId: model.id,
      baseUrl: model.baseUrl,
      signal: request.signal,
    });
    if (!initial?.apiKey) {
      return failureResponse(
        401,
        "No signed-in Gemini Web account is configured. Run gemini-web-login.mjs to sign in with your browser.",
      );
    }

    const metaByKey = new Map();
    const remember = (entry) => {
      if (entry && typeof entry === "object" && typeof entry.apiKey === "string") {
        metaByKey.set(entry.apiKey, entry);
      }
      return entry;
    };
    remember(initial);
    const resolveKey = registry.resolver(model, session);
    const resolver = seedApiKeyResolver(initial, async (context) => remember(await resolveKey(context)));

    const controller = new AbortController();
    const onAbort = () => controller.abort(request.signal.reason);
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
    const release = scope.retain();
    let finished = false;
    let activeRow;
    let activeHandle;
    const finish = () => {
      if (finished) return;
      finished = true;
      controller.abort();
      request.signal.removeEventListener("abort", onAbort);
      release();
      if (activeRow && activeHandle) void catalog.syncRotatedCookies(activeRow, activeHandle);
    };

    const observer = observeTurn(model);
    const trace = traceContext.getStore();
    trace?.write("resolved_route", {
      model: body.model,
      provider: model.provider,
      api: model.api,
      upstreamModel: model.id,
      rawHandoffEligible: false,
    });

    let failure;
    try {
      const response = await withAuth(resolver, async (apiKey) => {
        const meta = metaByKey.get(apiKey);
        const row = meta?.credentialId != null
          ? storage.credentials.list(GEMINI_WEB_PROVIDER).find((item) => item.id === meta.credentialId)
          : catalog.activeRows().find((item) => item.credential?.access === apiKey);
        const decoded = decodeGeminiWebCredential(apiKey);
        const handleId = geminiWebHandle(
          row?.credential ?? meta?.oauthIdentity ?? { accountId: session },
          row?.id ?? meta?.credentialId,
        );
        activeRow = row;
        activeHandle = handleId;

        const deadline = setTimeout(
          () => controller.abort(new Error("The Gemini Web turn timed out.")),
          settings.headerTimeoutMs,
        );
        try {
          observer.onContact?.(new URL("https://gemini.google.com/"));
          trace?.write("upstream_request", { url: "unix://zproxy-gemini-web/chat", method: "POST", model: model.id });
          const currentWorker = getWorker();
          let reply = await currentWorker.chat({
            account: accountPayload(settings, handleId, decoded),
            model: model.id,
            messages: prepared.messages,
            ...(prepared.reasoningEffort ? { reasoning_effort: prepared.reasoningEffort } : {}),
            ...(prepared.turnDirective ? { turn_directive: prepared.turnDirective } : {}),
            include_usage: prepared.includeUsage,
            ...(settings.continueSession ? {
              continue_session: true,
              session_ttl_ms: settings.sessionTtlMs,
              session_scope: scope.name,
              ...(prepared.continuationToolCatalog ? { continuation_tool_catalog: prepared.continuationToolCatalog } : {}),
              ...(prepared.resumeKey ? { resume_key: prepared.resumeKey } : {}),
              ...(prepared.resumeCandidates.length > 0 ? { resume_candidates: prepared.resumeCandidates } : {}),
            } : {}),
            ...(prepared.useXmlDecode ? { client_tools: true } : {}),
          }, { signal: controller.signal });

          if (reply.ok && /text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
            const bindAlias =
              settings.continueSession && prepared.useXmlDecode && typeof currentWorker.bindSession === "function"
                ? async ({ turnId, text }) => {
                    try {
                      const variants = canonicalXmlAssistantReplies(text, model.id, prepared.activeTools, prepared.allTools);
                      const canonicalKeys = [...new Set(
                        variants.map((variantText) => hashWorkerHistory([
                          ...prepared.messages,
                          { role: "assistant", content: variantText },
                        ])),
                      )];
                      if (canonicalKeys.length === 0) return;
                      await currentWorker.bindSession({
                        turnId,
                        handle: handleId,
                        sessionScope: scope.name,
                        key: canonicalKeys[0],
                        keys: canonicalKeys,
                        sessionTtlMs: settings.sessionTtlMs,
                      });
                    } catch {}
                  }
                : undefined;
            if (reply.body) reply = guardDialectStream(reply, bindAlias);
            const checked = await admit(reply, controller.signal, settings.headerTimeoutMs, undefined, observer.classifyError);
            if (checked.error) reply = checked.error;
            else reply = checked.response;
          }
          if (reply.ok) {
            if (!/text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
              await reply.body?.cancel();
              throw new Error("The Gemini Web worker did not return an event stream.");
            }
            if (row) void catalog.syncRotatedCookies(row, handleId);
            return reply;
          }
          if (row) void catalog.syncRotatedCookies(row, handleId);
          const rejected = await rejectedResponse(reply, controller.signal, settings.headerTimeoutMs);
          const detail = extractErrorText(rejected.text, MAX_ERROR_DETAIL_CHARS);
          const type = reply.status === 401 ? "authentication_error"
            : reply.status === 429 ? "insufficient_quota"
              : reply.status === 504 ? "upstream_timeout"
                : reply.status < 500 ? "invalid_request_error" : "upstream_error";
          failure = {
            status: reply.status,
            type,
            retryAfter: reply.headers.get("retry-after"),
            ...(detail ? { detail } : {}),
          };
          throw Object.assign(new Error(detail || rejected.text), { status: reply.status, headers: reply.headers });
        } finally {
          clearTimeout(deadline);
        }
      }, { signal: controller.signal, isAuthError: (error) => [401, 403, 429].includes(error?.status) });

      const recordUsage = (usage) => {
        usage.cost = calculateCost(model, usage);
        recordGatewayUsage(storage, model, { installId: scope.name, app: "zproxy" }, usage);
      };

      if (decodeRecipe) {
        const headers = pickSafeHeaders(response.headers, { [PRIVATE_HEADERS.DECODE]: "1" });
        const alias = sanitizeModelAlias(body.model);
        const metadata = {
          decoder: "omp-response",
          version: 2,
          modelAlias: alias,
          requestId: trace?.requestId ?? randomUUID().replaceAll("-", ""),
          attempt: 1,
          isStreaming: body.stream === true,
          recipe: decodeRecipe,
        };
        try {
          const stream = framed(
            metadata,
            response.body,
            finish,
            controller.signal,
            settings.idleTimeoutMs,
            usageTap(recordUsage, "openai-completions"),
          );
          return new Response(stream, { status: response.status, headers });
        } catch (error) {
          await response.body?.cancel().catch(() => {});
          throw error;
        }
      }

      const observed = createUsageTap(response, {
        onUsage(value) {
          const usage = {
            input: value.uncachedInput ?? 0,
            output: value.output ?? 0,
            cacheRead: value.cachedInput ?? 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
          usage.totalTokens = usage.input + usage.output + usage.cacheRead;
          recordUsage(usage);
        },
      });
      const headers = pickSafeHeaders(response.headers, { [PRIVATE_HEADERS.PASSTHROUGH]: "1" });
      if (!observed.body) {
        finish();
        return new Response(null, { status: response.status, headers });
      }
      return new Response(wrapManagedStream(observed.body, {
        onFinish: finish,
        signal: controller.signal,
        idleTimeoutMs: settings.idleTimeoutMs,
        errorMessage: "The Gemini Web response stopped.",
      }), { status: response.status, headers });
    } catch (error) {
      finish();
      const fallback = failure?.status >= 400 && failure.status <= 599
        ? { status: failure.status, type: failure.type, message: failure.detail || "The Gemini Web request failed." }
        : error?.status >= 400 && error.status <= 599
          ? { status: error.status, type: undefined, message: "The Gemini Web request failed." }
          : { status: 502, type: "upstream_error", message: "The Gemini Web request failed." };
      const verdict = failure?.status >= 400 && failure.status <= 599
        ? { status: fallback.status, type: failure.type, message: fallback.message }
        : classifyFailure(error, fallback);
      return failureResponse(verdict.status, verdict.message, { type: verdict.type, retryAfter: failure?.retryAfter });
    }
  };

  return {
    refresh: catalog.refresh,
    handle,
    oauthProvider: catalog.oauthProvider,
    async close() {
      if (closed) return;
      closed = true;
      catalog.close();
      seenCookieVersion.clear();
      if (ownWorker && worker) {
        const current = worker;
        worker = undefined;
        await current.close();
      }
    },
  };
}
