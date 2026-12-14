import { describe, it, expect, vi } from "vitest";
import { openDb } from "../lib/db";
import { getSettings, setSettings, envApiKey } from "../lib/settings";

describe("settings", () => {
  it("returns spec defaults on empty db", () => {
    const s = getSettings(openDb(":memory:"));
    expect(s.maxStepsPerTask).toBe(12);
    expect(s.vaultPath).toMatch(/brain-vault$/);
  });
  it("round-trips a patch and keeps other defaults", () => {
    const db = openDb(":memory:");
    const s = setSettings(db, { maxStepsPerTask: 20 });
    expect(s.maxStepsPerTask).toBe(20);
    expect(getSettings(db).maxStepsPerTask).toBe(20);
  });
  it("envApiKey reads env only", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    expect(envApiKey("anthropic")).toBe("sk-test");
    expect(envApiKey("openai_compatible")).toBeUndefined();
    vi.unstubAllEnvs();
  });
});
