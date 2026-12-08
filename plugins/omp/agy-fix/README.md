# agy-fix

Standalone `omp` extension fixing Antigravity CLI (`antigravity-cli`) provider limitations in-process without modifying `omp` or writing to `agy`'s internal SQLite tables:

1. **In-process system-prompt demotion (zproxy `agy-shim` replacement)** — strips `_meta.antigravity.systemPrompt.append` on `session/new`, `session/load`, `session/resume`, and `session/fork`, and merges `<developer>\n...\n</developer>\u0000\uFEFF<user text>` directly into the first user text block on `session/new`'s first prompt (keeping block/message count unchanged). Users with `agy-fix` installed can remove `PI_AGY_PATH=/usr/local/bin/agy-shim` and uninstall `agy-shim` completely. If `PI_AGY_PATH` still points to `agy-shim`, `agy-fix` bypasses it automatically and launches the real managed `agy` binary directly.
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
- `AGY_FIX_LOG=/path/to/file.log` — write one diagnostic line per rewrite.
