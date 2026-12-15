import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOfficeEvents } from "../shell/events";
import { ROOM_COLORS, openSearchPalette, searchShortcutLabel, type RoomInfo, type TaskInfo } from "../shell/types";

type AgentFull = {
  id: string; name: string; role: string | null; color: string | null;
  model: string | null; providerId: string | null;
};

export default function AgentsView() {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [agentDetails, setAgentDetails] = useState<Record<string, AgentFull>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const refreshTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/rooms");
      if (!res.ok) throw new Error(`rooms request failed (${res.status})`);
      const roomList: RoomInfo[] = (await res.json()).rooms;
      setRooms(roomList);
      const entries: Record<string, TaskInfo[]> = {};
      await Promise.all(
        roomList.map(async (r) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (tres.ok) entries[r.slug] = (await tres.json()).tasks;
        }),
      );
      setTasksByRoom(entries);
      const details: Record<string, AgentFull> = {};
      await Promise.all(
        roomList.flatMap((r) => r.agents).map(async (a) => {
          const dres = await fetch(`/api/agents/${a.id}`);
          if (dres.ok) details[a.id] = (await dres.json()).agent;
        }),
      );
      setAgentDetails(details);
      setLoadError(null);
    } catch (err) {
      // keep last known state when server is unreachable and offer a retry
      setLoadError(err instanceof Error ? err.message : "Could not reach the office engine.");
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    };
  }, [load, reloadNonce]);

  useOfficeEvents((event) => {
    if (event.type === "task.delta") return;
    if (event.type.startsWith("task.") || event.type.startsWith("approval.") || event.type.startsWith("question.")) {
      if (refreshTimer.current !== null) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void load();
      }, 220);
    }
  });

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
    <div className="agentsview">
      <div className="topbar">
        <div className="seg" role="tablist" aria-label="Agents view">
          <button type="button" role="tab" aria-selected="true" className="on">
            Overview
          </button>
        </div>
      </div>
      <div className="topright">
        <button type="button" className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">{searchShortcutLabel()}</span>
      </div>

      {loadError && rooms.length === 0 ? (
        <div className="braincenter card" role="alert">
          <p style={{ fontSize: 14, fontWeight: 600 }}>Could not load agents</p>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>{loadError}</p>
          <button type="button" className="btn-ghost" style={{ marginTop: 12 }} onClick={() => setReloadNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : (
        <>
          {loadError && (
            <div className="officeerror alert error" role="alert">
              <span>Some agent details could not refresh. {loadError}</span>
              <button type="button" className="btn-ghost sm" onClick={() => setReloadNonce((n) => n + 1)}>
                Retry
              </button>
            </div>
          )}
          <div className="agentgrid">
        <div className="colcards">
          <div className="card pad">
            <div className="cardhead">
              <span className="hicon">
                <svg className="ic" style={{ width: 13, height: 13 }} viewBox="0 0 24 24"><path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5z" /></svg>
              </span>
              <h3>Now</h3>
              <span className="faint num">{working.length} working</span>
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
            {allAgents.length === 0 && <p className="faint" style={{ fontSize: 12.5 }}>Loading agents…</p>}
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
        </>
      )}
    </div>
  );
}
