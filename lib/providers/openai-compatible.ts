import {
  joinUrl,
  sseDataLines,
  ProviderError,
  type Msg,
  type ProviderAdapter,
  type ProviderConfig,
  type StreamEvent,
  type ToolSpec,
} from "./types";

const DEFAULT_BASE = "https://api.openai.com/v1";

function toWire(messages: Msg[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      return { role: "tool", content: m.content, tool_call_id: m.toolResultId ?? "" };
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: m.content,
        tool_calls: m.toolCalls.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: t.name, arguments: t.arguments },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

async function* streamChat(
  cfg: ProviderConfig,
  messages: Msg[],
  opts?: { signal?: AbortSignal; tools?: ToolSpec[] },
): AsyncIterable<StreamEvent> {
  try {
    yield* streamInner(cfg, messages, opts);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(err instanceof Error ? err.message : String(err));
  }
}

async function* streamInner(
  cfg: ProviderConfig,
  messages: Msg[],
  opts?: { signal?: AbortSignal; tools?: ToolSpec[] },
): AsyncIterable<StreamEvent> {
  const res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/chat/completions"), {
    method: "POST",
    signal: opts?.signal,
    headers: {
      "content-type": "application/json",
      ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: cfg.model,
      stream: true,
      // include_usage: some exotic compat servers may reject unknown fields — accepted tradeoff (M1 pin).
      stream_options: { include_usage: true },
      messages: toWire(messages),
      ...(opts?.tools?.length
        ? {
            tools: opts.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    }),
  });
  if (!res.ok) {
    throw new ProviderError(`provider error ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
  }
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let usage: StreamEvent & { type: "done" } | undefined;
  let sawDone = false;
  for await (const line of sseDataLines(res)) {
    if (line === "[DONE]") { sawDone = true; break; }
    let json: any;
    try {
      json = JSON.parse(line);
    } catch {
      throw new ProviderError("unexpected response format");
    }
    if (json.error) {
      throw new ProviderError(json.error.message ?? "provider error");
    }
    const delta = json.choices?.[0]?.delta;
    if (typeof delta?.content === "string" && delta.content) {
      yield { type: "text", delta: delta.content };
    }
    for (const tc of delta?.tool_calls ?? []) {
      const i = tc.index ?? 0;
      const cur = toolAcc.get(i) ?? { id: "", name: "", args: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name = tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      toolAcc.set(i, cur);
    }
    if (json.usage) {
      usage = {
        type: "done",
        usage: { inputTokens: json.usage.prompt_tokens, outputTokens: json.usage.completion_tokens },
      };
    }
  }
  if (!sawDone) throw new ProviderError("unexpected response format");
  for (const t of toolAcc.values()) {
    yield { type: "tool_call", id: t.id, name: t.name, arguments: t.args };
  }
  yield usage ?? { type: "done" };
}

async function listModels(cfg: ProviderConfig): Promise<string[]> {
  let res: Response;
  try {
    res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/models"), {
      headers: { ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
    });
  } catch (err) {
    throw new ProviderError(err instanceof Error ? err.message : String(err));
  }
  if (!res.ok) {
    throw new ProviderError(`provider error ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
  }
  let json: any;
  try {
    json = await res.json();
  } catch {
    throw new ProviderError("unexpected response format");
  }
  if (!Array.isArray(json?.data)) throw new ProviderError("unexpected response format");
  return json.data.map((m: any) => String(m.id));
}

export const openaiCompatibleAdapter: ProviderAdapter = { streamChat, listModels };
