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
  title: string;
  description: string | null;
  status: string;
  assignedAgentId: string | null;
  result: string | null;
  error: string | null;
  stepsUsed: number;
  createdAt: string;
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
