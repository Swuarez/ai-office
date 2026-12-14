import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { createTask, listEvents } from "../lib/tasks/store";
import { fileListTool, fileReadTool, resolveInsideWorkspace } from "../lib/tools/files";
import { taskNoteTool } from "../lib/tools/task-note";
import type { ToolContext } from "../lib/tools/types";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aoff-tools-"));
  const ws = join(root, "ws");
  mkdirSync(join(ws, "sub"), { recursive: true });
  writeFileSync(join(ws, "a.txt"), "first\nsecond\nthird\nfourth\n");
  writeFileSync(join(ws, "sub", "b.md"), "# Title\nbody\n");
  writeFileSync(join(root, "outside.txt"), "secret\n");
  const db = openDb(":memory:");
  const task = createTask(db, { roomId: getRoomBySlug(db, "coding")!.id, title: "t" });
  const ctx: ToolContext = {
    workspacePath: ws,
    taskId: task.id,
    db,
    urlCache: new Map(),
  };
  return { root, ws, db, ctx, task };
}

describe("resolveInsideWorkspace", () => {
  it("resolves inside paths and rejects escapes", () => {
    const { ws } = fixture();
    expect(resolveInsideWorkspace(ws, "a.txt")).toBe(join(ws, "a.txt"));
    expect(() => resolveInsideWorkspace(ws, "../outside.txt")).toThrow(/outside workspace/);
    expect(() => resolveInsideWorkspace(ws, join(tmpdir(), "evil.txt"))).toThrow(/outside workspace/);
  });
});

describe("file tools", () => {
  beforeEach(() => {});

  it("file_read returns numbered lines with offset/limit", async () => {
    const { ctx } = fixture();
    const all = await fileReadTool.execute({ path: "a.txt" }, ctx);
    expect(all.isError).toBeFalsy();
    expect(all.content).toContain("1|first");
    expect(all.content).toContain("4|fourth");

    const slice = await fileReadTool.execute({ path: "a.txt", offset: 2, limit: 2 }, ctx);
    expect(slice.content).toContain("2|second");
    expect(slice.content).toContain("3|third");
    expect(slice.content).not.toContain("1|first");
  });

  it("file_read missing file and traversal are tool errors", async () => {
    const { ctx } = fixture();
    const missing = await fileReadTool.execute({ path: "nope.txt" }, ctx);
    expect(missing.isError).toBe(true);
    const traversal = await fileReadTool.execute({ path: "../outside.txt" }, ctx);
    expect(traversal.isError).toBe(true);
    expect(traversal.content).toMatch(/outside workspace/);
    expect(traversal.content).not.toContain("secret");
  });

  it("file_read refuses symlinked escapes via a directory junction", async () => {
    const { root, ws, ctx } = fixture();
    mkdirSync(join(root, "outsideDir"), { recursive: true });
    writeFileSync(join(root, "outsideDir", "secret.txt"), "secret\n");
    // Windows junctions need no elevation and resolve like symlinks.
    symlinkSync(join(root, "outsideDir"), join(ws, "linkdir"), "junction");
    const res = await fileReadTool.execute({ path: "linkdir/secret.txt" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/outside workspace/);
  });

  it("file_read handles oversized files with a bounded scan", async () => {
    const { ws, ctx } = fixture();
    const chunk = ("x".repeat(99) + "\n").repeat(10000); // ~1MB per chunk
    const f = join(ws, "big.txt");
    writeFileSync(f, chunk.repeat(18)); // ~18MB, 180k lines
    const head = await fileReadTool.execute({ path: "big.txt", offset: 1, limit: 3 }, ctx);
    expect(head.isError).toBeFalsy();
    expect(head.content).toContain("1|");
    const deep = await fileReadTool.execute({ path: "big.txt", offset: 179000, limit: 5 }, ctx);
    expect(deep.isError).toBe(true);
    expect(deep.content).toMatch(/too large/i);
  }, 30000);

  it("file_list glob walk stops at the entry cap with a truncation note", async () => {
    const { ws, ctx } = fixture();
    const many = join(ws, "many");
    mkdirSync(many, { recursive: true });
    for (let i = 0; i < 5005; i++) writeFileSync(join(many, `f${i}.txt`), "");
    const res = await fileListTool.execute({ glob: "many/*.txt" }, ctx);
    expect(res.content).toMatch(/walk stopped/);
  }, 60000);

  it("file_list lists entries and honors glob", async () => {
    const { ctx } = fixture();
    const all = await fileListTool.execute({}, ctx);
    expect(all.content).toContain("a.txt");
    expect(all.content).toContain("sub/");

    const md = await fileListTool.execute({ glob: "**/*.md" }, ctx);
    expect(md.content).toContain("b.md");
    expect(md.content).not.toContain("a.txt");
  });

  it("task_note appends a note event", async () => {
    const { db, ctx, task } = fixture();
    const res = await taskNoteTool.execute({ text: "progress update" }, ctx);
    expect(res.isError).toBeFalsy();
    const evs = listEvents(db, task.id);
    expect(evs).toHaveLength(1);
    expect(evs[0].kind).toBe("note");
    expect(evs[0].content).toEqual({ text: "progress update" });
    db.close();
  });
});
