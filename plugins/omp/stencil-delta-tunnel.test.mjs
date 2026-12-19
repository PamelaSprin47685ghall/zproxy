import { describe, expect, test } from "bun:test";
import { tunnelZstdSupported } from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";
import { DeltaTunnelSessions } from "@oh-my-pi/pi-ai/providers/delta-tunnel-session";
import { tunnelFetch } from "@oh-my-pi/pi-ai/utils/tunnel-fetch";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { validateConfig } from "./remote-config.mjs";

describe("Stage 1 Stencil delta tunnel (DRY vendor/omp)", () => {
  test("supportsDeltaTunnel policy & stencilCloudTunnelUrl target Stencil Cloud", () => {
    const model = {
      id: "deepseek/deepseek-v4.1-flash",
      provider: "stencil",
      api: "openai-completions",
      baseUrl: "https://cloud.stencil.so/v1",
    };
    expect(resolveCatalogPolicy(model).supportsDeltaTunnel).toBe(true);
    expect(stencilCloudTunnelUrl(model.baseUrl)).toBe("https://cloud.stencil.so/v1/tunnel");
    expect(tunnelZstdSupported()).toBe(true);
  });

  test("validateConfig accepts stencilDeltaTunnel boolean and rejects non-boolean", () => {
    const ok = validateConfig({ version: 1, authDatabase: "./auth.db", stencilDeltaTunnel: false }, "/tmp");
    expect(ok.stencilDeltaTunnel).toBe(false);
    expect(() => validateConfig({ version: 1, authDatabase: "./auth.db", stencilDeltaTunnel: "yes" }, "/tmp")).toThrow(
      /stencilDeltaTunnel/,
    );
  });

  test("tunnelFetch gracefully falls back to H3 base fetch when WebSocket upgrade is refused", async () => {
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response("upgrade refused", { status: 404 });
      },
    });
    const sessions = new DeltaTunnelSessions();
    let baseCalled = 0;
    const baseFetch = async (_input, _init) => {
      baseCalled += 1;
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    try {
      const origin = `http://127.0.0.1:${server.port}`;
      const wrapped = tunnelFetch(baseFetch, { url: `${origin}/v1/tunnel`, sessionId: "sess-fallback-1" }, sessions);
      const res = await wrapped(`${origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": "sess-fallback-1" },
        body: JSON.stringify({ model: "deepseek/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("[DONE]");
      expect(baseCalled).toBe(1);
    } finally {
      sessions.close();
      server.stop(true);
    }
  });
});
