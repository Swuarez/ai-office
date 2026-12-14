import { anthropicAdapter } from "./anthropic";
import { openaiCompatibleAdapter } from "./openai-compatible";
import type { ProviderConfig } from "./types";

export type TestResult = { ok: boolean; latencyMs: number; error?: string };

export async function testProvider(cfg: ProviderConfig): Promise<TestResult> {
  const started = Date.now();
  const adapter = cfg.kind === "anthropic" ? anthropicAdapter : openaiCompatibleAdapter;
  try {
    const gen = adapter.streamChat(
      cfg,
      [{ role: "user", content: "Reply with: ok" }],
      { signal: AbortSignal.timeout(15000) },
    );
    for await (const ev of gen) {
      if (ev.type === "text" || ev.type === "tool_call" || ev.type === "done") break;
    }
    return { ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, latencyMs: Date.now() - started, error: message };
  }
}
