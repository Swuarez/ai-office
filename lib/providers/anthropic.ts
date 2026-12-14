import {
  joinUrl,
  sseDataLines,
  ProviderError,
  type Msg,
  type ProviderAdapter,
  type ProviderConfig,
  type StreamEvent,
} from "./types";

const DEFAULT_BASE = "https://api.anthropic.com";
const VERSION = "2023-06-01";

function headers(cfg: ProviderConfig) {
  return {
    "content-type": "application/json",
    "anthropic-version": VERSION,
    ...(cfg.apiKey ? { "x-api-key": cfg.apiKey } : {}),
  };
}

function toWire(messages: Msg[]) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const rest = messages.filter((m) => m.role !== "system").map((m) => {
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: [
          ...(m.content ? [{ type: "text", text: m.content }] : []),
          ...m.toolCalls.map((t) => ({
            type: "tool_use",
            id: t.id,
            name: t.name,
            input: safeJson(t.arguments),
          })),
        ],
      };
    }
    // Tool results arrive as user messages here; full tool_result blocks land with the M1 loop.
    return { role: m.role === "tool" ? "user" : m.role, content: m.content };
  });
  return { system: system || undefined, messages: rest };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

async function* streamChat(
  cfg: ProviderConfig,
  messages: Msg[],
  opts?: { signal?: AbortSignal },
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
  opts?: { signal?: AbortSignal },
): AsyncIterable<StreamEvent> {
  const { system, messages: wire } = toWire(messages);
  const res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/v1/messages"), {
    method: "POST",
    signal: opts?.signal,
    headers: headers(cfg),
    body: JSON.stringify({ model: cfg.model, max_tokens: 1024, stream: true, system, messages: wire }),
  });
  if (!res.ok) {
    throw new ProviderError(`provider error ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
  }
  const toolAcc = new Map<number, { id: string; name: string; args: string }>();
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;
  let sawStop = false;
  for await (const line of sseDataLines(res)) {
    let json: any;
    try {
      json = JSON.parse(line);
    } catch {
      throw new ProviderError("unexpected response format");
    }
    if (json.type === "error") {
      throw new ProviderError(json.error?.message ?? "provider error");
    }
    if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
      toolAcc.set(json.index ?? 0, {
        id: json.content_block.id ?? "",
        name: json.content_block.name ?? "",
        args: "",
      });
    } else if (json.type === "content_block_delta" && json.delta?.type === "text_delta") {
      if (json.delta.text) yield { type: "text", delta: json.delta.text };
    } else if (json.type === "content_block_delta" && json.delta?.type === "input_json_delta") {
      const cur = toolAcc.get(json.index ?? 0);
      if (cur) cur.args += json.delta.partial_json ?? "";
    } else if (json.type === "message_delta" && json.usage) {
      usage = {
        inputTokens: json.usage.input_tokens ?? usage?.inputTokens,
        outputTokens: json.usage.output_tokens ?? usage?.outputTokens,
      };
    } else if (json.type === "message_stop") {
      sawStop = true;
      break;
    }
  }
  if (!sawStop) throw new ProviderError("unexpected response format");
  for (const t of toolAcc.values()) {
    yield { type: "tool_call", id: t.id, name: t.name, arguments: t.args };
  }
  yield usage ? { type: "done", usage } : { type: "done" };
}

async function listModels(cfg: ProviderConfig): Promise<string[]> {
  const res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/v1/models"), {
    headers: headers(cfg),
  });
  if (!res.ok) {
    throw new ProviderError(`provider error ${res.status}: ${(await res.text()).slice(0, 200)}`, res.status);
  }
  const json: any = await res.json();
  return (json.data ?? []).map((m: any) => String(m.id));
}

export const anthropicAdapter: ProviderAdapter = { streamChat, listModels };
