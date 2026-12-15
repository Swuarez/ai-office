export type NoteType = "fact" | "correction" | "procedure" | "preference" | "map";
export type NoteScope = "global" | "room" | "agent";
export type RegionKey = "frontal" | "parietal" | "temporal" | "occipital" | "cerebellum";

export type BrainNode = {
  path: string;
  title: string;
  type: string;
  scope: string;
  room: string | null;
  agent: string | null;
  confidence: number;
  status: string;
  tags: string[];
  created: string;
  updatedAt: string;
  degree: number;
  sourceTask?: string | null;
  excerpt?: string;
};

export type BrainSummary = BrainNode & {
  excerpt: string;
  sourceTask: string | null;
};

export type BrainEdge = { source: string; target: string };

export type BrainGraphData = {
  vaultPath: string;
  nodes: BrainNode[];
  edges: BrainEdge[];
  counts: Record<RegionKey, number>;
  totals: { notes: number; links: number };
};

export type BrainNote = {
  path: string;
  title: string;
  type: string;
  scope: string;
  room: string | null;
  agent: string | null;
  confidence: number;
  sourceTask: string | null;
  status: string;
  created: string;
  updatedAt: string;
  hash: string;
  tags: string[];
  body: string;
};

export type BrainDetail = {
  note: BrainNote;
  outgoing: { title: string; path: string | null }[];
  backlinks: { path: string; title: string }[];
};

export type RegionMeta = {
  key: RegionKey;
  label: string;
  type: NoteType;
  color: string;
};

export const REGIONS: RegionMeta[] = [
  { key: "frontal", label: "Frontal · facts", type: "fact", color: "#7cc4f5" },
  { key: "parietal", label: "Parietal · procedures", type: "procedure", color: "#ffb84d" },
  { key: "temporal", label: "Temporal · preferences", type: "preference", color: "#8ce0bd" },
  { key: "occipital", label: "Occipital · corrections", type: "correction", color: "#b18cff" },
  { key: "cerebellum", label: "Cerebellum · Maps", type: "map", color: "#f7b894" },
];

export const REGION_COLORS: Record<RegionKey, string> = {
  frontal: "#7cc4f5",
  parietal: "#ffb84d",
  temporal: "#8ce0bd",
  occipital: "#b18cff",
  cerebellum: "#f7b894",
};

export const REGION_TYPES: Record<RegionKey, NoteType> = {
  frontal: "fact",
  parietal: "procedure",
  temporal: "preference",
  occipital: "correction",
  cerebellum: "map",
};

export const REGION_BY_TYPE: Record<string, RegionKey> = {
  fact: "frontal",
  procedure: "parietal",
  preference: "temporal",
  correction: "occipital",
  map: "cerebellum",
};

export function regionOfType(type: string): RegionKey {
  return REGION_BY_TYPE[typeof type === "string" ? type.toLowerCase() : ""] ?? "frontal";
}

export function regionColor(type: string): string {
  return REGION_COLORS[regionOfType(type)];
}

export function regionLabel(type: string): string {
  return REGIONS.find((r) => r.key === regionOfType(type))?.label ?? "Frontal · facts";
}

export const TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "All types" },
  { value: "fact", label: "Fact" },
  { value: "correction", label: "Correction" },
  { value: "procedure", label: "Procedure" },
  { value: "preference", label: "Preference" },
  { value: "map", label: "Map" },
];

export function formatConfidence(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  const clamped = Math.min(1, Math.max(0, n));
  return clamped.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function roomDisplay(room: string | null | undefined, rooms?: { slug: string; name: string }[]): string {
  if (!room) return "Global";
  const found = rooms?.find((r) => r.slug === room);
  return found?.name ?? titleCaseSlug(room);
}

export function scopeDisplay(
  scope: string,
  room: string | null | undefined,
  agent: string | null | undefined,
  rooms?: { slug: string; name: string }[],
): string {
  if (scope === "room") return roomDisplay(room, rooms);
  if (scope === "agent") return agent ? `${agent} · agent` : "Agent";
  return "Global";
}

export function relativeTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diff = Math.max(0, Date.now() - t);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

/** Generated Related-link tails are navigation, not preview prose. */
export function stripRelatedTail(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && /^Related:\s/.test(lines[lines.length - 1].trim())) lines.pop();
  return lines.join("\n").trim();
}

export function plainExcerpt(body: string, maxLen = 200): string {
  const clean = stripRelatedTail(body).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(0, maxLen - 1)).trimEnd() + "…";
}

/** Deterministic FNV-1a hash used to seed node positions (stable across reloads). */
export function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
