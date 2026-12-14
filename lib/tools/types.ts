import type { Db } from "../db";

export type ToolResult = { content: string; isError?: boolean };

export type ToolContext = {
  workspacePath: string;
  taskId: string;
  db: Db;
  urlCache: Map<string, string>;
  signal?: AbortSignal;
};

export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
};

export function toolError(message: string): ToolResult {
  return { content: message, isError: true };
}

export function strArg(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

export function intArg(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : undefined;
}
