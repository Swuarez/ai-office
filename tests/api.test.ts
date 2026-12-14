import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../lib/db";
import {
  createProvider,
  resolveConfig,
  toPublicProvider,
  getProvider,
} from "../lib/providers/store";
import { GET as getSettingsRoute, PUT as putSettingsRoute } from "../app/api/settings/route";
import { POST as postProviderRoute } from "../app/api/providers/route";

afterEach(() => vi.unstubAllEnvs());

describe("provider store", () => {
  it("env key overrides stored key", () => {
    vi.stubEnv("OPENAI_API_KEY", "env-key");
    const db = openDb(":memory:");
    const row = createProvider(db, { name: "x", kind: "openai_compatible", apiKey: "db-key", defaultModel: "m" });
    expect(resolveConfig(db, row).apiKey).toBe("env-key");
    db.close();
  });

  it("public provider never exposes the key", () => {
    const db = openDb(":memory:");
    const row = createProvider(db, { name: "x", kind: "anthropic", apiKey: "secret-123", defaultModel: "m" });
    const pub = toPublicProvider(db, row) as any;
    expect(pub.hasKey).toBe(true);
    expect(JSON.stringify(pub)).not.toContain("secret-123");
    expect(pub.apiKey).toBeUndefined();
    db.close();
  });

  it("round-trips a provider row", () => {
    const db = openDb(":memory:");
    const row = createProvider(db, { name: "p", kind: "anthropic", baseURL: "https://x.test", defaultModel: "claude-x" });
    expect(getProvider(db, row.id)?.defaultModel).toBe("claude-x");
    expect(getProvider(db, "nope")).toBeUndefined();
    db.close();
  });
});

describe("settings routes", () => {
  function tempDbEnv() {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-api-")), "db.sqlite");
    vi.stubEnv("AI_OFFICE_DB", p);
    return p;
  }

  it("GET returns settings + providers without key material", async () => {
    const p = tempDbEnv();
    const db = openDb(p);
    createProvider(db, { name: "x", kind: "anthropic", apiKey: "route-secret", defaultModel: "m" });
    db.close();
    const res = await getSettingsRoute();
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).not.toContain("route-secret");
    const json = JSON.parse(body);
    expect(json.settings.maxStepsPerTask).toBe(12);
    expect(json.providers[0].hasKey).toBe(true);
  });

  it("PUT rejects blank vaultPath with 400 and keeps stored value", async () => {
    tempDbEnv();
    const bad = await putSettingsRoute(new Request("http://x/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ vaultPath: "" }),
    }));
    expect(bad.status).toBe(400);
    const after = JSON.parse(await (await getSettingsRoute()).text());
    expect(after.settings.vaultPath).toMatch(/brain-vault$/);
  });

  it("PUT saves valid settings", async () => {
    tempDbEnv();
    const res = await putSettingsRoute(new Request("http://x/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxStepsPerTask: 7 }),
    }));
    expect(res.status).toBe(200);
    const json = JSON.parse(await res.text());
    expect(json.settings.maxStepsPerTask).toBe(7);
  });

  it("PUT rejects null and array bodies with 400", async () => {
    tempDbEnv();
    for (const body of ["null", "[1,2]", '"str"']) {
      const res = await putSettingsRoute(new Request("http://x/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
      }));
      expect(res.status).toBe(400);
    }
  });

  it("PUT rejects fractional maxStepsPerTask and trims stored paths", async () => {
    tempDbEnv();
    const frac = await putSettingsRoute(new Request("http://x/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxStepsPerTask: 2.5 }),
    }));
    expect(frac.status).toBe(400);

    const ok = await putSettingsRoute(new Request("http://x/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ vaultPath: "  D:\\spaced\\vault  " }),
    }));
    expect(ok.status).toBe(200);
    const json = JSON.parse(await ok.text());
    expect(json.settings.vaultPath).toBe("D:\\spaced\\vault");
  });
});

describe("provider validation polish", () => {
  function tempDbEnv2() {
    const p = join(mkdtempSync(join(tmpdir(), "aoff-val-")), "db.sqlite");
    vi.stubEnv("AI_OFFICE_DB", p);
    return p;
  }

  const post = (body: unknown) => postProviderRoute(new Request("http://x/api/providers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  it("rejects whitespace name/model with 400", async () => {
    tempDbEnv2();
    expect((await post({ name: "   ", kind: "anthropic", defaultModel: "m" })).status).toBe(400);
    expect((await post({ name: "ok", kind: "anthropic", defaultModel: "  " })).status).toBe(400);
  });

  it("trims name/model and stores empty baseURL as null", async () => {
    tempDbEnv2();
    const res = await post({ name: "  spaced  ", kind: "anthropic", baseURL: "", defaultModel: "  claude-x  " });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.name).toBe("spaced");
    expect(json.defaultModel).toBe("claude-x");
    expect(json.baseURL).toBeNull();
  });
});
