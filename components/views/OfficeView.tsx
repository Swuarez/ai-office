import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOfficeEvents, type OfficeEvent } from "../shell/events";
import { formatClock, timeAgo } from "../shell/format";
import { usePrefersReducedMotion } from "../shell/motion";
import { ROOM_COLORS, openSearchPalette, searchShortcutLabel, type RoomInfo, type TaskInfo } from "../shell/types";
import SceneBoundary from "./SceneBoundary";
import type { NotePulse, RobotState } from "./OfficeScene";

const OfficeScene = lazy(() => import("./OfficeScene"));

const CHIP_POS: Record<string, { x: string; y: string }> = {
  coding: { x: "26%", y: "28%" },
  content: { x: "70%", y: "26%" },
  research: { x: "47%", y: "67%" },
};

type FeedItem = {
  id: number;
  at: string;
  type: string;
  roomId?: string;
  title?: string;
  status?: string;
  agent?: string;
  path?: string;
  question?: string;
  risk?: string;
  taskId?: string;
};

type LiveStream = {
  taskId: string;
  roomId?: string;
  title: string;
  text: string;
};

const FEED_TYPES = new Set([
  "task.created",
  "task.updated",
  "task.done",
  "approval.requested",
  "approval.resolved",
  "question.asked",
  "note.deposited",
  "note.retrieved",
  "brain.curator.completed",
  "brain.curator.undone",
]);

function robotStateFor(tasks: TaskInfo[]): RobotState {
  if (tasks.some((t) => t.status === "working")) return "working";
  if (tasks.some((t) => t.status === "waiting_approval" || t.status === "waiting_input")) return "waiting";
  if (tasks.some((t) => t.status === "assigned" || t.status === "queued")) return "queued";
  return "idle";
}

function feedText(item: FeedItem, rooms: RoomInfo[]): string {
  const room = rooms.find((r) => r.id === item.roomId);
  const roomName = room?.name ?? "Office";
  const who = item.agent ? `${item.agent} · ` : "";
  switch (item.type) {
    case "task.created":
      return `New task in ${roomName}: ${item.title ?? "Untitled"}`;
    case "task.updated":
      return `${who}${item.title ?? "Task"} → ${item.status ?? "updated"}`;
    case "task.done":
      return `${roomName} finished ${item.title ?? "a task"}`;
    case "approval.requested":
      return `${who}${roomName} needs approval for ${item.title ?? "a tool call"}${item.risk ? ` (${item.risk})` : ""}`;
    case "approval.resolved":
      return `${roomName} approval ${item.status ?? "resolved"}${item.title ? ` for ${item.title}` : ""}`;
    case "question.asked":
      return `${who}${roomName} asks: ${item.question ?? item.title ?? "a question"}`;
    case "note.deposited":
      return `${item.agent ?? "An agent"} filed “${item.title ?? item.path ?? "a note"}” to the Brain`;
    case "note.retrieved":
      return `${item.agent ?? "An agent"} pulled “${item.title ?? item.path ?? "a note"}” from the Brain`;
    case "brain.curator.completed":
      return `Curator finished organizing the vault${item.status ? ` (${item.status})` : ""}`;
    case "brain.curator.undone":
      return "Curator run was undone";
    default:
      return item.type;
  }
}

function feedKind(type: string): string {
  if (type.startsWith("approval")) return "approval";
  if (type.startsWith("question")) return "question";
  if (type.startsWith("note")) return "brain";
  if (type.startsWith("brain")) return "curator";
  if (type === "task.done") return "done";
  return "task";
}

export default function OfficeView({ onOpenRoom }: { onOpenRoom: (slug: string) => void }) {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [mode, setMode] = useState<"overview" | "live">("overview");
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [streams, setStreams] = useState<Record<string, LiveStream>>({});
  const [pulses, setPulses] = useState<NotePulse[]>([]);
  const reducedMotion = usePrefersReducedMotion();

  const roomsRef = useRef<RoomInfo[]>([]);
  roomsRef.current = rooms;
  const feedId = useRef(0);
  const pulseId = useRef(0);
  const refreshTimer = useRef<number | null>(null);
  const pulseTimers = useRef<number[]>([]);
  const taskTitles = useRef<Record<string, string>>({});

  const loadRooms = useCallback(async () => {
    try {
      const res = await fetch("/api/rooms");
      if (!res.ok) throw new Error(`rooms request failed (${res.status})`);
      const roomList: RoomInfo[] = (await res.json()).rooms ?? [];
      setRooms(roomList);
      setLoadError(null);
      const entries: Record<string, TaskInfo[]> = {};
      await Promise.all(
        roomList.map(async (r) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (tres.ok) {
            const tasks: TaskInfo[] = (await tres.json()).tasks ?? [];
            entries[r.slug] = tasks;
            for (const t of tasks) taskTitles.current[t.id] = t.title;
          }
        }),
      );
      setTasksByRoom(entries);
    } catch (err) {
      // server down: keep last known state and offer a retry
      setLoadError(err instanceof Error ? err.message : "Could not reach the office engine.");
    }
  }, []);

  useEffect(() => {
    void loadRooms();
    const timers = pulseTimers.current;
    return () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
      for (const t of timers) window.clearTimeout(t);
    };
  }, [loadRooms, reloadNonce]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void loadRooms();
    }, 160);
  }, [loadRooms]);

  const addPulse = useCallback((dir: NotePulse["dir"], roomSlug: string | undefined) => {
    if (!roomSlug || !(roomSlug in CHIP_POS)) return;
    const id = ++pulseId.current;
    setPulses((prev) => [...prev.slice(-5), { id, dir, roomSlug }]);
    const timer = window.setTimeout(
      () => {
        setPulses((prev) => prev.filter((p) => p.id !== id));
      },
      reducedMotion ? 200 : 1600,
    );
    pulseTimers.current.push(timer);
  }, [reducedMotion]);

  const slugForRoomId = useCallback((roomId?: string) => {
    return roomsRef.current.find((r) => r.id === roomId)?.slug;
  }, []);

  useOfficeEvents((event: OfficeEvent) => {
    if (
      event.type.startsWith("task.") ||
      event.type.startsWith("approval.") ||
      event.type.startsWith("question.")
    ) {
      scheduleRefresh();
    }

    if (event.type === "task.delta") {
      if (event.task_id) {
        const taskId = event.task_id;
        const delta = event.delta ?? "";
        setStreams((prev) => {
          const existing = prev[taskId];
          const roomId = event.room_id ?? existing?.roomId;
          const title =
            existing?.title ??
            taskTitles.current[taskId] ??
            feed.find((f) => f.taskId === taskId)?.title ??
            "Working…";
          return {
            ...prev,
            [taskId]: {
              taskId,
              roomId,
              title,
              text: ((existing?.text ?? "") + delta).slice(-400),
            },
          };
        });
      }
      return;
    }

    if (event.type === "task.event" || event.type === "task.created" || event.type === "task.done") {
      if (event.task_id) {
        const taskId = event.task_id;
        setStreams((prev) => {
          if (!(taskId in prev)) return prev;
          if (event.type === "task.event" && event.status === undefined) {
            // A step boundary ended the current stream chunk; keep it only if still working? clear on step end
            const next = { ...prev };
            delete next[taskId];
            return next;
          }
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
      }
    }
    if (event.type === "task.updated" && event.task_id && event.status && event.status !== "working") {
      const taskId = event.task_id;
      setStreams((prev) => {
        if (!(taskId in prev)) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }

    if (event.type === "note.deposited" || event.type === "note.retrieved") {
      const slug = slugForRoomId(event.room_id);
      addPulse(event.type === "note.deposited" ? "to_brain" : "to_room", slug);
    }

    if (FEED_TYPES.has(event.type)) {
      if (event.type === "task.updated" && event.status === "working") return;
      if (event.type === "task.event") return;
      const item: FeedItem = {
        id: ++feedId.current,
        at: event.at ?? new Date().toISOString(),
        type: event.type,
        roomId: event.room_id,
        title: event.title ?? (event.task_id ? taskTitles.current[event.task_id] : undefined),
        status: event.status,
        agent: event.agent,
        path: event.path,
        question: event.question,
        risk: event.risk,
        taskId: event.task_id,
      };
      setFeed((prev) => [item, ...prev].slice(0, 40));
    }
  });

  const robotStates = useMemo(() => {
    const out: Record<string, RobotState> = {};
    for (const room of rooms) out[room.slug] = robotStateFor(tasksByRoom[room.slug] ?? []);
    return out;
  }, [rooms, tasksByRoom]);

  const openCount = rooms.reduce((n, r) => n + r.openTaskCount, 0);
  const agentCount = rooms.reduce((n, r) => n + r.agents.length, 0);
  const streamList = Object.values(streams).slice(-4);

  return (
    <div className={`officeview${mode === "live" ? " live" : ""}`}>
      <div className="officecanvas">
        <SceneBoundary label="office">
          <Suspense
            fallback={
              <div className="scene-loading faint">
                <p>Loading office scene…</p>
              </div>
            }
          >
            <OfficeScene robots={robotStates} pulses={pulses} reducedMotion={reducedMotion} />
          </Suspense>
        </SceneBoundary>
      </div>

      <div className="topbar">
        <div className="seg" role="tablist" aria-label="Office view mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "overview"}
            className={mode === "overview" ? "on" : ""}
            onClick={() => setMode("overview")}
          >
            Overview
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "live"}
            className={mode === "live" ? "on" : ""}
            onClick={() => setMode("live")}
          >
            Live
            {feed.length > 0 && <span className="cntpill num">{feed.length}</span>}
          </button>
        </div>
      </div>

      <div className="topright">
        <button type="button" className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.3-4.3" />
          </svg>
        </button>
        <span className="kbd">{searchShortcutLabel()}</span>
      </div>

      {rooms.map((room) => {
        const pos = CHIP_POS[room.slug] ?? { x: "50%", y: "50%" };
        const workingAgent = room.agents.find((a) => a.status === "working");
        const state = robotStates[room.slug] ?? "idle";
        const stateLabel =
          state === "working"
            ? `${workingAgent?.name ?? "Agent"} working`
            : state === "waiting"
              ? "waiting on you"
              : state === "queued"
                ? "queued"
                : "idle";
        return (
          <button
            key={room.slug}
            type="button"
            className="podchip"
            style={{ ["--x" as string]: pos.x, ["--y" as string]: pos.y, ["--c" as string]: ROOM_COLORS[room.slug] ?? "#888" }}
            onClick={() => onOpenRoom(room.slug)}
          >
            <span className="dot" />
            {room.name} pod
            <span className="faint num">
              {room.openTaskCount} open · {stateLabel}
            </span>
          </button>
        );
      })}

      {mode === "live" && (
        <aside className="feedpanel card" aria-label="Live activity">
          <div className="feedhead">
            <h3>Live activity</h3>
            <span className="chip working">live</span>
          </div>
          <div className="feedbody">
            {streamList.length > 0 && (
              <div className="streamlist" aria-live="polite">
                {streamList.map((s) => {
                  const title = s.title || taskTitles.current[s.taskId] || "Working…";
                  return (
                    <div className="streamcard" key={s.taskId}>
                      <p className="faint streamtitle">{title}</p>
                      <p className="streamtext">
                        {s.text || "…"}
                        <span className="cursor" aria-hidden="true" />
                      </p>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="feedlist" aria-live="polite">
              {feed.length === 0 && streamList.length === 0 && (
                <div className="feedempty">
                  <p className="muted">Nothing has happened yet.</p>
                  <p className="faint">Create a task or let an agent file a note to see live activity here.</p>
                </div>
              )}
              {feed.map((item) => (
                <div className={`feeditem kind-${feedKind(item.type)}`} key={item.id}>
                  <span className="feeddot" aria-hidden="true" />
                  <div className="feedcontent">
                    <p>{feedText(item, rooms)}</p>
                    <span className="faint feedtime" title={item.at}>
                      {formatClock(item.at) || timeAgo(item.at)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </aside>
      )}

      {loadError && (
        <div className="officeerror alert error" role="alert">
          <span>Couldn't load the office. {loadError}</span>
          <button type="button" className="btn-ghost sm" onClick={() => setReloadNonce((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}

      {rooms.length > 0 && (
        <div className="officestats num">
          {rooms.length} {rooms.length === 1 ? "pod" : "pods"} · {agentCount} {agentCount === 1 ? "agent" : "agents"} · {openCount} open {openCount === 1 ? "task" : "tasks"}
          <br />
          <span className="faint">Brain hologram · live</span>
        </div>
      )}
    </div>
  );
}
