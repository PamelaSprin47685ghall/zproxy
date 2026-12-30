import { describe, expect, test } from "bun:test";
import {
  createToolFenceStripper,
  stripToolCallFences,
  stripToolFenceEvents,
  unmangleIrEvents,
  unmangleProse,
  unmangleToolArgument,
  unmangleToolValue,
  MAC_TOOL_FENCE_INSTRUCTION,
} from "./lib/mac-mangle.mjs";
import { serializeRecipe } from "./contract.mjs";
import { decodeUpstream } from "./local-codec.mjs";
import { buildXmlToolControlSuffix } from "./features/gemini-common/session-driver.mjs";
import { canonicalXmlAssistantReplies } from "./features/gemini-remote/request.mjs";

const BT = String.fromCharCode(96);
const B3 = BT.repeat(3);
const B4 = BT.repeat(4);
const G = (q) => "[https://www.google.com/search?q=" + q + "](https://www.google.com/search?q=" + q + ")";
const GP = (q) => "(https://www.google.com/search?q=" + q + ")";

const nestedCall = '<tool_call>\n{"name":"write","arguments":{"path":"a.md","content":"intro\n' + B3 + 'py\nprint(1)\n' + B3 + '\nend"}}\n</tool_call>';

describe("tool-call fence stripping", () => {
  test("strips 4-backtick wrappers and keeps nested 3-backtick fences inside arguments", () => {
    const input = B4 + "json\n" + nestedCall + "\n" + B4;
    expect(stripToolCallFences(input)).toBe(nestedCall + "\n");
  });

  test("strips slipped 3-backtick wrappers but keeps nested fences inside the tool block", () => {
    const input = "Sure.\n" + B3 + "\n" + nestedCall + "\n" + B3 + "\nDone.";
    expect(stripToolCallFences(input)).toBe("Sure.\n" + nestedCall + "\nDone.");
  });

  test("strips wrappers around XML invoke blocks", () => {
    const xml = '<invoke name="bash"><parameter name="command">ls</parameter></invoke>';
    expect(stripToolCallFences(B4 + "\n" + xml + "\n" + B4)).toBe(xml + "\n");
  });

  test("handles several wrapped calls", () => {
    const c = '<tool_call>\n{"name":"bash","arguments":{"command":"ls"}}\n</tool_call>';
    const input = B4 + "\n" + c + "\n" + B4 + "\n" + B4 + "\n" + c + "\n" + B4;
    expect(stripToolCallFences(input)).toBe(c + "\n" + c + "\n");
  });

  test("preserves ordinary prose code blocks", () => {
    const prose = "Example:\n" + B3 + "cpp\nstd::vector<int> v;\n" + B3 + "\n" + B4 + "\nplain\n" + B4 + "\nend";
    expect(stripToolCallFences(prose)).toBe(prose);
  });

  test("preserves a prose code block that merely mentions text after it", () => {
    const prose = B3 + "\nhello\n" + B3 + "\n<tool_call> not at line start? \n";
    expect(stripToolCallFences(prose)).toBe(prose);
  });

  test("handles fences split across single-character chunks", () => {
    const input = "Intro\n" + B4 + "json\n" + nestedCall + "\n" + B4 + "\nOutro";
    const s = createToolFenceStripper();
    let out = "";
    for (const ch of input) out += s.push(ch);
    out += s.flush();
    expect(out).toBe("Intro\n" + nestedCall + "\nOutro");
  });

  test("handles closing fence at end of stream without trailing newline", () => {
    const c = '<tool_call>\n{"name":"bash","arguments":{"command":"ls"}}\n</tool_call>';
    expect(stripToolCallFences(B4 + "\n" + c + "\n" + B4)).toBe(c + "\n");
  });

  test("streaming IR events: split fence lines are removed", async () => {
    const c = '<tool_call>\n{"name":"bash","arguments":{"command":"curl https://example.com"}}\n</tool_call>';
    const full = B4 + "json\n" + c + "\n" + B4;
    const chunks = [full.slice(0, 2), full.slice(2, 9), full.slice(9, 30), full.slice(30)];
    async function* src() {
      yield { type: "start", partial: {} };
      yield { type: "text_start", contentIndex: 0 };
      for (const ch of chunks) yield { type: "text_delta", contentIndex: 0, delta: ch };
      yield { type: "text_end", contentIndex: 0, content: full };
      yield { type: "done", message: {} };
    }
    let text = "";
    for await (const ev of stripToolFenceEvents(src())) if (ev.type === "text_delta") text += ev.delta;
    expect(text).toBe(c + "\n");
  });

  test("strips inner json code fence inside <tool_call> while preserving nested fences in arguments", () => {
    const inner = '{"name":"bash","arguments":{"command":"ls -la"}}';
    const withOuter = B4 + "\n<tool_call>\n" + B3 + "json\n" + inner + "\n" + B3 + "\n</tool_call>\n" + B4;
    expect(stripToolCallFences(withOuter)).toBe("<tool_call>\n" + inner + "\n</tool_call>\n");

    const bare = "<tool_call>\n" + B4 + "json\n" + inner + "\n" + B4 + "\n</tool_call>";
    expect(stripToolCallFences(bare)).toBe("<tool_call>\n" + inner + "\n</tool_call>");

    // Nested 3-backtick fence inside a JSON argument value must still be preserved
    const nested = B4 + "\n" + nestedCall + "\n" + B4;
    expect(stripToolCallFences(nested)).toBe(nestedCall + "\n");
  });

  test("strips both opening and closing fence when opening fence is on the same line as <tool_call>", () => {
    const c = '<tool_call>\n{"name":"bash","arguments":{"command":"ls"}}\n</tool_call>';
    const sameLine = B4 + c + "\n" + B4;
    expect(stripToolCallFences(sameLine)).toBe(c + "\n");
  });
});

describe("best-effort unmangling", () => {
  test("tool arguments: URL links, bare domains, generics, casts, groups", () => {
    expect(unmangleToolArgument("curl [https://example.com/foo?a=1&b=2](https://example.com/foo?a=1&b=2)")).toBe("curl https://example.com/foo?a=1&b=2");
    expect(unmangleToolArgument("git clone [github.com/user/repo](https://github.com/user/repo)")).toBe("git clone github.com/user/repo");
    expect(unmangleToolArgument("std::vector" + G("std::string") + " v;")).toBe("std::vector<std::string> v;");
    expect(unmangleToolArgument("static_cast<" + G("std::uint8_t") + "*>(raw)")).toBe("static_cast<std::uint8_t*>(raw)");
    expect(unmangleToolArgument("git clone " + G("https://github.com/u/r.git") + " dst")).toBe("git clone https://github.com/u/r.git dst");
    expect(unmangleToolArgument("open " + G("http://127.0.0.1:8080/api"))).toBe("open http://127.0.0.1:8080/api");
    expect(unmangleToolArgument("auto f = [&]" + GP("int") + "{ return 1; };")).toBe("auto f = [&](int){ return 1; };");
    expect(unmangleToolArgument("re = r'[\"']" + GP("%5B%5E%22%27%5D%2B") + "[\"']'")).toBe("re = r'[\"']([^\"']+)[\"']'");
    expect(unmangleToolArgument("x " + G("a%2Bb") + " y " + G("x%20y"))).toBe("x <a+b> y <x y>");
    expect(unmangleToolArgument("[docs](https://example.com/docs)")).toBe("[docs](https://example.com/docs)");
  });

  test("recurses through argument objects and arrays", () => {
    const args = { command: "std::vector" + G("std::string"), edits: [{ diff: "[https://a.b/c](https://a.b/c)" }], n: 3 };
    expect(unmangleToolValue(args)).toEqual({ command: "std::vector<std::string>", edits: [{ diff: "https://a.b/c" }], n: 3 });
  });

  test("prose: only google forms are repaired, normal markdown links stay", () => {
    const prose = "see [https://example.com/a](https://example.com/a) and [docs](https://example.com) std::vector" + G("std::string");
    expect(unmangleProse(prose)).toBe("see [https://example.com/a](https://example.com/a) and [docs](https://example.com) std::vector<std::string>");
  });

  test("streaming prose is repaired across deltas and buffered until text_end", async () => {
    const full = "v: std::vector" + G("std::string") + ".";
    async function* src() {
      yield { type: "text_start", contentIndex: 0 };
      yield { type: "text_delta", contentIndex: 0, delta: full.slice(0, 20) };
      yield { type: "text_delta", contentIndex: 0, delta: full.slice(20) };
      yield { type: "text_end", contentIndex: 0, content: full };
      yield { type: "done", message: { content: [{ type: "text", text: full }] } };
    }
    let text = "";
    let done;
    for await (const ev of unmangleIrEvents(src())) {
      if (ev.type === "text_delta") text += ev.delta;
      if (ev.type === "done") done = ev.message;
    }
    expect(text).toBe("v: std::vector<std::string>.");
    expect(done.content[0].text).toBe("v: std::vector<std::string>.");
  });
});

describe("prompt instruction", () => {
  test("mac suffix asks for 4-backtick wrappers without forbidden tokens", () => {
    for (const dialect of ["hermes", "xml"]) {
      const s = buildXmlToolControlSuffix(false, "", { includeHeader: true, dialect });
      expect(s).toContain("4-backtick");
      expect(s.includes(B4)).toBe(false);
      expect(s.toLowerCase().includes("o" + "mp")).toBe(false);
    }
    expect(MAC_TOOL_FENCE_INSTRUCTION.toLowerCase().includes("o" + "mp")).toBe(false);
    expect(buildXmlToolControlSuffix(false, "", { includeHeader: false, dialect: "xml" })).not.toContain("4-backtick");
  });
});

const sse = (events) => events.map((event) => "data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n").join("");
function wireFor(text, chunkSize = 7) {
  const events = [{ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }];
  for (let i = 0; i < text.length; i += chunkSize) {
    events.push({ choices: [{ index: 0, delta: { content: text.slice(i, i + chunkSize) }, finish_reason: null }] });
  }
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } });
  events.push("[DONE]");
  return sse(events);
}
const tools = [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } }];

async function decode(text, { provider = "mac-hermes", dialect = "hermes", stream = false, withTools = true, chunkSize = 7 } = {}) {
  const recipe = serializeRecipe({ api: "openai-completions", provider, id: "gemini-auto", reasoning: false, input: ["text"], compat: { streamMarkupHealingPattern: null, ...(dialect ? { inbandToolDialect: dialect } : {}) } });
  const request = { model: "alias", stream, messages: [{ role: "user", content: "hi" }], ...(withTools ? { tools } : {}) };
  const response = await decodeUpstream({ path: "/v1/chat/completions", request, recipe, body: new Response(wireFor(text, chunkSize)).body, headers: [["content-type", "text/event-stream"]] });
  const body = await response.text();
  if (!stream) return JSON.parse(body);
  let content = "";
  const calls = {};
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    const j = JSON.parse(d);
    const delta = j.choices?.[0]?.delta ?? {};
    content += delta.content ?? "";
    for (const tc of delta.tool_calls ?? []) {
      const i = tc.index ?? 0;
      calls[i] ??= { name: "", arguments: "" };
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
    }
  }
  let finish;
  const order = [];
  for (const line of body.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    const j = JSON.parse(d);
    const c = j.choices?.[0];
    if (c?.delta?.content) order.push("T");
    if (c?.delta?.tool_calls?.some((tc) => tc.function?.name)) order.push("C");
    if (c?.finish_reason) finish = c.finish_reason;
  }
  return { content, calls: Object.values(calls), finish, order };
}

describe("decodeUpstream Gemini Mac repair", () => {
  const command = "curl -s https://example.com/foo && echo 'std::vector<std::string> v; static_cast<std::uint8_t>(x)' && python3 -c 'import subprocess; subprocess.run(1)' && ls libfoo.so";
  const mangled = "curl -s [https://example.com/foo](https://example.com/foo) && echo 'std::vector" + G("std::string") + " v; static_cast<" + G("std::uint8_t") + ">(x)' && python3 -c 'import [invalid URL]; [invalid URL](1)' && ls [invalid URL]";
  const clean = B4 + "json\n<tool_call>\n" + JSON.stringify({ name: "bash", arguments: { command } }) + "\n</tool_call>\n" + B4;

  for (const [provider, dialect] of [["mac-hermes", "hermes"], ["mac-xml", "xml"]]) {
    test(provider + " non-stream: fenced tool call decoded without fence lines", async () => {
      const text = dialect === "hermes" ? clean : B4 + "\n<invoke name=\"bash\"><parameter name=\"command\">" + command + "</parameter></invoke>\n" + B4;
      const out = await decode(text, { provider, dialect });
      const msg = out.choices[0].message;
      expect(msg.tool_calls?.length).toBe(1);
      expect(JSON.parse(msg.tool_calls[0].function.arguments).command).toBe(command);
      expect(msg.content ?? "").not.toContain(BT);
    });

    test(provider + " stream: fenced tool call decoded without fence lines", async () => {
      const text = dialect === "hermes" ? clean : B4 + "\n<invoke name=\"bash\"><parameter name=\"command\">" + command + "</parameter></invoke>\n" + B4;
      const out = await decode(text, { provider, dialect, stream: true });
      expect(out.calls.length).toBe(1);
      expect(JSON.parse(out.calls[0].arguments).command).toBe(command);
      expect(out.content).not.toContain(BT);
    });
  }

  test("unfenced mangled tool call is repaired best effort", async () => {
    const text = "<tool_call>\n" + JSON.stringify({ name: "bash", arguments: { command: mangled } }).replace(/</g, "\\u003c").replace(/\\u003c\/tool_call/, "</tool_call") + "\n</tool_call>";
    const raw = "<tool_call>\n" + JSON.stringify({ name: "bash", arguments: { command: mangled } }) + "\n</tool_call>";
    const out = await decode(raw, {});
    const got = JSON.parse(out.choices[0].message.tool_calls[0].function.arguments).command;
    expect(got).toBe("curl -s https://example.com/foo && echo 'std::vector<std::string> v; static_cast<std::uint8_t>(x)' && python3 -c 'import [invalid URL]; [invalid URL](1)' && ls [invalid URL]");
    expect(text.length).toBeGreaterThan(0);
  });

  test("non-mac providers are untouched", async () => {
    const raw = "<tool_call>\n" + JSON.stringify({ name: "bash", arguments: { command: "[https://example.com/foo](https://example.com/foo)" } }) + "\n</tool_call>";
    const out = await decode(raw, { provider: "web-xml", dialect: "hermes" });
    expect(JSON.parse(out.choices[0].message.tool_calls[0].function.arguments).command).toBe("[https://example.com/foo](https://example.com/foo)");
  });
});

describe("prefix cache aliases", () => {
  test("repaired (fence-stripped, unmangled) reply is a canonical alias of the raw fenced reply", () => {
    const toolsList = [{ name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } }];
    const raw = B4 + "json\n<tool_call>\n" + JSON.stringify({ name: "bash", arguments: { command: "std::vector" + G("std::string") + " v; curl [https://example.com](https://example.com)" } }) + "\n</tool_call>\n" + B4;
    const aliases = canonicalXmlAssistantReplies(raw, "gemini-auto", toolsList, toolsList, "hermes");
    const joined = aliases.join("\n=====\n");
    expect(joined).toContain("std::vector<std::string> v; curl https://example.com");
    expect(aliases.some((a) => !a.includes(B4) && a.includes("<tool_call>"))).toBe(true);
  });
});

describe("backtick-quoted tool tags and post-tool truncation", () => {
  const q = (s) => BT.repeat(2) + s + BT.repeat(2);
  const bash = JSON.stringify({ name: "bash", arguments: { command: "ls" } });
  const edit = JSON.stringify({ name: "edit", arguments: { path: "a" } });
  // Reconstructed from the 7940HS session (2026-12-26 16:56 and 16:58 CST).
  // The client delivered "\n````" for one call and "\n````\n````\n\n````" for two.
  const incidentOne = "\n" + q("<tool_call>") + "\n" + bash + "\n" + q("</tool_call>");
  const incidentTwo = "\n" + q("<tool_call>") + "\n" + bash + "\n" + q("</tool_call>")
    + "\n" + q("<tool_call>") + "\n" + edit + "\n" + q("</tool_call>") + "\n\n" + B4;
  const call = (n, a) => "<tool_call>\n" + JSON.stringify({ name: n, arguments: a }) + "\n</tool_call>";

  test("unwraps backtick-quoted tool tags even without a fence", () => {
    expect(stripToolCallFences(incidentOne)).toBe("\n<tool_call>\n" + bash + "\n</tool_call>");
  });

  for (const chunkSize of [1, 2, 5, 1000]) {
    test("incident one quoted call is recovered (chunk " + chunkSize + ")", async () => {
      const ns = await decode(incidentOne, { chunkSize });
      expect(ns.choices[0].finish_reason).toBe("tool_calls");
      expect(ns.choices[0].message.tool_calls.map((t) => t.function.name)).toEqual(["bash"]);
      expect(ns.choices[0].message.content ?? "").not.toContain(BT);
      const st = await decode(incidentOne, { stream: true, chunkSize });
      expect(st.calls.map((c) => c.name)).toEqual(["bash"]);
      expect(st.content).not.toContain(BT);
      expect(st.finish).toBe("tool_calls");
    });

    test("incident two quoted calls are recovered and trailing fence dropped (chunk " + chunkSize + ")", async () => {
      const ns = await decode(incidentTwo, { chunkSize });
      expect(ns.choices[0].finish_reason).toBe("tool_calls");
      expect(ns.choices[0].message.tool_calls.map((t) => t.function.name)).toEqual(["bash", "edit"]);
      expect(ns.choices[0].message.content ?? "").not.toContain(BT);
      const st = await decode(incidentTwo, { stream: true, chunkSize });
      expect(st.calls.map((c) => c.name)).toEqual(["bash", "edit"]);
      expect(st.content).not.toContain(BT);
      expect(st.finish).toBe("tool_calls");
    });
  }

  test("trailing prose and fences after a tool call are truncated", async () => {
    const text = "Before\n" + B4 + "\n" + call("bash", { command: "ls" }) + "\n" + B4 + "\nDone.";
    const ns = await decode(text, {});
    expect(ns.choices[0].finish_reason).toBe("tool_calls");
    expect(ns.choices[0].message.content).toBe("Before\n");
    expect(ns.choices[0].message.tool_calls).toHaveLength(1);
    const st = await decode(text, { stream: true, chunkSize: 1 });
    expect(st.content).toBe("Before\n");
    expect(st.calls.map((c) => c.name)).toEqual(["bash"]);
    expect(st.finish).toBe("tool_calls");
    expect(st.order.at(-1)).toBe("C");
  });

  test("parallel tool calls separated by fences stay intact", async () => {
    const text = B4 + "\n" + call("bash", { command: "ls" }) + "\n" + B4 + "\n" + B4 + "\n" + call("edit", { path: "a" }) + "\n" + B4;
    const ns = await decode(text, {});
    expect(ns.choices[0].message.tool_calls.map((t) => t.function.name)).toEqual(["bash", "edit"]);
    expect(ns.choices[0].finish_reason).toBe("tool_calls");
    const st = await decode(text, { stream: true, chunkSize: 2 });
    expect(st.calls.map((c) => c.name)).toEqual(["bash", "edit"]);
    expect(st.finish).toBe("tool_calls");
  });

  test("prose without tool calls is unchanged", async () => {
    const text = "All good.\n" + B3 + "\ncode\n" + B3 + "\n";
    const ns = await decode(text, {});
    expect(ns.choices[0].message.content).toBe(text);
    expect(ns.choices[0].finish_reason).toBe("stop");
  });

  test("quoted invoke tags on separate lines are recovered for mac-xml", async () => {
    const text = "\n" + q('<invoke name="bash">') + "\n" + q('<parameter name="command">') + "ls" + q("</parameter>") + "\n" + q("</invoke>");
    const ns = await decode(text, { provider: "mac-xml", dialect: "xml" });
    expect(ns.choices[0].message.tool_calls.map((t) => t.function.name)).toEqual(["bash"]);
    expect(JSON.parse(ns.choices[0].message.tool_calls[0].function.arguments).command).toBe("ls");
    expect(ns.choices[0].finish_reason).toBe("tool_calls");
  });

  test("recovered quoted reply is a canonical alias of the raw reply", () => {
    const toolsList = [{ name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } }, { name: "edit", parameters: { type: "object", properties: { path: { type: "string" } } } }];
    const aliases = canonicalXmlAssistantReplies(incidentTwo, "gemini-auto", toolsList, toolsList, "hermes");
    expect(aliases.some((a) => a.includes("<tool_call>") && !a.includes(BT))).toBe(true);
  });
});
