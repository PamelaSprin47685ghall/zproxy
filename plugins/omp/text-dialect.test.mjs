import { test } from "node:test";
import assert from "node:assert/strict";
import { createTextDialectGuard, prepareTextDialectRequest } from "./text-dialect.mjs";

const model = { provider: "fixture", id: "text" };
const messages = [
  { role: "system", content: "<tools>fixture</tools>" },
  { role: "user", content: "Read the fixture." },
  { role: "assistant", content: '<invoke name="read"><parameter name="path">a & b.txt</parameter></invoke>' },
  { role: "user", content: [{ type: "text", text: "<tool_response>中文 & < >\n</tool_response>" }] },
];
const request = { model: "public", stream: true, messages, prompt_cache_key: "conversation", user: "caller" };
const prepare = (body, user = "user-a") => prepareTextDialectRequest(body, model, user);
const frame = value => ({ data: JSON.stringify(value), json: () => value });
const choice = delta => frame({ choices: [{ index: 0, delta }] });
const terminal = reason => frame({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const done = { data: "[DONE]", isDone: true };

test("keeps XML, UTF-8 and ordered history as text", () => {
  const result = prepare({ ...request, tools: [], tool_choice: "none", parallel_tool_calls: false,
    stream_options: { include_usage: true }, max_tokens: 100 });
  assert.deepEqual(result.messages, messages);
  assert.equal(result.model, model.id);
  assert.equal(result.stream, true);
  assert.deepEqual(result.stream_options, { include_usage: true });
  assert.equal(result.max_tokens, 100);
  for (const key of ["tools", "tool_choice", "parallel_tool_calls"]) assert.equal(Object.hasOwn(result, key), false);
});

test("scopes session keys and never forwards caller authority or user identity", () => {
  const a = prepare({ ...request, baseUrl: "https://invalid.example", apiKey: "caller-secret" });
  const b = prepare(request, "user-b");
  assert.notEqual(a.user, request.user);
  assert.notEqual(a.user, b.user);
  assert.notEqual(a.prompt_cache_key, b.prompt_cache_key);
  assert.equal(a.prompt_cache_key, prepare(request).prompt_cache_key);
  assert.equal(Object.hasOwn(a, "baseUrl"), false);
  assert.equal(Object.hasOwn(a, "apiKey"), false);
});

test("rejects native calls, incompatible history and non-streaming requests", () => {
  for (const patch of [
    { tools: [{ type: "function" }] }, { functions: [{}] }, { tool_choice: "auto" },
    { parallel_tool_calls: true }, { function_call: "auto" }, { stream: false }, { n: 2 },
    { messages: [{ role: "tool", content: "result" }] },
    { messages: [{ role: "assistant", content: null, tool_calls: [{}] }] },
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }] },
  ]) assert.throws(() => prepare({ ...request, ...patch }));
});

test("accepts text deltas, comments, terminal and usage events", () => {
  const guard = createTextDialectGuard();
  for (const content of ["<inv", "oke name=", '"read">中文', "</invoke>"]) guard.check(choice({ content }));
  guard.check({ data: "" });
  guard.check(terminal("stop"));
  guard.check(frame({ choices: [], usage: { completion_tokens: 5 } }));
  guard.check(done);
  guard.finish();
});

test("rejects structured calls and malformed choices", () => {
  for (const value of [
    { choices: [{ delta: { tool_calls: [{}] } }] },
    { choices: [{ message: { function_call: {} } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    { choices: [{ delta: {}, finish_reason: "function_call" }] },
    { choices: [{ delta: { content: { text: "wrong" } } }] },
    { choices: [{ index: 1, delta: { content: "wrong" } }] },
    { choices: [{ delta: {} }, { delta: {} }] },
    { choices: [{ delta: {}, finish_reason: "unknown" }] },
    { choices: [{}] }, { other: "invalid" },
  ]) assert.throws(() => createTextDialectGuard().check(frame(value)));
  assert.throws(() => createTextDialectGuard().check({ data: "broken", json: () => undefined }), /Invalid/);
});

test("requires a terminal event and rejects content after termination", () => {
  const incomplete = createTextDialectGuard();
  incomplete.check(choice({ content: "<invoke" }));
  assert.throws(() => incomplete.finish(), /terminal event/);
  for (const last of [terminal("length"), terminal("content_filter"), terminal("stop"), done]) {
    const guard = createTextDialectGuard();
    guard.check(choice({ content: "hello" }));
    guard.check(last);
    guard.finish();
    assert.throws(() => guard.check(choice({ content: "unexpected" })));
  }
});

test("keeps initial errors for admission and refuses late errors without their details", () => {
  const initial = createTextDialectGuard();
  initial.check(frame({ error: { code: 429, message: "fixture" } }));
  initial.check(done);
  initial.finish();
  const late = createTextDialectGuard();
  late.check(choice({ content: "hello" }));
  assert.throws(() => late.check(frame({ error: { message: "private fixture details" } })),
    { message: "The text dialect provider failed after output." });
});
