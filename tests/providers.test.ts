import { describe, it, expect, vi, afterEach } from "vitest";
import { openaiCompatibleAdapter } from "../lib/providers/openai-compatible";
import { anthropicAdapter } from "../lib/providers/anthropic";

const sse = (lines: string[]) => new Response(lines.join("\n"), { status: 200 });

async function collect(gen: AsyncIterable<any>) {
  const out: any[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe("openai-compatible adapter", () => {
  it("streams text deltas then done", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
      "data: [DONE]",
    ])));
    const evs = await collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]));
    expect(evs.filter(e => e.type === "text").map(e => e.delta).join("")).toBe("Hello");
    expect(evs.at(-1)).toMatchObject({ type: "done", usage: { inputTokens: 3, outputTokens: 2 } });
  });

  it("throws ProviderError on 401", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad key", { status: 401 })));
    await expect(collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ status: 401 });
  });

  it("handles an SSE line split across chunks", async () => {
    const enc = new TextEncoder();
    const line = 'data: {"choices":[{"delta":{"content":"Split"}}]}\n';
    const half = Math.floor(line.length / 2);
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(line.slice(0, half)));
        c.enqueue(enc.encode(line.slice(half)));
        c.enqueue(enc.encode("data: [DONE]\n"));
        c.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const evs = await collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]));
    expect(evs.filter(e => e.type === "text").map(e => e.delta).join("")).toBe("Split");
  });
});

describe("anthropic adapter", () => {
  it("streams text deltas then done", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}',
      'data: {"type":"message_delta","usage":{"input_tokens":5,"output_tokens":1}}',
      'data: {"type":"message_stop"}',
    ])));
    const evs = await collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "system", content: "s" }, { role: "user", content: "hi" }]));
    expect(evs.filter(e => e.type === "text").map(e => e.delta).join("")).toBe("Hi");
    expect(evs.at(-1).type).toBe("done");
  });

  it("rejects a non-SSE 200 body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>landing</html>", { status: 200 })));
    await expect(collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("rejects a truncated stream with no message_stop", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}',
    ])));
    await expect(collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("rejects an anthropic error event", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"type":"error","error":{"message":"Overloaded"}}',
    ])));
    await expect(collect(anthropicAdapter.streamChat(
      { kind: "anthropic", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });
});

describe("adapter failure shapes", () => {
  it("openai rejects a non-SSE 200 body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>landing</html>", { status: 200 })));
    await expect(collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("openai rejects a truncated stream with no [DONE]", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"choices":[{"delta":{"content":"Hi"}}]}',
    ])));
    await expect(collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("openai rejects an error chunk", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      'data: {"error":{"message":"boom"}}',
      "data: [DONE]",
    ])));
    await expect(collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("wraps network failures in ProviderError", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(collect(openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }]))).rejects.toMatchObject({ name: "ProviderError" });
  });

  it("cancels the underlying stream when the consumer breaks early", async () => {
    const enc = new TextEncoder();
    let cancelled = false;
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n'));
      },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    for await (const ev of openaiCompatibleAdapter.streamChat(
      { kind: "openai_compatible", apiKey: "k", model: "m" },
      [{ role: "user", content: "hi" }])) {
      if (ev.type === "text") break;
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelled).toBe(true);
  });
});
