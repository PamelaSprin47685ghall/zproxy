# Gemini Remote 接入指南

zproxy 通过**薄静态 Go worker** 把 [KyongSik-Yoon/gemini-desktop-linux](https://github.com/KyongSik-Yoon/gemini-desktop-linux) 的 Robin gRPC Protobuf 与 Scotty 上传包作为协议库使用，直接提供 `gemini-remote/<model>` 补全接口。账号存储、多账号选号、OAuth Token 自动刷新回写、动态模型发现与用量统计都走 OMP 原生 `agent.db`（`AuthStorage` / `ModelRegistry`），**与 Gemini Web 及其他厂商保持一致**。

同一套 Gemini Remote 账号同时注册两个并行 provider，可各自独立调用、互不覆盖：

- **`gemini-remote/<model>`（XML 工具模式，兼容现有调用）**：由 **zproxy 内置的 OMP XML dialect** 透明完成；上游始终走 `AgentTask=false`、`ProcessQuery`，不触发服务端 macOS Desktop Agent 系统提示与内置工具注入；远端 OMP 将标准 OpenAI `tools`/`tool_calls`/`role: "tool"` 编为 XML 发给 `zproxy-gemini-remote`，本地 OMP 解码器（`x-zproxy-decode: 1`、`inbandToolDialect: "xml"`）把 XML 调用还原为标准 OpenAI `tool_calls` 与 `finish_reason: "tool_calls"`。调用侧走正常原生工具即可，无需配置 `PI_DIALECT`。
- **`gemini-native/<model>`（Robin 原生 AgentTask + MCP 工具桥）**：与 `gemini-remote/<model>` 并行存在、共享同一批 `gemini-remote` OAuth 账号。仿照 `agy` 的 park/resume 思路，但不依赖本地 MCP server，也不调用 `RegisterDevice`。worker 在 `ProcessQuery` 中启用 `AgentTask=true`、`TargetIsLocalSession=true` 并动态内联 `TargetDesktopInfoRaw`：只声明 `list_mcp` / `execute_mcp` 两个协议桥工具，将桌面内置工具声明置空、通过 `AGENTS.md` bootstrap 明确禁用内置工具，并把请求里的 `tools[]` 注册为虚拟 MCP server `"omp"` 的工具；模型调用 `list_mcp` 时 worker 在内部返回带完整 JSON Schema 的工具清单，调用 `execute_mcp(ServerName="omp", ToolName=..., Arguments={...})` 时向 `ExecuteRemoteTools` 双向流 park 并在下游输出标准 OpenAI `tool_calls`（`finish_reason: "tool_calls"`）；下一轮 `/chat` 携带 `role: "tool"` 结果时复用同一停泊的双向流继续生成。若模型误调用 `run_command`/`read_file` 等桌面内置工具，worker 立即以错误结果拒绝并引导回 `execute_mcp`，绝不在代理机上执行。native 模式流式直接透传（`x-zproxy-passthrough: 1`），非流式走无 XML 方言的本地解码；停泊轮次有 TTL 限制并在完成/过期/关闭时释放对话锁与双向流。

## 为什么采用精简库包装而非完整上游二进制

- **零 fork、清晰隔离上游与自有代码**：上游源码由 `scripts/prepare-gemini-remote.py` 快照到 `plugins/omp/vendor/gemini-desktop-linux/`（已 `.gitignore`，不入库，零补丁）。自有包装代码集中在 `plugins/omp/gemini-remote/cmd/zproxy-gemini-remote/`，构建脚本在临时工作区组合并硬断言绝不覆盖上游文件。
- **只链接协议编解码与媒体上传层**：仅导入 `internal/proto`、`internal/scotty` 与 `golang.org/x/net/http2`，并在自有代码中内建多账号纯内存 HTTP/2 gRPC 客户端、OAuth2 刷新 singleflight 与轻量 TOS 编解码。
- **彻底裁剪冗余组件与磁盘耦合**：门禁硬禁止链接 `internal/robin`、`internal/auth`、`internal/config`、`internal/tools`、`internal/cua`、`internal/mcp`、`internal/daemon`、`internal/localapi` 与 `internal/punctual`。产出 `CGO_ENABLED=0` 静态 Linux ELF `plugins/omp/bin/zproxy-gemini-remote`，经私有 `0600` Unix socket 由远端 OMP 托管，永不读写 `~/.config/gemini-remote/`。

## 1. 构建精简静态 worker

```sh
python3 scripts/prepare-omp.py
python3 scripts/prepare-gemini-remote.py
```

支持 `--go PATH` 复用本机 Go、`--source PATH` 复用本地检出仓库（如 `~/.local/src/gemini-desktop-linux`）、`--target linux-arm64` 交叉编译，并产出 `plugins/omp/bin/zproxy-gemini-remote`、`zproxy-gemini-remote.bundle.json` 与 `zproxy-gemini-remote-licenses/`。

## 2. OAuth 登录与导入（存入 `agent.db`）

```sh
# 1. 从本机已有的 ~/.config/gemini-remote/{config,token}.json 一键导入并验证
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --import-local

# 2. 交互式 OAuth 2.0 PKCE 浏览器登录（需提供或从 macOS Gemini.app 提取 clientId / clientSecret）
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --extract-keys /path/to/Gemini.app
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --client-id ... --client-secret ...

# 3. 直接导入 Refresh Token (1//...) 或 Access Token（支持 stdin）
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --import-token - --client-id ... --client-secret ...

# 4. 远端服务器通过 SSH stdin 安全导入（本地登录或读取本地凭证，凭据不进命令行参数）
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --via root@your-server --import-local

# 5. 查看与移除账号（绝不输出任何 Token 或 Secret）
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --list
./plugins/omp/bin/bun plugins/omp/gemini-remote-login.mjs --config ./remote.json --logout alice@example.com
```

首次使用仅限 Linux 环境的 Google 账号若遇到 `FAILED_PRECONDITION`（`status=9`，需同意 Gemini 服务条款），可在登录时加 `--accept-tos` 或在 `remote.json` 中设置 `"autoAcceptTos": true`。

## 3. 远端与调用端配置

### 远端 `remote.json`

当 `agent.db` 中存在活跃的 `gemini-remote` 账号且 `plugins/omp/bin/zproxy-gemini-remote` 存在时默认自动启用；也可以显式配置：

```json
{
  "version": 1,
  "authDatabase": "./omp-state/agent.db",
  "modelsFile": "./omp-state/models.yml",
  "discovery": "online-if-uncached",
  "geminiRemote": {
    "enabled": true,
    "proxy": "",
    "clientId": "",
    "clientSecret": "",
    "continueSession": true,
    "sessionTtlMs": 1800000,
    "saveHistory": false,
    "autoAcceptTos": false,
    "concurrency": 0,
    "headerTimeoutMs": 600000,
    "idleTimeoutMs": 600000
  }
}
```

- **OAuth Client ID/Secret**：优先读取每条 `agent.db` 凭据行内置的 `clientId`/`clientSecret`，缺省时回退到 `geminiRemote.clientId` / `geminiRemote.clientSecret`（不提供时留空或省略该键）。
- **多轮树状分叉续接（默认开启）**：Robin 对 `Temporary=true`（`saveHistory: false`）与 `Temporary=false`（`saveHistory: true`）均原生支持直接携带 `(ConversationID, ParentRequestID, ParentResponseID)` 发起兄弟分叉与分支回切。worker 按已认证用户与账号隔离维护有界前缀缓存、脏 HEAD 保护、非阻塞 CID 抢锁、`/bind-session` 规范 XML 别名及过期临时会话清理（`DeleteConversation`）。
- **动态模型发现与思考档位**：按每个已登录账号调用 `GetUserStatus` 实时发现可用模型，并同时以 `gemini-remote/<model>`（XML）与 `gemini-native/<model>`（原生 AgentTask）两个并行 provider 注册（如 `gemini-remote/gemini-4-neon` 与 `gemini-native/gemini-4-neon`）；按 `reasoning_effort` 映射 Robin `ThinkingLevel`（`low=1`、`medium=4`、`high/xhigh/max=2`、`none/off=0`）。两者共用 `gemini-remote` 账号池与 OAuth 刷新回写，路由统计与官方等效计价按各自 provider 独立记账。
- **自动刷新与多账号故障转移**：OAuth `access_token` 到期或收到 `401`/`gRPC 16` 时 worker 内部 singleflight 自动刷新并递增 `tokenVersion`，远端 OMP 异步原子回写 `agent.db`；遇 `429` 或单账号失效按 OMP 标准切换同模型其他健康账号。

## 4. 边界与安全不变量

- 仅支持 `/v1/chat/completions` 以及单 prompt `/v1/completions` 兼容路径；不支持旧版 `functions`。`gemini-remote/<model>` 下带 `tools` 时流式与非流式统一走 `x-zproxy-decode: 1` + `inbandToolDialect: "xml"`，无 `tools` 时流式透传、非流式本地解码；`gemini-native/<model>` 下流式透传标准 OpenAI `tool_calls`、非流式走无 XML 方言的本地解码，并始终返回 `usage`（含续接 `cached_tokens` 与 `reasoning_tokens`）。
- Native 模式的工具结果只会提交给原会话一次。后台摘要、禁用工具的请求和并发分支不会接管正在等待结果的会话。没有可用工具时，使用普通对话生成文本。
- `gemini-native` 关闭桌面远程命令，只通过 `omp` MCP 转交当前声明的工具。遇到操作卡时，网关按取消处理，自动发送一次“继续”，不授权或重放原操作；连续出现操作卡时停止自动续发。
- 拒绝外部图片 URL（防 SSRF）；支持有界内联 `data:image/(png|jpeg|webp|gif);base64,...`（单张 ≤ 4 MiB，单请求最多 16 张），通过 Scotty 上传后附着到 `ProcessQuery`。
- OAuth `access_token`、`refresh_token` 与 `client_secret` 仅存在于远端 `agent.db`（`0600`）和私有 `zproxy-gemini-remote` 内存中，永不进入隧道、decode metadata、响应头、日志或客户端进程。
- 流中途发生上游中断或缺少正常终止事件时严格失败关闭，绝不伪造 `finish_reason` 或 `data: [DONE]`。

## 5. 验证清单

```sh
python3 scripts/prepare-gemini-remote.py --source ~/.local/src/gemini-desktop-linux
(cd plugins/omp && ./bin/bun test ./remote-gemini-remote.test.mjs ./remote-gemini-remote.native.test.mjs ./architecture-guard.test.mjs ./docs-and-bundle-contract.test.mjs ./example-config.test.mjs --timeout 30000)
python3 scripts/smoke-omp.py --binary artifacts/linux-x64/ZProxy --omp-dir plugins/omp
```
