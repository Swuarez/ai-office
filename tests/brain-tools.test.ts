import { describe, it, expect, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDb, type Db } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import { createProvider } from "../lib/providers/store";
import { setSettings } from "../lib/settings";
import { claimNextTask, createTask, getTask, listEvents, setTaskStatus } from "../lib/tasks/store";
import { resolveVaultFile, createBrainNote, updateNoteBody } from "../lib/brain/notes";
import { syncVault, searchNotes, getNote, getGraph } from "../lib/brain/store";
import { brainReadTool, brainWriteTool } from "../lib/tools/brain";
import { M1_TOOLS, getTool } from "../lib/tools/index";
import type { ToolContext } from "../lib/tools/types";
import { subscribeOfficeEvents, type OfficeEvent } from "../lib/events";
import { runTask } from "../lib/orchestrator";
import type { ProviderAdapter, Msg, StreamEvent } from "../lib/providers/types";

const unsubs: (() => void)[] = [];
afterEach(() => {
  while (unsubs.length) unsubs.pop()!();
});

function captureEvents(): OfficeEvent[] {
  const events: OfficeEvent[] = [];
  const un = subscribeOfficeEvents((e) => events.push(e));
  unsubs.push(un);
  return events;
}

function makeVault() {
  const root = mkdtempSync(join(tmpdir(), "aoff-bnotes-"));
  const vault = join(root, "vault");
  return { root, vault };
}

function writeFile(root: string, rel: string, content: string) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function toolSetup() {
  const { root, vault } = makeVault();
  const db = openDb(":memory:");
  setSettings(db, { vaultPath: vault });
  const room = getRoomBySlug(db, "coding")!;
  const agent = listAgentsByRoom(db, room.id)[0];
  const task = createTask(db, { roomId: room.id, title: "do work" });
  claimNextTask(db, agent.id);
  const ctx: ToolContext = {
    workspacePath: join(root, "ws"),
    taskId: task.id,
    db,
    urlCache: new Map(),
  };
  return { root, vault, db, room, agent, task, ctx };
}

describe("brain notes: create", () => {
  it("writes a room-scoped note atomically with ordered frontmatter, derives title, syncs and emits event", () => {
    const { vault } = makeVault();
    const db = openDb(":memory:");
    const events = captureEvents();
    const res = createBrainNote(
      db,
      vault,
      { type: "procedure", content: "# Deploy checklist\n\nRun migrations first. #deploy", confidence: 0.9 },
      { room: "coding", agent: "Dev", taskId: "task-9", roomId: "room-uuid" },
    );
    expect(res).toMatchObject({ path: "rooms/coding/Deploy checklist.md", title: "Deploy checklist", related: [] });
    const abs = join(vault, "rooms", "coding", "Deploy checklist.md");
    expect(existsSync(abs)).toBe(true);
    const text = readFileSync(abs, "utf8");
    const order = ["type: procedure", "scope: room", "room: coding", "agent: Dev", "confidence: 0.9", "source_task: task-9", "status: active", "created: "];
    let last = -1;
    for (const line of order) {
      const idx = text.indexOf(line);
      expect(idx, `missing/out of order: ${line}`).toBeGreaterThan(last);
      last = idx;
    }
    expect(text).toContain("Run migrations first. #deploy");
    expect(searchNotes(db, "migrations")).toHaveLength(1);
    expect(events.some((e) => e.type === "brain.note.created" && e.path === "rooms/coding/Deploy checklist.md" && e.roomId === "room-uuid" && e.taskId === "task-9")).toBe(true);
  });

  it("defaults scope to global without a room and to room with a room; clamps confidence; supports global/agent folders", () => {
    const { vault } = makeVault();
    const db = openDb(":memory:");
    const g = createBrainNote(db, vault, { type: "fact", content: "Global truth.", confidence: 2 }, { agent: "Dev" });
    expect(g.path).toBe("global/Global truth.md");
    expect(getNote(db, g.path)!.note).toMatchObject({ scope: "global", confidence: 1, room: null, agent: "Dev", sourceTask: null });

    const r = createBrainNote(db, vault, { type: "fact", content: "Room truth.", confidence: -3, scope: "global" }, { room: "content" });
    expect(r.path).toBe("global/Room truth.md");
    expect(getNote(db, r.path)!.note).toMatchObject({ scope: "global", confidence: 0, room: "content" });

    const a = createBrainNote(db, vault, { type: "preference", content: "Agent habit.", scope: "agent" }, { room: "coding", agent: "Dev" });
    expect(a.path).toBe("agents/Dev/Agent habit.md");
    expect(getNote(db, a.path)!.note).toMatchObject({ scope: "agent", confidence: 0.7, agent: "Dev", room: "coding" });
  });

  it("rejects invalid type, scope, content, confidence and missing scope context", () => {
    const { vault } = makeVault();
    const db = openDb(":memory:");
    expect(() => createBrainNote(db, vault, { type: "map", content: "x" })).toThrow(/type/);
    expect(() => createBrainNote(db, vault, { type: "bogus", content: "x" })).toThrow(/type/);
    expect(() => createBrainNote(db, vault, { type: "fact", content: "   " })).toThrow(/content/);
    expect(() => createBrainNote(db, vault, { type: "fact", content: "x", confidence: Number.NaN })).toThrow(/confidence/);
    expect(() => createBrainNote(db, vault, { type: "fact", content: "x", scope: "weird" })).toThrow(/scope/);
    expect(() => createBrainNote(db, vault, { type: "fact", content: "x", scope: "room" })).toThrow(/room/);
    expect(() => createBrainNote(db, vault, { type: "fact", content: "x", scope: "agent" })).toThrow(/agent/);
  });

  it("ensures globally unique, Windows-safe titles across scopes", () => {
    const { vault } = makeVault();
    const db = openDb(":memory:");
    const a = createBrainNote(db, vault, { type: "fact", content: "One", title: "Shared title" }, { room: "coding" });
    const b = createBrainNote(db, vault, { type: "fact", content: "Two", title: "Shared title" }, {});
    const c = createBrainNote(db, vault, { type: "fact", content: "Three", title: "shared TITLE" }, { room: "content" });
    expect(a.title).toBe("Shared title");
    expect(b.title).toBe("Shared title 2");
    expect(c.title).toBe("Shared title 3");
    expect(new Set([a.path, b.path, c.path]).size).toBe(3);

    const illegal = createBrainNote(db, vault, { type: "fact", content: "Four", title: "Deploy: checklist?" }, {});
    expect(illegal.title).toBe("Deploy checklist");
    const reserved = createBrainNote(db, vault, { type: "fact", content: "Five", title: "CON" }, {});
    expect(reserved.title).toBe("CON_");
    expect(reserved.path).toBe("global/CON_.md");
  });

  it("expands explicit links (validated, case-insensitive) and appends auto-links to related notes", () => {
    const { vault } = makeVault();
    const db = openDb(":memory:");
    createBrainNote(db, vault, { type: "procedure", content: "Run migrations then smoke the webhook. #deploy", title: "Deploy checklist" }, {});
    createBrainNote(db, vault, { type: "fact", content: "Flaky timer tests need advancing. #testing", title: "Login tests" }, {});

    const a = createBrainNote(
      db,
      vault,
      { type: "fact", content: "Steps for release day.", title: "Release day", links: ["deploy CHECKLIST", "No such note", "Deploy checklist"] },
      {},
    );
    expect(a.related).toEqual(["Deploy checklist"]);
    const aBody = getNote(db, a.path)!.note.body;
    expect(aBody).toContain("Related: [[Deploy checklist]]");
    expect(aBody).not.toContain("No such note");

    const b = createBrainNote(
      db,
      vault,
      { type: "procedure", content: "Timer debugging: advance fake timers before asserting #testing", title: "Timer debugging" },
      {},
    );
    expect(b.related).toContain("Login tests");
    expect(getNote(db, b.path)!.note.body).toContain("Related: [[Login tests]]");

    // Already-linked notes are not duplicated in the Related line.
    const c = createBrainNote(
      db,
      vault,
      { type: "fact", content: "See [[Deploy checklist]] for the full steps and deploy details.", title: "Deploy summary", links: ["Deploy checklist"] },
      {},
    );
    expect(c.related).toEqual([]);
    expect(getNote(db, c.path)!.note.body).not.toContain("Related:");
  });
});

describe("brain notes: update + path safety", () => {
  it("updateNoteBody preserves raw frontmatter verbatim, reindexes, emits event, rejects unknown/traversal", () => {
    const { root, vault } = makeVault();
    const db = openDb(":memory:");
    mkdirSync(vault, { recursive: true });
    writeFile(vault, "Custom note.md", "---\r\ntype: fact\r\nx-custom: keep: me\r\n---\r\n\r\noldword content\r\n");
    syncVault(db, vault);
    const events = captureEvents();

    const updated = updateNoteBody(db, vault, "Custom note.md", "Fresh body with newword.\n");
    expect(updated.note.body).toBe("Fresh body with newword.");
    const raw = readFileSync(join(vault, "Custom note.md"), "utf8");
    expect(raw).toContain("x-custom: keep: me");
    expect(raw).toContain("Fresh body with newword.");
    expect(raw).not.toContain("oldword");
    expect(searchNotes(db, "newword")).toHaveLength(1);
    expect(searchNotes(db, "oldword")).toEqual([]);
    expect(events.some((e) => e.type === "brain.note.updated" && e.path === "Custom note.md")).toBe(true);

    expect(() => updateNoteBody(db, vault, "nope.md", "x")).toThrow(/not found/);
    expect(() => updateNoteBody(db, vault, "../outside.md", "x")).toThrow();
    expect(existsSync(join(root, "outside.md"))).toBe(false);

    // Backlinks re-resolve after a body edit adds a wikilink.
    updateNoteBody(db, vault, "Custom note.md", "Now links [[Custom note]]? self only. Link [[Other]].");
    expect(getGraph(db).totals.links).toBe(0);
  });

  it("resolveVaultFile rejects traversal, absolute paths and junction escapes inside the vault", () => {
    const { root, vault } = makeVault();
    mkdirSync(vault, { recursive: true });
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(vault, "linkdir"), "junction");
    expect(() => resolveVaultFile(vault, "../evil.md")).toThrow(/invalid vault path/);
    expect(() => resolveVaultFile(vault, "C:/evil.md")).toThrow(/invalid vault path/);
    expect(() => resolveVaultFile(vault, "linkdir/evil.md")).toThrow(/outside vault/);
    const ok = resolveVaultFile(vault, "global/Good note.md");
    expect(ok.replace(/\\/g, "/")).toContain("global/Good note.md");
  });
});

describe("brain tools", () => {
  it("both tools are registered in M1_TOOLS", () => {
    expect(getTool("brain_read")).toBe(brainReadTool);
    expect(getTool("brain_write")).toBe(brainWriteTool);
    expect(M1_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(["brain_read", "brain_write"]));
  });

  it("brain_write files a note for the current task, returns details, and emits an office event", async () => {
    const { vault, db, room, agent, task, ctx } = toolSetup();
    const events = captureEvents();
    const res = await brainWriteTool.execute(
      { type: "procedure", content: "Run migrations then smoke the webhook. #deploy", confidence: 0.85, title: "Deploy checklist" },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("Filed");
    expect(res.content).toContain("Deploy checklist");
    expect(res.content).toContain("rooms/coding/Deploy checklist.md");
    const abs = join(vault, "rooms/coding/Deploy checklist.md");
    expect(existsSync(abs)).toBe(true);
    const text = readFileSync(abs, "utf8");
    expect(text).toContain(`source_task: ${task.id}`);
    expect(text).toContain("agent: Dev");
    expect(text).toContain("confidence: 0.85");
    expect(events.some((e) => e.type === "brain.note.created" && e.path === "rooms/coding/Deploy checklist.md" && e.roomId === room.id && e.taskId === task.id)).toBe(true);
  });

  it("brain_write rejects bad args without writing files", async () => {
    const { vault, ctx } = toolSetup();
    for (const [args, re] of [
      [{ type: "fact", content: "" }, /content/],
      [{ type: "map", content: "x" }, /type/],
      [{ type: "fact", content: "x", confidence: "high" }, /confidence/],
      [{ type: "fact", content: "x", scope: "galaxy" }, /scope/],
      [{ type: "fact", content: "x", links: "nope" }, /links/],
    ] as [Record<string, unknown>, RegExp][]) {
      const res = await brainWriteTool.execute(args, ctx);
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(res.content).toMatch(re);
    }
    expect(existsSync(join(vault, "rooms"))).toBe(false);
  });

  it("brain_read searches scoped excerpts, returns full notes by id, and syncs external files first", async () => {
    const { vault, db, room, ctx } = toolSetup();
    const content = getRoomBySlug(db, "content")!;
    createBrainNote(db, vault, { type: "fact", content: "sharedword global knowledge", title: "Global note", scope: "global" }, { room: "coding", agent: "Dev" });
    createBrainNote(db, vault, { type: "fact", content: "sharedword coding knowledge", title: "Coding note" }, { room: "coding", agent: "Dev" });
    createBrainNote(db, vault, { type: "fact", content: "sharedword content knowledge", title: "Content note" }, { room: "content", agent: "Creator" });
    createBrainNote(db, vault, { type: "fact", content: "sharedword dev private tip", title: "Dev tip", scope: "agent" }, { room: "coding", agent: "Dev" });

    const all = await brainReadTool.execute({ query: "sharedword" }, ctx);
    expect(all.isError).toBeFalsy();
    for (const t of ["Global note", "Coding note", "Content note", "Dev tip"]) expect(all.content).toContain(t);

    const roomRes = await brainReadTool.execute({ query: "sharedword", scope: "room" }, ctx);
    expect(roomRes.content).toContain("Coding note");
    expect(roomRes.content).not.toContain("Content note");
    expect(roomRes.content).not.toContain("Global note");

    const globalRes = await brainReadTool.execute({ query: "sharedword", scope: "global" }, ctx);
    expect(globalRes.content).toContain("Global note");
    expect(globalRes.content).not.toContain("Coding note");

    const agentRes = await brainReadTool.execute({ query: "sharedword", scope: "agent" }, ctx);
    expect(agentRes.content).toContain("Dev tip");
    expect(agentRes.content).not.toContain("Coding note");

    const full = await brainReadTool.execute({ id: "rooms/coding/Coding note.md" }, ctx);
    expect(full.isError).toBeFalsy();
    expect(full.content).toContain("sharedword coding knowledge");
    expect(full.content).toContain("rooms/coding/Coding note.md");

    // External Obsidian file written after the last index sync is picked up before reading.
    writeFile(vault, "Ideas/From obsidian.md", "externalonium insight from the vault\n");
    const ext = await brainReadTool.execute({ query: "externalonium" }, ctx);
    expect(ext.content).toContain("From obsidian");
    expect(room.id).toBeTruthy();
    expect(content.id).toBeTruthy();

    const none = await brainReadTool.execute({ query: "zzzznotfoundzzzz" }, ctx);
    expect(none.isError).toBeFalsy();
    expect(none.content).toMatch(/No matching notes/);

    expect((await brainReadTool.execute({}, ctx)).isError).toBe(true);
    expect((await brainReadTool.execute({ id: "nope.md" }, ctx)).isError).toBe(true);
    expect((await brainReadTool.execute({ query: "x", scope: "galaxy" }, ctx)).isError).toBe(true);
    const limited = await brainReadTool.execute({ query: "sharedword", limit: 1 }, ctx);
    expect((limited.content.match(/^## /gm) ?? []).length).toBe(1);
  });
});

type Script = Array<StreamEvent[] | Error>;

function fakeAdapter(script: Script) {
  const calls: Msg[][] = [];
  let i = 0;
  const adapter: ProviderAdapter = {
    async *streamChat(_cfg, messages) {
      calls.push(messages.map((m) => ({ ...m })));
      const step = script[Math.min(i, script.length - 1)];
      i++;
      if (step instanceof Error) throw step;
      for (const e of step) yield e;
    },
    async listModels() { return []; },
  };
  return { adapter, calls };
}

function orchSetup() {
  const { root, vault } = makeVault();
  const db = openDb(":memory:");
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  setSettings(db, { workspacePath: ws, vaultPath: vault, maxStepsPerTask: 12 });
  createProvider(db, { name: "fake", kind: "anthropic", defaultModel: "m" });
  const room = getRoomBySlug(db, "coding")!;
  const agent = listAgentsByRoom(db, room.id)[0];
  const newTask = (title: string, description?: string) => {
    const t = createTask(db, { roomId: room.id, title, description });
    claimNextTask(db, agent.id);
    setTaskStatus(db, t.id, "assigned");
    return { ...t, assignedAgentId: agent.id };
  };
  return { root, vault, db, room, agent, newTask };
}

function systemOf(calls: Msg[][]): string {
  return calls[0].find((m) => m.role === "system")?.content ?? "";
}

describe("orchestrator ambient brain context", () => {
  it("injects global + current-room + own-agent notes into the system prompt, excluding other rooms", async () => {
    const { vault, db, agent, newTask } = orchSetup();
    createBrainNote(db, vault, { type: "fact", content: "kubernetes clusters need ingress controllers", title: "Shared cluster fact", scope: "global" }, { room: "coding", agent: "Dev" });
    createBrainNote(db, vault, { type: "procedure", content: "kubernetes cluster rollout procedure for coding", title: "Coding cluster runbook" }, { room: "coding", agent: "Dev" });
    createBrainNote(db, vault, { type: "fact", content: "kubernetes cluster messaging guidelines", title: "Content cluster guide" }, { room: "content", agent: "Creator" });
    createBrainNote(db, vault, { type: "preference", content: "kubernetes cluster tip from dev", title: "Dev cluster tip", scope: "agent" }, { room: "coding", agent: "Dev" });

    const t = newTask("kubernetes cluster rollout plan");
    const fake = fakeAdapter([[{ type: "text", delta: "ok" }, { type: "done", usage: { inputTokens: 1, outputTokens: 1 } }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t.id)!.status).toBe("done");
    const sys = systemOf(fake.calls);
    expect(sys).toContain("## Brain context");
    expect(sys).toContain("Shared cluster fact");
    expect(sys).toContain("Coding cluster runbook");
    expect(sys).toContain("Dev cluster tip");
    expect(sys).not.toContain("Content cluster guide");
    expect(agent.name).toBe("Dev");
  });

  it("omits the Brain context block when nothing matches and never creates the vault folder", async () => {
    const { root, vault, db, newTask } = orchSetup();
    const missingVault = join(root, "never-created-vault");
    setSettings(db, { vaultPath: missingVault });
    const t = newTask("ordinary task with no notes");
    const fake = fakeAdapter([[{ type: "text", delta: "ok" }, { type: "done" }]]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(systemOf(fake.calls)).not.toContain("## Brain context");
    expect(existsSync(missingVault)).toBe(false);
    expect(existsSync(vault)).toBe(false);
  });

  it("executes brain_write during a run: files the note, records the tool result, emits the office event", async () => {
    const { vault, db, room, newTask } = orchSetup();
    const events = captureEvents();
    const t = newTask("learn something");
    const fake = fakeAdapter([
      [{ type: "tool_call", id: "c1", name: "brain_write", arguments: JSON.stringify({ type: "fact", content: "Remember the milk #errand", title: "Milk reminder" }) }],
      [{ type: "text", delta: "Filed." }, { type: "done" }],
    ]);
    await runTask(db, t.id, { adapterFor: () => fake.adapter });
    expect(getTask(db, t.id)!.status).toBe("done");
    expect(existsSync(join(vault, "rooms", "coding", "Milk reminder.md"))).toBe(true);
    const evs = listEvents(db, t.id);
    expect(evs.some((e) => e.kind === "tool_call" && (e.content as { name?: string }).name === "brain_write")).toBe(true);
    expect(evs.some((e) => e.kind === "tool_result" && !(e.content as { isError?: boolean }).isError)).toBe(true);
    expect(events.some((e) => e.type === "brain.note.created" && e.roomId === room.id && e.taskId === t.id)).toBe(true);
  });
});
