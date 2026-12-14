"use client";

import { useEffect, useMemo, useState } from "react";
import { ROOM_COLORS, openSearchPalette, type RoomInfo, type TaskInfo } from "../shell/types";

type AgentFull = {
  id: string; name: string; role: string | null; color: string | null;
  model: string | null; providerId: string | null;
};

export default function AgentsView() {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [agentDetails, setAgentDetails] = useState<Record<string, AgentFull>>({});

  useEffect(() => {
    let alive = true;
    (async () => {
      const res = await fetch("/api/rooms");
      if (!res.ok || !alive) return;
      const roomList: RoomInfo[] = (await res.json()).rooms;
      setRooms(roomList);
      const entries: Record<string, TaskInfo[]> = {};
      await Promise.all(
        roomList.map(async (r) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (tres.ok && alive) entries[r.slug] = (await tres.json()).tasks;
        }),
      );
      if (alive) setTasksByRoom(entries);
      const details: Record<string, AgentFull> = {};
      await Promise.all(
        roomList.flatMap((r) => r.agents).map(async (a) => {
          const dres = await fetch(`/api/agents/${a.id}`);
          if (dres.ok && alive) details[a.id] = (await dres.json()).agent;
        }),
      );
      if (alive) setAgentDetails(details);
    })();
    return () => { alive = false; };
  }, []);

  const allTasks = useMemo(
    () => rooms.flatMap((r) => (tasksByRoom[r.slug] ?? []).map((t) => ({ ...t, room: r }))),
    [rooms, tasksByRoom],
  );
  const working = allTasks.filter((t) => t.status === "working");
  const doneToday = allTasks.filter(
    (t) => ["done", "failed", "cancelled"].includes(t.status) &&
      new Date(t.createdAt).toDateString() === new Date().toDateString(),
  );
  const hourBars = useMemo(() => {
    const now = Date.now();
    const buckets = Array.from({ length: 8 }, (_, i) => {
      const start = now - (8 - i) * 3600_000;
      const end = start + 3600_000;
      return allTasks.filter((t) => {
        const c = new Date(t.createdAt).getTime();
        return c >= start && c < end;
      }).length;
    });
    const max = Math.max(1, ...buckets);
    return buckets.map((n) => Math.max(8, Math.round((n / max) * 100)));
  }, [allTasks]);
  const hourLabels = useMemo(() => {
    const labels: string[] = [];
    for (let i = 7; i >= 0; i--) {
      const d = new Date(Date.now() - i * 3600_000);
      labels.push(`${d.getHours()}`);
    }
    return labels;
  }, []);

  const allAgents = rooms.flatMap((r) => r.agents.map((a) => ({ ...a, room: r })));
  const nowText = working.length
    ? working.map((t) => `${t.assignedAgentId ? (t.room.agents.find((x) => x.id === t.assignedAgentId)?.name ?? "Agent") : "Agent"} is on “${t.title}”`).join("; ") + "."
    : "No agents working right now.";

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div className="topbar">
        <div className="seg">
          <button className="on">Overview</button>
          <button disabled title="Agent memory arrives with the Brain (M3)">Memory</button>
          <button disabled title="Connections arrive with MCP assignments (M2 data exists — view polish later)">Connections</button>
          <button disabled title="Activity feed arrives with approvals (M4)">Activity</button>
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">⌘K</span>
      </div>

      <div className="agentgrid">
        <div className="colcards">
          <div className="card pad">
            <div className="cardhead">
              <span className="hicon">
                <svg className="ic" style={{ width: 13, height: 13 }} viewBox="0 0 24 24"><path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5z" /></svg>
              </span>
              <h3>Now</h3>
              <span className="faint num">{working.length} steps</span>
            </div>
            {working.length === 0 && <p className="faint" style={{ fontSize: 12.5 }}>Nothing running.</p>}
            {working.map((t) => {
              const agent = t.room.agents.find((a) => a.id === t.assignedAgentId);
              return (
                <div className="actrow" key={t.id}>
                  <span className="ava" style={{ background: agent?.color ?? "#888" }}>{(agent?.name ?? "?").charAt(0)}</span>
                  <div>
                    <p>{t.title}</p>
                    <p className="faint" style={{ fontSize: 11.5 }}>{t.room.name} · step {t.stepsUsed}</p>
                  </div>
                </div>
              );
            })}
          </div>
          <div className="card pad">
            <div className="cardhead">
              <span className="hicon">
                <svg className="ic" style={{ width: 13, height: 13 }} viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5" /></svg>
              </span>
              <h3>Done today</h3>
              <span className="faint num">{doneToday.length} tasks</span>
            </div>
            <div className="bars">
              {hourBars.map((h, i) => (
                <span key={i} className={i === hourBars.length - 2 ? "amber" : ""} style={{ height: `${h}%` }} />
              ))}
            </div>
            <p className="faint num" style={{ fontSize: 11, marginTop: 6 }}>{hourLabels.join(" · ")}</p>
          </div>
        </div>

        <div className="orbwrap">
          <div className="orb big" />
          {allAgents.map((a, i) => {
            const angle = -70 + i * 55;
            return (
              <span
                key={a.id}
                className="orbit"
                style={{ ["--a" as string]: `${angle}deg`, ["--r" as string]: "160px", background: a.color ?? undefined }}
                title={`${a.name} · ${a.room.name}`}
              >
                {a.name.charAt(0)}
              </span>
            );
          })}
          <p className="orbcap">{nowText}</p>
        </div>

        <div className="colcards">
          <div className="card pad">
            <div className="cardhead">
              <h3>Agents</h3>
              <span className="faint num">{allAgents.length} of 16 seats</span>
            </div>
            {allAgents.map((a) => {
              const detail = agentDetails[a.id];
              return (
                <div className="agentrow" key={a.id}>
                  <span className="ava" style={{ background: a.color ?? "#888" }}>{a.name.charAt(0)}</span>
                  <div>
                    <p>{a.name} <span className="faint">· {a.role ?? a.room.name}</span></p>
                    <p className="faint" style={{ fontSize: 11.5 }}>
                      {detail?.model ? `model ${detail.model}` : "provider default model"}
                    </p>
                  </div>
                  <span className={`chip ${a.status === "working" ? "working" : "queued"}`}>{a.status}</span>
                </div>
              );
            })}
          </div>
          <div className="card pad">
            <div className="cardhead"><h3>Rooms today</h3></div>
            {rooms.map((r) => {
              const tasks = tasksByRoom[r.slug] ?? [];
              const done = tasks.filter((t) => ["done", "failed", "cancelled"].includes(t.status)).length;
              return (
                <div className="ministat" key={r.slug}>
                  <span className="dot" style={{ background: ROOM_COLORS[r.slug] ?? "#888" }} />
                  {r.name}
                  <p className="num">{tasks.length} tasks · {done} done</p>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
