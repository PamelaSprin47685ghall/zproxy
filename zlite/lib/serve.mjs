import http from "node:http";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function isBunRuntime() {
  return typeof process !== "undefined"
    && Boolean(process.versions)
    && typeof process.versions.bun === "string";
}

/**
 * Start a Fetch-style HTTP server on Bun.serve or Node's node:http.
 * Node path supports streaming responses (SSE) and client-abort propagation.
 */
export async function serveFetch({ hostname = "0.0.0.0", port = 0, idleTimeout = 0, fetch: fetchHandler }) {
  if (isBunRuntime() && typeof Bun !== "undefined" && typeof Bun.serve === "function") {
    return Bun.serve({ hostname, port, idleTimeout, fetch: fetchHandler });
  }

  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    req.once("aborted", () => controller.abort(new Error("client aborted")));
    res.once("close", () => {
      if (!res.writableEnded) controller.abort(new Error("connection closed"));
    });

    try {
      const hostHeader = req.headers.host
        || `${hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname}:${port}`;
      const requestUrl = `http://${hostHeader}${req.url || "/"}`;
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower) || lower === "content-length" || lower === "host") continue;
        if (Array.isArray(value)) for (const item of value) headers.append(key, item);
        else headers.set(key, value);
      }

      const method = (req.method || "GET").toUpperCase();
      let body;
      if (method !== "GET" && method !== "HEAD") {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        if (chunks.length) body = Buffer.concat(chunks);
      }
      const request = new Request(requestUrl, { method, headers, body, signal: controller.signal });
      const response = await fetchHandler(request);

      res.statusCode = response.status;
      if (response.statusText) res.statusMessage = response.statusText;
      const setCookies = typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [];
      for (const [key, value] of response.headers.entries()) {
        const lower = key.toLowerCase();
        if (lower === "set-cookie" || HOP_BY_HOP.has(lower)) continue;
        res.setHeader(key, value);
      }
      if (setCookies.length) res.setHeader("set-cookie", setCookies);

      if (method === "HEAD" || !response.body) {
        res.end();
        return;
      }

      const reader = response.body.getReader();
      res.flushHeaders?.();
      let clientClosed = false;
      res.once("close", () => {
        if (!res.writableEnded) {
          clientClosed = true;
          void reader.cancel().catch(() => {});
        }
      });

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || clientClosed) break;
          if (!res.write(Buffer.from(value))) {
            await new Promise((resolve) => {
              const onDrain = () => { res.off("close", onClose); resolve(); };
              const onClose = () => { res.off("drain", onDrain); resolve(); };
              res.once("drain", onDrain);
              res.once("close", onClose);
            });
          }
        }
        if (!clientClosed) res.end();
      } catch (error) {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.end("Bad Gateway");
        } else {
          res.destroy(error);
        }
      }
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: { message: "Internal server error" } }));
      } else {
        res.destroy(error);
      }
    }
  });

  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, hostname, resolve);
  });
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  return {
    port: actualPort,
    hostname,
    stop() {
      try { server.closeAllConnections?.(); } catch {}
      try { server.close(); } catch {}
    },
  };
}
