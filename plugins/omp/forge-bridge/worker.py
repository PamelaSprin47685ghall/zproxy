#!/usr/bin/env python3
"""Private credential-free Forge library worker, speaking newline-delimited JSON."""
import argparse
import asyncio
import json
import os
import sys
from dataclasses import dataclass

from forge.clients.base import TokenUsage, _capture_usage, decode_tool_args, format_tool
from forge.context.manager import ContextManager
from forge.context.strategies import NoCompact
from forge.core.inference import run_inference
from forge.core.workflow import TextResponse, ToolCall, ToolSpec
from pydantic import BaseModel
from forge.errors import ToolCallError
from forge.guardrails import ErrorTracker, ResponseValidator
from forge.proxy.convert import (openai_to_messages, text_response_to_openai, text_to_sse_events,
                                 tool_calls_to_openai, tool_calls_to_sse_events)
from forge.tools.respond import respond_spec
from forge.prompts.nudges import retry_nudge

LIMIT = 16 * 1024 * 1024
MAX_REQUESTS = 32


class Validator(ResponseValidator):
    def __init__(self, names):
        super().__init__(names)
        self.errors = []
        self.rescued = False

    def validate(self, response):
        result = super().validate(response)
        if result.needs_retry:
            self.errors.append(result.nudge.kind)
        elif isinstance(response, TextResponse):
            self.rescued = True
        return result


@dataclass(frozen=True)
class CapturedUsage(TokenUsage):
    raw: dict | None = None


def normalize_usage(raw):
    if not isinstance(raw, dict):
        return None
    details = raw.get("prompt_tokens_details")
    if not isinstance(details, dict):
        details = {}
    def count(value):
        return value if type(value) is int and value >= 0 else 0
    cache_write = count(raw.get("cache_creation_input_tokens", details.get("cache_write_tokens")))
    cache_read = count(details.get("cached_tokens", raw.get("cache_read_input_tokens")))
    # OpenAI prompt_tokens includes cached input; Forge keeps cache counts separate.
    prompt = max(0, count(raw.get("prompt_tokens")) - cache_read - cache_write)
    completion = count(raw.get("completion_tokens"))
    return CapturedUsage(
        prompt_tokens=prompt,
        completion_tokens=completion,
        total_tokens=prompt + completion,
        cache_creation_input_tokens=cache_write,
        cache_read_input_tokens=cache_read,
        raw=raw,
    )


def restore_usage(output, usage, stream):
    raw = getattr(usage, "raw", None)
    if stream:
        for event in output:
            if "usage" in event:
                if raw is None:
                    event.pop("usage")
                else:
                    event["usage"] = raw
    elif raw is None:
        output.pop("usage", None)
    else:
        output["usage"] = raw
    return output


class Client:
    api_format = "openai"

    def __init__(self, peer, identifier, model, reasoning_replay="full"):
        self.peer, self.identifier, self.model = peer, identifier, model
        self.injected_respond = False
        self.reasoning_replay = reasoning_replay
        self.attempts = 0
        self.pending = None
        self.reasoning = None
        self.pending_text_reasoning = None

    async def send(self, messages, tools=None, sampling=None, passthrough=None,
                   inbound_anthropic_body=None, raw_openai_tools=None, **kwargs):
        self.attempts += 1
        if (self.injected_respond and self.attempts > 1 and messages
                and messages[-1].get("role") == "user" and messages[-1].get("content") == retry_nudge("")):
            messages = [*messages[:-1], {**messages[-1], "content": (
                "Your previous response was not a valid tool call. If more tool work is needed, "
                "call the appropriate tool. If done or replying to the user with no further tool "
                "action needed, call respond with your final message to end the turn. "
                "Do not call ask unless the user must decide a tradeoff; do not use ask just to reply or report completion."
            )}]
        body = dict(passthrough or {})
        body.update(sampling or {})
        # Forge's TextResponse has no reasoning field, so its retry history omits
        # that trace. Fold it into the failed assistant turn for full replay.
        if self.pending_text_reasoning:
            messages = list(messages)
            for i in range(len(messages) - 1, -1, -1):
                if messages[i].get("role") == "assistant" and isinstance(messages[i].get("content"), str):
                    messages[i] = {**messages[i], "content": self.pending_text_reasoning + "\n" + messages[i]["content"]}
                    break
            self.pending_text_reasoning = None
        body.update(messages=messages, stream=False)
        if tools:
            # Keep caller schemas intact on retries as well as the first attempt.
            body["tools"] = raw_openai_tools if raw_openai_tools is not None else self.raw_tools
        self.pending = asyncio.get_running_loop().create_future()
        await self.peer.send({"type": "infer", "id": self.identifier, "attempt": self.attempts, "body": body})
        data = await self.pending
        normalize_usage(data.get("usage"))
        message = data["choices"][0]["message"]
        self.reasoning = message.get("reasoning_content") or message.get("reasoning") or message.get("reasoning_text")
        calls = message.get("tool_calls")
        if calls:
            return [ToolCall(c.get("function", {}).get("name", ""),
                             decode_tool_args(c.get("function", {}).get("arguments")),
                             self.reasoning if i == 0 else None) for i, c in enumerate(calls)]
        self.pending_text_reasoning = self.reasoning if self.reasoning_replay == "full" else None
        return TextResponse(message.get("content") or "")


def emit_text(text, model, stream, usage, reasoning):
    out = text_to_sse_events(text, model=model, usage=usage) if stream else text_response_to_openai(text, model=model, usage=usage)
    if reasoning:
        target = out[0]["choices"][0]["delta"] if stream else out["choices"][0]["message"]
        target["reasoning_content"] = reasoning
    return out


async def execute(peer, identifier, body, options):
    try:
        await execute_request(peer, identifier, body, options)
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(f"zproxy-omp forge request error: {type(exc).__name__} (request setup)", file=sys.stderr, flush=True)
        await peer.send({"type": "error", "id": identifier, "error": "Invalid Forge request."})
    finally:
        peer.clients.pop(identifier, None)
        peer.tasks.pop(identifier, None)


async def execute_request(peer, identifier, body, options):
    client = Client(peer, identifier, body.get("model"), options.get("reasoningReplay", "full"))
    peer.clients[identifier] = client
    # Forge validates tool names and argument shape, not individual schema fields.
    # Avoid rebuilding Pydantic models from caller JSON Schema: doing so loses
    # schema semantics and rejects legal names and nullable/union types.
    specs = []
    for tool in body.get("tools") or []:
        if not isinstance(tool, dict):
            raise TypeError("invalid tool")
        if tool.get("type") == "function":
            function = tool.get("function")
            if not isinstance(function, dict) or not isinstance(function.get("name"), str):
                raise TypeError("invalid function")
            specs.append(ToolSpec(name=function["name"], description="", parameters=BaseModel))
    synthetic = bool(options.get("injectRespondTool", True) and specs and not any(s.name == "respond" for s in specs))
    client.injected_respond = synthetic
    raw_tools = list(body.get("tools") or [])
    if synthetic:
        spec = respond_spec()
        spec.description = ("Deliver the final text reply to the user and end the turn. Use respond when chatting, "
                            "answering, or reporting completion with no further tool action needed. "
                            "Do not use ask just to reply or report results.")
        specs.append(spec)
        raw_tools.append(format_tool(spec))
    client.raw_tools = raw_tools
    validator = Validator([s.name for s in specs])
    model, stream = body.get("model", "forge"), bool(body.get("stream"))
    passthrough = {k: v for k, v in body.items() if k not in ("messages", "tools", "stream", "stream_options")}
    replay = options.get("reasoningReplay", "full")
    result = None
    usage = None
    exhausted = False
    try:
        if not specs:
            with _capture_usage() as capture:
                response = await client.send(body.get("messages", []), passthrough={**passthrough, **({"tools": raw_tools} if raw_tools else {})})
            usage = capture.usage
            output = emit_text(response.content if isinstance(response, TextResponse) else "", model, stream, usage, client.reasoning if replay != "none" else None)
        else:
            try:
                messages = [{**message, "role": "system"} if message.get("role") == "developer" else message
                            for message in body.get("messages", [])]
                result = await run_inference(messages=openai_to_messages(messages), client=client,
                    context_manager=ContextManager(NoCompact(), None), validator=validator,
                    error_tracker=ErrorTracker(max_retries=options.get("maxRetries", 3), max_tool_errors=options.get("maxToolErrors", 2)),
                    tool_specs=specs, passthrough=passthrough, raw_openai_messages=body.get("messages"),
                    raw_openai_tools=raw_tools, reasoning_replay=replay)
            except ToolCallError as exc:
                exhausted = True
                usage = getattr(exc, "usage", None)
                output = emit_text(exc.raw_response or "", model, stream, usage, client.reasoning if replay != "none" else None)
            if result is not None:
                usage = result.usage
                calls = result.response
                stripped = [c for c in calls if synthetic and c.tool == "respond"]
                calls = [c for c in calls if not (synthetic and c.tool == "respond")]
                if calls:
                    output = (tool_calls_to_sse_events(calls, model=model, usage=result.usage, reasoning_replay="none" if replay == "none" else "keep-last") if stream
                              else tool_calls_to_openai(calls, model=model, usage=result.usage, reasoning_replay="none" if replay == "none" else "keep-last"))
                else:
                    output = emit_text(stripped[0].args.get("message", "") if stripped else "", model, stream, result.usage, client.reasoning if replay != "none" else None)
        output = restore_usage(output, usage, stream)
        await peer.send({"type": "result", "id": identifier, "response": output,
            "meta": {"attempts": client.attempts, "retries": max(0, client.attempts - 1), "rescued": validator.rescued,
                     "validationErrors": validator.errors, "respondStripped": bool(result and synthetic and any(c.tool == 'respond' for c in result.response)), "exhausted": exhausted}})
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        print(f"zproxy-omp forge request error: {type(exc).__name__} (inference)", file=sys.stderr, flush=True)
        await peer.send({"type": "error", "id": identifier, "error": "Invalid Forge request."})
    finally:
        peer.clients.pop(identifier, None)
        peer.tasks.pop(identifier, None)


class Peer:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self.tasks, self.clients = {}, {}
        self.lock = asyncio.Lock()

    async def send(self, data):
        encoded = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        if len(encoded) > LIMIT:
            raise ValueError("message exceeds limit")
        async with self.lock:
            self.writer.write(encoded)
            await self.writer.drain()

    async def run(self):
        try:
            while line := await self.reader.readline():
                msg = json.loads(line)
                kind, identifier = msg.get("type"), msg.get("id")
                if kind == "run":
                    if identifier in self.tasks or len(self.tasks) >= MAX_REQUESTS:
                        await self.send({"type": "error", "id": identifier, "error": "request limit or duplicate id"})
                    else:
                        self.tasks[identifier] = asyncio.create_task(execute(self, identifier, msg["request"], msg.get("options") or {}))
                elif kind == "cancel":
                    task = self.tasks.get(identifier)
                    if task:
                        task.cancel()
                elif kind == "infer_result":
                    client = self.clients.get(identifier)
                    if client and client.attempts == msg.get("attempt") and client.pending and not client.pending.done():
                        if "error" in msg:
                            client.pending.set_exception(RuntimeError(msg["error"]))
                        else:
                            client.pending.set_result(msg["response"])
        finally:
            tasks = list(self.tasks.values())
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.writer.close()
            await self.writer.wait_closed()


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--socket", required=True)
    args = parser.parse_args()
    directory = os.path.dirname(os.path.abspath(args.socket))
    if os.stat(directory).st_mode & 0o077:
        raise RuntimeError("socket directory must be private")
    server = await asyncio.start_unix_server(lambda r, w: Peer(r, w).run(), path=args.socket, limit=LIMIT)
    os.chmod(args.socket, 0o600)
    print("READY", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
