// Route OMP server outbound HTTP/HTTPS requests through the F# HTTP/3 egress relay socket.

export const EGRESS_URL_HEADER = "x-zproxy-egress-url";
export const EGRESS_ERROR_HEADER = "x-zproxy-egress-error";
const EGRESS_ENDPOINT = "http://egress.local/egress";
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function shouldBypassEgress(target) {
  let url;
  try {
    url = target instanceof URL ? target : new URL(String(target));
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost")
  ) {
    return true;
  }
  return false;
}

function resolveTargetUrl(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return String(input);
}

function mergeHeaders(input, initHeaders) {
  const headers = new Headers();
  if (input instanceof Request) {
    input.headers.forEach((value, key) => headers.append(key, value));
  }
  if (initHeaders !== undefined) {
    const incoming = new Headers(initHeaders);
    incoming.forEach((value, key) => headers.set(key, value));
  }
  headers.delete("host");
  headers.delete("connection");
  headers.delete("keep-alive");
  headers.delete("proxy-connection");
  return headers;
}

export function createEgressFetch(egressSocket, { nativeFetch = globalThis.fetch } = {}) {
  if (typeof egressSocket !== "string" || egressSocket.length === 0) {
    throw new Error("An absolute egress socket path is required.");
  }

  return async function egressFetch(input, init) {
    if (init && typeof init === "object" && "unix" in init && init.unix) {
      return nativeFetch(input, init);
    }

    const initialUrl = resolveTargetUrl(input);
    if (shouldBypassEgress(initialUrl)) {
      return nativeFetch(input, init);
    }

    let currentUrl = initialUrl;
    let method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const headers = mergeHeaders(input, init?.headers);
    let body = init?.body !== undefined
      ? init.body
      : (input instanceof Request && method !== "GET" && method !== "HEAD" ? input.body : undefined);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : "follow");
    const hasDecompress = init && typeof init === "object" && "decompress" in init;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (shouldBypassEgress(currentUrl)) {
        return nativeFetch(currentUrl, {
          method,
          headers,
          body: method === "GET" || method === "HEAD" ? undefined : body,
          signal,
          redirect: redirectMode,
        });
      }

      const relayHeaders = new Headers(headers);
      relayHeaders.set(EGRESS_URL_HEADER, currentUrl);

      const relayInit = {
        unix: egressSocket,
        method,
        headers: relayHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        signal,
        redirect: "manual",
      };
      if (hasDecompress) relayInit.decompress = init.decompress;

      const response = await nativeFetch(EGRESS_ENDPOINT, relayInit);
      const egressError = response.headers.get(EGRESS_ERROR_HEADER);
      if (egressError) {
        try { await response.body?.cancel(); } catch {}
        throw new TypeError(`Egress relay failed: ${egressError}`);
      }

      const location = response.headers.get("location");
      if (!REDIRECT_STATUSES.has(response.status) || !location) {
        return response;
      }

      if (redirectMode === "manual") {
        return response;
      }
      if (redirectMode === "error") {
        try { await response.body?.cancel(); } catch {}
        throw new TypeError("Redirect not allowed.");
      }

      if (hop === MAX_REDIRECTS) {
        try { await response.body?.cancel(); } catch {}
        throw new TypeError("Maximum redirect count exceeded.");
      }

      const previousOrigin = new URL(currentUrl).origin;
      const nextUrl = new URL(location, currentUrl).toString();
      const nextOrigin = new URL(nextUrl).origin;
      try { await response.body?.cancel(); } catch {}

      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
        headers.delete("content-length");
      }
      if (nextOrigin !== previousOrigin) {
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("proxy-authorization");
      }
      currentUrl = nextUrl;
    }

    throw new TypeError("Maximum redirect count exceeded.");
  };
}

export function installGlobalEgressFetch(egressSocket) {
  const nativeFetch = globalThis.fetch;
  const egressFetch = createEgressFetch(egressSocket, { nativeFetch });
  globalThis.fetch = egressFetch;
  return {
    egressFetch,
    restore() {
      if (globalThis.fetch === egressFetch) {
        globalThis.fetch = nativeFetch;
      }
    },
  };
}

