import { useEffect, useRef, useState } from "react";
import { ROOM_COLORS, type RoomInfo, type TaskInfo } from "./types";
import { regionColor, type BrainSummary } from "../views/brain-ui";

type Row = {
  key: string;
  group: string;
  label: string;
  meta: string;
  color?: string;
  avatar?: { letter: string; color: string };
  run: () => void;
};

export default function SearchPalette({
  open,
  rooms,
  onClose,
  onOpenTask,
  onOpenRoom,
  onOpenNote,
}: {
  open: boolean;
  rooms: RoomInfo[];
  onClose: () => void;
  onOpenTask: (roomSlug: string, taskId: string) => void;
  onOpenRoom: (roomSlug: string) => void;
  onOpenNote: (path: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [tasksByRoom, setTasksByRoom] = useState<Record<string, TaskInfo[]>>({});
  const [noteResults, setNoteResults] = useState<BrainSummary[]>([]);
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const wasOpen = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpen.current = false;
      return;
    }
    if (!wasOpen.current) {
      wasOpen.current = true;
      setQuery("");
      setNoteResults([]);
      setSelected(0);
    }
    setTimeout(() => inputRef.current?.focus(), 30);
    let alive = true;
    (async () => {
      const entries: Record<string, TaskInfo[]> = {};
      await Promise.all(
        roomsRef.current.map(async (r) => {
          const res = await fetch(`/api/tasks?room=${encodeURIComponent(r.slug)}`);
          if (res.ok) entries[r.slug] = (await res.json()).tasks;
        }),
      );
      if (alive) setTasksByRoom(entries);
    })();
    return () => { alive = false; };
  }, [open]);

  // Brain note search: debounced vault FTS query while the palette is open.
  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setNoteResults([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/brain/notes?q=${encodeURIComponent(q)}&limit=5`);
        if (!res.ok) return;
        const data = await res.json();
        if (alive) setNoteResults((data.notes ?? []) as BrainSummary[]);
      } catch {
        // search backend unavailable: keep other palette results usable
      }
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, query]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);

  const rows: Row[] = [];
  for (const room of rooms) {
    for (const t of tasksByRoom[room.slug] ?? []) {
      if (match(t.title)) {
        rows.push({
          key: `task-${t.id}`,
          group: "Tasks",
          label: t.title,
          meta: `${room.name} · ${t.status}`,
          color: ROOM_COLORS[room.slug],
          run: () => onOpenTask(room.slug, t.id),
        });
      }
    }
  }
  for (const note of noteResults) {
    rows.push({
      key: `note-${note.path}`,
      group: "Brain notes",
      label: note.title,
      meta: `${note.type} · ${note.room ?? note.agent ?? "Global"}`,
      color: regionColor(note.type),
      run: () => onOpenNote(note.path),
    });
  }
  for (const room of rooms) {
    for (const a of room.agents) {
      if (match(a.name) || match(a.role ?? "")) {
        rows.push({
          key: `agent-${a.id}`,
          group: "Agents & rooms",
          label: `${a.name}${a.role ? ` — ${a.role}` : ""}`,
          meta: room.name,
          avatar: { letter: a.name.charAt(0).toUpperCase(), color: a.color ?? "#888" },
          run: () => onOpenRoom(room.slug),
        });
      }
    }
    if (match(room.name)) {
      rows.push({
        key: `room-${room.slug}`,
        group: "Agents & rooms",
        label: `${room.name} room`,
        meta: `${room.openTaskCount} open tasks`,
        color: ROOM_COLORS[room.slug],
        run: () => onOpenRoom(room.slug),
      });
    }
  }

  const clampedSelected = Math.min(selected, Math.max(0, rows.length - 1));
  let flatIndex = -1;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setSelected((s) => Math.min(s + 1, rows.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); }
    else if (e.key === "Enter") { e.preventDefault(); rows[clampedSelected]?.run(); onClose(); }
  };

  let lastGroup = "";
  return (
    <div
      className="palette-overlay open"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="palette card" role="dialog" aria-modal="true" aria-label="Search">
        <div className="palinput">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
          <input
            ref={inputRef}
            aria-label="Search tasks, notes, agents, and rooms"
            placeholder="Search tasks, notes, agents, rooms…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelected(0); }}
            onKeyDown={onKeyDown}
          />
          <span className="kbd">esc</span>
        </div>
        <div className="palresults">
          {rows.length === 0 && (
            <p className="palempty">
              {q ? `No matches for “${query.trim()}”. Try a room, agent, task, or note title.` : "Start typing to search tasks, notes, agents, and rooms."}
            </p>
          )}
          {rows.map((row) => {
            flatIndex++;
            const idx = flatIndex;
            const header = row.group !== lastGroup ? <h5 key={`h-${row.group}-${idx}`}>{row.group}</h5> : null;
            lastGroup = row.group;
            return (
              <div key={row.key}>
                {header}
                <button
                  type="button"
                  className={`palrow${idx === clampedSelected ? " sel" : ""}`}
                  onClick={() => { row.run(); onClose(); }}
                  onMouseEnter={() => setSelected(idx)}
                >
                  {row.avatar ? (
                    <span className="ava sm" style={{ background: row.avatar.color }}>{row.avatar.letter}</span>
                  ) : (
                    <span className="dot" style={{ background: row.color }} />
                  )}
                  {row.label}
                  <span className="faint">{row.meta}</span>
                </button>
              </div>
            );
          })}
        </div>
        <div className="palfoot">
          <span><span className="kbd">↑↓</span> navigate</span>
          <span><span className="kbd">↵</span> open</span>
          <span><span className="kbd">esc</span> close</span>
        </div>
      </div>
    </div>
  );
}
