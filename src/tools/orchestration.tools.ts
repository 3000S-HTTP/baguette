import { capabilitiesReport } from '../execution/adapter.js';
import type { PlanStep } from '../db/types.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolDef } from './types.js';
import { TOOL_NAMES } from './names.js';

function renderPlan(steps: PlanStep[]): string {
  const mark = (s: PlanStep['status']) => (s === 'done' ? '[x]' : s === 'in_progress' ? '[~]' : '[ ]');
  return steps.map((s, i) => `${i + 1}. ${mark(s.status)} ${s.step}`).join('\n');
}

export const orchestrationTools: ToolDef[] = [
  {
    name: 'update_plan',
    group: 'Orchestration',
    description: 'Create or update the visible task plan for multi-step work. Always send the complete list of steps; statuses are pending, in_progress or done. Keep it short (max 12 steps) and update it as you progress.',
    parameters: objectSchema(
      {
        steps: S.arr(
          'Complete ordered list of plan steps.',
          S.obj(
            'One plan step.',
            {
              step: S.str('Short description of the step.', { minLength: 1, maxLength: 200 }),
              status: S.str('Step status.', { enum: ['pending', 'in_progress', 'done'] }),
            },
            ['step', 'status'],
          ),
          { minItems: 1, maxItems: 12 },
        ),
      },
      ['steps'],
    ),
    async execute(args, ctx) {
      const raw = Array.isArray(args.steps) ? args.steps : [];
      if (!raw.length) throw new ToolError('steps must contain at least one step.');
      const steps: PlanStep[] = [];
      for (const item of raw.slice(0, 12)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const step = String(rec.step ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!step) continue;
        const status: PlanStep['status'] = rec.status === 'done' ? 'done' : rec.status === 'in_progress' ? 'in_progress' : 'pending';
        steps.push({ step, status });
      }
      if (!steps.length) throw new ToolError('No valid steps were provided.');
      ctx.plan.splice(0, ctx.plan.length, ...steps);
      const done = steps.filter((s) => s.status === 'done').length;
      return { ok: true, content: `Plan updated (${done}/${steps.length} done):\n${renderPlan(steps)}`, summary: `Plan: ${done}/${steps.length} done` };
    },
  },
  {
    name: 'env_capabilities',
    group: 'Orchestration',
    description: 'Report what this runtime can and cannot do (Cloudflare Workers Free limits, available execution adapters, which language runtimes are unavailable) and which tools are currently enabled.',
    parameters: objectSchema({}),
    async execute(_args, ctx) {
      const tools = ctx.skillState.effectiveTools;
      const unavailable = TOOL_NAMES.filter((t) => !tools.includes(t));
      return {
        ok: true,
        content: capabilitiesReport({
          maxSteps: ctx.run.max_steps,
          sliceMs: ctx.cfg.sliceMs,
          subrequestBudget: ctx.cfg.subrequestBudget,
          tools,
          unavailableTools: unavailable as string[],
        }),
      };
    },
  },
];

export { renderPlan };
