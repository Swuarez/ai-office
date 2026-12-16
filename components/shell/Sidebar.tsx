import type { ConnectionStatus } from "./events";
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

const CONN_LABEL: Record<ConnectionStatus, string> = {
  open: "Live",
  connecting: "Reconnecting…",
  closed: "Offline",
};

export default function Sidebar({
  view,
  rooms,
  pendingApprovals,
  connection,
  onNavigate,
  onRoom,
  onNewTask,
}: {
  view: ViewName;
  rooms: RoomInfo[];
  pendingApprovals: number;
  connection: ConnectionStatus;
  onNavigate: (v: ViewName) => void;
  onRoom: (slug: string) => void;
  onNewTask: () => void;
}) {
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brandid">
          <span className="brandtile">
            <img className="brandmark" src="/flow-mark.svg" alt="" aria-hidden="true" />
          </span>
          <div>
            <div className="name">flow</div>
            <div className="ws">
              <span className={`livedot ${connection}`} aria-hidden="true" />
              {CONN_LABEL[connection]}
            </div>
          </div>
        </div>
      </div>

      <nav className="nav" aria-label="Primary">
        {NAV.map((item) => (
          <button
            key={item.view}
            type="button"
            className={view === item.view ? "active" : ""}
            aria-current={view === item.view ? "page" : undefined}
            onClick={() => onNavigate(item.view)}
          >
            {item.icon}
            {item.label}
            {item.view === "approvals" && pendingApprovals > 0 && (
              <span className="navbadge num" aria-label={`${pendingApprovals} pending`}>
                {pendingApprovals}
              </span>
            )}
          </button>
        ))}
      </nav>

      <div className="side-sec">
        <h4>Rooms</h4>
        {rooms.length === 0 && <p className="hint">Loading rooms…</p>}
        {rooms.map((r) => (
          <button key={r.slug} type="button" className="roomrow" onClick={() => onRoom(r.slug)}>
            <span className="dot" style={{ background: ROOM_COLORS[r.slug] ?? "#888" }} />
            {r.name}
            <span className="cnt num">{r.openTaskCount}</span>
          </button>
        ))}
      </div>

      <div className="side-foot">
        <button type="button" className="newtaskbtn" onClick={onNewTask}>
          <svg className="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
          New task
        </button>
      </div>
    </aside>
  );
}
