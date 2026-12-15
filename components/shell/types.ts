export type ViewName = "office" | "rooms" | "brain" | "agents" | "approvals" | "customize";

export type AgentInfo = {
  id: string;
  name: string;
  role: string | null;
  color: string | null;
  status: string;
};

export type RoomInfo = {
  id: string;
  slug: string;
  name: string;
  goal: string | null;
  agents: AgentInfo[];
  openTaskCount: number;
  activeTaskCount: number;
};

export type TaskInfo = {
  id: string;
  roomId?: string;
  title: string;
  description: string | null;
  status: string;
  assignedAgentId: string | null;
  result: string | null;
  error: string | null;
  stepsUsed: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  createdAt: string;
  updatedAt?: string;
};

export type ApprovalInfo = {
  id: string;
  taskId: string;
  roomId: string;
  agentId: string | null;
  toolCallId: string | null;
  toolName: string;
  arguments: unknown;
  risk: string;
  status: string;
  remember: boolean;
  createdAt: string;
  resolvedAt: string | null;
  taskTitle: string | null;
  roomName: string | null;
  roomSlug: string | null;
  agentName: string | null;
};

export type ApprovalRuleInfo = {
  roomId: string;
  roomName: string | null;
  roomSlug: string | null;
  toolName: string;
  createdAt: string;
};

export type UsageInfo = {
  inputTokens: number;
  outputTokens: number;
  tasksDone: number;
  tasksActive: number;
  tasksTotal: number;
  estimatedCost: number;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
};

export type CuratorChange = {
  action: string;
  path: string;
  to?: string;
  kind: string;
  note: string;
  before?: string | null;
  after?: string | null;
};

export type CuratorRun = {
  id: string;
  trigger: string;
  status: string;
  summary: string | null;
  providerId: string | null;
  model: string | null;
  changes: CuratorChange[];
  createdAt: string;
  finishedAt: string | null;
  undoneAt: string | null;
};

export type CuratorStatus = {
  enabled: boolean;
  threshold: number;
  providerId: string | null;
  model: string | null;
  running: boolean;
  pendingNotes: number;
  lastRun: CuratorRun | null;
  runs: CuratorRun[];
};

export const ROOM_COLORS: Record<string, string> = {
  coding: "var(--sky)",
  content: "var(--peach)",
  research: "var(--mint)",
};

export const OPEN_SEARCH_EVENT = "ai-office:open-search";

export function openSearchPalette() {
  window.dispatchEvent(new Event(OPEN_SEARCH_EVENT));
}

/** Platform-appropriate shortcut hint for the search palette. */
export function searchShortcutLabel(): string {
  if (typeof navigator === "undefined") return "Ctrl K";
  const platform = navigator.platform || navigator.userAgent || "";
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "⌘K" : "Ctrl K";
}
