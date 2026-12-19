import type { D1PreparedStatement } from '../env.js';
import type { ResolvedConfig } from '../env.js';
import type { Budget } from '../core/budget.js';
import { Db, nowIso, parseJson } from '../core/db.js';
import { normalizeWhitespace, slugify } from '../core/text.js';
import type { SkillFile, SkillRow } from '../db/types.js';
import { BUILTIN_SKILLS, BUILTIN_SKILL_SLUGS } from './builtin.js';
import { SkillParseError, parseSkillMd, type SkillMeta } from './parser.js';
import { GitHubClient, GitHubError } from '../services/github.js';
import { KNOWN_TOOLS } from '../tools/names.js';

export class SkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillError';
  }
}

export type SanitizedSkill = SkillMeta & {
  files: SkillFile[];
  warnings: string[];
};

/** Validates declared tool names against the real registry. Unknown names are dropped. */
export function sanitizeSkillTools(tools: string[] | null): { tools: string[] | null; warnings: string[] } {
  if (tools === null) return { tools: null, warnings: [] };
  const known = tools.filter((t) => KNOWN_TOOLS.has(t));
  const unknown = tools.filter((t) => !KNOWN_TOOLS.has(t));
  const warnings = unknown.length ? [`Ignored unknown tool name(s): ${unknown.join(', ')}`] : [];
  if (known.length === 0) {
    if (unknown.length) return { tools: null, warnings: [...warnings, 'No known tools remained, so this skill does not restrict tools.'] };
    return { tools: [], warnings };
  }
  return { tools: Array.from(new Set(known)), warnings };
}

export function sanitizeFiles(files: SkillFile[]): SkillFile[] {
  const cleaned: SkillFile[] = [];
  let total = 0;
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!path || path.includes('..')) continue;
    const content = file.content.slice(0, 70_000);
    if (total + content.length > 400_000) break;
    cleaned.push({ path, content });
    total += content.length;
  }
  if (!cleaned.some((f) => f.path === 'SKILL.md')) {
    const entry = files.find((f) => f.path.toLowerCase().endsWith('skill.md'));
    if (entry) cleaned.unshift({ path: 'SKILL.md', content: entry.content.slice(0, 70_000) });
  }
  return cleaned;
}

function skillUpsertStatement(
  db: Db,
  ownerId: string,
  skill: SanitizedSkill,
  meta: { source: string; sourceRef: string | null; sourceCommit: string | null; overwrite: boolean },
): D1PreparedStatement {
  const now = nowIso();
  const files = sanitizeFiles(skill.files);
  const toolsJson = skill.tools === null ? null : JSON.stringify(skill.tools);
  const base = `INSERT INTO skills (id, owner_id, name, description, version, source, source_ref, source_commit, enabled, auto_activate, triggers, tools, files, instructions, frontmatter, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)`;
  const conflict = meta.overwrite
    ? ` ON CONFLICT(owner_id, id) DO UPDATE SET
          name = excluded.name, description = excluded.description, version = excluded.version, source = excluded.source,
          source_ref = excluded.source_ref, source_commit = excluded.source_commit, triggers = excluded.triggers, tools = excluded.tools,
          files = excluded.files, instructions = excluded.instructions, frontmatter = excluded.frontmatter, updated_at = excluded.updated_at`
    : ` ON CONFLICT(owner_id, id) DO NOTHING`;
  return db.stmt(
    base + conflict,
    skill.slug,
    ownerId,
    skill.name,
    skill.description,
    skill.version,
    meta.source,
    meta.sourceRef,
    meta.sourceCommit,
    JSON.stringify(skill.triggers),
    toolsJson,
    JSON.stringify(files),
    skill.instructions,
    JSON.stringify(skill.frontmatter),
    now,
    now,
  );
}

function sanitizeParsed(meta: SkillMeta, files: SkillFile[]): SanitizedSkill {
  const { tools, warnings } = sanitizeSkillTools(meta.tools);
  return { ...meta, tools, files: sanitizeFiles(files), warnings };
}

/** Prepared statements that seed/restore all built-in skills without touching enabled flags. */
export function builtinSkillStatements(db: Db, ownerId: string, overwrite = true): D1PreparedStatement[] {
  return BUILTIN_SKILLS.map((def) => {
    const meta = parseSkillMd(def.content, { fallbackName: def.slug });
    const skill = sanitizeParsed(meta, [{ path: 'SKILL.md', content: def.content }]);
    return skillUpsertStatement(db, ownerId, skill, {
      source: 'builtin',
      sourceRef: `builtin:${def.slug}`,
      sourceCommit: null,
      overwrite,
    });
  });
}

export function rowTools(row: SkillRow): string[] | null {
  if (row.tools === null || row.tools === 'null') return null;
  const parsed = parseJson<unknown>(row.tools, null);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
}

export function rowTriggers(row: SkillRow): string[] {
  const parsed = parseJson<unknown>(row.triggers, []);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

export function rowFiles(row: SkillRow): SkillFile[] {
  const parsed = parseJson<unknown>(row.files, []);
  return Array.isArray(parsed)
    ? parsed.filter((f): f is SkillFile => Boolean(f && typeof (f as SkillFile).path === 'string' && typeof (f as SkillFile).content === 'string'))
    : [];
}

export async function listSkills(db: Db, ownerId: string): Promise<SkillRow[]> {
  return db.all<SkillRow>('SELECT * FROM skills WHERE owner_id = ? ORDER BY CASE source WHEN \'builtin\' THEN 0 ELSE 1 END, name ASC', ownerId);
}

export async function getSkill(db: Db, ownerId: string, id: string): Promise<SkillRow | null> {
  return db.first<SkillRow>('SELECT * FROM skills WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function findSkillBySlugOrName(db: Db, ownerId: string, query: string): Promise<SkillRow | null> {
  const q = query.trim();
  if (!q) return null;
  const slug = slugify(q, 40);
  const row = await db.first<SkillRow>('SELECT * FROM skills WHERE owner_id = ? AND id = ?', ownerId, slug);
  if (row) return row;
  const all = await listSkills(db, ownerId);
  const lower = q.toLowerCase();
  return all.find((s) => s.name.toLowerCase() === lower) ?? null;
}

export async function setSkillFlag(
  db: Db,
  ownerId: string,
  id: string,
  field: 'enabled' | 'auto_activate',
  value: boolean,
): Promise<boolean> {
  const res = await db.run(`UPDATE skills SET ${field} = ?, updated_at = ? WHERE owner_id = ? AND id = ?`, value ? 1 : 0, nowIso(), ownerId, id);
  return (res.meta.changes ?? 0) > 0;
}

export async function deleteSkill(db: Db, ownerId: string, id: string): Promise<boolean> {
  const res = await db.run('DELETE FROM skills WHERE owner_id = ? AND id = ?', ownerId, id);
  return (res.meta.changes ?? 0) > 0;
}

/** Restores a built-in skill's definition while preserving enabled/auto flags. */
export async function restoreBuiltinSkill(db: Db, ownerId: string, id: string): Promise<boolean> {
  const def = BUILTIN_SKILLS.find((s) => s.slug === id);
  if (!def) return false;
  const meta = parseSkillMd(def.content, { fallbackName: def.slug });
  const skill = sanitizeParsed(meta, [{ path: 'SKILL.md', content: def.content }]);
  await db.batch([skillUpsertStatement(db, ownerId, skill, { source: 'builtin', sourceRef: `builtin:${def.slug}`, sourceCommit: null, overwrite: true })]);
  return true;
}

/* --------------------------------------------------------- install specs */

export type InstallSpec = {
  owner: string;
  repo: string;
  path: string;
  ref: string | null;
};

/** Parses owner/repo[/path][@ref] or a github.com URL. */
export function parseInstallSpec(raw: string): InstallSpec {
  let text = raw.trim();
  if (!text) throw new SkillError('Usage: /skill install owner/repo[/path][@ref]');
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new SkillError('Invalid GitHub URL.');
    }
    const host = url.hostname.toLowerCase();
    if (host !== 'github.com' && host !== 'www.github.com') throw new SkillError('Only github.com URLs can be installed.');
    const parts = url.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    if (parts.length < 2) throw new SkillError('Use a GitHub repository URL like https://github.com/owner/repo');
    const owner = parts[0]!;
    const repo = parts[1]!.replace(/\.git$/i, '');
    let ref: string | null = null;
    let path = '';
    if (parts[2] === 'tree' || parts[2] === 'blob') {
      if (!parts[3]) throw new SkillError('GitHub URL is missing a branch/ref after /tree/.');
      ref = parts[3]!;
      // blob URLs point at a file such as .../blob/main/skills/foo/SKILL.md
      let rest = parts.slice(4).join('/');
      if (parts[2] === 'blob') rest = rest.replace(/\/SKILL\.md$/i, '');
      path = rest;
    } else if (parts.length > 2) {
      path = parts.slice(2).join('/');
    }
    return validateSpec({ owner, repo, path: normalizeRelPath(path), ref });
  }
  // shorthand: strip github.com/ prefix
  text = text.replace(/^(?:www\.)?github\.com\//i, '');
  let ref: string | null = null;
  const at = text.lastIndexOf('@');
  if (at > 0) {
    ref = text.slice(at + 1).trim() || null;
    text = text.slice(0, at);
  }
  const segments = text.split('/').filter((s) => s.length > 0);
  if (segments.length < 2) throw new SkillError('Use: owner/repo[/path/to/skill][@ref]');
  const [owner, repo, ...rest] = segments;
  return validateSpec({ owner: owner!, repo: repo!.replace(/\.git$/i, ''), path: normalizeRelPath(rest.join('/')), ref });
}

function normalizeRelPath(path: string): string {
  const cleaned = path
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.')
    .join('/');
  if (cleaned.split('/').includes('..')) throw new SkillError('Path cannot contain "..".');
  return cleaned;
}

function validateSpec(spec: InstallSpec): InstallSpec {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(spec.owner)) throw new SkillError('Invalid GitHub owner name.');
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(spec.repo)) throw new SkillError('Invalid GitHub repository name.');
  if (spec.path.length > 200) throw new SkillError('Skill path is too long.');
  if (/[\s\u0000-\u001f\u007f]/.test(spec.path)) throw new SkillError('Skill path cannot contain spaces or control characters.');
  if (spec.ref && (spec.ref.length > 100 || /[\s]/.test(spec.ref))) throw new SkillError('Invalid Git ref.');
  return spec;
}

/* ---------------------------------------------------------- GitHub install */

const ALLOWED_SUPPORT_EXT = /\.(md|txt|json|ya?ml|toml|ini|cfg|csv|tsv|js|mjs|cjs|ts|tsx|jsx|py|sh|sql|html|css)$/i;
const MAX_SKILLS_PER_INSTALL = 3;
const MAX_SUPPORT_FILES = 5;
const MAX_SKILL_FILE_BYTES = 64_000;

export type InstalledSkillInfo = {
  name: string;
  description: string;
  version: string | null;
  tools: string[] | null;
  fileCount: number;
  updated: boolean;
  warnings: string[];
};

export type InstallResult = {
  repo: string;
  commit: string;
  skills: InstalledSkillInfo[];
  skipped: string[];
  notes: string[];
};

function buildSourceRef(spec: InstallSpec, dir: string, ref: string): string {
  return `${spec.owner}/${spec.repo}${dir ? `/${dir}` : ''}@${ref}`;
}

type Candidate = { entryPath: string; dir: string };

export async function installFromGitHub(args: {
  db: Db;
  cfg: ResolvedConfig;
  ownerId: string;
  rawSpec: string;
  budget: Budget;
  token: string | null;
  onlySkillName?: string;
}): Promise<InstallResult> {
  const { db, cfg, ownerId, budget, token } = args;
  const spec = parseInstallSpec(args.rawSpec);
  const client = new GitHubClient(cfg, budget, token);
  const notes: string[] = [];
  const skipped: string[] = [];
  let repoInfo;
  try {
    repoInfo = await client.getRepo(spec.owner, spec.repo);
  } catch (error) {
    if (error instanceof GitHubError) throw new SkillError(error.message);
    throw error;
  }
  const ref = spec.ref ?? repoInfo.defaultBranch;
  let commit: string;
  let tree;
  try {
    commit = await client.getCommitSha(spec.owner, spec.repo, ref);
    tree = await client.getTree(spec.owner, spec.repo, commit);
  } catch (error) {
    if (error instanceof GitHubError) throw new SkillError(error.message);
    throw error;
  }
  if (tree.truncated) notes.push('Repository tree was truncated by GitHub; only the first entries were scanned.');

  const blobs = tree.entries.filter((e) => e.type === 'blob');
  const skillBlobs = blobs.filter((e) => e.path.toLowerCase() === 'skill.md' || e.path.toLowerCase().endsWith('/skill.md'));
  let candidates: Candidate[] = [];
  const prefix = spec.path;
  if (prefix) {
    const exact = skillBlobs.find((e) => e.path === `${prefix}/SKILL.md` || e.path.toLowerCase() === `${prefix.toLowerCase()}/skill.md`);
    if (exact) {
      candidates = [{ entryPath: exact.path, dir: prefix }];
    } else {
      const under = skillBlobs.filter((e) => e.path.startsWith(`${prefix}/`));
      if (under.length) {
        candidates = under.map((e) => ({ entryPath: e.path, dir: e.path.slice(0, -'/SKILL.md'.length) }));
      } else {
        const available = skillBlobs.slice(0, 5).map((e) => e.path);
        throw new SkillError(
          `No SKILL.md found at "${prefix}" in ${spec.owner}/${spec.repo}.` +
            (available.length ? ` Available skills: ${available.join(', ')}` : ' This repository contains no SKILL.md files.'),
        );
      }
    }
  } else {
    const root = skillBlobs.find((e) => e.path.toLowerCase() === 'skill.md');
    if (root) {
      candidates = [{ entryPath: root.path, dir: '' }];
    } else {
      candidates = skillBlobs
        .map((e) => ({ entryPath: e.path, dir: e.path.slice(0, -'/SKILL.md'.length) }))
        .sort((a, b) => a.dir.split('/').length - b.dir.split('/').length || a.dir.localeCompare(b.dir));
    }
  }
  if (!candidates.length) {
    throw new SkillError(`No SKILL.md found in ${spec.owner}/${spec.repo}.`);
  }
  if (candidates.length > MAX_SKILLS_PER_INSTALL) {
    skipped.push(`${candidates.length - MAX_SKILLS_PER_INSTALL} additional skill(s) not installed in this run (limit ${MAX_SKILLS_PER_INSTALL}). Install them individually with owner/repo/path.`);
    candidates = candidates.slice(0, MAX_SKILLS_PER_INSTALL);
  }

  const existingRows = await db.all<{ id: string; enabled: number }>('SELECT id, enabled FROM skills WHERE owner_id = ?', ownerId);
  const existing = new Map(existingRows.map((r) => [r.id, r]));
  const statements: D1PreparedStatement[] = [];
  const installed: InstalledSkillInfo[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    let skill: SanitizedSkill;
    try {
      const content = await client.rawFile(spec.owner, spec.repo, commit, candidate.entryPath);
      if (content === null) {
        skipped.push(`${candidate.entryPath}: download returned 404.`);
        continue;
      }
      if (content.length > MAX_SKILL_FILE_BYTES * 2) {
        skipped.push(`${candidate.entryPath}: SKILL.md is too large.`);
        continue;
      }
      const fallbackName = candidate.dir ? candidate.dir.split('/').pop()! : spec.repo;
      const meta = parseSkillMd(content, { fallbackName });
      if (seen.has(meta.slug)) {
        skipped.push(`${candidate.entryPath}: duplicate skill name "${meta.slug}".`);
        continue;
      }
      const files: SkillFile[] = [{ path: 'SKILL.md', content }];
      // Supporting text files from the same skill directory (non-recursive only for root skills).
      const dirPrefix = candidate.dir ? `${candidate.dir}/` : '';
      const supports = blobs
        .filter((e) => {
          if (e.path === candidate.entryPath) return false;
          if (dirPrefix) {
            if (!e.path.startsWith(dirPrefix)) return false;
          } else if (e.path.includes('/')) {
            return false;
          }
          if (e.path.toLowerCase() === 'skill.md' || e.path.toLowerCase().endsWith('/skill.md')) return false;
          const rel = e.path.slice(dirPrefix.length);
          const base = rel.split('/').pop() ?? '';
          if (base.toLowerCase() === 'license' || base.toLowerCase().startsWith('license.')) return true;
          return ALLOWED_SUPPORT_EXT.test(rel) && !/package-lock\.json|pnpm-lock\.yaml|yarn\.lock/i.test(base);
        })
        .filter((e) => (e.size ?? 0) <= MAX_SKILL_FILE_BYTES)
        .sort((a, b) => a.path.localeCompare(b.path))
        .slice(0, MAX_SUPPORT_FILES);
      for (const support of supports) {
        const text = await client.rawFile(spec.owner, spec.repo, commit, support.path);
        if (text !== null) files.push({ path: support.path.slice(dirPrefix.length), content: text });
      }
      skill = sanitizeParsed(meta, files);
    } catch (error) {
      if (error instanceof SkillParseError) {
        skipped.push(`${candidate.entryPath}: ${error.message}`);
        continue;
      }
      throw error;
    }
    const metaInfo = {
      source: 'github',
      sourceRef: buildSourceRef(spec, candidate.dir, ref),
      sourceCommit: commit,
      overwrite: true,
    };
    if (args.onlySkillName && skill.slug !== args.onlySkillName) continue;
    seen.add(skill.slug);
    statements.push(skillUpsertStatement(db, ownerId, skill, metaInfo));
    const prev = existing.get(skill.slug);
    installed.push({
      name: skill.slug,
      description: skill.description,
      version: skill.version,
      tools: skill.tools,
      fileCount: skill.files.length,
      updated: Boolean(prev),
      warnings: skill.warnings,
    });
  }

  if (statements.length) await db.batch(statements);
  if (args.onlySkillName && installed.length === 0) {
    throw new SkillError(`Skill "${args.onlySkillName}" was not found at ${spec.owner}/${spec.repo}${spec.path ? '/' + spec.path : ''}@${ref}.`);
  }
  return { repo: repoInfo.fullName, commit, skills: installed, skipped, notes };
}

/** Installs a manually pasted SKILL.md text as a local (D1-stored) skill. */
export async function installManualSkill(
  db: Db,
  ownerId: string,
  content: string,
  fallbackName?: string,
): Promise<{ skill: InstalledSkillInfo }> {
  let meta: SkillMeta;
  try {
    meta = parseSkillMd(content, { fallbackName });
  } catch (error) {
    throw new SkillError(error instanceof Error ? error.message : 'Invalid SKILL.md');
  }
  const skill = sanitizeParsed(meta, [{ path: 'SKILL.md', content }]);
  const existing = await getSkill(db, ownerId, skill.slug);
  await db.batch([
    skillUpsertStatement(db, ownerId, skill, { source: 'manual', sourceRef: null, sourceCommit: null, overwrite: true }),
  ]);
  return {
    skill: {
      name: skill.slug,
      description: skill.description,
      version: skill.version,
      tools: skill.tools,
      fileCount: 1,
      updated: Boolean(existing),
      warnings: skill.warnings,
    },
  };
}

/** Updates a single skill. Built-ins are restored from code; GitHub skills are re-fetched at their ref. */
export async function updateSkill(args: {
  db: Db;
  cfg: ResolvedConfig;
  ownerId: string;
  skill: SkillRow;
  budget: Budget;
  token: string | null;
}): Promise<string> {
  const { db, cfg, ownerId, skill, budget, token } = args;
  if (skill.source === 'builtin') {
    const ok = await restoreBuiltinSkill(db, ownerId, skill.id);
    if (!ok) throw new SkillError(`No built-in definition exists for "${skill.id}".`);
    return `Restored built-in skill "${skill.id}".`;
  }
  if (skill.source === 'github') {
    if (!skill.source_ref) throw new SkillError('Skill has no saved GitHub source reference.');
    const at = skill.source_ref.lastIndexOf('@');
    if (at <= 0) throw new SkillError('Skill source reference is malformed.');
    const rawSpec = `${skill.source_ref.slice(0, at)}@${skill.source_ref.slice(at + 1)}`;
    const result = await installFromGitHub({ db, cfg, ownerId, rawSpec, budget, token, onlySkillName: skill.id });
    const installed = result.skills[0];
    return installed ? `Updated "${installed.name}" from ${result.repo} (commit ${result.commit.slice(0, 7)}).` : `No changes for "${skill.id}".`;
  }
  throw new SkillError('Manual skills cannot be refreshed from a remote source. Reinstall the SKILL.md text or remove the skill.');
}

/** Parses a saved source_ref like "owner/repo/path@ref". */
export function describeSkillSource(skill: SkillRow): string {
  if (skill.source === 'builtin') return 'built-in';
  if (skill.source === 'github') return skill.source_ref ?? 'github';
  if (skill.source === 'manual') return 'manual (D1)';
  return skill.source;
}

export function skillPreview(meta: SkillMeta, bodyLimit = 400): string {
  return normalizeWhitespace(meta.instructions).slice(0, bodyLimit);
}
