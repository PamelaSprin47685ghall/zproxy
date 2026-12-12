# OMP-owned text dialect 接入指南

该功能使用已经获授权的 OpenAI 兼容文本服务。它不是 Gemini Web 登录或私有网页协议的实现；参见 [TODO](../TODO.md)。工具渲染、结果编码、解析与审批属于调用端 OMP，zproxy 只传输文本和检查 SSE 外层协议。没有浏览器登录、私有网页协议、自动换号、配额规避或上游工具模拟逻辑。

## 远端

在现有远端 OMP models.yml 的 providers 下加入独立 provider。以下地址和模型 ID 是示例；替换为自己获授权的服务地址及其实际公开模型 ID。API key 用服务端环境变量提供，不写入仓库。

~~~yaml
providers:
  text-backend:
    api: openai-completions
    baseUrl: http://127.0.0.1:8083/v1
    apiKey: TEXT_BACKEND_API_KEY
    models:
      - id: text-model
        name: Text model
        input: [text]
        reasoning: false
        contextWindow: 32768
        maxTokens: 8192
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
~~~

上述上下文、输出长度和成本只是示例，必须用服务实际限制和价格替换。不要通过多用户共享服务的方式绕过其授权范围。要求上游提供独立、获授权的接口，支持完整历史、单一 choice 和流式 OpenAI chat completions。若服务保存会话，须确认它隔离用户和会话；默认推荐无状态端点。

在 remote.json 中保留已有字段，并加上：

~~~json
"textDialectProviders": ["text-backend"]
~~~

使用现有 README 的 OMP 启动命令。此功能不会改变隧道，也不会启动或登录外部服务。上游拒绝或限流时返回错误，不自动切换账户或重放。不要将此 provider 放进 lazy 路由。远端 HTTP 仅允许直接 loopback，非本机服务须使用 HTTPS。

## 调用端

在调用端 OMP 的 models.yml 中加入以下 provider。baseUrl 指向已有 zproxy client 的 loopback HTTP 监听口；模型 ID 包含远端 provider 前缀。

~~~yaml
providers:
  zproxy-text:
    api: openai-completions
    baseUrl: http://127.0.0.1:18080/v1
    apiKey: local-placeholder
    models:
      - id: text-backend/text-model
        name: Text model via zproxy
        input: [text]
        reasoning: false
        contextWindow: 32768
        maxTokens: 8192
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
~~~

在调用端项目配置或会话 overlay 里指定：

~~~yaml
tools:
  format: xml
~~~

选择 zproxy-text 下对应模型即可。PI_DIALECT=xml 是没有配置 owned dialect 时的后备设置，不会覆盖已经选定的其他 owned dialect。不要用 supportsTools: false 来假设 auto 会选择 XML。建议仅在该项目或会话选择 XML，不改变其他模型的原生工具模式。

## 验证

- 不需要外部账号的测试：在 plugins/omp 目录运行 bin/bun test ./text-dialect.test.mjs ./remote-passthrough.test.mjs --timeout 30000。
- 在自有、已授权的实际端点上，用普通文本请求及只读、无副作用的测试任务确认工具定义、XML 历史和返回文字保真，再验证取消和服务端限流状态。
- 遇到 400 时先确认本地确实在使用 owned dialect；请求不得含原生 tools 或原生工具结果消息。401/403/429 应修正授权或等待服务恢复，而不是重试、换号或模拟其他客户端。
- 当前支持：单一 choice 的 chat completions。上游始终 SSE；非流式回复在调用端原有 decoder 中转换为 JSON。声明 image 输入的模型可以接收 user 消息中的 PNG/JPEG/WebP/GIF 内联图片，每张最多 4 MiB，并受整个请求上限约束；不获取远程图片 URL 或本地文件。旧 completions 不支持。服务返回原生工具事件时失败；流结束至少需要 finish_reason 或 [DONE]。zproxy 不判定 XML 内容的语义或授权，调用端必须保留正常的参数验证和工具审批。
