"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { ROOM_COLORS, openSearchPalette, type RoomInfo } from "../shell/types";
import SceneBoundary from "./SceneBoundary";

const OfficeScene = dynamic(() => import("./OfficeScene"), {
  ssr: false,
  loading: () => (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <p style={{ color: "var(--muted)", fontSize: 13 }}>Loading office…</p>
    </div>
  ),
});

const CHIP_POS: Record<string, { x: string; y: string }> = {
  coding: { x: "26%", y: "28%" },
  content: { x: "70%", y: "26%" },
  research: { x: "47%", y: "74%" },
};

export default function OfficeView({ onOpenRoom }: { onOpenRoom: (slug: string) => void }) {
  const [rooms, setRooms] = useState<RoomInfo[]>([]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const res = await fetch("/api/rooms");
      if (res.ok && alive) setRooms((await res.json()).rooms);
    })();
    return () => { alive = false; };
  }, []);

  const openCount = rooms.reduce((n, r) => n + r.openTaskCount, 0);
  const agentCount = rooms.reduce((n, r) => n + r.agents.length, 0);

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div className="officecanvas">
        <SceneBoundary label="office">
          <OfficeScene />
        </SceneBoundary>
      </div>
      <div className="topbar">
        <div className="seg">
          <button className="on">Overview</button>
          <button disabled title="Coming with the pod focus mode">Pods</button>
          <button disabled title="Live activity overlay coming soon">Live</button>
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">⌘K</span>
      </div>
      {rooms.map((room) => {
        const pos = CHIP_POS[room.slug] ?? { x: "50%", y: "50%" };
        const workingAgent = room.agents.find((a) => a.status === "working");
        return (
          <button
            key={room.slug}
            className="podchip"
            style={{ ["--x" as string]: pos.x, ["--y" as string]: pos.y, ["--c" as string]: ROOM_COLORS[room.slug] ?? "#888" }}
            onClick={() => onOpenRoom(room.slug)}
          >
            <span className="dot" />
            {room.name} pod
            <span className="faint num">
              {room.openTaskCount} open{workingAgent ? ` · ${workingAgent.name} working` : " · idle"}
            </span>
          </button>
        );
      })}
      <div className="officestats num">
        3 pods · {agentCount} agents · {openCount} open tasks
        <br />
        <span className="faint">Brain hologram · live</span>
      </div>
    </div>
  );
}
