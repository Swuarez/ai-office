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
  const rest: { role: string; content: unknown }[] = [];
  let pendingResults: { type: string; tool_use_id: string; content: string; is_error?: boolean }[] = [];
  const flushResults = () => {
    if (pendingResults.length) {
      rest.push({ role: "user", content: pendingResults });
      pendingResults = [];
    }
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      pendingResults.push({
        type: "tool_result",
        tool_use_id: m.toolResultId ?? "",
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }
    flushResults();
    if (m.role === "assistant" && m.toolCalls?.length) {
      rest.push({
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
      });
    } else {
      rest.push({ role: m.role, content: m.content });
    }
  }
  flushResults();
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
  const { system, messages: wire } = toWire(messages);
  const res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/v1/messages"), {
    method: "POST",
    signal: opts?.signal,
    headers: headers(cfg),
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 1024,
      stream: true,
      system,
      messages: wire,
      ...(opts?.tools?.length
        ? { tools: opts.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) }
        : {}),
    }),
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
    if (json.type === "message_start" && json.message?.usage) {
      usage = {
        inputTokens: json.message.usage.input_tokens,
        outputTokens: json.message.usage.output_tokens ?? usage?.outputTokens,
      };
    } else if (json.type === "content_block_start" && json.content_block?.type === "tool_use") {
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
  let res: Response;
  try {
    res = await fetch(joinUrl(cfg.baseURL ?? DEFAULT_BASE, "/v1/models"), {
      headers: headers(cfg),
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

export const anthropicAdapter: ProviderAdapter = { streamChat, listModels };
