"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

type Agent = { id: string; name: string; role: string | null; color: string | null; status: string };
type Room = {
  id: string;
  slug: string;
  name: string;
  goal: string | null;
  agents: Agent[];
  openTaskCount: number;
  activeTaskCount: number;
};

export default function Home() {
  const [rooms, setRooms] = useState<Room[] | null>(null);

  useEffect(() => {
    let alive = true;
    async function load() {
      const res = await fetch("/api/rooms");
      const data = await res.json();
      if (alive) setRooms(data.rooms);
    }
    void load();
    const es = new EventSource("/api/events");
    es.addEventListener("office", () => { void load(); });
    return () => { alive = false; es.close(); };
  }, []);

  return (
    <main className="mx-auto max-w-3xl p-8">
      <h1 className="text-3xl font-semibold">AI Office</h1>
      <p className="mt-2 text-neutral-400">Pick a room to work in.</p>

      <div className="mt-8 space-y-4">
        {rooms === null && <p className="text-neutral-500">Loading rooms…</p>}
        {rooms?.map((room) => (
          <Link
            key={room.slug}
            href={`/rooms/${room.slug}`}
            className="block rounded-lg border border-neutral-800 p-5 hover:border-neutral-600"
          >
            <div className="flex items-baseline justify-between">
              <h2 className="text-xl font-medium">{room.name}</h2>
              <span className="text-xs text-neutral-500">
                {room.activeTaskCount} active · {room.openTaskCount} open
              </span>
            </div>
            {room.goal && <p className="mt-1 text-sm text-neutral-400">{room.goal}</p>}
            <ul className="mt-3 space-y-1">
              {room.agents.map((a) => (
                <li key={a.id} className="text-sm text-neutral-300">
                  <span
                    className="mr-2 inline-block h-2.5 w-2.5 rounded-full align-middle"
                    style={{ backgroundColor: a.color ?? "#888" }}
                  />
                  {a.name}
                  {a.role ? ` — ${a.role}` : ""}{" "}
                  <span className={a.status === "working" ? "text-amber-400" : "text-neutral-500"}>
                    ({a.status})
                  </span>
                </li>
              ))}
            </ul>
          </Link>
        ))}
      </div>

      <p className="mt-8">
        <Link href="/settings" className="text-sky-400 underline">
          Settings
        </Link>
      </p>
    </main>
  );
}
