import { describe, it, expect, vi, afterEach } from "vitest";
import { openaiCompatibleAdapter } from "../lib/providers/openai-compatible";
import { anthropicAdapter } from "../lib/providers/anthropic";
import type { Msg } from "../lib/providers/types";

const TOOLS = [{
  name: "file_read",
  description: "Read a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
}];

async function collect(gen: AsyncIterable<any>) {
  const out: any[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe("openai-compatible wire format", () => {
  it("sends tools + stream_options.include_usage", async () => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n', { status: 200 });
    }));
    await collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }],
      { tools: TOOLS },
    ));
    expect(body.tools?.[0]).toMatchObject({ type: "function", function: { name: "file_read" } });
    expect(body.stream_options?.include_usage).toBe(true);
  });

  it("maps tool result messages to role tool with tool_call_id", async () => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\n', { status: 200 });
    }));
    const messages: Msg[] = [
      { role: "user", content: "read it" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "file_read", arguments: '{"path":"a.txt"}' }] },
      { role: "tool", content: "file body", toolResultId: "call_1" },
    ];
    await collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" }, messages, { tools: TOOLS }));
    const toolMsg = body.messages.find((m: any) => m.role === "tool");
    expect(toolMsg).toMatchObject({ tool_call_id: "call_1", content: "file body" });
  });
});

describe("anthropic wire format", () => {
  it("sends tools with input_schema", async () => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response(
        'data: {"type":"message_stop"}\n', { status: 200 });
    }));
    await collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }],
      { tools: TOOLS },
    ));
    expect(body.tools?.[0]).toMatchObject({ name: "file_read", input_schema: TOOLS[0].parameters });
  });

  it("maps tool results to tool_result blocks with is_error", async () => {
    let body: any;
    vi.stubGlobal("fetch", vi.fn(async (_url: any, init: any) => {
      body = JSON.parse(init.body);
      return new Response('data: {"type":"message_stop"}\n', { status: 200 });
    }));
    const messages: Msg[] = [
      { role: "user", content: "read it" },
      { role: "assistant", content: "", toolCalls: [{ id: "tu_1", name: "file_read", arguments: '{"path":"a.txt"}' }] },
      { role: "tool", content: "nope", toolResultId: "tu_1", isError: true },
    ];
    await collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" }, messages, { tools: TOOLS }));
    const flat = JSON.stringify(body.messages);
    expect(flat).toContain('"tool_result"');
    expect(flat).toContain('"tool_use_id":"tu_1"');
    expect(flat).toContain('"is_error":true');
  });

  it("captures input_tokens from message_start usage", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response([
      'data: {"type":"message_start","message":{"usage":{"input_tokens":11,"output_tokens":3}}}',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}',
      'data: {"type":"message_delta","usage":{"output_tokens":7}}',
      'data: {"type":"message_stop"}',
    ].join("\n"), { status: 200 })));
    const evs = await collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]));
    expect(evs.at(-1)).toMatchObject({ type: "done", usage: { inputTokens: 11, outputTokens: 7 } });
  });
});

describe("listModels error wrapping", () => {
  it("openai: non-JSON 200 rejects ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not json", { status: 200 })));
    await expect(openaiCompatibleAdapter.listModels({ kind: "openai_compatible", apiKey: "k", model: "m" }))
      .rejects.toMatchObject({ name: "ProviderError" });
  });

  it("anthropic: data not an array rejects ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: "nope" }), { status: 200 })));
    await expect(anthropicAdapter.listModels({ kind: "anthropic", apiKey: "k", model: "m" }))
      .rejects.toMatchObject({ name: "ProviderError" });
  });
});
