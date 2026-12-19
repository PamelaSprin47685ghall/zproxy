import { describe, expect, test } from "bun:test";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import {
  createDefusedThinkingRestorer,
  createThinkingTagStripper,
  restoreDefusedThinkingMarkup,
  sanitizeOutboundRequest,
  sanitizeThinkingIrEvents,
  stripThinkingTags,
} from "./lib/thinking-sanitize.mjs";

const ZWSP = "\u200b";

async function collect(stream) {
  const out = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

describe("Bug 1: outbound defused thinking-markup restoration", () => {
  test("fast-path returns identical object reference when no ZWSP is present", () => {
    const body = {
      model: "stencil/deepseek/deepseek-v4.1-flash",
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", reasoning_content: "plain reasoning", content: "plain answer" },
      ],
    };
    const result = sanitizeOutboundRequest(body);
    expect(result).toBe(body);
  });

  test("restores <\\u200b/think> and THINKING_MARKUP in reasoning_content, reasoning, content, and parts while preserving DeepSeek encoder tokens and tool_calls", () => {
    const dsToken = "<" + ZWSP + "｜begin▁of▁sentence｜>";
    const body = {
      model: "stencil/deepseek/deepseek-v4.1-flash",
      messages: [
        {
          role: "assistant",
          reasoning_content: "Let's batch reads.\n<" + ZWSP + "/think>\n" + dsToken + "\n<" + ZWSP + ZWSP + "think>",
          reasoning: "old <" + ZWSP + "/thinking>",
          reasoning_details: [{ type: "reasoning.text", text: "step <" + ZWSP + "/think>" }],
          content: "visible <" + ZWSP + "/think> and " + dsToken,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ content: "<" + ZWSP + "/think> untouched in tool args" }),
              },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "part <" + ZWSP + "think>x<" + ZWSP + "/think>" },
            { type: "thinking", thinking: "inner <" + ZWSP + "/scratchpad>" },
          ],
        },
      ],
    };
    const result = sanitizeOutboundRequest(body);
    expect(result).not.toBe(body);
    expect(result.messages[0].reasoning_content).toBe("Let's batch reads.\n</think>\n" + dsToken + "\n<think>");
    expect(result.messages[0].reasoning).toBe("old </thinking>");
    expect(result.messages[0].reasoning_details[0].text).toBe("step </think>");
    expect(result.messages[0].content).toBe("visible </think> and " + dsToken);
    // Tool call arguments and DeepSeek encoder tokens remain untouched.
    expect(result.messages[0].tool_calls[0].function.arguments).toContain("<" + ZWSP + "/think>");
    expect(result.messages[1].content[0].text).toBe("part <think>x</think>");
    expect(result.messages[1].content[1].thinking).toBe("inner </scratchpad>");
  });

  test("restores fenced thinking and channel delimiters without touching unrelated ZWSP", () => {
    const sample = "\x60" + ZWSP + "\x60\x60thinking\nx <" + ZWSP + "|channel>thought\ny a" + ZWSP + "b";
    expect(restoreDefusedThinkingMarkup(sample)).toBe("\x60\x60\x60thinking\nx <|channel>thought\ny a" + ZWSP + "b");
  });
});

describe("Bug 2: streaming & non-streaming thinking_delta tag stripping", () => {
  test("strips exact scout-graphcapturebranchaudit.jsonl:299 screenshot payload cleanly", () => {
    const raw =
      "Let's batch reads.\n<" + ZWSP + "/think>\n读取 \x60imma_u4_experts.hip\x60 的 4 个 capture 检查点及 MoE/router 回退路径。\n</think>";
    const expected =
      "Let's batch reads.\n读取 \x60imma_u4_experts.hip\x60 的 4 个 capture 检查点及 MoE/router 回退路径。\n";
    expect(stripThinkingTags(raw)).toBe(expected);

    // Feed 1 character at a time to stress every possible chunk split.
    const stripper = createThinkingTagStripper();
    let streamed = "";
    for (const ch of raw) streamed += stripper.feed(ch);
    streamed += stripper.flush();
    expect(streamed).toBe(expected);
  });

  test("strips pathological 30x <\\u200b/think> loop and preserves normal < comparisons", () => {
    const loop = "Start.\n" + ("<" + ZWSP + "/think>\n\n").repeat(30) + "if (a < b && c < d) return <table>;";
    const cleaned = stripThinkingTags(loop);
    expect(cleaned).not.toContain("</think>");
    expect(cleaned).not.toContain(ZWSP);
    expect(cleaned).toContain("if (a < b && c < d) return <table>;");
  });

  test("handles split chunks across <, \\u200b, /thi, nk>", () => {
    const stripper = createThinkingTagStripper();
    const parts = ["hello\n", "<", ZWSP, "/thi", "nk>", "\nworld", "<", "/think", ">"];
    let out = "";
    for (const p of parts) out += stripper.feed(p);
    out += stripper.flush();
    expect(out).toBe("hello\nworld");
  });

  test("sanitizeThinkingIrEvents cleans both streaming thinking_delta and non-streaming done message", async () => {
    const baseMsg = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Step 1\n<" + ZWSP + "/think>\nStep 2\n</think>" }],
      stopReason: "toolUse",
      usage: {},
    };
    async function* source() {
      yield { type: "start", partial: { ...baseMsg, content: [] } };
      yield { type: "thinking_delta", contentIndex: 0, delta: "Step 1\n<", partial: baseMsg };
      yield { type: "thinking_delta", contentIndex: 0, delta: ZWSP + "/thi", partial: baseMsg };
      yield { type: "thinking_delta", contentIndex: 0, delta: "nk>\nStep 2\n</think>", partial: baseMsg };
      yield { type: "thinking_end", contentIndex: 0, partial: baseMsg };
      yield { type: "done", reason: "toolUse", message: baseMsg };
    }
    const events = await collect(wrapLeakedThinkingStream(sanitizeThinkingIrEvents(source())));
    const done = events.find((e) => e.type === "done");
    expect(done).toBeDefined();
    expect(done.message.content[0].type).toBe("thinking");
    expect(done.message.content[0].thinking).toBe("Step 1\nStep 2\n");
    expect(done.message.content[0].thinking).not.toContain("</think>");
    expect(done.message.content[0].thinking).not.toContain(ZWSP);
  });
});

describe("Bug 3: <\\u200b/think> in text_delta restored BEFORE wrapLeakedThinkingStream", () => {
  test("streaming restorer handles chunk splits across <, \\u200b, /think>", () => {
    const restorer = createDefusedThinkingRestorer();
    const parts = ["prefix ", "<", ZWSP, "/thi", "nk>", " suffix"];
    let out = "";
    for (const p of parts) out += restorer.feed(p);
    out += restorer.flush();
    expect(out).toBe("prefix </think> suffix");
  });

  test("exact L433 payload: <\\u200b/think> in visible text after native thinking is dropped by wrapLeakedThinkingStream", async () => {
    const rawText = "\n\n收尾前最后核实 hook 注册。\n\n<" + ZWSP + "/think>\n";
    const partialThinking = {
      role: "assistant",
      content: [{ type: "thinking", thinking: "Native reasoning." }],
      stopReason: "toolUse",
      usage: {},
    };
    const finalMsg = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Native reasoning." },
        { type: "text", text: rawText },
      ],
      stopReason: "toolUse",
      usage: {},
    };
    async function* source() {
      yield { type: "start", partial: { ...partialThinking, content: [] } };
      yield { type: "thinking_delta", contentIndex: 0, delta: "Native reasoning.", partial: partialThinking };
      yield { type: "thinking_end", contentIndex: 0, partial: partialThinking };
      yield { type: "text_delta", contentIndex: 1, delta: "\n\n收尾前最后核实 hook 注册。\n\n<", partial: finalMsg };
      yield { type: "text_delta", contentIndex: 1, delta: ZWSP + "/thi", partial: finalMsg };
      yield { type: "text_delta", contentIndex: 1, delta: "nk>\n", partial: finalMsg };
      yield { type: "text_end", contentIndex: 1, content: rawText, partial: finalMsg };
      yield { type: "done", reason: "toolUse", message: finalMsg };
    }
    const events = await collect(wrapLeakedThinkingStream(sanitizeThinkingIrEvents(source())));
    const done = events.find((e) => e.type === "done");
    expect(done).toBeDefined();
    const textBlock = done.message.content.find((b) => b.type === "text");
    expect(textBlock).toBeDefined();
    expect(textBlock.text).not.toContain("</think>");
    expect(textBlock.text).not.toContain(ZWSP);
    expect(textBlock.text).toContain("收尾前最后核实 hook 注册。");
  });
});
