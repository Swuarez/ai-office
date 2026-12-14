"use client";

import { use, useCallback, useEffect, useRef, useState } from "react";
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
type Task = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  assignedAgentId: string | null;
  result: string | null;
  error: string | null;
  stepsUsed: number;
  createdAt: string;
};
type TaskEvent = { id: number; kind: string; content: any; createdAt: string };
type Detail = { task: Task; events: TaskEvent[] };

const ACTIVE = new Set(["queued", "assigned", "working", "waiting_approval", "waiting_input"]);
const TERMINAL = new Set(["done", "failed", "cancelled"]);

function statusCls(status: string): string {
  if (status === "done") return "bg-emerald-900 text-emerald-300";
  if (status === "failed") return "bg-red-900 text-red-300";
  if (status === "cancelled") return "bg-neutral-800 text-neutral-400";
  if (status === "working") return "bg-amber-900 text-amber-300";
  return "bg-sky-900 text-sky-300";
}

function renderEvent(ev: TaskEvent) {
  const c = ev.content ?? {};
  switch (ev.kind) {
    case "note":
      return <p className="text-neutral-300">📝 {String(c.text ?? "")}</p>;
    case "followup":
      return <p className="text-sky-300">Follow-up: {String(c.text ?? "")}</p>;
    case "tool_call":
      return (
        <p className="text-neutral-400">
          → <span className="font-mono">{String(c.name)}</span>({JSON.stringify(c.arguments ?? {}).slice(0, 300)})
        </p>
      );
    case "tool_result":
      return (
        <p className={c.isError ? "text-red-400" : "text-neutral-500"}>
          ← {String(c.content ?? "").slice(0, 500)}
          {String(c.content ?? "").length > 500 ? "…" : ""}
        </p>
      );
    case "error":
      return <p className="text-red-400">Error: {String(c.message ?? "")}</p>;
    case "status":
      return <p className="text-xs text-neutral-600">status → {String(c.status ?? "")}</p>;
    default:
      return null;
  }
}

export default function RoomPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const [room, setRoom] = useState<Room | null>(null);
  const [roomLoaded, setRoomLoaded] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [agentId, setAgentId] = useState("");
  const [followupText, setFollowupText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;

  const loadDetail = useCallback(async (id: string) => {
    const res = await fetch(`/api/tasks/${id}`);
    if (!res.ok) return;
    setDetail(await res.json());
  }, []);

  const reload = useCallback(async () => {
    const [roomsRes, tasksRes] = await Promise.all([
      fetch("/api/rooms"),
      fetch(`/api/tasks?room=${encodeURIComponent(slug)}`),
    ]);
    if (roomsRes.ok) {
      const data = await roomsRes.json();
      const found = (data.rooms as Room[]).find((r) => r.slug === slug) ?? null;
      setRoom(found);
      setRoomLoaded(true);
    }
    if (tasksRes.ok) {
      const data = await tasksRes.json();
      setTasks(data.tasks);
    }
    if (selectedRef.current) await loadDetail(selectedRef.current);
  }, [slug, loadDetail]);

  useEffect(() => {
    void reload();
    const es = new EventSource("/api/events");
    es.addEventListener("office", () => { void reload(); });
    return () => es.close();
  }, [reload]);

  async function createTask(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const res = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        roomSlug: slug,
        title,
        description: description.trim() || null,
        ...(agentId ? { agentId } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setFormError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setTitle("");
    setDescription("");
    setAgentId("");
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
      const data = await res.json();
      setFormError(data.error ?? `request failed (${res.status})`);
      return;
    }
    setFollowupText("");
    setFormError(null);
    await reload();
    await loadDetail(detail.task.id);
  }

  if (roomLoaded && !room) {
    return (
      <main className="mx-auto max-w-2xl p-8">
        <p>Room not found.</p>
        <Link href="/" className="text-sky-400 underline">← AI Office</Link>
      </main>
    );
  }
  if (!room) return <main className="mx-auto max-w-2xl p-8">Loading…</main>;

  const activeTasks = tasks.filter((t) => ACTIVE.has(t.status));
  const historyTasks = tasks.filter((t) => TERMINAL.has(t.status));
  const inputCls = "w-full rounded bg-neutral-900 border border-neutral-700 px-3 py-2 text-sm";
  const labelCls = "block text-sm text-neutral-300 mb-1";

  const taskRow = (t: Task) => (
    <button
      key={t.id}
      type="button"
      onClick={() => { setSelectedId(t.id); void loadDetail(t.id); }}
      className={`block w-full rounded border px-3 py-2 text-left text-sm ${
        selectedId === t.id ? "border-sky-600 bg-neutral-900" : "border-neutral-800 hover:border-neutral-600"
      }`}
    >
      <span className="flex items-center justify-between gap-2">
        <span className="font-medium">{t.title}</span>
        <span className={`rounded px-2 py-0.5 text-xs ${statusCls(t.status)}`}>{t.status}</span>
      </span>
    </button>
  );

  return (
    <main className="mx-auto max-w-6xl p-6">
      <Link href="/" className="text-sky-400 underline text-sm">← AI Office</Link>
      <header className="mt-2">
        <h1 className="text-2xl font-semibold">{room.name} room</h1>
        {room.goal && <p className="text-sm text-neutral-400">{room.goal}</p>}
      </header>

      <div className="mt-6 grid gap-6 md:grid-cols-[220px_1fr_1.2fr]">
        <aside>
          <h2 className="text-sm font-medium text-neutral-400 mb-2">Agents</h2>
          <ul className="space-y-2">
            {room.agents.map((a) => (
              <li key={a.id} className="rounded border border-neutral-800 px-3 py-2 text-sm">
                <span
                  className="mr-2 inline-block h-2.5 w-2.5 rounded-full align-middle"
                  style={{ backgroundColor: a.color ?? "#888" }}
                />
                <span className="font-medium">{a.name}</span>
                {a.role && <span className="text-neutral-500"> · {a.role}</span>}
                <span className={`block text-xs ${a.status === "working" ? "text-amber-400" : "text-neutral-500"}`}>
                  {a.status === "working" ? "Working" : "Idle"}
                </span>
              </li>
            ))}
          </ul>
        </aside>

        <section>
          <h2 className="text-sm font-medium text-neutral-400 mb-2">New task</h2>
          <form onSubmit={createTask} className="space-y-3 rounded border border-neutral-800 p-4">
            <div>
              <label className={labelCls} htmlFor="ttitle">Title</label>
              <input id="ttitle" className={inputCls} required value={title}
                onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="tdesc">Description (optional)</label>
              <textarea id="tdesc" className={inputCls} rows={3} value={description}
                onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div>
              <label className={labelCls} htmlFor="tagent">Agent (optional)</label>
              <select id="tagent" className={inputCls} value={agentId}
                onChange={(e) => setAgentId(e.target.value)}>
                <option value="">Any idle agent</option>
                {room.agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            {formError && <p className="text-sm text-red-400">{formError}</p>}
            <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">
              Add task
            </button>
          </form>

          <h2 className="text-sm font-medium text-neutral-400 mt-6 mb-2">Active</h2>
          <div className="space-y-2">
            {activeTasks.length === 0 && <p className="text-sm text-neutral-600">Nothing active.</p>}
            {activeTasks.map(taskRow)}
          </div>

          <h2 className="text-sm font-medium text-neutral-400 mt-6 mb-2">History</h2>
          <div className="space-y-2">
            {historyTasks.length === 0 && <p className="text-sm text-neutral-600">No finished tasks yet.</p>}
            {historyTasks.map(taskRow)}
          </div>
        </section>

        <section>
          <h2 className="text-sm font-medium text-neutral-400 mb-2">Task detail</h2>
          {!detail && <p className="text-sm text-neutral-600">Select a task to see its transcript.</p>}
          {detail && (
            <div className="rounded border border-neutral-800 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium">{detail.task.title}</h3>
                <span className={`rounded px-2 py-0.5 text-xs ${statusCls(detail.task.status)}`}>
                  {detail.task.status}
                </span>
              </div>
              {detail.task.description && (
                <p className="mt-1 text-sm text-neutral-400 whitespace-pre-wrap">{detail.task.description}</p>
              )}
              <p className="mt-1 text-xs text-neutral-600">
                Steps used: {detail.task.stepsUsed}
                {detail.task.assignedAgentId
                  ? ` · agent: ${room.agents.find((a) => a.id === detail.task.assignedAgentId)?.name ?? "unknown"}`
                  : ""}
              </p>

              {detail.task.result && (
                <div className="mt-3 rounded bg-neutral-900 p-3">
                  <p className="text-xs text-neutral-500 mb-1">Result</p>
                  <p className="text-sm whitespace-pre-wrap">{detail.task.result}</p>
                </div>
              )}
              {detail.task.error && (
                <p className="mt-3 rounded bg-red-950 p-3 text-sm text-red-300">{detail.task.error}</p>
              )}

              <div className="mt-4 space-y-1.5 text-sm">
                {detail.events.map((ev) => (
                  <div key={ev.id}>{renderEvent(ev)}</div>
                ))}
              </div>

              {!TERMINAL.has(detail.task.status) && (
                <button type="button" onClick={cancelSelected}
                  className="mt-4 rounded bg-neutral-800 px-3 py-1.5 text-sm hover:bg-neutral-700">
                  Cancel task
                </button>
              )}

              {TERMINAL.has(detail.task.status) && (
                <form onSubmit={sendFollowup} className="mt-4 space-y-2">
                  <label className={labelCls} htmlFor="followup">Follow up</label>
                  <textarea id="followup" className={inputCls} rows={2} value={followupText}
                    onChange={(e) => setFollowupText(e.target.value)} />
                  <button type="submit" className="rounded bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">
                    Send follow-up
                  </button>
                </form>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
