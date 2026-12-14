import { fileListTool, fileReadTool } from "./files";
import { taskNoteTool } from "./task-note";
import type { ToolDef } from "./types";
import { webFetchTool } from "./web";

export const M1_TOOLS: ToolDef[] = [fileListTool, fileReadTool, webFetchTool, taskNoteTool];

export function getTool(name: string): ToolDef | undefined {
  return M1_TOOLS.find((t) => t.name === name);
}
