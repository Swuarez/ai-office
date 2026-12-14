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

  const [view, setView] = useState<ViewName>(
    tabParam && VALID_VIEWS.includes(tabParam as ViewName) ? (tabParam as ViewName) : "office",
  );
  const [rooms, setRooms] = useState<RoomInfo[]>([]);
  const [workingTask, setWorkingTask] = useState<WorkingTask | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  const go = useCallback((next: ViewName, opts?: { room?: string; task?: string | null }) => {
    setView(next);
    const params = new URLSearchParams();
    params.set("tab", next);
    if (opts?.room) params.set("room", opts.room);
    if (opts?.task) params.set("task", opts.task);
    router.replace(`/?${params.toString()}`, { scroll: false });
  }, [router]);

  // Sync from URL when it changes externally (deep links, redirects, palette).
  useEffect(() => {
    if (tabParam && VALID_VIEWS.includes(tabParam as ViewName)) {
      setView(tabParam as ViewName);
    }
  }, [tabParam]);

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
    const res = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomSlug: roomParam || "coding", title: text }),
    });
    if (!res.ok) return;
    const task = await res.json();
    go("rooms", { room: roomParam || "coding", task: task.id });
    void loadRooms();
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
        {view === "brain" && <BrainView />}
        {view === "agents" && <AgentsView />}
        {view === "approvals" && <ApprovalsView />}
        {view === "customize" && <CustomizeView />}

        <AssistantStack working={workingTask} />
        {view !== "customize" && <AskBar onSubmit={submitAsk} />}
        <SearchPalette
          open={paletteOpen}
          rooms={rooms}
          onClose={() => setPaletteOpen(false)}
          onOpenTask={(roomSlug, taskId) => go("rooms", { room: roomSlug, task: taskId })}
          onOpenRoom={(roomSlug) => go("rooms", { room: roomSlug })}
        />
      </main>
    </div>
  );
}
