# agy-fix

Standalone `omp` extension fixing Antigravity CLI (`antigravity-cli`) provider limitations in-process without modifying `omp` or writing to `agy`'s internal SQLite tables:

1. **In-process system-prompt stripping & omp-plugin-only demotion (zproxy `agy-shim` replacement)** — strips `_meta.antigravity.systemPrompt.append` on `session/new`, `session/load`, `session/resume`, and `session/fork`. Because upstream `agy` actively blocks harness system prompts even inside user messages, ALL built-in `omp` and third-party harness system prompts (`opencode`, `claude-code`, custom clients, etc.) are dropped completely. ONLY `omp` plugin modifications (tracked accurately via `ExtensionRunner.emitBeforeAgentStart` in-process, or extracted from `omp` client payloads on `zproxy`) are merged as `<developer>\n...\n</developer>\u0000\uFEFF<user text>` on `session/new`'s first prompt. Users with `agy-fix` installed can remove `PI_AGY_PATH=/usr/local/bin/agy-shim` and uninstall `agy-shim` completely. If `PI_AGY_PATH` still points to `agy-shim`, `agy-fix` bypasses it automatically and launches the real managed `agy` binary directly.
2. **Dense checkpoints (`#park` + `end_turn`)** — calls `omp`'s own read-only `readConversationCheckpoint` at tool-call (`toolUse`) boundaries in addition to `end_turn`, allowing `omp`'s native `restore` / `forkConversation` to recover arbitrary historical turns whenever `executor_metadata >= 1`.
3. **Official public ACP `session/fork`** — tracks live conversation tips in memory and invokes `agy`'s public ACP `session/fork` (`unstable_forkSession`) to recover immediately on Esc abort, model switches, `/shake`, or `executions === 0` tips with zero SQLite access.
4. **Zero-garbage chunked prefix ingestion** — when cold-starting or switching from another provider (e.g., DeepSeek/Claude/GPT → Gemini) with >140 KB history, packs history into deterministic ≤135 KB atomic-turn chunks (never splitting toolCall/toolResult pairs, zero `1/K` framing, zero `ACK` turns) and pushes intermediate chunks via `prompt` + tight 5ms `retry-cancel` so all chunks land consecutively with zero assistant garbage.
5. **Stateless gateway & concurrency support (`zproxy`)** — content-addressed O(N) prefix matching scoped by `(geminiDir, systemPrompt + tools)` recovers stateless OpenAI/Anthropic clients that send zero `providerPayload` and strip `thinking` blocks, without cross-tenant collisions; overlapping requests on a shared `AgyHost` execute cleanly on isolated ephemeral hosts instead of crashing with `"already running"`.

## Install

```bash
omp plugin link /home/kunweiz/Desktop/vibe/agy-fix
```

## Uninstalling `agy-shim`

Once `agy-fix` is linked, remove `PI_AGY_PATH=/usr/local/bin/agy-shim` from `~/.env` and `~/.omp/.env` (or `~/private/omp/.env`), then optionally remove `/usr/local/bin/agy-shim`.

## Environment Flags

- `AGY_FIX_OFF=1` — disable the entire extension.
- `AGY_FIX_DEMOTE_SYSTEM=0` (or `AGY_SHIM_OFF=1`) — disable system-prompt demotion while keeping checkpoint/fork/chunking active.
- `AGY_FIX_KEEP_OMP_SYSTEM=1` — opt out of stripping `omp`'s built-in system prompt (demote the full prompt instead of plugin-only delta).
- `AGY_FIX_LOG=/path/to/file.log` — write one diagnostic line per rewrite.
- `AGY_MAX_ACTIVE` (or `AGY_MAX_CONCURRENT`) — override maximum concurrent `agy` steps (auto-scaled from `os.totalmem()` by default, e.g. `3` on a 2 GiB VPS, `32` on ≥16 GiB hosts).
- `AGY_MAX_LIVE` — override maximum resident `agy` subprocesses (`>= AGY_MAX_ACTIVE`; LRU evicts idle `end_turn` hosts first, then parked `toolUse` hosts).
- `AGY_IDLE_STOP_MS` / `AGY_PARKED_STOP_MS` — override idle (`end_turn`) and abandoned parked (`toolUse`) subprocess retirement timeouts.
- `AGY_MAX_TIP_TEXT_BYTES` — cap raw transcript text bytes retained in `tipRegistry` while keeping all SHA-256 digests intact.
- `AGY_GOMEMLIMIT` / `AGY_GOGC` — override Go runtime `GOMEMLIMIT` / `GOGC` passed to spawned `agy` children (defaults to `140MiB` / `50` on ≤4 GiB hosts; unset on larger hosts).
- `AGY_CONVERSATION_TTL_MS` — optional TTL (ms) for background cleanup of expired conversation DBs and superseded `agy` binaries (`0` disables; `zproxy` daemon defaults to 24h).
- `AGY_MAX_DISK_BYTES` / `AGY_MIN_FREE_BYTES` — when background disk GC is active, cap total `antigravity-cli` conversation/brain/log bytes via LRU eviction (`512 MiB` on ≤4 GiB hosts, `1 GiB` on larger hosts) and enforce a minimum free filesystem space floor (`1 GiB` / `2 GiB`).
- `AGY_KEEP_FILE_LOGS=1` / `AGY_ENABLE_TELEMETRY=1` — opt back into `agy` ACP server log files or telemetry (`agy-fix` passes `--log-file /dev/null --disable-telemetry` by default).
