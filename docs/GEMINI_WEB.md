# Gemini Web 接入指南

zproxy 通过**薄静态 Go worker** 把 [Mag1cFall/Gemini-Web2API](https://github.com/Mag1cFall/Gemini-Web2API) 作为协议库使用，直接提供 `gemini-web/<model>` 补全接口。账号存储、多账号选号、轮换、动态模型发现与使用统计都走 OMP 原生 `agent.db`（`AuthStorage` / `ModelRegistry`），**与 OpenAI、Anthropic、Google、Perplexity 等其他厂商一致**。

工具调用由 **zproxy 内置的 OMP XML dialect** 透明完成（远端 OMP 将标准 OpenAI `tools`/`tool_calls`/`role: "tool"` 编为 XML 发给 `zproxy-gemini-web`，本地 OMP 解码器把 XML 调用还原为标准 OpenAI `tool_calls` 与 `finish_reason: "tool_calls"`）；**用户侧 OMP 走正常原生工具调用，无需配置 `PI_DIALECT` 或 `tools.format: xml`**，同时完全不启用上游 Go 库的工具调用桥。

## 为什么采用精简库包装而非完整上游二进制

- **零 fork、清清楚楚分离上游与自有代码**：上游源码由 `scripts/prepare-gemini-web.py` 按最新提交快照到 `plugins/omp/vendor/gemini-web2api/`（已 `.gitignore`，不入库，零补丁、零覆盖）。我们自己的包装代码集中在 `plugins/omp/gemini-web/cmd/zproxy-gemini-web/`，构建脚本在临时工作区组合并硬断言绝不覆盖上游文件。上游协议变化时重跑 `prepare-gemini-web.py` 即可跟随更新。
- **只链接协议库层**：只导入 `internal/gemini`（Chrome TLS 指纹、`openChannel` 流式协议、动态 `bl`/`at`、模型目录与静默降级防护、`CookieRotator`、`ConversationState` 多轮分叉续接与临时会话清理）、`internal/auth`、`internal/chromeauth`（浏览器 Cookie/CDP 导入校验）与 `internal/tokencount`（Gemini 分词器真实 usage）。
- **彻底裁剪冗余组件**：不链接 `internal/adapter`（工具调用桥、多协议适配、音频编解码）、`internal/desktop`（Wails/GTK/WebKit）、`internal/webui`、`internal/admin`、`internal/mcp`、`internal/requestdb`、`gin` 与 `sqlite`。产出 `CGO_ENABLED=0` 静态 Linux ELF `plugins/omp/bin/zproxy-gemini-web`，经私有 `0600` Unix socket 由远端 OMP 进程托管；未启用 Gemini Web 时不会启动该进程。

## 1. 构建精简静态 worker

```sh
python3 scripts/prepare-omp.py
python3 scripts/prepare-gemini-web.py
```

脚本自动下载最新稳定版 Go（支持 `--go PATH` 复用本机 Go）与最新 `Mag1cFall/Gemini-Web2API` 快照（支持 `--source PATH` 复用本地检出），检查裁剪依赖门禁、运行 Go 单元测试、编译静态二进制 `plugins/omp/bin/zproxy-gemini-web`（支持 `--target linux-arm64 --output-dir ...` 交叉编译 arm64）、校验 `go.sum` 并采集实际链接模块的许可证到 `plugins/omp/bin/zproxy-gemini-web-licenses/`。

## 2. 浏览器登录（与其他模型厂商一样存入 `agent.db`）

在已配置好 `remote.json` 的机器上运行：

```sh
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json
```

默认行为：

1. 启动独立、禁用自动化标记的真实 Chromium/Chrome 窗口打开 `https://gemini.google.com/app`（保留正常沙箱与 TLS 校验，避免 Google 拒绝自动化浏览器登录）。
2. 用户在窗口中完成 Google 账号登录后，自动通过 CDP 抓取未分区的 Google 域 Cookie（含 HttpOnly），关闭临时登录窗口并清理临时 profile 目录。
3. 通过 `zproxy-gemini-web` 调用上游库验证会话、签发 `OSID`、拉取账号邮箱、订阅层级和该账号真实可用的对话模型列表，将 OAuth 凭据行写入 `remote.json` 指向的 `agent.db`（`0600` 权限）。

### 远端服务器一键浏览器登录（本地弹浏览器，SSH 写入远端 `agent.db`）

服务器没有桌面环境时，可直接在有桌面的本机运行 `--via`（类似 `omp auth-broker login --via=user@host`）：

```sh
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --via root@your-server
```

本机弹出真实 Chrome 窗口供你完成 Google 登录，捕获的 Cookie 不落本地盘、不进命令行参数，经加密 SSH stdin 送往远端，由远端自己的 `zproxy-gemini-web` 验证邮箱和真实可用模型后写入远端 `agent.db`（也支持 `--via root@your-server --list` 和 `--logout`）。

### 无头服务器 / SSH 登录方式

服务器没有桌面环境时，可用以下任一方式（同样通过上游 `chromeauth` 解析校验并写入同一个 `agent.db`）：

```sh
# 1. 连接本地或 SSH 转发过来的 Chrome/Firefox 远程调试端口
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --cdp 127.0.0.1:9222

# 2. 导入 Playwright storage-state.json / 浏览器扩展导出的 Cookie JSON / Netscape cookies.txt
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --cookie-file ./storage-state.json

# 3. 交互粘贴 Cookie 请求头或开发者工具 Copy as cURL
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --paste

# 多账号 Google 浏览器指定 /u/N；可选代理
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --authuser 1 --proxy http://127.0.0.1:7890
```

查看与移除已登录账号（**绝不输出任何 Cookie 值**）：

```sh
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --list
./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json --logout alice@example.com
```

> **同一份浏览器会话 Cookie 只交给一个服务**：运行期间服务会按 Google 轮换周期通过 `RotateCookies` 刷新 `__Secure-1PSIDTS` 并原子写回 `agent.db`。将同一份登录会话同时交给两个在跑的服务会导致互相顶掉线。

## 3. 远端与调用端配置

### 远端 `remote.json`

只要 `agent.db` 中已有登录的 `gemini-web` 账号且 `plugins/omp/bin/zproxy-gemini-web` 存在，远端默认自动启用；也可以显式配置：

```json
{
  "version": 1,
  "authDatabase": "./omp-state/agent.db",
  "modelsFile": "./omp-state/models.yml",
  "discovery": "online-if-uncached",
  "geminiWeb": {
    "enabled": true,
    "proxy": "",
    "continueSession": true,
    "sessionTtlMs": 1800000,
    "saveHistory": false,
    "concurrency": 16,
    "headerTimeoutMs": 600000,
    "idleTimeoutMs": 600000
  }
}
```

- **并发（`concurrency`，默认 0 为不限并发，或指定正整数）**：每个已登录账号可同时在跑的上游生成数。设为 0 表示不限制并发，请求直接进入上游处理，不再受槽位排队等待限制。
- **超时（`headerTimeoutMs` / `idleTimeoutMs`，默认均为 600000 即 10 分钟）**：`headerTimeoutMs` 是等待本轮首个可用事件的上限，`idleTimeoutMs` 是流内两个事件之间的上限。Gemini Web 的思考阶段可以静默数分钟，原先沿用网关通用的 120 秒会把仍在工作的请求掐断；Web 因此使用更宽的独立预算。超时会返回 **`504 upstream_timeout`**（`error.type` 为 `upstream_timeout`），`429` 才是配额或限流，`502 upstream_error` 仅表示上游真正故障。
- **多轮树状分叉续接（默认开启）**：`continueSession` 默认为 `true`（对应上游 `GEMINI_CONTINUE_SESSION`），按已认证用户与账号隔离记录网页 `ConversationState`（CID/RID/RCID/Token），`sessionTtlMs` 默认 30 分钟（允许 `60000`–`86400000`）：
  - **最长公共前缀匹配（Longest Matching Prefix）**：每次请求从最新到最早扫描全部 `assistant` 边界（含工具轮通过 `/bind-session` 绑定的规范 XML 键，最多 256 个候选），命中已存的最深公共前缀节点 `k` 后仅发送增量尾部 `messages[k+1:]`；即使中间轮次被编辑、重试或夹入其他模型回复，也能回溯到公共父节点分叉续接。
  - **脏 HEAD 保护与显式父节点分叉**：对已有 `CID` 发起任意上游生成前即将其 HEAD 置脏，仅当本轮完整结束且产出新 `RCID` 才恢复干净；任何兄弟分叉或前序失败/取消/重生成后的续接均强制走显式父节点分叉（`Branch: true`，`inner[2]` + `inner[72]=2`），若父快照缺失 `RID`/`RCID` 锚点则自动降级按完整历史新建会话；遇 `409/1097`（会话失效）或 `1050`（换模型冲突）时亦自动清键并回退全量重建。
  - **单轮控制指令剥离**：`tool_choice: "required"` 与指定工具名约束通过独立 `turn_directive` 字段附着到当轮末尾，不修改稳定 `system` 前缀、不参与历史哈希，避免 `required → auto` 切换导致前缀失配。
  - **增量轮工具定义**：续接命中并启用客户端工具时，发送增量消息和本轮完整的 XML 工具表，不依赖模型从早期网页上下文记住定义。工具表不额外写入会话前缀或历史；回退到完整上下文时，沿用前缀已有的工具表，不重复注入。无工具轮不注入工具表。
  - **会话存储策略**：`saveHistory` 默认为 `false`（普通对话走 Temporary Chat，实测官网原生支持树状分叉与分支回切；带客户端工具的临时普通会话在过期或进程退出时自动调用上游 `DeleteConversation` 清理）。如需退回每轮新建会话，设为 `"continueSession": false`。
- 不需要在 `models.yml` 中猜测或手写模型名：远端按每个已登录账号从 Gemini Web 实时发现真实可用的对话模型（如 `gemini-web/gemini-4-hydrogen`、`gemini-web/gemini-4-neon`、`gemini-web/gemini-4-carbon`、`gemini-web/gemini-auto`）并按账号订阅层级维护 `accountAccess`。
- 需要禁用时设为 `"geminiWeb": false`。
- 多账号：重复运行 `gemini-web-login.mjs` 登录多个 Google 账号即可；`AuthStorage` 按邮箱去重，401 自动调用上游 `CookieRotator` 刷新并回写 `agent.db`，429 按 OMP 标准轮转到同模型的其他健康账号。

### 调用端 OMP 配置

调用端 `models.yml` 指向 zproxy client 的本地监听口，像普通 OpenAI 模型一样配置即可，**无需设置 `PI_DIALECT` 或 `tools.format: xml`**：

```yaml
providers:
  kw92:
    api: openai-completions
    baseUrl: http://127.0.0.1:18080/v1
    auth: none
    models:
      - id: gemini-web/gemini-4-carbon
        name: Gemini 4 Carbon (Web) via ZProxy
        input: [text, image]
        reasoning: true
        thinking:
          mode: effort
          efforts: [low, medium, high]
        contextWindow: 1048576
        maxTokens: 65536
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
```

用户侧 OMP 正常发送原生 OpenAI `tools` / `tool_calls` / `role: "tool"`；zproxy 内置 OMP 自动在远端将工具定义与多轮历史编成 XML，并在本地解码器（`x-zproxy-decode: 1`，`inbandToolDialect: "xml"`）中还原为原生 OpenAI `tool_calls` 返回。

## 4. 边界与安全不变量

- 仅支持单 choice 的 `/v1/chat/completions`（带 `tools` 时流式与非流式统一走本地解码 `x-zproxy-decode: 1` + `inbandToolDialect: "xml"`；无 `tools` 时流式走透传 `x-zproxy-passthrough: 1`，非流式走本地解码）。不支持 `/v1/completions` 与旧版 `functions`。
- 拒绝外部图片 URL（防 SSRF）；支持有界内联 `data:image/(png|jpeg|webp|gif);base64,...`（单张 ≤ 4 MiB）。
- 仅暴露普通对话模型；自动过滤上游网页专属工具模型（生图/生视频/音乐/Canvas/Deep Research/Task/预置 Gem）。
- Cookie 凭据仅存在于远端 `agent.db`（`0600`）和私有的 `zproxy-gemini-web` 内存中，永不进入隧道、decode metadata、日志、trace、响应头、公开报告或客户端进程。
- 流中途发生上游错误或截断时不会伪造 `finish_reason` 或 `[DONE]`，`createTextDialectGuard` 失败关闭；模型伪造工具响应块时本地解码器立即截断并中止上游剩余读取。

## 5. 验证清单

### 自动化验证（无需外部账号）

```sh
python3 scripts/prepare-gemini-web.py
(cd plugins/omp && ./bin/bun test ./remote-gemini-web.test.mjs ./remote-gemini-web-branch.test.mjs ./text-dialect.test.mjs ./remote-passthrough.test.mjs --timeout 30000)
python3 scripts/smoke-omp.py --binary artifacts/linux-x64/ZProxy --omp-dir plugins/omp
```

### 真实 Google 账号手动验收

自动化测试不接触真实 Google 账号。部署前请用本人账号执行：

1. 运行 `./plugins/omp/bin/bun plugins/omp/gemini-web-login.mjs --config ./remote.json`（或 `--via root@your-server`），确认浏览器弹出后正常登录并打印真实邮箱与可用模型列表。
2. 启动 zproxy `server --omp` 与 `client --omp`，确认流式文本、思考增量（`reasoning_content`）、多轮增量续接与部分前缀分叉、原生 OpenAI `tools` → `tool_calls` 多轮回环和取消（Ctrl-C）正常。
3. 遇到 `401` 表示浏览器会话失效，重新运行 `gemini-web-login.mjs` 刷新登录；`429` 表示账号配额或模型降级保护触发，等待重置或使用其他已授权账号；`504 upstream_timeout` 表示本轮超过了 Web 的 `headerTimeoutMs` / `idleTimeoutMs`（可调大，或确认 Google 侧是否变慢）；`400 invalid_request_error` 携带 `context_length_exceeded` 类文本时表示对话超出模型上下文窗口；只有 `502 upstream_error` 才表示上游真正故障，此时重跑 `python3 scripts/prepare-gemini-web.py` 更新上游库并重启远端。
