import { getAgent } from "../agents";
import { isSafeVaultPath, normalizeVaultPath, SCOPES, WRITABLE_TYPES, type NoteScope, type NoteType } from "../brain/format";
import { createBrainNote } from "../brain/notes";
import { getNote, searchNotes, syncVault, type SearchScope } from "../brain/store";
import { getRoom } from "../rooms";
import { getSettings } from "../settings";
import { getTask } from "../tasks/store";
import { intArg, strArg, toolError, type ToolContext, type ToolDef, type ToolResult } from "./types";

const READ_SCOPES: SearchScope[] = ["all", "global", "room", "agent"];

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function executeBrainWrite(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  try {
    const rawType = strArg(args, "type")?.trim().toLowerCase() ?? "";
    if (!(WRITABLE_TYPES as string[]).includes(rawType)) {
      return toolError(`type must be one of ${WRITABLE_TYPES.join(", ")}`);
    }
    const content = strArg(args, "content");
    if (!content || !content.trim()) return toolError("content is required");

    let confidence: number | undefined;
    if (args.confidence !== undefined) {
      if (typeof args.confidence !== "number" || !Number.isFinite(args.confidence)) {
        return toolError("confidence must be a number between 0 and 1");
      }
      confidence = args.confidence;
    }

    let scope: string | undefined;
    if (args.scope !== undefined) {
      if (typeof args.scope !== "string" || !(SCOPES as string[]).includes(args.scope.trim().toLowerCase())) {
        return toolError(`scope must be one of ${SCOPES.join(", ")}`);
      }
      scope = args.scope.trim().toLowerCase();
    }

    let title: string | undefined;
    if (args.title !== undefined) {
      if (typeof args.title !== "string") return toolError("title must be a string");
      title = args.title;
    }

    let links: string[] | undefined;
    if (args.links !== undefined) {
      if (!Array.isArray(args.links) || !args.links.every((l) => typeof l === "string")) {
        return toolError("links must be an array of note titles");
      }
      links = args.links as string[];
    }

    const task = getTask(ctx.db, ctx.taskId);
    if (!task) return toolError(`task not found: ${ctx.taskId}`);
    const room = getRoom(ctx.db, task.roomId);
    const agent = task.assignedAgentId ? getAgent(ctx.db, task.assignedAgentId) : undefined;
    const vaultPath = getSettings(ctx.db).vaultPath;

    const res = createBrainNote(
      ctx.db,
      vaultPath,
      {
        type: rawType,
        content,
        confidence,
        scope: scope as NoteScope | undefined,
        title,
        links,
      },
      {
        room: room?.slug ?? null,
        agent: agent?.name ?? null,
        taskId: ctx.taskId,
        roomId: task.roomId,
      },
    );
    const related = res.related.length ? ` Related: ${res.related.map((t) => `[[${t}]]`).join(", ")}` : "";
    return { content: `Filed "${res.title}" at ${res.path}.${related}` };
  } catch (err) {
    return toolError(errText(err));
  }
}

async function executeBrainRead(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  try {
    const idArg = args.id;
    if (idArg !== undefined) {
      if (typeof idArg !== "string" || !isSafeVaultPath(idArg)) {
        return toolError(`invalid note id: ${String(idArg)}`);
      }
      const vaultPath = getSettings(ctx.db).vaultPath;
      syncVault(ctx.db, vaultPath);
      const path = normalizeVaultPath(idArg);
      const detail = getNote(ctx.db, path);
      if (!detail) return toolError(`note not found: ${path}`);
      const n = detail.note;
      const out = [
        `# ${n.title}`,
        `Path: ${n.path}`,
        `Type: ${n.type} | Scope: ${n.scope} | Confidence: ${n.confidence}`,
        n.tags.length ? `Tags: ${n.tags.map((t) => `#${t}`).join(" ")}` : "",
        "",
        n.body,
      ].filter((line) => line !== "");
      return { content: out.join("\n") };
    }

    const query = strArg(args, "query");
    if (!query || !query.trim()) return toolError("query or id is required");

    let scope: SearchScope = "all";
    if (args.scope !== undefined) {
      if (typeof args.scope !== "string" || !(READ_SCOPES as string[]).includes(args.scope.trim().toLowerCase())) {
        return toolError(`scope must be one of ${READ_SCOPES.join(", ")}`);
      }
      scope = args.scope.trim().toLowerCase() as SearchScope;
    }
    const rawLimit = intArg(args, "limit");
    const limit = Math.min(50, Math.max(1, rawLimit ?? 5));

    const vaultPath = getSettings(ctx.db).vaultPath;
    syncVault(ctx.db, vaultPath);

    const task = getTask(ctx.db, ctx.taskId);
    const room = task ? getRoom(ctx.db, task.roomId) : undefined;
    const agent = task?.assignedAgentId ? getAgent(ctx.db, task.assignedAgentId) : undefined;
    const notes = searchNotes(ctx.db, query, {
      scope,
      room: room?.slug ?? null,
      agent: agent?.name ?? null,
      limit,
    });
    if (!notes.length) return { content: "No matching notes found." };
    return {
      content: notes
        .map(
          (n) =>
            `## ${n.title}\nPath: ${n.path} | type: ${n.type} | scope: ${n.scope} | confidence: ${n.confidence}\n${n.excerpt}`,
        )
        .join("\n\n"),
    };
  } catch (err) {
    return toolError(errText(err));
  }
}

export const brainWriteTool: ToolDef = {
  name: "brain_write",
  description:
    "File a durable note in the shared Brain vault immediately (Obsidian-compatible Markdown, indexed for search). Use for reusable facts, corrections, procedures, and preferences worth remembering across tasks.",
  parameters: {
    type: "object",
    properties: {
      type: {
        type: "string",
        enum: WRITABLE_TYPES,
        description: "Note kind: fact (durable truth), correction (fixes a prior mistake), procedure (how-to/runbook), preference (user/agent style choice)",
      },
      content: { type: "string", description: "Markdown body of the note (inline #tags and [[wikilinks]] welcome)" },
      confidence: { type: "number", description: "Confidence from 0 to 1 (default 0.7)" },
      scope: {
        type: "string",
        enum: SCOPES,
        description: "global = every room; room = current room only; agent = this agent only (default room, or global if no room)",
      },
      title: { type: "string", description: "Short unique title (default derived from the first content line)" },
      links: {
        type: "array",
        items: { type: "string" },
        description: "Titles of existing notes to link explicitly",
      },
    },
    required: ["type", "content"],
  },
  execute: executeBrainWrite,
};

export const brainReadTool: ToolDef = {
  name: "brain_read",
  description:
    "Search the shared Brain vault (FTS5 ranked by relevance, confidence, recency) for relevant notes, or read one full note by its vault path id.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "Vault-relative path of a note to read in full (from a previous brain_read hit)" },
      query: { type: "string", description: "Keywords to search for when id is omitted" },
      scope: {
        type: "string",
        enum: READ_SCOPES,
        description: "all (default), global, room (current room), or agent (this agent's notes)",
      },
      limit: { type: "integer", description: "Max notes to return (default 5, max 50)" },
    },
  },
  execute: executeBrainRead,
};
