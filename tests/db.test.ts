import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";

describe("openDb", () => {
  it("creates settings+providers tables and is idempotent", () => {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-")), "sub", "db.sqlite");
    const a = openDb(p);
    const b = openDb(p); // second open: no error, journal_mode wal
    const rows = a.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
    expect(rows.map(r => r.name)).toContain("settings");
    expect(rows.map(r => r.name)).toContain("providers");
    expect(a.pragma("journal_mode", { simple: true })).toBe("wal");
    a.close(); b.close();
  });
});
