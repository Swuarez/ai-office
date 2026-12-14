import { randomUUID } from "node:crypto";
import type { Db } from "../db";
import { envApiKey, type ProviderKind } from "../settings";
import type { ProviderConfig } from "./types";

export type ProviderRow = {
  id: string;
  name: string;
  kind: ProviderKind;
  baseURL: string | null;
  apiKey: string | null;
  defaultModel: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PublicProvider = {
  id: string;
  name: string;
  kind: ProviderKind;
  baseURL: string | null;
  defaultModel: string | null;
  enabled: boolean;
  hasKey: boolean;
};

type DbRow = {
  id: string;
  name: string;
  kind: string;
  base_url: string | null;
  api_key: string | null;
  default_model: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
};

function toRow(r: DbRow): ProviderRow {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind as ProviderKind,
    baseURL: r.base_url,
    apiKey: r.api_key,
    defaultModel: r.default_model,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export type CreateProviderInput = {
  name: string;
  kind: ProviderKind;
  baseURL?: string | null;
  apiKey?: string | null;
  defaultModel?: string | null;
};

export function createProvider(db: Db, input: CreateProviderInput): ProviderRow {
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO providers(id, name, kind, base_url, api_key, default_model, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(id, input.name, input.kind, input.baseURL ?? null, input.apiKey ?? null, input.defaultModel ?? null, now, now);
  return getProvider(db, id)!;
}

export function listProviders(db: Db): ProviderRow[] {
  const rows = db.prepare("SELECT * FROM providers ORDER BY created_at, name").all() as DbRow[];
  return rows.map(toRow);
}

export function getProvider(db: Db, id: string): ProviderRow | undefined {
  const row = db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as DbRow | undefined;
  return row ? toRow(row) : undefined;
}

export function resolveConfig(_db: Db, row: ProviderRow): ProviderConfig {
  return {
    kind: row.kind,
    baseURL: row.baseURL ?? undefined,
    apiKey: envApiKey(row.kind) ?? row.apiKey ?? undefined,
    model: row.defaultModel ?? "",
  };
}

export function toPublicProvider(_db: Db, row: ProviderRow): PublicProvider {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseURL: row.baseURL,
    defaultModel: row.defaultModel,
    enabled: row.enabled,
    hasKey: Boolean(envApiKey(row.kind) ?? row.apiKey),
  };
}
