import type { Budget } from '../core/budget.js';
import type { Db } from '../core/db.js';
import type { ResolvedConfig, Env } from '../env.js';
import type { SecretBox } from '../core/crypto.js';
import type { AgentRow, Language, PlanStep, ProjectRow, RunRow, RunState, SessionRow } from '../db/types.js';
import type { ToolName } from './names.js';

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export type OutgoingFile = { path: string; content: string };

export type SkillState = {
  /** Manually activated skills (sessions.active_skills). */
  sessionActive: string[];
  /** Skills loaded by skill_load during this run (state.loadedSkills). */
  runLoaded: string[];
  /** Auto-matched skills: guidance only, never restrict tools. */
  autoMatched: string[];
  /** Existing, enabled skills that are active (sessionActive ∪ runLoaded). */
  active: string[];
  /** Active skills that declare a tool list. */
  restricting: Array<{ id: string; tools: string[] }>;
  /** True when no active skill declares a tool list. */
  unrestricted: boolean;
  /** Effective allowed tool names after agent allowlist ∩ active-skill tool lists. */
  effectiveTools: string[];
};

export type ToolContext = {
  env: Env;
  cfg: ResolvedConfig;
  db: Db;
  budget: Budget;
  box: SecretBox;
  ownerId: string;
  run: RunRow;
  session: SessionRow;
  agent: AgentRow;
  project: ProjectRow | null;
  language: Language;
  state: RunState;
  plan: PlanStep[];
  githubToken: string | null;
  skillState: SkillState;
  outgoing: OutgoingFile[];
  /** Recomputes ctx.skillState from session.active_skills, state.loadedSkills, enabled skills and the agent allowlist. */
  refreshSkills: () => Promise<void>;
  /** Applies a loaded/unloaded skill to run state and session, then refreshes skillState. */
  applySkillToggle: (name: string, active: boolean) => Promise<{ changed: boolean; note: string }>;
  /** Re-reads installed skills from D1 and refreshes skillState (used after skill_create / skill_install_url). */
  reloadSkills?: () => Promise<void>;
};

export type ToolExecutionResult = {
  ok: boolean;
  content: string;
  /** Short human-readable summary shown in progress updates. */
  summary?: string;
};

export type ToolDef = {
  name: ToolName;
  group: 'Workspace' | 'Web' | 'GitHub' | 'Data' | 'Memory' | 'Skills' | 'MCP' | 'Orchestration';
  description: string;
  parameters: Record<string, unknown>;
  needsApproval?: boolean;
  /** Short summary for the approval prompt. */
  approvalSummary?: (args: Record<string, unknown>) => string;
  /** Optional preview text for the approval prompt (may read DB; keep it to 1 query). */
  approvalPreview?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string | null>;
  /** Returns an error message string when the tool cannot possibly run (checked before asking for approval). */
  precheck?: (args: Record<string, unknown>, ctx: ToolContext) => string | null;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolExecutionResult>;
};
