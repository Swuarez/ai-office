"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { openSearchPalette } from "../shell/types";
import SceneBoundary from "./SceneBoundary";

const BrainScene = dynamic(() => import("./BrainScene"), {
  ssr: false,
  loading: () => (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <p style={{ color: "var(--muted)", fontSize: 13 }}>Loading brain…</p>
    </div>
  ),
});

// Brain Atlas region mapping (plan: note types → anatomical regions).
// Node projection from vault notes arrives with M3 data.
const REGIONS = [
  { key: "frontal", label: "Frontal · facts", color: "var(--sky)" },
  { key: "parietal", label: "Parietal · procedures", color: "#ffb84d" },
  { key: "temporal", label: "Temporal · preferences", color: "var(--mint)" },
  { key: "occipital", label: "Occipital · corrections", color: "var(--violet)" },
  { key: "cerebellum", label: "Cerebellum · Maps", color: "var(--peach)" },
];

export default function BrainView() {
  const [dimmed, setDimmed] = useState<Set<string>>(new Set());
  const toggle = (key: string) => {
    setDimmed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div className="brainwrap">
        <SceneBoundary label="brain">
          <BrainScene />
        </SceneBoundary>
      </div>
      <div className="topbar">
        <div className="seg crumb">
          <button>
            <svg className="ic" style={{ width: 12, height: 12 }} viewBox="0 0 24 24"><path d="m15 6-6 6 6 6" /></svg>
            Whole brain
          </button>
          <span className="sep" />
          <button className="on">
            <span className="dot" style={{ background: "var(--sky)", width: 7, height: 7, borderRadius: "50%" }} />
            Brain vault
          </button>
        </div>
      </div>
      <div className="topright">
        <button className="iconbtn" onClick={openSearchPalette} title="Search (Ctrl+K)" aria-label="Search">
          <svg className="ic" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        </button>
        <span className="kbd">⌘K</span>
      </div>

      <aside className="regionpanel card">
        <h5>Regions</h5>
        {REGIONS.map((r) => (
          <button
            key={r.key}
            className={`regionrow${dimmed.has(r.key) ? " dimmed" : ""}`}
            onClick={() => toggle(r.key)}
            title="Note nodes arrive with the vault in M3"
          >
            <span className="dot" style={{ background: r.color }} />
            {r.label}
          </button>
        ))}
        <p className="faint" style={{ fontSize: 11, lineHeight: 1.5, marginTop: 8 }}>
          Notes become nodes in their region once the vault fills (M3). Hub labels always show; others on hover.
        </p>
      </aside>

      <aside className="card" style={{ position: "absolute", left: 16, bottom: 110, width: 290, padding: 16, zIndex: 5 }}>
        <p className="faint" style={{ fontSize: 11 }}>BRAIN VAULT · EMPTY FOR NOW</p>
        <h3 style={{ fontSize: 15, margin: "6px 0" }}>No notes yet</h3>
        <p className="muted" style={{ fontSize: 12.5, lineHeight: 1.55 }}>
          Agents deposit learnings here from M3 — instant filing, then the Librarian organizes.
          The vault folder opens in Obsidian anytime (Brain Atlas plugin renders this same view there).
        </p>
      </aside>
    </div>
  );
}
