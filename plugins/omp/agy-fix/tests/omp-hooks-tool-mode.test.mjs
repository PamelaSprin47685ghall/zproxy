import { expect, test } from "bun:test";
import { installOmpHooks } from "../src/omp-hooks.mjs";

const opus = { provider: "antigravity-cli", api: "antigravity-acp", id: "claude-opus-5-5-xhigh@default" };
const sonnet = { ...opus, id: "claude-sonnet-5-5@default" };
const gemini = { provider: "antigravity-cli", api: "antigravity-acp", id: "gemini-4-neon" };
const tool = { name: "lookup", description: "Find a record", parameters: { type: "object", properties: {} } };
const nativeContext = { tools: [tool], systemPrompt: ["system"], messages: [{ role: "user", content: "lookup", timestamp: 1 }] };
const xmlContext = { ...nativeContext, tools: [], systemPrompt: ["system", "<tools>lookup</tools>"] };
const forcedTool = { type: "function", function: { name: "lookup" } };

function fixture(env = {}) {
	let hooks = null;
	const calls = [];
	const cfgToolsFormat = { get: (setting) => setting };
	const bridgeMeta = new WeakMap();
	const streamAntigravityCli = (model, context, options) => {
		const call = { model, context, options, bridgeMeta: bridgeMeta.get(context) };
		calls.push(call);
		return call;
	};
	class Agent {
		constructor(model, setting) {
			this.state = { model, tools: [tool] };
			this.setting = setting;
		}
		async prompt(context, options, wireModel = this.state.model) {
			await Promise.resolve(); // ALS follows the turn across async provider work.
			return { format: cfgToolsFormat.get(this.setting), call: hooks.stream(wireModel, context, options) };
		}
	}
	const handle = installOmpHooks({
		Agent,
		cfgToolsFormat,
		getProviderHooks: () => hooks,
		setProviderHooks: (_provider, value) => { hooks = value; },
		streamAntigravityCli,
		renderInbandToolPrompt: () => "<tools>lookup</tools>",
		encodeInbandToolHistory: (messages) => messages,
		wrapInbandToolStream: (raw) => raw,
		xmlBridgeMeta: bridgeMeta,
		env,
	});
	return { Agent, stream: (...args) => hooks.stream(...args), restore: handle.restore };
}

test("Opus 5.5 CLI preserves explicit native tools without changing concurrent gateway or Gemini XML", async () => {
	const f = fixture();
	try {
		const nativePending = new f.Agent(opus, "native").prompt(nativeContext, { toolChoice: forcedTool });
		const gateway = f.stream(opus, nativeContext, { toolChoice: forcedTool });
		const geminiPending = new f.Agent(gemini, "auto").prompt(nativeContext, { toolChoice: forcedTool });
		const nestedGeminiPending = new f.Agent(opus, "native").prompt(nativeContext, { toolChoice: forcedTool }, gemini);
		const [native, geminiCli, nestedGemini] = await Promise.all([nativePending, geminiPending, nestedGeminiPending]);
		expect(native.format).toBe("native");
		expect(native.call.context).toBe(nativeContext);
		expect(native.call.options.toolChoice).toBe(forcedTool);
		expect(native.call.bridgeMeta).toBeUndefined();

		for (const cooked of [gateway, geminiCli.call, nestedGemini.call]) {
			expect(cooked.context.tools).toBeUndefined();
			expect(cooked.context.systemPrompt).toContain("<tools>lookup</tools>");
			expect(cooked.options.toolChoice).toBeUndefined();
			expect(cooked.bridgeMeta.activeTools).toEqual([tool]);
		}
		expect(geminiCli.format).toBe("xml");
	} finally { f.restore(); }
});

test("Opus 5.5 CLI keeps its one preformatted XML payload and gateway native opt-out still passes through", async () => {
	const f = fixture();
	try {
		for (const model of [opus, sonnet]) {
			const auto = await new f.Agent(model, "auto").prompt(nativeContext, {});
			expect(auto.format).toBe("native");
			expect(auto.call.context).toBe(nativeContext);
			const { format, call } = await new f.Agent(model, "xml").prompt(xmlContext, {});
			expect(format).toBe("xml");
			expect(call.context).toBe(xmlContext);
			expect(call.bridgeMeta).toBeUndefined();
		}
	} finally { f.restore(); }

	const native = fixture({ AGY_FIX_XML_DIALECT: "0" });
	try {
		const call = native.stream(opus, nativeContext, { toolChoice: forcedTool });
		expect(call.context).toBe(nativeContext);
		expect(call.options.toolChoice).toBe(forcedTool);
	} finally { native.restore(); }
});
