# agy-fix

Standalone `omp` extension fixing Antigravity CLI (`antigravity-cli`) provider limitations in-process without modifying `omp` or writing to `agy`'s internal SQLite tables:

1. **Default XML tool dialect for `agy` (`antigravity-acp`) — standard tools downstream on `zproxy`** — in `omp` CLI, defaults `tools.format = "auto"` to `"xml"` strictly for `antigravity-acp` models via `AsyncLocalStorage` (zero cross-agent leak, honoring explicit `tools.format`, `PI_DIALECT`, or `AGY_FIX_XML_DIALECT=0`). Inside `zproxy`, installs a `setProviderHooks("antigravity-cli", { stream })` bridge (sharing the XML codec with `remote-gemini-web.mjs`) so downstream clients keep using standard OpenAI/Anthropic `tools[]` while `omp -> agy` runs in XML mode and parses `<invoke>` back to standard `toolCall` events with Turn-N canonicalization for live resume and KV cache hits.
2. **In-process system-prompt stripping, omp-plugin-only demotion & post-`agy`-compaction XML `<tools>` recovery** — strips `_meta.antigravity.systemPrompt.append` on `session/new`, `session/load`, `session/resume`, and `session/fork`. ALL built-in `omp` and third-party harness system prompts (`opencode`, `claude-code`, custom clients, etc.) are dropped completely; ONLY `omp` plugin additions and XML `<tools>` definitions are merged as `<developer>\n...\n</developer>\u0000\uFEFF<user text>`. Automatically detects `agy` internal checkpoints (`step_type = 23`), usage drops, dynamic toolset changes, or imminent `max_token_limit` crossings to re-inject `<developer>` + `<tools>` so the model never believes no tools are available.
3. **Accurate `omp`-first compaction coordination (zero official `agy` mutation)** — leaves `agy` official flags/behavior untouched, supplies verified per-model `max_token_limit` values (`512,000` for Gemini 4 Neon/Hydrogen/Carbon, `840,000` for Claude Opus/Sonnet 5.5) plus live read-only `gen_metadata` discovery on Turn 1 to `omp`'s `compaction.modelThresholds`, and forces a fresh `agy` `session/new` after any `omp` compaction (`shake`, `spotlight`, `smolscan`, `handoff`, `soft`, `snapcompact`).
4. **Dense checkpoints (`end_turn`) & official public ACP `session/fork`** — calls `omp`'s own read-only `readConversationCheckpoint` at completed turn boundaries and invokes `agy`'s public ACP `session/fork` (`unstable_forkSession`) to recover immediately on Esc abort or model switches with zero SQLite writes.
5. **Zero-garbage chunked prefix ingestion** — when cold-starting or switching from another provider with >140 KB history, packs history into deterministic ≤135 KB atomic-turn chunks (never splitting toolCall/toolResult pairs, zero `1/K` framing, zero `ACK` turns) and pushes intermediate chunks via `prompt` + tight retry-cancel so all chunks land consecutively with zero assistant garbage.
6. **Stateless gateway, concurrency & bounded memory/disk governance (`zproxy`)** — content-addressed O(N) prefix matching scoped by `(geminiDir, systemPrompt + tools)` recovers stateless OpenAI/Anthropic clients without cross-tenant collisions; overlapping requests execute on isolated ephemeral hosts; process governor and disk GC bound subprocess RSS and disk usage.

## Install

```bash
omp plugin link /home/kunweiz/Desktop/vibe/agy-fix
```

## Opus 5.5 tools

- Direct OMP: `tools.format: native` keeps the standard ACP/MCP tools and results. `tools.format: xml` lets OMP encode and decode its own XML. The extension still defaults `auto` to XML, but does not apply the gateway converter a second time inside the Opus Agent.
- Through zproxy: standard OpenAI `tools` on the AGY Opus 5.5 route default to native ACP/MCP. Repeat the same `tools` catalog when returning a native tool result so the parked ACP call can receive it. An OMP client that already encoded XML sends no standard `tools`; its XML and tool results stay textual and it owns the decode. Do not mix the rendered OMP XML tool catalog with a standard `tools` list on the same request.
- To translate standard OpenAI tools to XML on the **server** instead, set `AGY_FIX_OPUS_55_TOOL_FORMAT=xml` on the zproxy server. Use this mode for explicit `tool_choice: required` or a named tool, which AGY ACP's native adapter cannot enforce. Keep the chosen mode for the whole conversation. The global `AGY_FIX_XML_DIALECT=0` still disables the server-side XML bridge. These Opus rules do not change AGY Gemini or Gemini Web.

## Uninstalling `agy-shim`

Once `agy-fix` is linked, remove `PI_AGY_PATH=/usr/local/bin/agy-shim` from `~/.env` and `~/.omp/.env` (or `~/private/omp/.env`), then optionally remove `/usr/local/bin/agy-shim`.

## Environment Flags

- `AGY_FIX_OFF=1` — disable the entire extension.
- `AGY_FIX_XML_DIALECT=0` — disable defaulting `antigravity-acp` models (and the `zproxy` XML provider bridge) to the `xml` in-band tool dialect.
- `AGY_FIX_DEMOTE_SYSTEM=0` (or `AGY_SHIM_OFF=1`) — disable system-prompt demotion while keeping checkpoint/fork/chunking active.
- `AGY_FIX_KEEP_OMP_SYSTEM=1` — opt out of stripping `omp`'s built-in system prompt (demote the full prompt instead of plugin-only delta).
- `AGY_FIX_LOG=/path/to/file.log` — write one diagnostic line per rewrite.
- `AGY_MAX_ACTIVE` (or `AGY_MAX_CONCURRENT`) — override maximum concurrent `agy` steps (auto-scaled from `os.totalmem()` by default, e.g. `7` on a 2 GiB VPS, `32` on ≥16 GiB hosts).
- `AGY_MAX_LIVE` — override maximum resident `agy` subprocesses (`>= AGY_MAX_ACTIVE`; LRU evicts idle `end_turn` hosts first, then parked `toolUse` hosts).
- `AGY_IDLE_STOP_MS` / `AGY_PARKED_STOP_MS` — override idle (`end_turn`) and abandoned parked (`toolUse`) subprocess retirement timeouts.
- `AGY_MAX_TIP_TEXT_BYTES` — cap raw transcript text bytes retained in `tipRegistry` while keeping all SHA-256 digests intact.
- `AGY_GOMEMLIMIT` / `AGY_GOGC` — override Go runtime `GOMEMLIMIT` / `GOGC` passed to spawned `agy` children (defaults to `140MiB` / `50` on ≤4 GiB hosts; unset on larger hosts).
- `AGY_CONVERSATION_TTL_MS` — optional TTL (ms) for background cleanup of expired conversation DBs and superseded `agy` binaries (`0` disables; `zproxy` daemon defaults to 24h).
- `AGY_MAX_DISK_BYTES` / `AGY_MIN_FREE_BYTES` — when background disk GC is active, cap total `antigravity-cli` conversation/brain/log bytes via LRU eviction (`512 MiB` on ≤4 GiB hosts, `1 GiB` on larger hosts) and enforce a minimum free filesystem space floor (`1 GiB` / `2 GiB`).
- `AGY_KEEP_FILE_LOGS=1` / `AGY_ENABLE_TELEMETRY=1` — opt back into `agy` ACP server log files or telemetry (`agy-fix` passes `--log-file /dev/null --disable-telemetry` by default).
