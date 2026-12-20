import { BudgetExceededError } from '../core/budget.js';
import { logError, safeErrorText } from '../core/redact.js';
import { GitHubError } from '../services/github.js';
import { WorkspaceError } from '../workspace/service.js';
import { MemoryError } from '../memory/service.js';
import { SkillError } from '../skills/manager.js';
import { UrlError } from '../core/http.js';
import { ProviderError } from '../providers/types.js';
import { PatchError } from '../core/diff.js';
import type { ToolCallRecord } from '../db/types.js';
import { dataTools } from './data.tools.js';
import { githubTools } from './github.tools.js';
import { memoryTools } from './memory.tools.js';
import { mcpTools } from './mcp.tools.js';
import { McpError, McpServerError } from '../mcp/servers.js';
import { orchestrationTools, renderPlan } from './orchestration.tools.js';
import { skillsTools } from './skills.tools.js';
import { webTools } from './web.tools.js';
import { workspaceTools } from './workspace.tools.js';
import { validateAgainstSchema } from './schema.js';
import { ToolError, type ToolContext, type ToolDef, type ToolExecutionResult } from './types.js';
import type { ProviderToolSpec } from '../providers/types.js';

const ALL: ToolDef[] = [
  ...workspaceTools,
  ...webTools,
  ...githubTools,
  ...dataTools,
  ...memoryTools,
  ...skillsTools,
  ...mcpTools,
  ...orchestrationTools,
];

export const TOOL_MAP: ReadonlyMap<string, ToolDef> = new Map(ALL.map((t) => [t.name, t]));

export const ALL_TOOLS: readonly ToolDef[] = ALL;

export function getTool(name: string): ToolDef | null {
  return TOOL_MAP.get(name) ?? null;
}

/** Converts tool definitions to provider-neutral specs for the allowed tool names, preserving order. */
export function providerToolSpecs(allowedNames: string[]): ProviderToolSpec[] {
  const specs: ProviderToolSpec[] = [];
  for (const name of allowedNames) {
    const def = TOOL_MAP.get(name);
    if (!def) continue;
    specs.push({ name: def.name, description: def.description, parameters: def.parameters });
  }
  return specs;
}

export type ParsedToolCall = {
  call: ToolCallRecord;
  def: ToolDef | null;
  args: Record<string, unknown> | null;
  /** Error message when the call cannot be executed (unknown tool, bad JSON, schema mismatch). */
  error: string | null;
  /** Stable key for loop protection. */
  signature: string;
};

/** Validates a raw model tool call against the registry. Never throws. */
export function prepareToolCall(call: ToolCallRecord, allowedTools: string[]): ParsedToolCall {
  const def = getTool(call.name);
  const signature = `${call.name}:${(call.arguments || '').replace(/\s+/g, '').slice(0, 300)}`;
  if (!def) {
    return { call, def: null, args: null, error: `Unknown tool "${call.name}". Available tools: ${allowedTools.join(', ') || '(none)'}`, signature };
  }
  if (!allowedTools.includes(call.name)) {
    return {
      call,
      def,
      args: null,
      error: `Tool "${call.name}" is not available in this context. Allowed tools: ${allowedTools.join(', ') || '(none)'}.`,
      signature,
    };
  }
  const raw = (call.arguments ?? '').trim();
  let parsed: unknown = {};
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { call, def, args: null, error: `Invalid JSON in arguments for ${call.name}. Send a single JSON object matching the tool schema.`, signature };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { call, def, args: null, error: `Arguments for ${call.name} must be a JSON object.`, signature };
  }
  const errors = validateAgainstSchema(def.parameters, parsed);
  if (errors.length) {
    return { call, def, args: null, error: `Invalid arguments for ${call.name}: ${errors.slice(0, 6).join(' ')}`, signature };
  }
  return { call, def, args: parsed as Record<string, unknown>, error: null, signature };
}

function isExpectedUserError(error: unknown): error is Error {
  return (
    error instanceof ToolError ||
    error instanceof WorkspaceError ||
    error instanceof SkillError ||
    error instanceof MemoryError ||
    error instanceof GitHubError ||
    error instanceof UrlError ||
    error instanceof PatchError ||
    error instanceof ProviderError ||
    error instanceof McpError ||
    error instanceof McpServerError
  );
}

/** Executes a tool, converting expected failures into error results. BudgetExceededError always propagates. */
export async function runToolSafely(def: ToolDef, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolExecutionResult> {
  try {
    const result = await def.execute(args, ctx);
    return result;
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    if (isExpectedUserError(error)) {
      return { ok: false, content: `Error: ${safeErrorText(error, [ctx.githubToken], 700)}` };
    }
    logError('tool.unexpected_error', error, { tool: def.name, run_id: ctx.run.id });
    return {
      ok: false,
      content: `Error: ${def.name} failed unexpectedly: ${safeErrorText(error, [ctx.githubToken], 300)}`,
    };
  }
}

export { renderPlan };
