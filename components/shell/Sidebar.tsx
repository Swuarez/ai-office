"use client";

import type { RoomInfo, ViewName } from "./types";
import { ROOM_COLORS } from "./types";

const NAV: { view: ViewName; label: string; icon: React.ReactNode }[] = [
  {
    view: "office", label: "Office",
    icon: <svg className="ic" viewBox="0 0 24 24"><path d="M3 21h18M5 21V7l7-4 7 4v14" /><path d="M9 21v-6h6v6" /></svg>,
  },
  {
    view: "rooms", label: "Rooms",
    icon: <svg className="ic" viewBox="0 0 24 24"><rect x="3" y="4" width="5" height="16" rx="1" /><rect x="10" y="4" width="5" height="16" rx="1" /><rect x="17" y="4" width="4" height="16" rx="1" /></svg>,
  },
  {
    view: "brain", label: "Brain",
    icon: <svg className="ic" viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.2" /><circle cx="5.5" cy="16.5" r="2.4" /><circle cx="18.5" cy="16.5" r="2.4" /><path d="M10.2 10.6 7 14.6M13.8 10.6 17 14.6M8 16.5h8" /></svg>,
  },
  {
    view: "agents", label: "Agents",
    icon: <svg className="ic" viewBox="0 0 24 24"><rect x="4" y="8" width="16" height="11" rx="5" /><path d="M12 8V4M12 4h.01M9.5 13.5h.01M14.5 13.5h.01M9 17h6" /></svg>,
  },
  {
    view: "approvals", label: "Approvals",
    icon: <svg className="ic" viewBox="0 0 24 24"><path d="M12 3 5 6v5c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6z" /><path d="m9 12 2 2 4-4" /></svg>,
  },
  {
    view: "customize", label: "Customize",
    icon: <svg className="ic" viewBox="0 0 24 24"><path d="M4 8h10M18 8h2M4 16h4M12 16h8" /><circle cx="16" cy="8" r="2.2" /><circle cx="10" cy="16" r="2.2" /></svg>,
  },
];

export default function Sidebar({
  view,
  rooms,
  onNavigate,
  onRoom,
  onNewTask,
  onCustomize,
}: {
  view: ViewName;
  rooms: RoomInfo[];
  onNavigate: (v: ViewName) => void;
  onRoom: (slug: string) => void;
  onNewTask: () => void;
  onCustomize: () => void;
}) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div>
          <div className="name">ai office</div>
          <div className="ws">
            Demo office
            <svg className="ic" style={{ width: 11, height: 11 }} viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" /></svg>
          </div>
        </div>
        <button className="iconbtn" title="Collapse (soon)" aria-label="Collapse sidebar">
          <svg className="ic" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></svg>
        </button>
      </div>

      <nav className="nav">
        {NAV.map((item) => (
          <button
            key={item.view}
            className={view === item.view ? "active" : ""}
            onClick={() => onNavigate(item.view)}
          >
            {item.icon}
            {item.label}
          </button>
        ))}
      </nav>

      <div className="side-sec">
        <h4>Pinned</h4>
        <p className="hint">Pin a task to keep it here</p>
      </div>

      <div className="side-sec">
        <h4>Rooms</h4>
        {rooms.map((r) => (
          <button key={r.slug} className="roomrow" onClick={() => onRoom(r.slug)}>
            <span className="dot" style={{ background: ROOM_COLORS[r.slug] ?? "#888" }} />
            {r.name}
            <span className="cnt num">{r.openTaskCount}</span>
          </button>
        ))}
      </div>

      <div className="side-foot">
        <button onClick={onNewTask}>
          <svg className="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
          New task
        </button>
        <button onClick={onCustomize}>
          <svg className="ic" viewBox="0 0 24 24"><path d="M4 8h10M18 8h2M4 16h4M12 16h8" /><circle cx="16" cy="8" r="2.2" /><circle cx="10" cy="16" r="2.2" /></svg>
          Customize
        </button>
      </div>
    </aside>
  );
}
