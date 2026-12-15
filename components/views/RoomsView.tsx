import { useCallback, useEffect, useRef, useState } from "react";
import { useOfficeEvents } from "../shell/events";
import { formatTokens } from "../shell/format";
import {
  ROOM_COLORS,
  openSearchPalette,
  searchShortcutLabel,
  type ApprovalInfo,
  type RoomInfo,
  type TaskInfo,
} from "../shell/types";

type TaskEvent = { id: number; kind: string; content: any; createdAt: string };
type Detail = {
  task: TaskInfo & { result: string | null; error: string | null; stepsUsed: number };
  events: TaskEvent[];
};

const TERMINAL = new Set(["done", "failed", "cancelled"]);

function chipCls(status: string): string {
  switch (status) {
    case "assigned":
    case "queued":
      return "queued";
    case "working":
      return "working";
    case "waiting_approval":
      return "waiting";
    case "waiting_input":
      return "input";
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "";
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "waiting_approval":
      return "Needs approval";
    case "waiting_input":
      return "Needs input";
    case "assigned":
      return "Queued";
    default:
      return status;
  }
}

function pendingQuestion(events: TaskEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.kind === "answer" || ev.kind === "followup") return null;
    if (ev.kind === "question") return String(ev.content?.text ?? "");
  }
  return null;
}

function renderEvent(ev: TaskEvent) {
  const c = ev.content ?? {};
  switch (ev.kind) {
    case "note":
      return <p><span className="ttool">note</span> {String(c.text ?? "")}</p>;
    case "followup":
      return <p style={{ color: "var(--sky)" }}>Follow-up: {String(c.text ?? "")}</p>;
    case "question":
      return (
        <p className="tq">
          <span className="ttool">? question</span> {String(c.text ?? "")}
        </p>
      );
    case "answer":
      return (
        <p className="tans">
          <span className="ttool">you</span> {String(c.text ?? "")}
        </p>
      );
    case "approval_requested":
      return (
        <p className="tappr">
          <span className="ttool">approval requested</span>{" "}
          {String(c.name ?? "")} <span className="faint">({String(c.risk ?? "")})</span>
        </p>
      );
    case "approval_resolved":
      return (
        <p className="faint">
          approval {String(c.status ?? "")} · {String(c.name ?? "")}
          {c.remember ? " · remembered" : ""}
        </p>
      );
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

function prettyArgs(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "{}";
  } catch {
    return String(value);
  }
}

export default function RoomsView({
  taskId,
  onSelectTask,
  onClearTask,
}: {
  taskId: string | null;
  onSelectTask?: (roomSlug: string, taskId: string) => void;
  onClearTask?: () => void;
}) {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(taskId);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, { title: string; open: boolean }>>({});
  const [followupText, setFollowupText] = useState("");
  const [answerText, setAnswerText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  const [viewMode, setViewMode] = useState<"board" | "list">("board");
  const [liveDeltas, setLiveDeltas] = useState<Record<string, string>>({});
  const selectedRef = useRef<string | null>(taskId);
  selectedRef.current = selectedId;
  const refreshTimer = useRef<number | null>(null);

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/tasks/${id}`);
      if (!res.ok) {
        if (selectedRef.current === id) setDetail(null);
        return;
      }
      const data = (await res.json()) as Detail;
      if (selectedRef.current === id) setDetail(data);
    } finally {
      if (selectedRef.current === id) setDetailLoading(false);
    }
  }, []);

  const reload = useCallback(async () => {
    try {
      const [roomsRes, approvalsRes] = await Promise.all([
        fetch("/api/rooms"),
        fetch("/api/approvals?status=pending"),
      ]);
      if (!roomsRes.ok) throw new Error(`rooms failed (${roomsRes.status})`);
      const roomList: RoomInfo[] = (await roomsRes.json()).rooms ?? [];
      setRooms(roomList);
      if (approvalsRes.ok) {
        const data = await approvalsRes.json();
        setPendingApprovals((data.approvals ?? []) as ApprovalInfo[]);
      }
      const entries: Record<string, TaskInfo[]> = {};
      await Promise.all(
        roomList.map(async (r) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (tres.ok) entries[r.slug] = (await tres.json()).tasks ?? [];
        }),
      );
      setTasksByRoom(entries);
      setLoadError(null);
      if (selectedRef.current) await loadDetail(selectedRef.current);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [loadDetail]);

  const scheduleReload = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void reload();
    }, 140);
  }, [reload]);

  useEffect(() => {
    void reload();
    return () => {
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, [reload]);

  const clearDelta = (id: string) => {
    setLiveDeltas((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  useOfficeEvents((event) => {
    if (event.type === "task.delta") {
      if (event.task_id && event.delta) {
        const id = event.task_id;
        setLiveDeltas((prev) => ({
          ...prev,
          [id]: ((prev[id] ?? "") + event.delta!).slice(-8000),
        }));
      }
      return;
    }
    if (
      event.type.startsWith("task.") ||
      event.type.startsWith("approval.") ||
      event.type.startsWith("question.")
    ) {
      if (event.task_id) {
        if (event.type === "task.event" || event.type === "question.asked") {
          clearDelta(event.task_id);
        }
        if (event.type === "task.updated" && event.status && event.status !== "working") {
          clearDelta(event.task_id);
        }
      }
      scheduleReload();
    }
  });

  useEffect(() => {
    if (taskId && taskId !== selectedRef.current) {
      selectedRef.current = taskId;
      setSelectedId(taskId);
      setAnswerText("");
      setFormError(null);
      setDetail(null);
      void loadDetail(taskId);
    }
  }, [taskId, loadDetail]);

  function selectTask(id: string, slug?: string) {
    selectedRef.current = id;
    setSelectedId(id);
    setAnswerText("");
    setFormError(null);
    setDetail(null);
    void loadDetail(id);
    if (slug) onSelectTask?.(slug, id);
  }

  function closeDetail() {
    selectedRef.current = null;
    setSelectedId(null);
    setDetail(null);
    setAnswerText("");
    setFormError(null);
    onClearTask?.();
  }

  const agentName = (room: RoomInfo, agentId: string | null) =>
    room.agents.find((a) => a.id === agentId)?.name ?? null;
  const agentColor = (room: RoomInfo, agentId: string | null) =>
    room.agents.find((a) => a.id === agentId)?.color ?? "#888";

  async function createTask(slug: string) {
    const draft = drafts[slug];
    const title = draft?.title.trim() ?? "";
    if (!title) return;
    setFormError(null);
    try {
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
      selectTask(data.id, slug);
      await reload();
      await loadDetail(data.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not reach the office engine.");
    }
  }

  async function cancelSelected() {
    if (!detail) return;
    setFormError(null);
    const res = await fetch(`/api/tasks/${detail.task.id}/cancel`, { method: "POST" });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setFormError(data.error ?? `cancel failed (${res.status})`);
      return;
    }
    await reload();
    await loadDetail(detail.task.id);
  }

  async function sendFollowup(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    const text = followupText.trim();
    if (!text) return;
    const res = await fetch(`/api/tasks/${detail.task.id}/followup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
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

  async function sendAnswer(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || answering) return;
    const text = answerText.trim();
    if (!text) return;
    setAnswering(true);
    setFormError(null);
    try {
      const res = await fetch(`/api/tasks/${detail.task.id}/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(data.error ?? `request failed (${res.status})`);
        return;
      }
      setAnswerText("");
      await reload();
      await loadDetail(detail.task.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setAnswering(false);
    }
  }

  async function resolveApproval(approval: ApprovalInfo, decision: "approve" | "reject", remember: boolean) {
    if (resolvingId) return;
    setResolvingId(approval.id);
    setFormError(null);
    try {
      const res = await fetch(`/api/approvals/${approval.id}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, remember: decision === "approve" && remember }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFormError(data.error ?? `request failed (${res.status})`);
        return;
      }
      setPendingApprovals((prev) => prev.filter((a) => a.id !== approval.id));
      await reload();
      if (detail) await loadDetail(detail.task.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolvingId(null);
    }
  }

  const detailRoom = detail
    ? rooms.find((r) => r.id === detail.task.roomId) ??
      rooms.find((r) => (tasksByRoom[r.slug] ?? []).some((t) => t.id === detail.task.id)) ??
      null
    : null;
  const pendingApproval = detail
    ? pendingApprovals.find((a) => a.taskId === detail.task.id)
    : undefined;
  const questionText = detail ? pendingQuestion(detail.events) : null;
  const liveDelta = detail && detail.task.status === "working" ? liveDeltas[detail.task.id] : undefined;
  const detailTokens =
    detail && (detail.task.inputTokens || detail.task.outputTokens)
      ? `${formatTokens(detail.task.inputTokens ?? 0)} in · ${formatTokens(detail.task.outputTokens ?? 0)} out`
      : "";

  const listTasks = rooms
    .flatMap((r) => (tasksByRoom[r.slug] ?? []).map((t) => ({ room: r, task: t })))
    .sort((a, b) => Date.parse(b.task.createdAt) - Date.parse(a.task.createdAt));

  return (
    <div className={viewMode === "list" ? "roomsview listmode" : "roomsview"}>
      <div className="topbar">
        <div className="seg" role="tablist" aria-label="Task view mode">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "board"}
            className={viewMode === "board" ? "on" : ""}
            onClick={() => setViewMode("board")}
          >
            Board
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "list"}
            className={viewMode === "list" ? "on" : ""}
            onClick={() => setViewMode("list")}
          >
            List
          </button>
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">{searchShortcutLabel()}</span>
      </div>

      {loadError && !rooms.length && (
        <div className="braincenter card" role="alert">
          <p style={{ fontSize: 14, fontWeight: 600 }}>Could not load rooms</p>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>{loadError}</p>
          <button type="button" className="btn-ghost" style={{ marginTop: 12 }} onClick={() => void reload()}>
            Retry
          </button>
        </div>
      )}

      {viewMode === "board" ? (
        <div className="board">
          {rooms.map((room) => {
            const tasks = tasksByRoom[room.slug] ?? [];
            const running = tasks.filter((t) => t.status === "working").length;
            const draft = drafts[room.slug] ?? { title: "", open: false };
            return (
              <div className="boardcol" key={room.slug}>
                <header>
                  <div className="roomhead">
                    <span className="cdot" style={{ background: ROOM_COLORS[room.slug] ?? "#888" }} />
                    <h3>{room.name}</h3>
                    <span className="runn num">{running} running</span>
                    <button
                      type="button"
                      className="iconbtn"
                      title={`New task in ${room.name}`}
                      aria-label={`New task in ${room.name}`}
                      aria-expanded={draft.open}
                      onClick={() => {
                        setFormError(null);
                        setDrafts((d) => ({ ...d, [room.slug]: { ...draft, open: !draft.open } }));
                      }}
                    >
                      <svg className="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
                    </button>
                  </div>
                  {room.goal && <p className="roomgoal" title={room.goal}>{room.goal}</p>}
                </header>

                {room.agents.length > 0 && (
                  <div className="agentroster" aria-label={`${room.name} agents`}>
                    {room.agents.map((agent) => {
                      const waiting = tasks.find(
                        (t) =>
                          t.assignedAgentId === agent.id &&
                          (t.status === "waiting_approval" || t.status === "waiting_input"),
                      );
                      const agentState = waiting
                        ? waiting.status === "waiting_approval"
                          ? "needs approval"
                          : "needs input"
                        : agent.status;
                      return (
                        <span
                          key={agent.id}
                          className={`rosterchip ${agentState === "working" ? "working" : waiting ? "waiting" : ""}`}
                          title={`${agent.name} · ${agentState}`}
                        >
                          <span className="ava sm" style={{ background: agent.color ?? "#888" }}>
                            {agent.name.charAt(0)}
                          </span>
                          {agent.name}
                          <span className="faint">{agentState}</span>
                        </span>
                      );
                    })}
                  </div>
                )}

                {draft.open && (
                  <div className="draftbox">
                    <form
                      className="draftform"
                      onSubmit={(e) => { e.preventDefault(); void createTask(room.slug); }}
                    >
                      <input
                        autoFocus
                        className="input draftinput"
                        value={draft.title}
                        onChange={(e) => setDrafts((d) => ({ ...d, [room.slug]: { ...draft, title: e.target.value } }))}
                        placeholder={`New ${room.name.toLowerCase()} task…`}
                        aria-label={`New task title in ${room.name}`}
                      />
                      <button type="submit" className="btn-white sm" disabled={!draft.title.trim()}>Add</button>
                    </form>
                    {formError && (
                      <p className="inlineerror" role="alert">{formError}</p>
                    )}
                  </div>
                )}

                {tasks.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`tcard${selectedId === t.id ? " sel" : ""}`}
                    onClick={() => selectTask(t.id, room.slug)}
                  >
                    <div className="tt">{t.title}</div>
                    <div className="tm">
                      <span className={`chip ${chipCls(t.status)}`}>{statusLabel(t.status)}</span>
                      {t.assignedAgentId && (
                        <span className="ava" style={{ background: agentColor(room, t.assignedAgentId) }}>
                          {(agentName(room, t.assignedAgentId) ?? "?").charAt(0)}
                        </span>
                      )}
                      <span className="faint num">
                        {t.status === "working"
                          ? `step ${t.stepsUsed}`
                          : t.status === "queued"
                            ? "waiting for agent"
                            : t.result && t.status === "done"
                              ? t.result.slice(0, 42)
                              : ""}
                      </span>
                    </div>
                  </button>
                ))}
                {loaded && tasks.length === 0 && (
                  <p className="faint" style={{ fontSize: 12.5 }}>No tasks yet — use + to add one.</p>
                )}
              </div>
            );
          })}
          {!loaded && rooms.length === 0 && (
            <div className="card pad faint" style={{ gridColumn: "1 / -1" }}>Loading rooms…</div>
          )}
        </div>
      ) : (
        <div className="tasklistwrap card">
          <table className="tasktable">
            <thead>
              <tr>
                <th>Task</th>
                <th>Room</th>
                <th>Status</th>
                <th>Agent</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {listTasks.map(({ room, task }) => (
                <tr
                  key={task.id}
                  className={selectedId === task.id ? "sel" : ""}
                  onClick={() => selectTask(task.id, room.slug)}
                >
                  <td>
                    <button
                      type="button"
                      className="linkbtn"
                      onClick={(e) => {
                        e.stopPropagation();
                        selectTask(task.id, room.slug);
                      }}
                    >
                      {task.title}
                    </button>
                  </td>
                  <td>
                    <span className="cdot" style={{ background: ROOM_COLORS[room.slug] ?? "#888", display: "inline-block", marginRight: 7 }} />
                    {room.name}
                  </td>
                  <td><span className={`chip ${chipCls(task.status)}`}>{statusLabel(task.status)}</span></td>
                  <td>{agentName(room, task.assignedAgentId) ?? "—"}</td>
                  <td className="faint num">
                    {new Date(task.createdAt).toLocaleDateString([], { month: "short", day: "numeric" })}
                  </td>
                </tr>
              ))}
              {listTasks.length === 0 && (
                <tr>
                  <td colSpan={5} className="faint" style={{ padding: 20, textAlign: "center" }}>
                    {loaded ? "No tasks yet." : "Loading tasks…"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <aside className={`detail card${selectedId ? " open" : ""}`} aria-label="Task detail">
        {!detail && (
          <>
            <div className="dhead">
              <h3 style={{ fontSize: 15 }}>Task detail</h3>
              {selectedId && (
                <button type="button" className="iconbtn detailclose" onClick={closeDetail} aria-label="Close task detail" title="Close">
                  <svg className="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12" /></svg>
                </button>
              )}
            </div>
            <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>
              {detailLoading ? "Loading task…" : "Select a task to see its transcript."}
            </p>
          </>
        )}
        {detail && (
          <>
            <div className="dhead">
              <h3>{detail.task.title}</h3>
              <div className="dhead-actions">
                <span className={`chip ${chipCls(detail.task.status)}`}>{statusLabel(detail.task.status)}</span>
                <button type="button" className="iconbtn detailclose" onClick={closeDetail} aria-label="Close task detail" title="Close">
                  <svg className="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12" /></svg>
                </button>
              </div>
            </div>
            <p className="muted num" style={{ fontSize: 12, marginTop: 4 }}>
              {detailRoom ? `${detailRoom.name} · ` : ""}
              {detailRoom && agentName(detailRoom, detail.task.assignedAgentId)
                ? `${agentName(detailRoom, detail.task.assignedAgentId)} · `
                : ""}
              step {detail.task.stepsUsed}
              {detailTokens ? ` · ${detailTokens}` : ""}
            </p>
            {detail.task.description && (
              <p className="muted" style={{ fontSize: 12.5, marginTop: 8, whiteSpace: "pre-wrap" }}>{detail.task.description}</p>
            )}

            {detail.task.status === "waiting_approval" && (
              <div className="actioncard approval">
                <p className="actionlabel">Approval required</p>
                {pendingApproval ? (
                  <>
                    <div className="actiontool">
                      <code className="toolname">{pendingApproval.toolName}</code>
                      <span className={`risk risk-${pendingApproval.risk}`}>{pendingApproval.risk} risk</span>
                    </div>
                    <pre className="argsblock">{prettyArgs(pendingApproval.arguments)}</pre>
                    {formError && <p className="inlineerror" role="alert">{formError}</p>}
                    <div className="appractions compact">
                      <button
                        type="button"
                        className="btn-white"
                        disabled={resolvingId === pendingApproval.id}
                        onClick={() => void resolveApproval(pendingApproval, "approve", false)}
                      >
                        {resolvingId === pendingApproval.id ? "Working…" : "Approve"}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={resolvingId === pendingApproval.id}
                        onClick={() => void resolveApproval(pendingApproval, "approve", true)}
                      >
                        Always allow
                      </button>
                      <button
                        type="button"
                        className="btn-ghost danger"
                        disabled={resolvingId === pendingApproval.id}
                        onClick={() => void resolveApproval(pendingApproval, "reject", false)}
                      >
                        Reject
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="muted" style={{ fontSize: 12 }}>Loading approval request…</p>
                )}
              </div>
            )}

            {detail.task.status === "waiting_input" && (
              <form className="actioncard question" onSubmit={sendAnswer}>
                <p className="actionlabel">Agent question</p>
                <p className="questiontext">{questionText ?? "The agent needs more information to continue."}</p>
                <label className="sr-only" htmlFor="answer-input">Your answer</label>
                <textarea
                  id="answer-input"
                  rows={2}
                  value={answerText}
                  onChange={(e) => setAnswerText(e.target.value)}
                  placeholder="Type your answer…"
                  className="detailinput"
                />
                {formError && <p className="inlineerror" role="alert">{formError}</p>}
                <div className="appractions compact">
                  <button type="submit" className="btn-white" disabled={answering || !answerText.trim()}>
                    {answering ? "Sending…" : "Send answer"}
                  </button>
                </div>
              </form>
            )}

            {detail.task.result && (
              <div className="resultbox">
                <p className="faint" style={{ fontSize: 11, marginBottom: 4 }}>Result</p>
                <p style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>{detail.task.result}</p>
              </div>
            )}
            {detail.task.error && (
              <p className="errorbox">{detail.task.error}</p>
            )}

            <div className="transcript" aria-live="polite">
              {detail.events.length === 0 && detail.task.status !== "working" && (
                <p className="faint" style={{ fontSize: 12 }}>No transcript events yet.</p>
              )}
              {detail.events.map((ev) => (
                <div key={ev.id}>{renderEvent(ev)}</div>
              ))}
              {liveDelta && (
                <div className="tdelta">
                  <span className="ttool">streaming</span> {liveDelta}
                  <span className="cursor" aria-hidden="true" />
                </div>
              )}
            </div>

            {detail.task.status !== "waiting_approval" && detail.task.status !== "waiting_input" && formError && (
              <p className="inlineerror" role="alert">{formError}</p>
            )}

            {!TERMINAL.has(detail.task.status) ? (
              <div className="dfoot">
                <button type="button" className="btn-ghost danger" onClick={() => void cancelSelected()}>Cancel task</button>
              </div>
            ) : (
              <form onSubmit={sendFollowup} style={{ marginTop: 14 }}>
                <label style={{ display: "block", fontSize: 12.5, color: "var(--muted)", marginBottom: 6 }} htmlFor="followup">Follow up</label>
                <textarea
                  id="followup"
                  rows={2}
                  value={followupText}
                  onChange={(e) => setFollowupText(e.target.value)}
                  className="detailinput"
                />
                <button type="submit" className="btn-white" style={{ marginTop: 8, padding: "6px 14px", fontSize: 12.5 }} disabled={!followupText.trim()}>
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
