import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import type { MemoryKind, MemoryRow } from '../src/db/types.js';
import {
  buildSearchText,
  clearMemories,
  countMemories,
  deleteMemory,
  getMemory,
  listMemories,
  MemoryError,
  rankMemories,
  retrieveMemoriesForContext,
  saveMemory,
  searchMemories,
} from '../src/memory/service.js';

describe('memory service', () => {
  it('saves memories, dedupes identical content per scope and validates input', async () => {
    const h = await createHarness();
    const first = await saveMemory(h.db, h.ownerId, { content: 'The user prefers concise answers in Persian.', kind: 'preference' });
    expect(first.deduped).toBe(false);
    const again = await saveMemory(h.db, h.ownerId, { content: 'The user prefers concise answers in Persian.', kind: 'preference' });
    expect(again).toEqual({ id: first.id, deduped: true });
    // Same text in a different scope is a distinct memory.
    const scoped = await saveMemory(h.db, h.ownerId, { content: 'The user prefers concise answers in Persian.', scope: 'session', sessionId: 's_1' });
    expect(scoped.deduped).toBe(false);
    expect(scoped.id).not.toBe(first.id);

    const pref = await getMemory(h.db, h.ownerId, first.id);
    expect(pref?.kind).toBe('preference');
    expect(pref?.importance).toBe(5);
    expect(pref?.scope).toBe('global');

    await expect(saveMemory(h.db, h.ownerId, { content: '   ' })).rejects.toThrow(MemoryError);
    await expect(saveMemory(h.db, h.ownerId, { content: 'x'.repeat(2001) })).rejects.toThrow(/too long/);
    await expect(saveMemory(h.db, h.ownerId, { content: 'bad\u0001char' })).rejects.toThrow(/control/);
    await expect(saveMemory(h.db, h.ownerId, { content: 'x', scope: 'project' })).rejects.toThrow(/active project/);
    await expect(saveMemory(h.db, h.ownerId, { content: 'x', scope: 'session' })).rejects.toThrow(/active session/);
  });

  it('scopes memories by project and session and keeps them isolated', async () => {
    const h = await createHarness();
    const g = await saveMemory(h.db, h.ownerId, { content: 'Global fact about deploy pipeline' });
    const p1 = await saveMemory(h.db, h.ownerId, { content: 'Project one uses the deploy pipeline v1', scope: 'project', projectId: 'prj_1' });
    const p2 = await saveMemory(h.db, h.ownerId, { content: 'Project two uses the deploy pipeline v2', scope: 'project', projectId: 'prj_2' });
    const s1 = await saveMemory(h.db, h.ownerId, { content: 'Session note on deploy pipeline', scope: 'session', projectId: 'prj_1', sessionId: 's_1' });
    await saveMemory(h.db, h.ownerId, { content: 'Session two note on deploy pipeline', scope: 'session', sessionId: 's_2' });

    const hits = await searchMemories(h.db, h.ownerId, 'deploy pipeline', { projectId: 'prj_1', sessionId: 's_1' });
    const ids = hits.map((x) => x.id).sort();
    expect(ids).toEqual([g.id, p1.id, s1.id].sort());
    expect(ids).not.toContain(p2.id);

    // Another owner never sees these memories.
    const otherOwner = await searchMemories(h.db, 'other-owner', 'deploy pipeline', { projectId: 'prj_1', sessionId: 's_1' });
    expect(otherOwner).toEqual([]);
  });

  it('retrieves context in one batch, includes preferences and ranks by relevance', async () => {
    const h = await createHarness();
    const pref = await saveMemory(h.db, h.ownerId, { content: 'Always answer with bullet points', kind: 'preference' });
    const relevant = await saveMemory(h.db, h.ownerId, { content: 'Cloudflare Workers Free has a 10 ms CPU limit per invocation' });
    const irrelevant = await saveMemory(h.db, h.ownerId, { content: 'The best tea is cardamom chai' });
    const queriesBefore = h.db.queries;
    const retrieved = await retrieveMemoriesForContext(h.db, h.ownerId, { query: 'How many CPU milliseconds do Cloudflare Workers allow?', limit: 5 });
    expect(h.db.queries - queriesBefore).toBe(1); // single D1 batch
    const ids = retrieved.map((m) => m.id);
    expect(ids).toContain(pref.id);
    expect(ids).toContain(relevant.id);
    expect(ids).not.toContain(irrelevant.id);
    expect(retrieved[0]!.score).toBeGreaterThan(0);
  });

  it('rankMemories always surfaces preferences but filters unrelated facts', () => {
    const now = Date.now();
    const row = (id: string, content: string, kind: MemoryKind): MemoryRow => ({
      id,
      owner_id: 'o',
      scope: 'global',
      project_id: null,
      session_id: null,
      kind,
      content,
      tags: '',
      search_text: buildSearchText(content),
      importance: 3,
      source: 'agent',
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
      last_used_at: null,
    });
    const ranked = rankMemories(
      [row('a', 'Deploy the worker with wrangler', 'fact'), row('b', 'Unrelated banana fact', 'fact'), row('c', 'Prefer metric units', 'preference')],
      'how do I deploy wrangler',
      5,
      now,
    );
    expect(ranked.map((r) => r.id)).toContain('a');
    expect(ranked.map((r) => r.id)).toContain('c');
    expect(ranked.map((r) => r.id)).not.toContain('b');
  });

  it('lists, deletes and clears memories per owner', async () => {
    const h = await createHarness();
    const a = await saveMemory(h.db, h.ownerId, { content: 'Fact alpha one' });
    const b = await saveMemory(h.db, h.ownerId, { content: 'Fact beta two' });
    const other = await saveMemory(h.db, 'other-owner', { content: 'Other owner fact' });
    expect((await listMemories(h.db, h.ownerId)).map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
    expect(await countMemories(h.db, h.ownerId)).toBe(2);
    expect(await deleteMemory(h.db, h.ownerId, a.id)).toBe(true);
    expect(await deleteMemory(h.db, h.ownerId, a.id)).toBe(false);
    expect(await deleteMemory(h.db, h.ownerId, other.id)).toBe(false);
    expect(await countMemories(h.db, h.ownerId)).toBe(1);
    expect(await clearMemories(h.db, h.ownerId)).toBe(1);
    expect(await countMemories(h.db, h.ownerId)).toBe(0);
    expect(await countMemories(h.db, 'other-owner')).toBe(1);
  });
});
