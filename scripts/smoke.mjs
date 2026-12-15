#!/usr/bin/env node
// End-to-end smoke test against the real engine binary + embedded SPA, using a
// local mock OpenAI-compatible streaming provider. No external network.
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const shell = isWin;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  throw new Error(message);
}

function check(condition, message) {
  if (!condition) fail(message);
  console.log(`  ok  ${message}`);
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        resolveBody({});
      }
    });
    req.on("error", reject);
  });
}

async function startMockProvider() {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/v1/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const body = await readBody(req);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const systemText = messages
      .filter((m) => m && m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    const isCurator = systemText.includes("Librarian");
    const replyText = isCurator
      ? JSON.stringify({ summary: "Vault already tidy.", changes: [] })
      : "Smoke check complete.";
    const chunks = [];
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: replyText } }],
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        }),
      );
      return;
    }
    const first = replyText.slice(0, Math.ceil(replyText.length / 2));
    const second = replyText.slice(first.length);
    for (const piece of [first, second]) {
      if (!piece) continue;
      chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    }
    chunks.push(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } })}\n\n`,
    );
    chunks.push("data: [DONE]\n\n");
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(chunks.join(""));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return { server, port: server.address().port };
}

async function main() {
  const distIndex = join(root, "dist", "index.html");
  if (!existsSync(distIndex)) {
    console.log("dist/ missing; building frontend first...");
    execSync("npm run build", { cwd: root, stdio: "inherit", shell });
  }

  console.log("building engine binary...");
  execSync(
    "cargo build --manifest-path src-tauri/Cargo.toml -p ai-office-engine --bin ai-office-server",
    { cwd: root, stdio: "inherit", shell },
  );
  const bin = join(
    root,
    "src-tauri",
    "target",
    "debug",
    isWin ? "ai-office-server.exe" : "ai-office-server",
  );
  check(existsSync(bin), "engine binary exists");

  const dataDir = mkdtempSync(join(os.tmpdir(), "ai-office-smoke-"));
  const enginePort = await freePort();
  const base = `http://127.0.0.1:${enginePort}`;
  const mock = await startMockProvider();

  let engineLog = "";
  const engine = spawn(bin, [], {
    cwd: root,
    env: {
      ...process.env,
      AI_OFFICE_DATA_DIR: dataDir,
      PORT: String(enginePort),
      AI_OFFICE_HOST: "127.0.0.1",
      AI_OFFICE_NO_WATCH: "1",
      AI_OFFICE_VAULT: join(dataDir, "brain-vault"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  engine.stdout.on("data", (d) => (engineLog += d.toString()));
  engine.stderr.on("data", (d) => (engineLog += d.toString()));

  const sseEvents = [];
  const sseAbort = new AbortController();
  let sseReady = Promise.resolve();

  async function api(path, { method = "GET", body, raw = false } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (raw) return { status: res.status, res };
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  }

  try {
    // Wait for health
    const deadline = Date.now() + 20_000;
    let healthy = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // still starting
      }
      await sleep(150);
    }
    check(healthy, "engine health endpoint responds");
    check(engine.exitCode === null, "engine process still running");

    console.log("\n[surface]");
    const health = await api("/api/health");
    check(health.data?.ok === true && health.data?.activeTasks === 0, "GET /api/health");

    const htmlRes = await api("/", { raw: true });
    const html = await htmlRes.res.text();
    check(
      htmlRes.status === 200 && htmlRes.res.headers.get("content-type")?.includes("text/html"),
      "GET / serves embedded SPA",
    );
    check(/<div id="root">/.test(html), "SPA markup contains #root");
    const spaRes = await api("/rooms/coding", { raw: true });
    check(spaRes.status === 200, "SPA fallback serves /rooms/coding");

    const rooms = await api("/api/rooms");
    check(rooms.status === 200 && rooms.data.rooms.length === 3, "GET /api/rooms returns 3 rooms");
    check(
      ["coding", "content", "research"].every((slug) =>
        rooms.data.rooms.some((r) => r.slug === slug),
      ),
      "seeded room slugs are coding/content/research",
    );

    console.log("\n[provider + task flow]");
    const createdProvider = await api("/api/providers", {
      method: "POST",
      body: {
        name: "Smoke Mock",
        kind: "openai_compatible",
        baseURL: `http://127.0.0.1:${mock.port}/v1`,
        apiKey: "smoke-key",
        defaultModel: "mock-model",
      },
    });
    check(createdProvider.status === 201, "POST /api/providers creates provider");
    check(createdProvider.data.apiKey === undefined, "provider response hides API key");
    const providerId = createdProvider.data.id;

    const tested = await api(`/api/providers/${providerId}/test`, { method: "POST", body: {} });
    check(tested.status === 200 && tested.data.ok === true, "POST /api/providers/:id/test succeeds");

    const settings = await api("/api/settings");
    check(settings.status === 200 && settings.data.settings.vaultPath, "GET /api/settings");
    const saved = await api("/api/settings", {
      method: "PUT",
      body: { inputCostPerMillion: 1, outputCostPerMillion: 2, curatorThreshold: 5 },
    });
    check(
      saved.status === 200 && saved.data.settings.curatorThreshold === 5,
      "PUT /api/settings updates curator + cost rates",
    );

    // Subscribe to SSE before creating the task.
    sseReady = fetch(`${base}/api/events`, {
      signal: sseAbort.signal,
      headers: { accept: "text/event-stream" },
    }).then(async (res) => {
      check(res.status === 200, "GET /api/events opens SSE stream");
      check(
        res.headers.get("content-type")?.includes("text/event-stream"),
        "SSE content-type is text/event-stream",
      );
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let split;
          while ((split = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const dataLines = block
              .split("\n")
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim());
            if (!dataLines.length) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n"));
              if (parsed && typeof parsed === "object" && parsed.type) sseEvents.push(parsed);
            } catch {
              // ignore malformed keepalives
            }
          }
        }
      } catch (err) {
        if (err?.name !== "AbortError") throw err;
      }
    });
    await sleep(150);

    const createdTask = await api("/api/tasks", {
      method: "POST",
      body: { roomSlug: "coding", title: "Smoke task", description: "Verify the engine loop." },
    });
    check(createdTask.status === 201 && createdTask.data.id, "POST /api/tasks creates task");
    const taskId = createdTask.data.id;

    let detail = null;
    const taskDeadline = Date.now() + 15_000;
    while (Date.now() < taskDeadline) {
      const res = await api(`/api/tasks/${taskId}`);
      if (res.status === 200) {
        detail = res.data;
        if (["done", "failed", "cancelled"].includes(detail.task.status)) break;
      }
      await sleep(120);
    }
    check(detail?.task?.status === "done", `task completes (status=${detail?.task?.status})`);
    check(
      typeof detail.task.result === "string" && detail.task.result.includes("Smoke check complete."),
      "task result includes mock model output",
    );
    check(
      Array.isArray(detail.events) && detail.events.length > 0,
      "task detail includes transcript events",
    );

    const sseDeadline = Date.now() + 3_000;
    while (Date.now() < sseDeadline) {
      if (
        sseEvents.some((e) => e.type === "task.created") &&
        sseEvents.some((e) => e.type === "task.done")
      ) {
        break;
      }
      await sleep(100);
    }
    check(sseEvents.some((e) => e.type === "task.created"), "SSE emitted task.created");
    check(sseEvents.some((e) => e.type === "task.done"), "SSE emitted task.done");

    const usage = await api("/api/usage");
    check(usage.status === 200 && usage.data.inputTokens === 12 && usage.data.outputTokens === 5, "usage tracks tokens");
    check(usage.data.tasksDone >= 1 && usage.data.estimatedCost > 0, "usage tracks done tasks + estimated cost");
    check(usage.data.inputCostPerMillion === 1 && usage.data.outputCostPerMillion === 2, "usage echoes saved rates");

    console.log("\n[approvals + brain]");
    const approvals = await api("/api/approvals?status=all");
    check(approvals.status === 200 && Array.isArray(approvals.data.approvals), "GET /api/approvals");
    const rules = await api("/api/approval-rules");
    check(rules.status === 200 && Array.isArray(rules.data.rules), "GET /api/approval-rules");

    const curator = await api("/api/brain/curator");
    check(
      curator.status === 200 && curator.data.threshold === 5 && curator.data.running === false,
      "GET /api/brain/curator",
    );
    const curatorRun = await api("/api/brain/curator/run", { method: "POST", body: {} });
    check(
      curatorRun.status === 200 && curatorRun.data.id && curatorRun.data.status === "completed",
      `POST /api/brain/curator/run (status=${curatorRun.data?.status})`,
    );
    const notes = await api("/api/brain/notes");
    check(notes.status === 200 && Array.isArray(notes.data.notes), "GET /api/brain/notes");

    console.log(`\nSMOKE PASSED (${sseEvents.length} SSE events observed)`);
  } catch (err) {
    console.error(`\nSMOKE FAILED: ${err instanceof Error ? err.message : String(err)}`);
    if (engineLog.trim()) {
      console.error("\n--- engine log (tail) ---");
      console.error(engineLog.trim().split("\n").slice(-30).join("\n"));
    }
    process.exitCode = 1;
  } finally {
    sseAbort.abort();
    await Promise.resolve(sseReady).catch(() => {});
    try {
      engine.kill();
    } catch {
      // ignore
    }
    if (isWin && engine.pid) {
      spawn("taskkill", ["/pid", String(engine.pid), "/T", "/F"], { stdio: "ignore" });
    }
    mock.server.close();
    mock.server.closeAllConnections?.();
    await sleep(350);
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // temp dir cleanup is best-effort on Windows
    }
  }
}

main();
