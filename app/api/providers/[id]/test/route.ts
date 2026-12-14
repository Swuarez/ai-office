import { NextResponse } from "next/server";
import { openDb } from "@/lib/db";
import { getProvider, resolveConfig } from "@/lib/providers/store";
import { testProvider } from "@/lib/providers/test";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const db = openDb();
  try {
    const row = getProvider(db, id);
    if (!row) {
      return NextResponse.json({ error: "provider not found" }, { status: 404 });
    }
    const result = await testProvider(resolveConfig(db, row));
    return NextResponse.json(result);
  } finally {
    db.close();
  }
}
