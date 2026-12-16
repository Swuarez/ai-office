import { useCallback, useEffect, useRef, useState } from "react";
import Sidebar from "./Sidebar";
import SearchPalette from "./SearchPalette";
import AssistantStack, { type WorkingTask } from "./AssistantStack";
import AskBar from "./AskBar";
import { useConnectionStatus, useOfficeEvents } from "./events";
import { OPEN_SEARCH_EVENT, type RoomInfo, type TaskInfo, type UsageInfo, type ViewName } from "./types";
import OfficeView from "../views/OfficeView";
import RoomsView from "../views/RoomsView";
import BrainView from "../views/BrainView";
import AgentsView from "../views/AgentsView";
import ApprovalsView from "../views/ApprovalsView";
import CustomizeView from "../views/CustomizeView";

const VALID_VIEWS: ViewName[] = ["office", "rooms", "brain", "agents", "approvals", "customize"];

type UrlState = {
  tab: ViewName;
  room: string;
  task: string | null;
  note: string | null;
};

function parseUrl(): UrlState {
  const params = new URLSearchParams(window.location.search);
  const path = window.location.pathname.replace(/\/+$/, "");
  let tabParam = params.get("tab");
  let roomParam = params.get("room");
  if (!tabParam && path.startsWith("/rooms/")) {
    tabParam = "rooms";
    roomParam = decodeURIComponent(path.slice("/rooms/".length));
  } else if (!tabParam && path === "/settings") {
    tabParam = "customize";
  }
  const tab = tabParam && VALID_VIEWS.includes(tabParam as ViewName) ? (tabParam as ViewName) : "office";
  return {
    tab,
    room: roomParam || "coding",
    task: params.get("task"),
    note: tab === "brain" ? params.get("note") : null,
  };
}

function toSearchUrl(state: UrlState): string {
  const params = new URLSearchParams();
  params.set("tab", state.tab);
  params.set("room", state.room);
  if (state.task) params.set("task", state.task);
  if (state.tab === "brain" && state.note) params.set("note", state.note);
  return `/?${params.toString()}`;
}

export default function AppShell() {
  const [url, setUrl] = useState<UrlState>(() => parseUrl());
  const { tab: view, room: roomParam, task: taskParam } = url;
  const [noteRequest, setNoteRequest] = useState<{ path: string; nonce: number } | null>(() =>
    url.tab === "brain" && url.note ? { path: url.note, nonce: 1 } : null,
  );
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [workingTask, setWorkingTask] = useState<WorkingTask | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const askInputRef = useRef<HTMLInputElement>(null);
  const connection = useConnectionStatus();
  const refreshTimer = useRef<number | null>(null);

  const navigate = useCallback((next: UrlState) => {
    setUrl(next);
    try {
      window.history.replaceState(null, "", toSearchUrl(next));
    } catch {
      // history is unavailable in some embedded contexts; state still updates
    }
  }, []);

  const go = useCallback(
    (next: ViewName, opts?: { room?: string; task?: string | null }) => {
      navigate({
        tab: next,
        room: opts?.room ?? roomParam,
        task: opts?.task ?? null,
        note: null,
      });
      if (next !== "brain") setNoteRequest(null);
    },
    [navigate, roomParam],
  );

  const openNote = useCallback(
    (path: string) => {
      navigate({ tab: "brain", room: roomParam, task: null, note: path });
      setNoteRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
    },
    [navigate, roomParam],
  );

  // Sync back/forward navigation and external history changes.
  useEffect(() => {
    const onPop = () => setUrl(parseUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    if (url.tab === "brain" && url.note) {
      setNoteRequest((prev) =>
        prev && prev.path === url.note ? prev : { path: url.note!, nonce: (prev?.nonce ?? 0) + 1 },
      );
    } else if (url.tab !== "brain") {
      setNoteRequest(null);
    }
  }, [url.tab, url.note]);

  const loadShellData = useCallback(async () => {
    try {
      const [roomsRes, approvalsRes, usageRes] = await Promise.all([
        fetch("/api/rooms"),
        fetch("/api/approvals?status=pending"),
        fetch("/api/usage"),
      ]);
      if (usageRes.ok) {
        const nextUsage = (await usageRes.json()) as UsageInfo;
        setUsage(nextUsage);
      }
      if (approvalsRes.ok) {
        const data = await approvalsRes.json();
        setPendingApprovals((data.approvals ?? []).length);
      }
      if (!roomsRes.ok) return;
      const data = await roomsRes.json();
      const roomList: RoomInfo[] = data.rooms ?? [];
      setRooms(roomList);
      const taskLists = await Promise.all(
        roomList.map(async (room) => {
          const tres = await fetch(`/api/tasks?room=${encodeURIComponent(room.slug)}`);
          if (!tres.ok) return { room, tasks: [] as TaskInfo[] };
          return { room, tasks: ((await tres.json()).tasks ?? []) as TaskInfo[] };
        }),
      );
      for (const { room, tasks } of taskLists) {
        const working = tasks.find((t) => t.status === "working");
        if (working) {
          const agent = room.agents.find((a) => a.id === working.assignedAgentId);
          setWorkingTask({
            taskId: working.id,
            title: working.title,
            agentName: agent?.name ?? "Agent",
            roomName: room.name,
          });
          return;
        }
      }
      setWorkingTask(null);
    } catch {
      // server down / loading: keep last known state
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      void loadShellData();
    }, 180);
  }, [loadShellData]);

  useEffect(() => {
    void loadShellData();
    return () => {
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, [loadShellData]);

  useOfficeEvents((event) => {
    const t = event.type;
    if (
      t.startsWith("task.") ||
      t.startsWith("approval.") ||
      t.startsWith("question.") ||
      t.startsWith("brain.curator")
    ) {
      scheduleRefresh();
    }
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
      }
    };
    const onOpen = () => setPaletteOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_SEARCH_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_SEARCH_EVENT, onOpen);
    };
  }, []);

  const submitAsk = async (text: string) => {
    if (askBusy) return;
    setAskBusy(true);
    try {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roomSlug: roomParam || "coding", title: text }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setAskError(data.error ?? `create failed (${res.status})`);
        return;
      }
      const task = await res.json();
      setAskError(null);
      go("rooms", { room: roomParam || "coding", task: task.id });
      void loadShellData();
    } catch {
      setAskError("could not reach the server — is the app running?");
    } finally {
      setAskBusy(false);
    }
  };

  const onNavigate = (next: ViewName) => {
    go(next, next === "rooms" ? { room: roomParam, task: taskParam } : undefined);
  };

  const onNewTask = () => {
    if (view === "customize") go("rooms", { room: roomParam });
    // Wait for the AskBar to mount when leaving Customize, then focus it.
    window.setTimeout(() => askInputRef.current?.focus(), 0);
  };

  return (
    <div className="shell-root">
      <Sidebar
        view={view}
        rooms={rooms}
        pendingApprovals={pendingApprovals}
        connection={connection}
        onNavigate={onNavigate}
        onRoom={(slug) => go("rooms", { room: slug })}
        onNewTask={onNewTask}
      />
      <main className="stage">
        {view === "office" && <OfficeView onOpenRoom={(slug) => go("rooms", { room: slug })} />}
        {view === "rooms" && (
          <RoomsView
            taskId={taskParam}
            onSelectTask={(roomSlug, id) =>
              navigate({ tab: "rooms", room: roomSlug, task: id, note: null })
            }
            onClearTask={() =>
              navigate({ tab: "rooms", room: roomParam, task: null, note: null })
            }
          />
        )}
        {view === "brain" && <BrainView noteRequest={noteRequest} rooms={rooms} />}
        {view === "agents" && <AgentsView />}
        {view === "approvals" && (
          <ApprovalsView
            onOpenTask={(roomSlug, taskId) => go("rooms", { room: roomSlug, task: taskId })}
          />
        )}
        {view === "customize" && <CustomizeView />}

        {view !== "customize" && <AssistantStack working={workingTask} usage={usage} connection={connection} />}
        {askError && (
          <div className="toast-error" role="alert">
            {askError}
            <button type="button" className="toast-x" onClick={() => setAskError(null)} aria-label="Dismiss error">
              <svg className="ic" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
        )}
        {view !== "customize" && <AskBar onSubmit={submitAsk} busy={askBusy} inputRef={askInputRef} />}
        <SearchPalette
          open={paletteOpen}
          rooms={rooms}
          onClose={() => setPaletteOpen(false)}
          onOpenTask={(roomSlug, taskId) => go("rooms", { room: roomSlug, task: taskId })}
          onOpenRoom={(roomSlug) => go("rooms", { room: roomSlug })}
          onOpenNote={openNote}
        />
      </main>
    </div>
  );
}
