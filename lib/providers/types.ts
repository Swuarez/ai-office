export type ToolCall = { id: string; name: string; arguments: string };

export type Msg = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCalls?: ToolCall[];
  toolResultId?: string;
  /** For role "tool": marks the result as an error (Anthropic tool_result is_error). */
  isError?: boolean;
};

export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "done"; usage?: { inputTokens?: number; outputTokens?: number } };

export type ProviderConfig = {
  kind: "anthropic" | "openai_compatible";
  baseURL?: string;
  apiKey?: string;
  model: string;
};

export interface ProviderAdapter {
  streamChat(
    cfg: ProviderConfig,
    messages: Msg[],
    opts?: { signal?: AbortSignal; tools?: ToolSpec[] },
  ): AsyncIterable<StreamEvent>;
  listModels(cfg: ProviderConfig): Promise<string[]>;
}

export class ProviderError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
  }
}

export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + path;
}

/** Yields SSE `data:` payloads, buffering partial lines across chunks. */
export async function* sseDataLines(res: Response): AsyncIterable<string> {
  if (!res.body) throw new ProviderError("unexpected response format: empty body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.startsWith("data:")) yield line.slice(5).trim();
      }
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail.startsWith("data:")) yield tail.slice(5).trim();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
