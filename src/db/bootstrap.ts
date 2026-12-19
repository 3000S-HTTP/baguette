import { Db, nowIso } from '../core/db.js';
import { BUILTIN_AGENTS } from '../agent/profiles.js';
import { builtinSkillStatements } from '../skills/manager.js';
import { getMeta } from './repo.js';

const BOOTSTRAP_VERSION = 'bootstrap_v1';
const seededOwners = new Set<string>();

/** Test helper: forget which owners this isolate believes are seeded. */
export function resetBootstrapCache(): void {
  seededOwners.clear();
}

/**
 * Ensures the owner has settings, built-in agent profiles and built-in skills.
 * Runs at most one D1 batch per owner per isolate. Existing rows are never overwritten.
 */
export async function ensureBootstrap(db: Db, ownerId: string): Promise<void> {
  if (seededOwners.has(ownerId)) return;
  const key = `${BOOTSTRAP_VERSION}:${ownerId}`;
  const done = await getMeta(db, key);
  if (done) {
    seededOwners.add(ownerId);
    return;
  }
  const now = nowIso();
  const statements = [
    db.stmt(
      `INSERT OR IGNORE INTO settings (owner_id, language, active_agent_id, created_at, updated_at) VALUES (?, 'en', 'general', ?, ?)`,
      ownerId,
      now,
      now,
    ),
  ];
  for (const agent of BUILTIN_AGENTS) {
    statements.push(
      db.stmt(
        `INSERT OR IGNORE INTO agents (id, owner_id, name, description, system_prompt, tools, skills, provider_id, model_id, temperature, max_tokens, is_builtin, created_at, updated_at)
         VALUES (?, '*', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 1, ?, ?)`,
        agent.id,
        agent.name,
        agent.description,
        agent.system_prompt,
        JSON.stringify(agent.tools),
        agent.skills === '*' ? '"*"' : JSON.stringify(agent.skills),
        now,
        now,
      ),
    );
  }
  // Seed built-in skills without overwriting anything the owner changed later.
  statements.push(...builtinSkillStatements(db, ownerId, false));
  statements.push(
    db.stmt(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, now),
  );
  await db.batch(statements);
  seededOwners.add(ownerId);
}
