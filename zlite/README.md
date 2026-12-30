# zlite

Minimal local OpenAI-compatible listening endpoint for `mac-hermes/gemini-auto`, trimmed from `PamelaSprin47685ghall/zproxy` with built-in `omp` browser popup OAuth login.

## Endpoints

- `GET /health` — server status, OAuth configuration state, and worker binary check
- `GET /v1/models` — lists `mac-hermes/gemini-auto` and aliases (`auto`, `gemini-default`, `default`)
- `POST /v1/chat/completions` — proxies chat completions via `remote-gemini-remote.mjs` and in-process `decodeUpstream`
- `POST /login` — runs Google OAuth2 PKCE login using omp's built-in non-automation Chromium popup (falls back to system browser)

No API key or F# proxy headers are required on the local listener.

## Usage

```bash
bun install
bun run login   # opens omp Chromium popup for Google OAuth PKCE
bun run start   # listens on http://127.0.0.1:18080
```

## Configuration

- `ZLITE_HOST` / `--host` (default `127.0.0.1`)
- `ZLITE_PORT` / `--port` (default `18080`)
- `ZPROXY_GEMINI_REMOTE_BIN` (default `./bin/zproxy-gemini-remote`)
- `ZPROXY_AUTH_DB` (default `~/.omp/agent/agent.db`)

## Source layout and branches

zlite lives in the zproxy repository under `zlite/`, on two branches, one per deployment flavor:

- `zlite/standalone`: standalone single-binary zlite (HKG0 `/opt/zlite/zlite`).
- `zlite/hnd-node`: Node "hnd" bundle (HND0 `zlite-hnd.service`, `/opt/zlite-hnd/hnd-node.mjs`).

Both branches share the same `zlite/` source. `server.mjs` imports the HND runtime, so the
`lib/hnd*.mjs` files are part of both builds; HND mode is only enabled by `ZLITE_HND_MODE=1`
or `ZLITE_MODE=hnd`.

### Gemini worker is built from source

The Go worker `zproxy-gemini-remote` is built at build time by `scripts/build-worker.mjs`:

- overlay: `plugins/omp/gemini-remote` from the same commit of this repository;
- upstream protocol library: `gemini-desktop-linux` at the commit pinned in `zlite/worker-pin.json`
  (`78fc480f7d19ccd1f323b7bfffd4c76a758b812e`), fetched into `build/upstream/` (or pass an existing
  snapshot with `ZLITE_WORKER_UPSTREAM_DIR`);
- toolchain: the official Go `go1.27.5` release (`goRelease` in `zlite/worker-pin.json`). The build
  checks the full release string and rejects distribution rebuilds such as `go1.27.5-X:nodwarf5`
  (the kw10022 system `/usr/bin/go`), which produce a different binary. If `go` on PATH is not the
  official release, set `ZLITE_GO`, e.g. on kw10022
  `ZLITE_GO=$HOME/.local/src/zproxy/artifacts/cache/go-1.27.5/bin/go`. A non-empty `GOEXPERIMENT` is rejected too.

No prebuilt worker is committed. `bin/`, `build/`, `dist/` and `node_modules/` are ignored.
The build fails if the worker lacks `cumulativeSnapshotDelta`, and fails if the linux-x64 worker
sha256 differs from the pinned `030ac878…e122`. Any previous worker output is deleted before
compiling, so a failed build never leaves a stale binary behind. This prevents a stale loose worker binary from
silently shipping again (the cause of the HND0 truncation regression).

### Dependencies

```bash
cd zlite
bun install --frozen-lockfile   # bun.lock
bun scripts/slim-omp.mjs        # stub pi-natives and prune unreachable packages
```

Byte-identical output was verified with Bun `1.4.3`.

## Build and deploy: standalone single binary (HKG0)

```bash
cd zlite
bun install --frozen-lockfile && bun scripts/slim-omp.mjs
bun scripts/build-release.mjs linux-x64     # builds the worker from source, embeds it
sha256sum dist/zlite-linux-x64
```

Deploy to HKG0 (stop/replace/start only when no request is in flight):

```bash
scp dist/zlite-linux-x64 root@HKG0:/opt/zlite/zlite.new
ssh root@HKG0 'install -m 0755 /opt/zlite/zlite.new /opt/zlite/zlite && rm /opt/zlite/zlite.new && systemctl restart zlite'
```

Other targets (`linux-arm64`, `darwin-x64`, `darwin-arm64`, `windows-x64`) are also built by
`bun scripts/build-release.mjs`; their workers are built from the same pinned source.
