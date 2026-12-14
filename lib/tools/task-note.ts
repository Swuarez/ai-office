import { appendEvent } from "../tasks/store";
import { strArg, toolError, type ToolContext, type ToolDef, type ToolResult } from "./types";

async function executeTaskNote(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const text = strArg(args, "text")?.trim();
  if (!text) return toolError("text is required");
  appendEvent(ctx.db, ctx.taskId, "note", { text });
  return { content: "note recorded" };
}

export const taskNoteTool: ToolDef = {
  name: "task_note",
  description: "Post a progress note on your current task (visible to the user in the task transcript).",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "Note text" },
    },
    required: ["text"],
  },
  execute: executeTaskNote,
};
