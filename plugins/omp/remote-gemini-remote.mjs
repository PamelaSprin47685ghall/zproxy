// Remote Gemini Remote provider: OMP owns accounts, refresh, model discovery,
// routing, usage, and XML tool-dialect encoding while the slim static Go worker
// owns only the upstream Robin gRPC + Scotty protocol layer.
import { createHash, randomUUID } from "node:crypto";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { recordGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/dispatch";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { resolveVariantCredentials } from "./features/gemini-common/credentials.mjs";
import { createChannelSessionDriver, dispatchWorkerTurn } from "./features/gemini-common/session-driver.mjs";
import { descriptorFor, serializeRecipe } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { createGeminiRemoteCatalog } from "./features/gemini-remote/catalog.mjs";
import { accountPayload, normalizeGeminiRemoteConfig, ROBIN_BASE_URL } from "./features/gemini-remote/config.mjs";
import {
  canonicalXmlAssistantReplies,
  guardDialectStream,
  guardNativeStream,
  hashNativeWorkerHistory,
  hashWorkerHistory,
  prepareGeminiRemoteRequest,
} from "./features/gemini-remote/request.mjs";
import {
  GEMINI_REMOTE_PROVIDER,
  decodeGeminiRemoteCredential,
  geminiRemoteHandle,
} from "./gemini-remote-auth.mjs";
import { createGeminiRemoteWorker, hasGeminiRemoteBinary } from "./gemini-remote-worker.mjs";
import { classifyThrownError, extractErrorText, MAX_ERROR_DETAIL_CHARS, openaiErrorResponse } from "./lib/errors.mjs";
import { getGeminiVariant } from "./lib/gemini-variants.mjs";
import { pickSafeHeaders, PRIVATE_HEADERS, sanitizeModelAlias } from "./lib/headers.mjs";
import { wrapManagedStream } from "./lib/streams.mjs";
import { GEMINI_REMOTE_INLINE_LIMITS } from "./lib/replay-chunker.mjs";
import { createByteUsageTap as usageTap, createUsageTap } from "./lib/usage.mjs";
import { admit, framed, rejectedResponse } from "./remote-handoff.mjs";
import { traceContext } from "./trace.mjs";

export { guardNativeStream, hashNativeWorkerHistory, prepareGeminiRemoteRequest };

function failureResponse(status, message, { type, retryAfter } = {}) {
  return openaiErrorResponse(status, message, { type, retryAfter });
}

function classifyFailure(error, fallback) {
  return classifyThrownError(error, {
    ...fallback,
    timeoutMessage: "The Gemini Remote turn exceeded its deadline.",
    overflowMessage: "The Gemini Remote conversation exceeds the model context window.",
  });
}

export function createRemoteGeminiRemote({
  config,
  storage,
  registry,
  resolveModel,
  observeTurn = () => ({}),
  worker: injectedWorker,
}) {
  const settings = normalizeGeminiRemoteConfig(config.geminiRemote);
  const sessionDriver = createChannelSessionDriver({ defaultTtlMs: settings.sessionTtlMs });
  const fallbackCreds = { clientId: settings.clientId, clientSecret: settings.clientSecret };
  let worker = injectedWorker;
  const ownWorker = !injectedWorker;
  const seenTokenVersion = new Map();
  let closed = false;

  const getWorker = () => {
    if (closed) throw new Error("Gemini Remote bridge is closed.");
    if (!worker) {
      worker = createGeminiRemoteWorker({
        binary: settings.binary,
        onExit: () => {
          if (!closed) {
            process.stderr.write("zproxy-gemini-remote worker exited unexpectedly; it will restart on the next request.\n");
            worker = undefined;
            seenTokenVersion.clear();
          }
        },
      });
    }
    return worker;
  };

  if (settings.mode === "on" && !worker && !hasGeminiRemoteBinary(settings.binary)) {
    throw new Error(
      `Gemini Remote is enabled in remote.json, but ${settings.binary} is missing. Run python3 scripts/prepare-gemini-remote.py first.`,
    );
  }

  const catalog = createGeminiRemoteCatalog({
    config,
    settings,
    storage,
    registry,
    getWorker,
    hasWorker: () => Boolean(worker),
    seenTokenVersion,
    isClosed: () => closed,
    isInjectedWorker: Boolean(injectedWorker),
  });

  const handle = async (request, scope) => {
    if (!catalog.isEnabled()) return undefined;
    const body = await request.clone().json();
    const model = resolveModel(body.model);
    const variant = getGeminiVariant(model?.provider);
    if (!model || variant?.channel !== "mac") return undefined;
    if (scope.completionPath === "/v1/completions") {
      return failureResponse(400, "Gemini Remote requires chat completions (/v1/chat/completions).");
    }
    if (!scope.allows(model)) return failureResponse(403, "The model is not allowed.");

    let prepared;
    try {
      prepared = prepareGeminiRemoteRequest(body, model, {
        toolMode: variant.toolMode,
        scope,
        toolIds: scope?.toolIds,
      });
    }
    catch (error) { return failureResponse(400, error.message); }

    // mac-hermes speaks OMP's Hermes dialect, which deployed clients cannot decode
    // (their recipe whitelist only admits "xml"). The server therefore runs the same
    // official decoder locally and returns plain OpenAI output as passthrough.
    const serverDecode = variant.toolMode === "hermes";
    const useLocalDecode = !serverDecode && (prepared.useXmlDecode || body.stream !== true);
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
        return failureResponse(502, "The Gemini Remote model cannot be decoded locally.");
      }
    }

    const keyHash = createHash("sha256")
      .update(JSON.stringify([model.id, body.prompt_cache_key ?? body.messages?.[0]]))
      .digest("hex");
    const session = scope.credentialSessionId(variant.authProvider, keyHash);
    const { initial, resolver, metaByKey } = await resolveVariantCredentials({
      registry,
      storage,
      authProvider: variant.authProvider,
      model,
      session,
      signal: request.signal,
    });
    if (!initial?.apiKey) {
      return failureResponse(
        401,
        "No signed-in Gemini Remote account is configured. Run gemini-remote-login.mjs to sign in with Google OAuth.",
      );
    }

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
      if (activeRow && activeHandle) void catalog.syncRefreshedTokens(activeRow, activeHandle);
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
          ? storage.credentials.list(GEMINI_REMOTE_PROVIDER).find((item) => item.id === meta.credentialId)
          : catalog.activeRows().find((item) => item.credential?.access === apiKey);
        const decoded = decodeGeminiRemoteCredential(row?.credential ?? apiKey, fallbackCreds);
        const handleId = geminiRemoteHandle(
          row?.credential ?? meta?.oauthIdentity ?? { accountId: session },
          row?.id ?? meta?.credentialId,
        );
        activeRow = row;
        activeHandle = handleId;

        const deadline = setTimeout(
          () => controller.abort(new Error("The Gemini Remote turn timed out.")),
          settings.headerTimeoutMs,
        );
        try {
          observer.onContact?.(new URL(`${ROBIN_BASE_URL}/`));
          trace?.write("upstream_request", { url: "unix://zproxy-gemini-remote/chat", method: "POST", model: model.id });
          const currentWorker = getWorker();
          const isNativeMode = prepared.mode === "native";
          let { reply } = await dispatchWorkerTurn({
            currentWorker,
            controller,
            settings,
            scope,
            model,
            modelAlias: sanitizeModelAlias(body.model),
            prepared,
            account: accountPayload(settings, handleId, decoded),
            handleId,
            sessionDriver,
            native: isNativeMode,
            // Both mac-native and mac-xml run strictly under AgentTask=true.
            // Oversized prompts must still be boundedly chunked instead of
            // stuffed into a single turn (Robin drops/greets on >~1 MB single-turn Text).
            safeLimit: isNativeMode
              ? GEMINI_REMOTE_INLINE_LIMITS.inline_safe_limit
              : GEMINI_REMOTE_INLINE_LIMITS.xml_inline_safe_limit,
            chunkBudget: GEMINI_REMOTE_INLINE_LIMITS.inline_chunk_budget,
            xmlSuffixHeader: true,
            canonicalVariantFn: (text) => canonicalXmlAssistantReplies(text, model.id, prepared.activeTools, prepared.allTools, prepared.dialect),
            guardStream: (response) => (isNativeMode
              ? guardNativeStream(response)
              : guardDialectStream(response)),
          });
          if (reply.ok) {
            const checked = await admit(reply, controller.signal, settings.headerTimeoutMs, undefined, observer.classifyError);
            if (checked.error) reply = checked.error;
            else reply = checked.response;
          }
          if (reply.ok) {
            if (!/text\/event-stream/i.test(reply.headers.get("content-type") ?? "")) {
              await reply.body?.cancel();
              throw new Error("The Gemini Remote worker did not return an event stream.");
            }
            if (row) void catalog.syncRefreshedTokens(row, handleId);
            if (serverDecode) {
              const recipe = serializeRecipe(descriptorFor({
                ...model,
                compat: {
                  streamMarkupHealingPattern: null,
                  ...(prepared.useXmlDecode ? { inbandToolDialect: "hermes" } : {}),
                },
              }));
              const decoded = await decodeUpstream({
                path: "/v1/chat/completions",
                request: body,
                recipe,
                body: reply.body,
                status: reply.status,
                headers: [...reply.headers.entries()],
                signal: controller.signal,
              });
              const headers = pickSafeHeaders(decoded.headers, { [PRIVATE_HEADERS.PASSTHROUGH]: "1" });
              if (!decoded.body) {
                finish();
                return new Response(null, { status: decoded.status, headers });
              }
              // decodeUpstream binds its parser to controller.signal; finish() aborts that
              // signal, so it must run only after the decoded body has been fully delivered.
              return new Response(decoded.body.pipeThrough(new TransformStream({
                flush() { setTimeout(finish, 0); },
                cancel() { setTimeout(finish, 0); },
              })), { status: decoded.status, headers });
            }
            return reply;
          }
          if (row) void catalog.syncRefreshedTokens(row, handleId);
          const rejected = await rejectedResponse(reply, controller.signal, settings.headerTimeoutMs);
          const detail = extractErrorText(rejected.text, MAX_ERROR_DETAIL_CHARS);
          const type = reply.status === 401 ? "authentication_error"
            : reply.status === 403 ? "permission_error"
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
        preserveErrorMessage: true,
        errorMessage: prepared.mode === "native"
          ? "The Gemini Remote native stream ended without a terminal event."
          : "The Gemini Remote response stopped.",
      }), { status: response.status, headers });
    } catch (error) {
      finish();
      const fallback = failure?.status >= 400 && failure.status <= 599
        ? { status: failure.status, type: failure.type, message: failure.detail || "The Gemini Remote request failed." }
        : error?.status >= 400 && error.status <= 599
          ? { status: error.status, type: undefined, message: "The Gemini Remote request failed." }
          : { status: 502, type: "upstream_error", message: "The Gemini Remote request failed." };
      const verdict = failure?.status >= 400 && failure.status <= 599
        ? { status: fallback.status, type: failure.type, message: fallback.message }
        : classifyFailure(error, fallback);
      return failureResponse(verdict.status, verdict.message, { type: verdict.type, retryAfter: failure?.retryAfter });
    }
  };

  return {
    isEnabled: catalog.isEnabled,
    refresh: catalog.refresh,
    handle,
    oauthProvider: catalog.oauthProvider,
    async close() {
      if (closed) return;
      closed = true;
      catalog.close();
      seenTokenVersion.clear();
      if (ownWorker && worker) {
        const current = worker;
        worker = undefined;
        await current.close();
      }
    },
  };
}
