import { clip } from '../core/text.js';
import { saveMemory, searchMemories, MemoryError } from '../memory/service.js';
import type { MemoryKind, MemoryScope } from '../db/types.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolDef } from './types.js';

const KINDS = ['fact', 'preference', 'decision', 'note', 'summary'];
const SCOPES = ['global', 'project', 'session'];

export const memoryTools: ToolDef[] = [
  {
    name: 'memory_save',
    group: 'Memory',
    description: 'Save a durable long-term memory for future sessions: facts about the owner, preferences, decisions, notes. Do not save transient chatter. Identical content in the same scope is de-duplicated.',
    parameters: objectSchema(
      {
        content: S.str('The memory to remember, self-contained (max 2000 chars).', { minLength: 3, maxLength: 2000 }),
        kind: S.str('Memory kind: fact, preference, decision, note or summary (default fact).', { enum: KINDS }),
        scope: S.str('global (default), project (active project only) or session (this session only).', { enum: SCOPES }),
        tags: S.str('Optional comma-separated tags for retrieval.', { maxLength: 200 }),
        importance: S.int('Importance 1-5 (default 3; preferences default 5).', { minimum: 1, maximum: 5 }),
      },
      ['content'],
    ),
    async execute(args, ctx) {
      const scope = (typeof args.scope === 'string' ? args.scope : 'global') as MemoryScope;
      if (scope === 'project' && !ctx.project) {
        throw new ToolError('Project-scoped memory needs an active project. Open/create a project first or use scope "global".');
      }
      try {
        const result = await saveMemory(ctx.db, ctx.ownerId, {
          content: String(args.content ?? ''),
          kind: (typeof args.kind === 'string' ? args.kind : 'fact') as MemoryKind,
          scope,
          projectId: scope === 'project' ? ctx.project!.id : null,
          sessionId: ctx.session.id,
          tags: typeof args.tags === 'string' ? args.tags : '',
          importance: typeof args.importance === 'number' ? args.importance : undefined,
          source: 'agent',
        });
        return {
          ok: true,
          content: result.deduped ? `Already remembered (id: ${result.id}).` : `Saved to long-term memory (id: ${result.id}, scope: ${scope}).`,
          summary: 'Saved memory',
        };
      } catch (error) {
        if (error instanceof MemoryError) throw new ToolError(error.message);
        throw error;
      }
    },
  },
  {
    name: 'memory_search',
    group: 'Memory',
    description: 'Search long-term memories (facts, preferences, decisions, notes) by keywords. Global memories plus memories scoped to the active project/session are searched.',
    parameters: objectSchema(
      {
        query: S.str('What to look for (keywords).', { minLength: 2, maxLength: 300 }),
        limit: S.int('Maximum results (1-12, default 5).', { minimum: 1, maximum: 12 }),
      },
      ['query'],
    ),
    async execute(args, ctx) {
      const limit = typeof args.limit === 'number' ? Math.min(12, Math.max(1, args.limit)) : 5;
      const results = await searchMemories(ctx.db, ctx.ownerId, String(args.query ?? ''), {
        projectId: ctx.project?.id ?? null,
        sessionId: ctx.session.id,
        limit,
        includePreferences: true,
      });
      if (!results.length) return { ok: true, content: `No memories found for "${String(args.query ?? '')}".` };
      const lines = results.map((m, i) => `${i + 1}. [${m.kind}/${m.scope} · id ${m.id} · importance ${m.importance} · score ${m.score.toFixed(1)}] ${clip(m.content, 400)}${m.tags ? ` (tags: ${m.tags})` : ''}`);
      return { ok: true, content: `Memories matching "${String(args.query ?? '')}" (${results.length}):\n${lines.join('\n')}` };
    },
  },
];
