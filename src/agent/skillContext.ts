import { parseJson } from '../core/db.js';
import type { AgentRow, SessionRow, SkillRow } from '../db/types.js';
import { isBuiltinAgentId } from './profiles.js';
import { SKILL_META_TOOLS } from '../tools/names.js';
import type { SkillState } from '../tools/types.js';

/** Helpers for resolving which skills apply to a run and which tools remain available. */

export { rowTools, rowTriggers } from '../skills/manager.js';

export function clipSkillInstructions(text: string, max: number): string {
  const clean = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}\n… [skill instructions truncated]`;
}

export function parseSessionActiveSkills(session: Pick<SessionRow, 'active_skills'>): string[] {
  const parsed = parseJson<unknown>(session.active_skills, []);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

/** Skills permitted for this agent: '*' allows all, otherwise only the listed skill ids. */
export function agentSkillFilter(agent: AgentRow): Set<string> | null {
  const parsed = parseJson<unknown>(agent.skills, []);
  if (parsed === '*') return null;
  if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  return new Set();
}

export function skillAllowedForAgent(agent: AgentRow, skillId: string): boolean {
  const filter = agentSkillFilter(agent);
  return filter === null || filter.has(skillId);
}

/**
 * Computes the effective SkillState.
 * - `active` = enabled & agent-allowed skills in (session active ∪ run loaded).
 * - If any active skill declares a tool list (`row.tools` non-null), tools are restricted to
 *   agentTools ∩ (union of declared tools) ∪ SKILL_META_TOOLS (only those the agent allows).
 * - If no active skill declares tools, the agent's tools are unrestricted.
 */
export function computeSkillState(args: {
  agent: AgentRow;
  agentToolNames: string[];
  sessionActiveSkills: string[];
  runLoadedSkills: string[];
  skills: SkillRow[];
  autoMatched: string[];
}): SkillState {
  const { agent, agentToolNames, sessionActiveSkills, runLoadedSkills, skills, autoMatched } = args;
  const allowedIds = new Set(skills.filter((s) => skillAllowedForAgent(agent, s.id)).map((s) => s.id));
  const sessionActive = sessionActiveSkills.filter((id) => allowedIds.has(id));
  const runLoaded = runLoadedSkills.filter((id) => allowedIds.has(id));
  const rowById = new Map(skills.map((s) => [s.id, s]));
  const activeSet: string[] = [];
  for (const id of [...sessionActive, ...runLoaded]) {
    if (activeSet.includes(id)) continue;
    const row = rowById.get(id);
    if (row && row.enabled === 1) activeSet.push(id);
  }
  const restricting: Array<{ id: string; tools: string[] }> = [];
  for (const id of activeSet) {
    const row = rowById.get(id)!;
    if (row.tools === null || row.tools === 'null') continue;
    const parsed = parseJson<unknown>(row.tools, null);
    if (Array.isArray(parsed)) {
      restricting.push({ id, tools: parsed.filter((v): v is string => typeof v === 'string') });
    }
  }
  let effectiveTools: string[];
  if (restricting.length === 0) {
    effectiveTools = [...agentToolNames];
  } else {
    const union = new Set<string>();
    for (const r of restricting) for (const t of r.tools) union.add(t);
    effectiveTools = agentToolNames.filter((t) => union.has(t) || SKILL_META_TOOLS.has(t));
  }
  return {
    sessionActive,
    runLoaded,
    autoMatched: autoMatched.filter((id) => allowedIds.has(id)),
    active: activeSet,
    restricting,
    unrestricted: restricting.length === 0,
    effectiveTools,
  };
}

/** Picks enabled, agent-allowed skills whose triggers appear in the user's message. */
export function matchAutoSkills(skills: SkillRow[], agent: AgentRow, userText: string): string[] {
  const text = userText.toLowerCase();
  if (!text.trim()) return [];
  const matched: string[] = [];
  for (const row of skills) {
    if (row.enabled !== 1 || row.auto_activate !== 1) continue;
    if (!skillAllowedForAgent(agent, row.id)) continue;
    const triggers = parseJson<unknown>(row.triggers, []);
    if (!Array.isArray(triggers) || !triggers.length) continue;
    const hit = triggers.some((tr) => typeof tr === 'string' && tr.trim().length >= 2 && text.includes(tr.trim().toLowerCase()));
    if (hit) matched.push(row.id);
  }
  return matched;
}

export { isBuiltinAgentId };
