import { join } from "node:path";
import { homedir } from "node:os";
import { dataDir, type Db } from "./db";

export type PublicSettings = {
  vaultPath: string;
  workspacePath: string;
  maxStepsPerTask: number;
  maxTokensPerTask: number;
};

export type ProviderKind = "anthropic" | "openai_compatible";

function defaults(): PublicSettings {
  const desktop = Boolean(process.env.AI_OFFICE_DATA_DIR?.trim());
  return {
    vaultPath:
      process.env.AI_OFFICE_VAULT?.trim() ||
      (desktop
        ? join(homedir(), "Documents", "AI Office", "brain-vault")
        : join(process.cwd(), "brain-vault")),
    workspacePath: join(dataDir(), "workspace"),
    maxStepsPerTask: 12,
    maxTokensPerTask: 250000,
  };
}

const KEYS: (keyof PublicSettings)[] = ["vaultPath", "workspacePath", "maxStepsPerTask", "maxTokensPerTask"];
const NUMERIC_KEYS = new Set<keyof PublicSettings>(["maxStepsPerTask", "maxTokensPerTask"]);

export function getSettings(db: Db): PublicSettings {
  const out = defaults();
  const stmt = db.prepare("SELECT key, value FROM settings");
  const rows = stmt.all() as { key: string; value: string }[];
  for (const row of rows) {
    if (!KEYS.includes(row.key as keyof PublicSettings)) continue;
    const k = row.key as keyof PublicSettings;
    if (NUMERIC_KEYS.has(k)) {
      const n = Number(row.value);
      if (Number.isFinite(n)) (out as Record<string, unknown>)[k] = n;
    } else {
      (out as unknown as Record<string, unknown>)[k] = row.value;
    }
  }
  return out;
}

export function setSettings(db: Db, patch: Partial<PublicSettings>): PublicSettings {
  const upsert = db.prepare(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const tx = db.transaction((p: Partial<PublicSettings>) => {
    for (const k of KEYS) {
      const v = p[k];
      if (v === undefined) continue;
      upsert.run(k, typeof v === "number" ? String(v) : v);
    }
  });
  tx(patch);
  return getSettings(db);
}

export function envApiKey(kind: string): string | undefined {
  if (kind === "anthropic") return process.env.ANTHROPIC_API_KEY || undefined;
  if (kind === "openai_compatible") return process.env.OPENAI_API_KEY || undefined;
  return undefined;
}
