import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { getSettings, setSettings, type PublicSettings } from "@/lib/settings";
import { listProviders, toPublicProvider } from "@/lib/providers/store";

function payload() {
  const db = getDb();
  return {
    settings: getSettings(db),
    providers: listProviders(db).map((r) => toPublicProvider(db, r)),
  };
}

export async function GET() {
  return NextResponse.json(payload());
}

export async function PUT(req: Request) {
  let body: Partial<PublicSettings>;
  try {
    body = (await req.json()) as Partial<PublicSettings>;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "body must be a JSON object" }, { status: 400 });
  }
  const patch: Partial<PublicSettings> = {};
  for (const key of ["vaultPath", "workspacePath"] as const) {
    const v = body[key];
    if (v !== undefined) {
      if (typeof v !== "string" || v.trim() === "") {
        return NextResponse.json({ error: `${key} must not be empty` }, { status: 400 });
      }
      patch[key] = v.trim();
    }
  }
  if (body.maxStepsPerTask !== undefined) {
    if (typeof body.maxStepsPerTask !== "number" || !Number.isInteger(body.maxStepsPerTask) || body.maxStepsPerTask <= 0) {
      return NextResponse.json({ error: "maxStepsPerTask must be a positive integer" }, { status: 400 });
    }
    patch.maxStepsPerTask = body.maxStepsPerTask;
  }
  if (body.maxTokensPerTask !== undefined) {
    if (typeof body.maxTokensPerTask !== "number" || !Number.isInteger(body.maxTokensPerTask) || body.maxTokensPerTask <= 0) {
      return NextResponse.json({ error: "maxTokensPerTask must be a positive integer" }, { status: 400 });
    }
    patch.maxTokensPerTask = body.maxTokensPerTask;
  }
  const db = getDb();
  setSettings(db, patch);
  return NextResponse.json(payload());
}
