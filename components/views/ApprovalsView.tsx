"use client";

import { useEffect, useState } from "react";
import { ROOM_COLORS, type RoomInfo, type TaskInfo } from "../shell/types";

export default function ApprovalsView() {
  const [recent, setRecent] = useState<(TaskInfo & { roomName: string; roomSlug: string })[]>([]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const res = await fetch("/api/rooms");
      if (!res.ok || !alive) return;
      const roomList: RoomInfo[] = (await res.json()).rooms;
      const all: (TaskInfo & { roomName: string; roomSlug: string })[] = [];
      await Promise.all(
        roomList.map(async (r) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (!tres.ok || !alive) return;
          const tasks: TaskInfo[] = (await tres.json()).tasks;
          for (const t of tasks) {
            if (["done", "failed", "cancelled"].includes(t.status)) {
              all.push({ ...t, roomName: r.name, roomSlug: r.slug });
            }
          }
        }),
      );
      if (alive) {
        all.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        setRecent(all.slice(0, 6));
      }
    })();
    return () => { alive = false; };
  }, []);

  return (
    <div style={{ position: "absolute", inset: 0, overflowY: "auto" }}>
      <div className="topbar">
        <div className="seg">
          <button className="on">Queue<span className="cntpill num">0</span></button>
          <button disabled title="History arrives with approvals (M4)">History</button>
          <button disabled title="Remembered rules arrive with approvals (M4)">Rules</button>
        </div>
      </div>
      <div style={{ maxWidth: 760, margin: "76px auto 0", padding: "0 16px 120px" }}>
        <h2 style={{ fontSize: 26, fontWeight: 600, letterSpacing: "-0.02em" }}>Approvals</h2>
        <p className="muted" style={{ fontSize: 13, margin: "6px 0 18px" }}>
          Reads run automatically. Writes, commands, and spend will wait here for your say-so (M4).
        </p>

        <div className="card pad" style={{ textAlign: "center", padding: "36px 24px", marginBottom: 14 }}>
          <svg className="ic" style={{ width: 28, height: 28, margin: "0 auto 10px", color: "var(--faint)" }} viewBox="0 0 24 24">
            <path d="M12 3 5 6v5c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6z" /><path d="m9 12 2 2 4-4" />
          </svg>
          <h3 style={{ fontSize: 15, fontWeight: 600 }}>Queue is empty</h3>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 6, lineHeight: 1.6 }}>
            Nothing is waiting for approval. When an agent asks to write a file or run a command,
            it will appear here with its exact arguments.
          </p>
        </div>

        <div className="card pad">
          <div className="cardhead">
            <h3>Recent activity</h3>
            <span className="faint">reads auto-approved</span>
          </div>
          {recent.length === 0 && <p className="faint" style={{ fontSize: 12.5 }}>No finished tasks yet.</p>}
          {recent.map((t) => (
            <div className="actrow" key={t.id}>
              <span className="icirc" style={{ width: 28, height: 28, background: ROOM_COLORS[t.roomSlug] ?? "#888" }}>
                <svg className="ic" style={{ width: 13, height: 13 }} viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
              </span>
              <div>
                <p>{t.title}</p>
                <p className="faint" style={{ fontSize: 11.5 }}>{t.roomName} · {t.status}</p>
              </div>
              <span className="dur num">{new Date(t.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
