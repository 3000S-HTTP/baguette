import { clip } from '../core/text.js';
import { listSkills, findSkillBySlugOrName, rowTools, describeSkillSource, rowTriggers } from '../skills/manager.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolDef } from './types.js';

export const skillsTools: ToolDef[] = [
  {
    name: 'skill_list',
    group: 'Skills',
    description: 'List installed skills with their status: enabled/disabled, auto-activation triggers, whether they are active in this session/run (active skills restrict the available tools to their declared tool list), and source.',
    parameters: objectSchema({}),
    async execute(_args, ctx) {
      const rows = await listSkills(ctx.db, ctx.ownerId);
      if (!rows.length) return { ok: true, content: 'No skills are installed.' };
      const activeSet = new Set(ctx.skillState.active);
      const autoSet = new Set(ctx.skillState.autoMatched);
      const lines = rows.map((r) => {
        const flags = [
          r.enabled ? 'enabled' : 'DISABLED',
          activeSet.has(r.id) ? (ctx.skillState.sessionActive.includes(r.id) ? 'ACTIVE (manual)' : 'ACTIVE (loaded)') : '',
          autoSet.has(r.id) && !activeSet.has(r.id) ? 'auto-matched (guidance only)' : '',
        ].filter(Boolean);
        const tools = rowTools(r);
        const triggers = rowTriggers(r);
        return `- ${r.id}${r.version ? ` v${r.version}` : ''} [${flags.join(', ')}] — ${clip(r.description, 180)}\n  source: ${describeSkillSource(r)} · tools: ${tools === null ? 'no restriction' : tools.join(', ') || '(none)'}${triggers.length ? ` · triggers: ${triggers.join(', ')}` : ''}`;
      });
      const footer = ctx.skillState.restricting.length
        ? `\nTool restriction in effect from active skill(s): ${ctx.skillState.restricting.map((s) => s.id).join(', ')}. Effective tools: ${ctx.skillState.effectiveTools.join(', ') || '(none)'}.`
        : '\nNo active skill is restricting tools right now (auto-matched skills only inject guidance). Use skill_load to activate a skill and load its instructions.';
      return { ok: true, content: `Skills (${rows.length}):\n${lines.join('\n')}${footer}` };
    },
  },
  {
    name: 'skill_load',
    group: 'Skills',
    description: 'Activate an installed skill and load its full instructions for this run. While one or more skills with declared tools are active, only tools allowed by the agent AND declared by the active skills stay available (skill_list/skill_load/skill_unload/update_plan remain if the agent allows them).',
    parameters: objectSchema({ name: S.str('Skill id/name as shown by skill_list.', { minLength: 1, maxLength: 60 }) }, ['name']),
    async execute(args, ctx) {
      const name = String(args.name ?? '').trim();
      const row = await findSkillBySlugOrName(ctx.db, ctx.ownerId, name);
      if (!row) throw new ToolError(`Skill "${name}" was not found. Use skill_list to see installed skills.`);
      if (!row.enabled) throw new ToolError(`Skill "${row.id}" is disabled. Ask the owner to enable it with /skill enable ${row.id}.`);
      const result = await ctx.applySkillToggle(row.id, true);
      const tools = rowTools(row);
      const effective = ctx.skillState.effectiveTools;
      const lines = [
        result.changed ? `Skill "${row.id}" is now ACTIVE for this run.` : `Skill "${row.id}" was already active.`,
        tools === null
          ? 'This skill does not restrict tools.'
          : `Active skills now restrict tools to: ${effective.join(', ') || '(none)'}${effective.length === 0 ? ' — WARNING: no tools remain; unload a skill with skill_unload.' : ''}`,
        '',
        `# Skill: ${row.name}`,
        row.instructions ? clip(row.instructions, 9000) : '(this skill has no instructions)',
      ];
      return { ok: true, content: lines.join('\n'), summary: `Loaded skill ${row.id}` };
    },
  },
  {
    name: 'skill_unload',
    group: 'Skills',
    description: 'Deactivate a loaded/manually activated skill for this run/session and restore the tools it restricted.',
    parameters: objectSchema({ name: S.str('Skill id/name to deactivate.', { minLength: 1, maxLength: 60 }) }, ['name']),
    async execute(args, ctx) {
      const name = String(args.name ?? '').trim();
      const row = await findSkillBySlugOrName(ctx.db, ctx.ownerId, name);
      if (!row) throw new ToolError(`Skill "${name}" was not found. Use skill_list to see installed skills.`);
      const wasActive = ctx.skillState.active.includes(row.id);
      const result = await ctx.applySkillToggle(row.id, false);
      const unrestricted = ctx.skillState.restricting.length === 0;
      return {
        ok: true,
        content: wasActive || result.changed
          ? `Skill "${row.id}" is no longer active. ${unrestricted ? 'Tools are no longer restricted by skills.' : `Remaining tool restrictions from: ${ctx.skillState.restricting.map((s) => s.id).join(', ')}. Effective tools: ${ctx.skillState.effectiveTools.join(', ') || '(none)'}.`}`
          : `Skill "${row.id}" was not active.`,
        summary: `Unloaded skill ${row.id}`,
      };
    },
  },
];

export { listSkills };
