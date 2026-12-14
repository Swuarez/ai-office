import { describe, it, expect, vi, afterEach } from "vitest";
import { join } from "node:path";
import { homedir } from "node:os";
import { dataDir, dbPath, openDb } from "../lib/db";
import { getSettings } from "../lib/settings";
import { GET as getHealth } from "../app/api/health/route";

afterEach(() => vi.unstubAllEnvs());

describe("data dir resolution", () => {
  it("defaults to cwd-based paths in dev (no env)", () => {
    expect(dataDir()).toBe(process.cwd());
    expect(dbPath()).toBe(join(process.cwd(), "data", "ai-office.db"));
    const s = getSettings(openDb(":memory:"));
    expect(s.vaultPath).toBe(join(process.cwd(), "brain-vault"));
    expect(s.workspacePath).toBe(join(process.cwd(), "workspace"));
  });

  it("AI_OFFICE_DATA_DIR relocates db + workspace; vault goes to Documents", () => {
    vi.stubEnv("AI_OFFICE_DATA_DIR", "D:\\fake-data");
    expect(dbPath()).toBe(join("D:\\fake-data", "ai-office.db"));
    const s = getSettings(openDb(":memory:"));
    expect(s.workspacePath).toBe(join("D:\\fake-data", "workspace"));
    expect(s.vaultPath).toBe(join(homedir(), "Documents", "AI Office", "brain-vault"));
  });

  it("explicit AI_OFFICE_DB / AI_OFFICE_VAULT always win", () => {
    vi.stubEnv("AI_OFFICE_DATA_DIR", "D:\\fake-data");
    vi.stubEnv("AI_OFFICE_DB", "D:\\elsewhere\\x.db");
    vi.stubEnv("AI_OFFICE_VAULT", "D:\\elsewhere\\vault");
    expect(dbPath()).toBe("D:\\elsewhere\\x.db");
    const s = getSettings(openDb(":memory:"));
    expect(s.vaultPath).toBe("D:\\elsewhere\\vault");
  });
});

describe("/api/health", () => {
  it("returns ok + activeTasks count", async () => {
    const res = await getHealth();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.activeTasks).toBe("number");
  });
});
