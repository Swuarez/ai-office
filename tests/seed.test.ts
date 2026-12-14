import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import { listRooms, getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";

describe("seed", () => {
  it("creates 3 rooms with 1 agent each, idempotent across reopens", () => {
    const a = openDb(":memory:");
    expect(listRooms(a).map(r => r.slug)).toEqual(["coding", "content", "research"]);
    expect(listAgentsByRoom(a, getRoomBySlug(a, "coding")!.id)).toHaveLength(1);
    a.close();
  });

  it("reopening a file db does not duplicate seeds", () => {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-seed-")), "db.sqlite");
    openDb(p).close();
    const db = openDb(p);
    expect(listRooms(db)).toHaveLength(3);
    db.close();
  });
});
