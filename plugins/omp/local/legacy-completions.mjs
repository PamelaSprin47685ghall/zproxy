// Bounded OpenAI chat-completion -> legacy `/v1/completions` response converters.

const utf8 = new TextEncoder();
const MAX_VISIBLE_BYTES = 16 * 1024 * 1024;

export function legacyResponse(chat) {
  return {
    id: chat.id.replace(/^chatcmpl-/, "cmpl-"),
    object: "text_completion",
    created: chat.created,
    model: chat.model,
    choices: chat.choices.map((choice) => ({
      index: choice.index,
      text: choice.message.content ?? "",
      finish_reason: choice.finish_reason,
      logprobs: null,
      ...(choice.message.reasoning_content ? { reasoning_content: choice.message.reasoning_content } : {}),
    })),
    usage: chat.usage,
  };
}

/** Convert only the official encoder's bounded SSE frames for the legacy route. */
export function legacyStream(source) {
  let pending = "";
  const decoder = new TextDecoder();
  const convert = (frame) =>
    frame
      .split("\n")
      .map((line) => {
        if (!line.startsWith("data: ") || line === "data: [DONE]") return line;
        const value = JSON.parse(line.slice(6));
        if (!Array.isArray(value.choices)) return line;
        return `data: ${JSON.stringify({
          ...value,
          id: value.id.replace(/^chatcmpl-/, "cmpl-"),
          object: "text_completion",
          choices: value.choices.map((choice) => ({
            index: choice.index,
            text: choice.delta?.content ?? "",
            finish_reason: choice.finish_reason,
            logprobs: null,
            ...(choice.delta?.reasoning_content ? { reasoning_content: choice.delta.reasoning_content } : {}),
          })),
        })}`;
      })
      .join("\n");
  return source.pipeThrough(new TransformStream({
    transform(chunk, output) {
      pending += decoder.decode(chunk, { stream: true });
      if (utf8.encode(pending).byteLength > MAX_VISIBLE_BYTES) {
        throw new Error("The completion frame exceeds its byte limit.");
      }
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        output.enqueue(utf8.encode(`${convert(pending.slice(0, end))}\n\n`));
        pending = pending.slice(end + 2);
      }
    },
    flush(output) {
      pending += decoder.decode();
      if (pending) output.enqueue(utf8.encode(convert(pending)));
    },
  }));
}
