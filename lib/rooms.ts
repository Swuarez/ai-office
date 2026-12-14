import type { Db } from "./db";

export type RoomRow = {
  id: string;
  slug: string;
  name: string;
  goal: string | null;
  createdAt: string;
  updatedAt: string;
};

type DbRoom = {
  id: string;
  slug: string;
  name: string;
  goal: string | null;
  created_at: string;
  updated_at: string;
};

function toRoom(r: DbRoom): RoomRow {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    goal: r.goal,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listRooms(db: Db): RoomRow[] {
  const rows = db.prepare("SELECT * FROM rooms ORDER BY slug").all() as DbRoom[];
  return rows.map(toRoom);
}

export function getRoomBySlug(db: Db, slug: string): RoomRow | undefined {
  const row = db.prepare("SELECT * FROM rooms WHERE slug = ?").get(slug) as DbRoom | undefined;
  return row ? toRoom(row) : undefined;
}

export function getRoom(db: Db, id: string): RoomRow | undefined {
  const row = db.prepare("SELECT * FROM rooms WHERE id = ?").get(id) as DbRoom | undefined;
  return row ? toRoom(row) : undefined;
}
