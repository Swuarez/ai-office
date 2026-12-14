import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, dbPath } from "../lib/db";
import { getSettings } from "../lib/settings";

afterEach(() => vi.unstubAllEnvs());

describe("openDb", () => {
  it("creates settings+providers tables and is idempotent", () => {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-")), "sub", "db.sqlite");
    const a = openDb(p);
    const b = openDb(p); // second open: no error, journal_mode wal
    const rows = a.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
    expect(rows.map(r => r.name)).toContain("settings");
    expect(rows.map(r => r.name)).toContain("providers");
    expect((a.prepare("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
    a.close(); b.close();
  });

  it("sets a busy timeout so concurrent writers wait instead of SQLITE_BUSY", () => {
    const db = openDb(":memory:");
    expect((db.prepare("PRAGMA busy_timeout").get() as any).timeout).toBe(5000);
    db.close();
  });

  it("treats empty AI_OFFICE_DB env as unset", () => {
    vi.stubEnv("AI_OFFICE_DB", "");
    expect(dbPath()).toMatch(/ai-office\.db$/);
    vi.stubEnv("AI_OFFICE_DB", "   ");
    expect(dbPath()).toMatch(/ai-office\.db$/);
  });

  it("treats empty AI_OFFICE_VAULT env as unset", () => {
    vi.stubEnv("AI_OFFICE_VAULT", "");
    const s = getSettings(openDb(":memory:"));
    expect(s.vaultPath).toMatch(/brain-vault$/);
  });
});
