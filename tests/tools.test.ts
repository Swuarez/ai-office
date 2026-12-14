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

  it("file_read refuses symlinked escapes when symlinks are available", async () => {
    const { root, ws, ctx } = fixture();
    let made = false;
    try {
      symlinkSync(join(root, "outside.txt"), join(ws, "link.txt"));
      made = true;
    } catch {
      made = false;
    }
    if (!made) return; // Windows without symlink privilege: skip silently
    const res = await fileReadTool.execute({ path: "link.txt" }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content).not.toContain("secret");
  });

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
