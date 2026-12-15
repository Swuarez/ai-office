"use client";

import { useMemo } from "react";
import {
  formatConfidence,
  mulberry32,
  regionColor,
  regionOfType,
  stableHash,
  type BrainEdge,
  type BrainNode,
  type RegionKey,
} from "./brain-ui";

const W = 1200;
const H = 720;

const REGION_ANCHORS: Record<RegionKey, [number, number]> = {
  frontal: [620, 250],
  parietal: [420, 320],
  temporal: [790, 460],
  occipital: [820, 230],
  cerebellum: [400, 525],
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

type Pos = { x: number; y: number };

/** Deterministic force-directed layout: seeded start + repulsion/springs/anchors, ~120 iterations. */
function computeLayout(nodes: BrainNode[], edges: BrainEdge[]): Map<string, Pos> {
  const out = new Map<string, Pos>();
  if (!nodes.length) return out;
  const index = new Map<string, number>();
  nodes.forEach((n, i) => index.set(n.path, i));

  const pos = nodes.map((n) => {
    const rnd = mulberry32(stableHash(n.path));
    const [ax, ay] = REGION_ANCHORS[regionOfType(n.type)];
    const angle = rnd() * Math.PI * 2;
    const radius = 24 + rnd() * 140;
    return {
      x: clamp(ax + Math.cos(angle) * radius, 50, W - 50),
      y: clamp(ay + Math.sin(angle) * radius * 0.72, 50, H - 50),
    };
  });

  const links: [number, number][] = [];
  for (const e of edges) {
    const a = index.get(e.source);
    const b = index.get(e.target);
    if (a === undefined || b === undefined || a === b) continue;
    links.push([a, b]);
  }

  const n = nodes.length;
  const k = Math.sqrt((W * H) / Math.max(1, n)) * 0.75;
  const target = Math.max(62, Math.min(120, k * 0.62));
  const iterations = n > 1 ? 120 : 0;
  const tempStart = 14;
  const tempEnd = 0.3;

  for (let iter = 0; iter < iterations; iter++) {
    const fx = new Float64Array(n);
    const fy = new Float64Array(n);

    // Repulsion between every pair.
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[j].x - pos[i].x;
        let dy = pos[j].y - pos[i].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.5) {
          const a = ((i * 37 + j * 17) % 360) * (Math.PI / 180);
          dx = Math.cos(a) * 0.5;
          dy = Math.sin(a) * 0.5;
          dist = 0.5;
        }
        const rep = ((k * k) / dist) * 0.12;
        const ux = dx / dist;
        const uy = dy / dist;
        fx[i] -= ux * rep;
        fy[i] -= uy * rep;
        fx[j] += ux * rep;
        fy[j] += uy * rep;
      }
    }

    // Link springs.
    for (const [a, b] of links) {
      const dx = pos[b].x - pos[a].x;
      const dy = pos[b].y - pos[a].y;
      const dist = Math.max(0.5, Math.hypot(dx, dy));
      const f = (dist - target) * 0.08;
      const ux = dx / dist;
      const uy = dy / dist;
      fx[a] += ux * f;
      fy[a] += uy * f;
      fx[b] -= ux * f;
      fy[b] -= uy * f;
    }

    // Gentle region anchors + global centering keep disconnected notes legible.
    for (let i = 0; i < n; i++) {
      const [ax, ay] = REGION_ANCHORS[regionOfType(nodes[i].type)];
      fx[i] += (ax - pos[i].x) * 0.02 + (W / 2 - pos[i].x) * 0.004;
      fy[i] += (ay - pos[i].y) * 0.02 + (H / 2 - pos[i].y) * 0.004;
    }

    const t = tempStart + ((tempEnd - tempStart) * iter) / Math.max(1, iterations - 1);
    for (let i = 0; i < n; i++) {
      const dx = fx[i];
      const dy = fy[i];
      const len = Math.hypot(dx, dy);
      const scale = len > t ? t / len : 1;
      pos[i].x = clamp(pos[i].x + dx * scale, 50, W - 50);
      pos[i].y = clamp(pos[i].y + dy * scale, 50, H - 50);
    }
  }

  nodes.forEach((node, i) => {
    out.set(node.path, {
      x: Math.round(pos[i].x * 10) / 10,
      y: Math.round(pos[i].y * 10) / 10,
    });
  });
  return out;
}

export default function BrainGraph({
  nodes,
  edges,
  dimmed,
  selectedPath,
  onSelect,
  onOpenNote,
}: {
  nodes: BrainNode[];
  edges: BrainEdge[];
  dimmed: Set<RegionKey>;
  selectedPath: string | null;
  onSelect: (path: string) => void;
  onOpenNote: (path: string) => void;
}) {
  const positions = useMemo(() => computeLayout(nodes, edges), [nodes, edges]);
  const hubPaths = useMemo(() => {
    const ranked = [...nodes].sort(
      (a, b) => b.degree - a.degree || b.confidence - a.confidence || a.title.localeCompare(b.title),
    );
    return new Set(ranked.slice(0, 6).map((n) => n.path));
  }, [nodes]);
  const dimmedPaths = useMemo(() => {
    const s = new Set<string>();
    for (const n of nodes) if (dimmed.has(regionOfType(n.type))) s.add(n.path);
    return s;
  }, [nodes, dimmed]);
  const edgeList = useMemo(
    () =>
      edges
        .map((e) => ({ e, a: positions.get(e.source), b: positions.get(e.target) }))
        .filter((x): x is { e: BrainEdge; a: Pos; b: Pos } => Boolean(x.a && x.b)),
    [edges, positions],
  );

  return (
    <div className="braingraphwrap">
      <svg
        className="braingraph"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="xMidYMid meet"
        role="img"
        aria-label="Brain note graph"
      >
        {edgeList.map(({ e, a, b }) => {
          const isDim = dimmedPaths.has(e.source) || dimmedPaths.has(e.target);
          const lit =
            !isDim &&
            Boolean(selectedPath) &&
            (e.source === selectedPath || e.target === selectedPath);
          return (
            <line
              key={`${e.source}\u0000${e.target}`}
              className={`bedge${lit ? " lit" : ""}`}
              x1={a.x}
              y1={a.y}
              x2={b.x}
              y2={b.y}
              opacity={isDim ? 0.15 : 1}
            />
          );
        })}
        {nodes.map((node) => {
          const p = positions.get(node.path);
          if (!p) return null;
          const color = regionColor(node.type);
          const hub = hubPaths.has(node.path);
          const dim = dimmedPaths.has(node.path);
          const selected = selectedPath === node.path;
          const r = hub ? 4.6 : 2.7 + Math.min(1.2, node.degree * 0.22);
          return (
            <g
              key={node.path}
              className={`bnode${hub ? " hub" : ""}${selected ? " sel" : ""}${dim ? " dim" : ""}`}
              transform={`translate(${p.x} ${p.y})`}
              tabIndex={0}
              role="button"
              aria-label={`${node.title} — ${node.type}, confidence ${formatConfidence(node.confidence)}`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(node.path);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onOpenNote(node.path);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  onSelect(node.path);
                }
              }}
            >
              {hub && <circle r={11} fill={color} className="glowpulse" />}
              {selected && <circle className="selring" r={r + 5} fill="none" stroke="#fff" strokeWidth={1.2} />}
              <circle r={r} fill={color} />
              <text className="nlbl" x={r + 7} y={4}>
                {node.title}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
