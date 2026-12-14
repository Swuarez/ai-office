"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ROOM_COLORS, openSearchPalette, type RoomInfo, type TaskInfo } from "../shell/types";

type TaskEvent = { id: number; kind: string; content: any; createdAt: string };
type Detail = { task: TaskInfo & { result: string | null; error: string | null; stepsUsed: number }; events: TaskEvent[] };

const TERMINAL = new Set(["done", "failed", "cancelled"]);

function chipCls(status: string): string {
  return status === "assigned" ? "queued" : status;
}

function renderEvent(ev: TaskEvent) {
  const c = ev.content ?? {};
  switch (ev.kind) {
    case "note":
      return <p><span className="ttool">note</span> {String(c.text ?? "")}</p>;
    case "followup":
      return <p style={{ color: "var(--sky)" }}>Follow-up: {String(c.text ?? "")}</p>;
    case "tool_call":
      return (
        <p>
          <span className="ttool">→ {String(c.name)}</span>{" "}
          <span className="faint">{JSON.stringify(c.arguments ?? {}).slice(0, 300)}</span>
        </p>
      );
    case "tool_result":
      return (
        <p className="tres" style={c.isError ? { color: "var(--red)" } : undefined}>
          ← {String(c.content ?? "").slice(0, 500)}
          {String(c.content ?? "").length > 500 ? "…" : ""}
        </p>
      );
    case "error":
      return <p style={{ color: "var(--red)" }}>Error: {String(c.message ?? "")}</p>;
    case "status":
      return <p className="faint" style={{ fontSize: 11 }}>status → {String(c.status ?? "")}</p>;
    default:
      return null;
  }
}

export default function RoomsView({ roomSlug, taskId }: { roomSlug: string; taskId: string | null }) {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [selectedId, setSelectedId] = useState<string | null>(taskId);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [drafts, setDrafts] = useState<Record<string, { title: string; open: boolean }>>({});
  const [followupText, setFollowupText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(taskId);
  selectedRef.current = selectedId;

  const loadDetail = useCallback(async (id: string) => {
    const res = await fetch(`/api/tasks/${id}`);
    if (!res.ok) return;
    setDetail(await res.json());
  }, []);

  const reload = useCallback(async () => {
    const roomsRes = await fetch("/api/rooms");
    if (!roomsRes.ok) return;
    const roomList: RoomInfo[] = (await roomsRes.json()).rooms;
    setRooms(roomList);
    const entries: Record<string, TaskInfo[]> = {};
    await Promise.all(
      roomList.map(async (r) => {
        const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
        if (tres.ok) entries[r.slug] = (await tres.json()).tasks;
      }),
    );
    setTasksByRoom(entries);
    if (selectedRef.current) await loadDetail(selectedRef.current);
  }, [loadDetail]);

  useEffect(() => {
    void reload();
    const es = new EventSource("/api/events");
    es.addEventListener("office", () => { void reload(); });
    return () => es.close();
  }, [reload]);

  useEffect(() => {
    if (taskId && taskId !== selectedRef.current) {
      setSelectedId(taskId);
      void loadDetail(taskId);
    }
  }, [taskId, loadDetail]);

  const agentName = (room: RoomInfo, agentId: string | null) =>
    room.agents.find((a) => a.id === agentId)?.name ?? null;
  const agentColor = (room: RoomInfo, agentId: string | null) =>
    room.agents.find((a) => a.id === agentId)?.color ?? "#888";

  async function createTask(slug: string) {
    const draft = drafts[slug];
    const title = draft?.title.trim() ?? "";
    if (!title) return;
    setFormError(null);
    const res = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: slug, title }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFormError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setDrafts((d) => ({ ...d, [slug]: { title: "", open: false } }));
    setSelectedId(data.id);
    await reload();
    await loadDetail(data.id);
  }

  async function cancelSelected() {
    if (!detail) return;
    await fetch(`/api/tasks/${detail.task.id}/cancel`, { method: "POST" });
    await reload();
    await loadDetail(detail.task.id);
  }

  async function sendFollowup(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    const res = await fetch(`/api/tasks/${detail.task.id}/followup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: followupText }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setFormError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setFollowupText("");
    setFormError(null);
    await reload();
    await loadDetail(detail.task.id);
  }

  const detailRoom = detail
    ? rooms.find((r) => (tasksByRoom[r.slug] ?? []).some((t) => t.id === detail.task.id)) ?? null
    : null;

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div className="topbar">
        <div className="seg">
          <button className="on">Board</button>
          <button disabled title="List view coming soon">List</button>
          <button disabled title="Use the Agents tab">Agents</button>
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">⌘K</span>
      </div>

      <div className="board">
        {rooms.map((room) => {
          const tasks = tasksByRoom[room.slug] ?? [];
          const running = tasks.filter((t) => t.status === "working").length;
          const draft = drafts[room.slug] ?? { title: "", open: false };
          return (
            <div className="boardcol" key={room.slug}>
              <header>
                <span className="cdot" style={{ background: ROOM_COLORS[room.slug] ?? "#888" }} />
                <div>
                  <h3>{room.name}</h3>
                  {room.goal && <p>{room.goal}</p>}
                </div>
                <span className="runn num">{running} running</span>
                <button
                  className="iconbtn"
                  title={`New task in ${room.name}`}
                  aria-label={`New task in ${room.name}`}
                  onClick={() => setDrafts((d) => ({ ...d, [room.slug]: { ...draft, open: !draft.open } }))}
                >
                  <svg className="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
                </button>
              </header>

              {draft.open && (
                <form
                  onSubmit={(e) => { e.preventDefault(); void createTask(room.slug); }}
                  style={{ display: "flex", gap: 6 }}
                >
                  <input
                    autoFocus
                    value={draft.title}
                    onChange={(e) => setDrafts((d) => ({ ...d, [room.slug]: { ...draft, title: e.target.value } }))}
                    placeholder={`New ${room.name.toLowerCase()} task…`}
                    style={{
                      flex: 1, background: "var(--panel)", border: "1px solid var(--line)",
                      borderRadius: 10, padding: "8px 10px", color: "var(--text)", fontSize: 13, minWidth: 0,
                    }}
                  />
                  <button type="submit" className="btn-white" style={{ padding: "6px 12px", fontSize: 12.5 }}>Add</button>
                </form>
              )}

              {tasks.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`tcard${selectedId === t.id ? " sel" : ""}`}
                  onClick={() => { setSelectedId(t.id); void loadDetail(t.id); }}
                >
                  <div className="tt">{t.title}</div>
                  <div className="tm">
                    <span className={`chip ${chipCls(t.status)}`}>{t.status}</span>
                    {t.assignedAgentId && (
                      <span className="ava" style={{ background: agentColor(room, t.assignedAgentId) }}>
                        {(agentName(room, t.assignedAgentId) ?? "?").charAt(0)}
                      </span>
                    )}
                    <span className="faint num">
                      {t.status === "working" ? `step ${t.stepsUsed}` : t.status === "queued" ? "waiting" : ""}
                    </span>
                  </div>
                </button>
              ))}
              {tasks.length === 0 && <p className="faint" style={{ fontSize: 12.5 }}>No tasks yet — use + to add one.</p>}
            </div>
          );
        })}
      </div>

      <aside className="detail card">
        {!detail && (
          <>
            <h3 style={{ fontSize: 15, marginBottom: 8 }}>Task detail</h3>
            <p className="muted" style={{ fontSize: 12.5 }}>Select a task to see its transcript.</p>
          </>
        )}
        {detail && (
          <>
            <div className="dhead">
              <h3>{detail.task.title}</h3>
              <span className={`chip ${chipCls(detail.task.status)}`}>{detail.task.status}</span>
            </div>
            <p className="muted num" style={{ fontSize: 12, marginTop: 4 }}>
              {detailRoom ? `${detailRoom.name} · ` : ""}
              {detailRoom && agentName(detailRoom, detail.task.assignedAgentId)
                ? `${agentName(detailRoom, detail.task.assignedAgentId)} · `
                : ""}
              step {detail.task.stepsUsed}
            </p>
            {detail.task.description && (
              <p className="muted" style={{ fontSize: 12.5, marginTop: 8, whiteSpace: "pre-wrap" }}>{detail.task.description}</p>
            )}
            {detail.task.result && (
              <div style={{ marginTop: 12, background: "rgba(255,255,255,.04)", borderRadius: 12, padding: 12 }}>
                <p className="faint" style={{ fontSize: 11, marginBottom: 4 }}>Result</p>
                <p style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>{detail.task.result}</p>
              </div>
            )}
            {detail.task.error && (
              <p style={{ marginTop: 12, background: "rgba(255,122,114,.08)", borderRadius: 12, padding: 12, fontSize: 13, color: "var(--red)" }}>
                {detail.task.error}
              </p>
            )}
            <div className="transcript">
              {detail.events.map((ev) => (
                <div key={ev.id}>{renderEvent(ev)}</div>
              ))}
            </div>
            {formError && <p style={{ marginTop: 10, fontSize: 12.5, color: "var(--red)" }}>{formError}</p>}
            {!TERMINAL.has(detail.task.status) ? (
              <div className="dfoot">
                <button type="button" className="btn-ghost" onClick={() => void cancelSelected()}>Cancel task</button>
              </div>
            ) : (
              <form onSubmit={sendFollowup} style={{ marginTop: 14 }}>
                <label style={{ display: "block", fontSize: 12.5, color: "var(--muted)", marginBottom: 6 }} htmlFor="followup">Follow up</label>
                <textarea
                  id="followup"
                  rows={2}
                  value={followupText}
                  onChange={(e) => setFollowupText(e.target.value)}
                  style={{
                    width: "100%", background: "var(--panel)", border: "1px solid var(--line)",
                    borderRadius: 10, padding: "8px 10px", color: "var(--text)", fontSize: 13, fontFamily: "inherit",
                  }}
                />
                <button type="submit" className="btn-white" style={{ marginTop: 8, padding: "6px 14px", fontSize: 12.5 }}>
                  Send follow-up
                </button>
              </form>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
