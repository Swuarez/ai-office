import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { createProvider } from "../lib/providers/store";
import { POST as postTask } from "../app/api/tasks/route";
import { GET as getTaskDetail } from "../app/api/tasks/[id]/route";

afterEach(() => vi.unstubAllEnvs());

function startStubProvider(): Promise<{ baseURL: string; close: () => void }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n');
        res.write('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"stubbed done"}}\n');
        res.write('data: {"type":"message_delta","usage":{"output_tokens":3}}\n');
        res.write('data: {"type":"message_stop"}\n');
        res.end();
      }, 120);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ baseURL: `http://127.0.0.1:${port}`, close: () => server.close() });
    });
  });
}

async function waitForStatus(id: string, status: string, timeoutMs = 6000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await getTaskDetail(new Request("http://x"), { params: Promise.resolve({ id }) });
    const json = await res.json();
    if (json.task?.status === status) return json;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`task ${id} never reached ${status}`);
}

describe("API-started async runs (regression: closed DB handle)", () => {
  it("completes a task via POST and claims the next queued task", async () => {
    const stub = await startStubProvider();
    try {
      const p = join(mkdtempSync(join(tmpdir(), "aoff-async-")), "db.sqlite");
      vi.stubEnv("AI_OFFICE_DB", p);
      vi.stubEnv("ANTHROPIC_API_KEY", "");
      vi.stubEnv("OPENAI_API_KEY", "");

      const db = openDb(p);
      createProvider(db, {
        name: "stub",
        kind: "anthropic",
        baseURL: stub.baseURL,
        apiKey: "test-key",
        defaultModel: "stub-model",
      });
      db.close();

      const post = (title: string) => postTask(new Request("http://x/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roomSlug: "coding", title }),
      }));

      const r1 = await post("async one");
      expect(r1.status).toBe(201);
      const t1 = await r1.json();
      const r2 = await post("async two");
      const t2 = await r2.json();

      const d1 = await waitForStatus(t1.id, "done");
      expect(d1.task.result).toContain("stubbed done");

      const d2 = await waitForStatus(t2.id, "done");
      expect(d2.task.result).toContain("stubbed done");
    } finally {
      stub.close();
    }
  });
});
