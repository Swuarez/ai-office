import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { createProvider, toPublicProvider } from "@/lib/providers/store";
import type { ProviderKind } from "@/lib/settings";

const KINDS: ProviderKind[] = ["anthropic", "openai_compatible"];

export async function POST(req: Request) {
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  if (!KINDS.includes(body.kind)) {
    return NextResponse.json({ error: `kind must be one of: ${KINDS.join(", ")}` }, { status: 400 });
  }
  const defaultModel = typeof body?.defaultModel === "string" ? body.defaultModel.trim() : "";
  if (!defaultModel) {
    return NextResponse.json({ error: "defaultModel is required" }, { status: 400 });
  }
  const baseURL = typeof body.baseURL === "string" && body.baseURL.trim() ? body.baseURL.trim() : null;
  const db = openDb();
  try {
    const row = createProvider(db, {
      name,
      kind: body.kind,
      baseURL,
      apiKey: typeof body.apiKey === "string" && body.apiKey ? body.apiKey : null,
      defaultModel,
    });
    return NextResponse.json(toPublicProvider(db, row), { status: 201 });
  } finally {
    db.close();
  }
}
