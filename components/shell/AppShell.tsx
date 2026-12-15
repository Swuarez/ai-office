"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Sidebar from "./Sidebar";
import SearchPalette from "./SearchPalette";
import AssistantStack, { type WorkingTask } from "./AssistantStack";
import AskBar from "./AskBar";
import { OPEN_SEARCH_EVENT, type RoomInfo, type TaskInfo, type ViewName } from "./types";
import OfficeView from "../views/OfficeView";
import RoomsView from "../views/RoomsView";
import BrainView from "../views/BrainView";
import AgentsView from "../views/AgentsView";
import ApprovalsView from "../views/ApprovalsView";
import CustomizeView from "../views/CustomizeView";

const VALID_VIEWS: ViewName[] = ["office", "rooms", "brain", "agents", "approvals", "customize"];

export default function AppShell() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const roomParam = searchParams.get("room") ?? "coding";
  const taskParam = searchParams.get("task");
  const noteParam = searchParams.get("note");

  const [view, setView] = useState<ViewName>(
    tabParam && VALID_VIEWS.includes(tabParam as ViewName) ? (tabParam as ViewName) : "office",
  );
  const [noteRequest, setNoteRequest] = useState<{ path: string; nonce: number } | null>(() =>
    tabParam === "brain" && noteParam ? { path: noteParam, nonce: 1 } : null,
  );
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [workingTask, setWorkingTask] = useState<WorkingTask | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const go = useCallback((next: ViewName, opts?: { room?: string; task?: string | null }) => {
    setView(next);
    setNoteRequest(null);
    const params = new URLSearchParams();
    params.set("tab", next);
    if (opts?.room) params.set("room", opts.room);
    if (opts?.task) params.set("task", opts.task);
    router.replace(`/?${params.toString()}`, { scroll: false });
  }, [router]);

  const openNote = useCallback((path: string) => {
    setView("brain");
    setNoteRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
    const params = new URLSearchParams();
    params.set("tab", "brain");
    params.set("note", path);
    router.replace(`/?${params.toString()}`, { scroll: false });
  }, [router]);

  // Sync from URL when it changes externally (deep links, redirects, palette).
  useEffect(() => {
    if (tabParam && VALID_VIEWS.includes(tabParam as ViewName)) {
      setView(tabParam as ViewName);
    }
  }, [tabParam]);

  useEffect(() => {
    if (tabParam === "brain" && noteParam) {
      setNoteRequest((prev) =>
        prev && prev.path === noteParam ? prev : { path: noteParam, nonce: (prev?.nonce ?? 0) + 1 },
      );
    } else if (tabParam && tabParam !== "brain") {
      setNoteRequest(null);
    }
  }, [tabParam, noteParam]);

  const loadRooms = useCallback(async () => {
    try {
      const res = await fetch("/api/rooms");
      if (!res.ok) return;
      const data = await res.json();
      const roomList: RoomInfo[] = data.rooms;
      setRooms(roomList);
      for (const room of roomList) {
        const tres = await fetch(`/api/tasks?room=${encodeURIComponent(room.slug)}`);
        if (!tres.ok) continue;
        const tasks: TaskInfo[] = (await tres.json()).tasks;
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

  useEffect(() => {
    void loadRooms();
    const es = new EventSource("/api/events");
    es.addEventListener("office", () => { void loadRooms(); });
    return () => es.close();
  }, [loadRooms]);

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
    addEventListener("keydown", onKey);
    addEventListener(OPEN_SEARCH_EVENT, onOpen);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener(OPEN_SEARCH_EVENT, onOpen);
    };
  }, []);

  const submitAsk = async (text: string) => {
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
      void loadRooms();
    } catch {
      setAskError("could not reach the server — is the app running?");
    }
  };

  return (
    <div className="shell-root">
      <Sidebar
        view={view}
        rooms={rooms}
        onNavigate={(v) => go(v, v === "rooms" ? { room: roomParam } : undefined)}
        onRoom={(slug) => go("rooms", { room: slug })}
        onNewTask={() => go("rooms", { room: roomParam })}
        onCustomize={() => go("customize")}
      />
      <main className="stage">
        {view === "office" && <OfficeView onOpenRoom={(slug) => go("rooms", { room: slug })} />}
        {view === "rooms" && <RoomsView roomSlug={roomParam} taskId={taskParam} />}
        {view === "brain" && <BrainView noteRequest={noteRequest} rooms={rooms} />}
        {view === "agents" && <AgentsView />}
        {view === "approvals" && <ApprovalsView />}
        {view === "customize" && <CustomizeView />}

        <AssistantStack working={workingTask} />
        {askError && (
          <div
            role="alert"
            style={{
              position: "absolute", left: "50%", transform: "translateX(-50%)", bottom: 76,
              zIndex: 8, background: "rgba(60,12,12,.9)", border: "1px solid rgba(255,122,114,.45)",
              color: "#ffb4ae", borderRadius: 999, padding: "7px 16px", fontSize: 12.5,
            }}
          >
            {askError}
          </div>
        )}
        {view !== "customize" && <AskBar onSubmit={submitAsk} />}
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
