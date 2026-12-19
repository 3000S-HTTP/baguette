import { Db, newId, nowIso } from '../core/db.js';
import { buildUnifiedDiff, applyUnifiedPatch, PatchError, diffStats } from '../core/diff.js';
import { sha256Hex } from '../core/crypto.js';
import { byteLength } from '../core/text.js';
import type { ProjectChangeRow, ProjectFileRow, ProjectRow } from '../db/types.js';

export const MAX_FILE_BYTES = 200_000;
export const MAX_FILES_PER_PROJECT = 400;
export const MAX_PROJECT_BYTES = 4_000_000;
export const MAX_PATH_LENGTH = 200;
export const MAX_PROJECTS = 20;

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/** Normalizes and validates a workspace-relative file path. Rejects traversal and unsafe characters. */
export function normalizeProjectPath(raw: string): string {
  const input = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!input) throw new WorkspaceError('File path is required.');
  if (input.startsWith('/') || /^[A-Za-z]:/.test(input)) {
    throw new WorkspaceError('Use a relative path such as "src/index.ts" (no leading slash or drive letter).');
  }
  const segments = input.split('/').filter((s) => s !== '' && s !== '.');
  if (!segments.length) throw new WorkspaceError('File path is required.');
  for (const seg of segments) {
    if (seg === '..') throw new WorkspaceError('Path cannot contain "..".');
    if (seg.length > 80) throw new WorkspaceError('A path segment is longer than 80 characters.');
    if (seg !== seg.trim()) throw new WorkspaceError('Path segments cannot start or end with spaces.');
    if (seg.endsWith('.')) throw new WorkspaceError('Path segments cannot end with a dot.');
    // Allow unicode letters/digits (Persian file names work), plus a conservative ASCII set.
    if (!/^[\p{L}\p{N}._@+\-() ]+$/u.test(seg)) {
      throw new WorkspaceError('Path contains unsupported characters. Allowed: letters, digits, space, . _ - @ + ( ).');
    }
  }
  const path = segments.join('/');
  if (path.length > MAX_PATH_LENGTH) throw new WorkspaceError(`Path is longer than ${MAX_PATH_LENGTH} characters.`);
  return path;
}

export function validateProjectName(raw: string): string {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new WorkspaceError('Project name is required.');
  if (name.length > 60) throw new WorkspaceError('Project name must be at most 60 characters.');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new WorkspaceError('Project name contains control characters.');
  return name;
}

export function validateContent(content: string): number {
  const size = byteLength(content);
  if (size > MAX_FILE_BYTES) {
    throw new WorkspaceError(`File is too large (${size} bytes). The limit is ${MAX_FILE_BYTES} bytes per file.`);
  }
  return size;
}

/* ----------------------------------------------------------------- projects */

export async function listProjects(db: Db, ownerId: string): Promise<ProjectRow[]> {
  return db.all<ProjectRow>('SELECT * FROM projects WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 30', ownerId);
}

export async function getProject(db: Db, ownerId: string, id: string): Promise<ProjectRow | null> {
  return db.first<ProjectRow>('SELECT * FROM projects WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function findProject(db: Db, ownerId: string, query: string): Promise<ProjectRow | null> {
  const q = query.trim();
  if (!q) return null;
  const byId = await getProject(db, ownerId, q);
  if (byId) return byId;
  const projects = await listProjects(db, ownerId);
  const lower = q.toLowerCase();
  return projects.find((p) => p.name.toLowerCase() === lower) ?? projects.find((p) => p.name.toLowerCase().includes(lower)) ?? null;
}

export async function createProject(
  db: Db,
  ownerId: string,
  input: { name: string; description?: string; githubRepo?: string | null; sourceUrl?: string | null },
): Promise<ProjectRow> {
  const name = validateProjectName(input.name);
  const existing = await listProjects(db, ownerId);
  if (existing.length >= MAX_PROJECTS) throw new WorkspaceError(`Project limit reached (${MAX_PROJECTS}). Delete an old project first.`);
  if (existing.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new WorkspaceError(`A project named "${name}" already exists. Open it or choose another name.`);
  }
  const id = newId('prj', 8);
  const now = nowIso();
  const description = (input.description ?? '').trim().slice(0, 400);
  await db.run(
    `INSERT INTO projects (id, owner_id, name, description, github_repo, source_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    ownerId,
    name,
    description,
    input.githubRepo ?? null,
    input.sourceUrl ?? null,
    now,
    now,
  );
  return {
    id,
    owner_id: ownerId,
    name,
    description,
    github_repo: input.githubRepo ?? null,
    source_url: input.sourceUrl ?? null,
    created_at: now,
    updated_at: now,
  };
}

export async function deleteProject(db: Db, ownerId: string, id: string): Promise<void> {
  await db.batch([
    db.stmt('DELETE FROM projects WHERE owner_id = ? AND id = ?', ownerId, id),
    db.stmt('DELETE FROM project_files WHERE project_id = ?', id),
    db.stmt('DELETE FROM project_changes WHERE owner_id = ? AND project_id = ?', ownerId, id),
    // Settings rows are per chat (see ensureChatSettingsRow): clear every chat's pointer to this project.
    db.stmt('UPDATE settings SET active_project_id = NULL, updated_at = ? WHERE active_project_id = ?', nowIso(), id),
    db.stmt('UPDATE sessions SET project_id = NULL, updated_at = ? WHERE owner_id = ? AND project_id = ?', nowIso(), ownerId, id),
  ]);
}

export async function projectStats(db: Db, projectId: string): Promise<{ files: number; bytes: number; changes: number }> {
  const row = await db.first<{ files: number; bytes: number }>(
    'SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM project_files WHERE project_id = ?',
    projectId,
  );
  const ch = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM project_changes WHERE project_id = ?', projectId);
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0), changes: Number(ch?.n ?? 0) };
}

/* -------------------------------------------------------------------- files */

export type FileMeta = { path: string; size: number; sha256: string; updated_at: string };

export async function listFileRows(db: Db, projectId: string, prefix?: string): Promise<FileMeta[]> {
  if (prefix) {
    return db.all<FileMeta>(
      `SELECT path, size, sha256, updated_at FROM project_files
       WHERE project_id = ? AND instr(lower(path), lower(?)) = 1
       ORDER BY path ASC LIMIT ?`,
      projectId,
      prefix,
      MAX_FILES_PER_PROJECT,
    );
  }
  return db.all<FileMeta>(
    'SELECT path, size, sha256, updated_at FROM project_files WHERE project_id = ? ORDER BY path ASC LIMIT ?',
    projectId,
    MAX_FILES_PER_PROJECT,
  );
}

export async function getFileRow(db: Db, projectId: string, path: string): Promise<ProjectFileRow | null> {
  return db.first<ProjectFileRow>('SELECT * FROM project_files WHERE project_id = ? AND path = ?', projectId, path);
}

export function sliceFileLines(content: string, startLine?: number, endLine?: number): { text: string; totalLines: number; startLine: number; endLine: number } {
  const lines = content.split('\n');
  const totalLines = lines.length;
  const start = Math.min(Math.max(1, Math.floor(startLine ?? 1)), Math.max(1, totalLines));
  const maxEnd = endLine ? Math.min(Math.floor(endLine), totalLines) : totalLines;
  const end = Math.max(start, maxEnd);
  return { text: lines.slice(start - 1, end).join('\n'), totalLines, startLine: start, endLine: end };
}

export type ChangeAction = 'create' | 'update' | 'edit' | 'patch' | 'delete' | 'overwrite';

export type PutFileResult = {
  changed: boolean;
  action: ChangeAction | 'none';
  changeId: string | null;
  path: string;
  size: number;
  sha256: string | null;
  added: number;
  removed: number;
  diff: string;
  coarse: boolean;
};

/**
 * Creates or updates a file and records a change snapshot + unified diff.
 * Uses up to 3 D1 queries (existing row, usage stats, write batch).
 */
export async function putFile(args: {
  db: Db;
  ownerId: string;
  project: ProjectRow;
  rawPath: string;
  content: string;
  action: ChangeAction;
  source: string;
  runId?: string | null;
  summary?: string | null;
}): Promise<PutFileResult> {
  const { db, ownerId, project } = args;
  const path = normalizeProjectPath(args.rawPath);
  const content = String(args.content ?? '');
  const size = validateContent(content);
  const existing = await getFileRow(db, project.id, path);
  const oldContent = existing?.content ?? '';
  if (existing && oldContent === content) {
    return {
      changed: false,
      action: 'none',
      changeId: null,
      path,
      size,
      sha256: existing.sha256,
      added: 0,
      removed: 0,
      diff: '',
      coarse: false,
    };
  }
  if (!existing) {
    const usage = await db.first<{ files: number; bytes: number }>(
      'SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM project_files WHERE project_id = ?',
      project.id,
    );
    const files = Number(usage?.files ?? 0);
    const bytes = Number(usage?.bytes ?? 0);
    if (files >= MAX_FILES_PER_PROJECT) throw new WorkspaceError(`Project file limit reached (${MAX_FILES_PER_PROJECT} files).`);
    if (bytes + size > MAX_PROJECT_BYTES) throw new WorkspaceError(`Project storage limit reached (${Math.round(MAX_PROJECT_BYTES / 1000)} KB).`);
  } else if (existing.size - size > MAX_PROJECT_BYTES) {
    throw new WorkspaceError('Project storage limit exceeded.');
  }
  const now = nowIso();
  const sha256 = await sha256Hex(content);
  const diffResult = buildUnifiedDiff(oldContent, content);
  const action: ChangeAction = existing ? (args.action === 'create' ? 'overwrite' : args.action) : 'create';
  const changeId = newId('chg', 10);
  const summary = args.summary ?? `${existing ? 'Updated' : 'Created'} ${path} (${diffStats(diffResult)})`;
  const diffText = diffResult.unified || '(no textual difference)';
  await db.batch([
    db.stmt(
      `INSERT INTO project_files (project_id, path, content, size, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, size = excluded.size, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
      project.id,
      path,
      content,
      size,
      sha256,
      now,
    ),
    db.stmt(
      `INSERT INTO project_changes (id, project_id, owner_id, path, action, old_sha, new_sha, old_content, new_content, diff, summary, source, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      changeId,
      project.id,
      ownerId,
      path,
      action,
      existing?.sha256 ?? null,
      sha256,
      existing ? oldContent : null,
      content,
      diffText,
      summary,
      args.source,
      args.runId ?? null,
      now,
    ),
    db.stmt('UPDATE projects SET updated_at = ? WHERE id = ?', now, project.id),
  ]);
  return {
    changed: true,
    action,
    changeId,
    path,
    size,
    sha256,
    added: diffResult.added,
    removed: diffResult.removed,
    diff: diffText,
    coarse: diffResult.coarse,
  };
}

export async function editFile(args: {
  db: Db;
  ownerId: string;
  project: ProjectRow;
  rawPath: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
  source: string;
  runId?: string | null;
}): Promise<PutFileResult> {
  const path = normalizeProjectPath(args.rawPath);
  if (!args.oldText) throw new WorkspaceError('old_text must not be empty. Use file_write to create or replace a whole file.');
  if (args.oldText === args.newText) throw new WorkspaceError('old_text and new_text are identical; nothing to change.');
  const existing = await getFileRow(args.db, args.project.id, path);
  if (!existing) throw new WorkspaceError(`File not found: ${path}. Use file_list to see available files or file_write to create it.`);
  const occurrences = existing.content.split(args.oldText).length - 1;
  if (occurrences === 0) throw new WorkspaceError(`old_text was not found in ${path}. Read the file again and copy the exact text.`);
  if (occurrences > 1 && !args.replaceAll) {
    throw new WorkspaceError(`old_text occurs ${occurrences} times in ${path}. Add more surrounding context or set replace_all=true.`);
  }
  const content = args.replaceAll
    ? existing.content.split(args.oldText).join(args.newText)
    : existing.content.replace(args.oldText, () => args.newText);
  return putFile({
    ...args,
    content,
    action: 'edit',
    summary: `Edited ${path} (${args.replaceAll ? occurrences : 1} replacement${occurrences === 1 ? '' : 's'})`,
  });
}

export async function patchFile(args: {
  db: Db;
  ownerId: string;
  project: ProjectRow;
  rawPath: string;
  patch: string;
  source: string;
  runId?: string | null;
}): Promise<PutFileResult> {
  const path = normalizeProjectPath(args.rawPath);
  if (!args.patch || !args.patch.trim()) throw new WorkspaceError('patch text is required (unified diff hunks).');
  const existing = await getFileRow(args.db, args.project.id, path);
  if (!existing && !/@@ -0,0 \+1(?:,\d+)? @@|@@ -0,0 \+0,0 @@/.test(args.patch)) {
    throw new WorkspaceError(`File not found: ${path}. Use file_write to create new files.`);
  }
  let result: { content: string; hunksApplied: number };
  try {
    result = applyUnifiedPatch(existing?.content ?? '', args.patch);
  } catch (error) {
    if (error instanceof PatchError) throw new WorkspaceError(`Patch failed: ${error.message}`);
    throw error;
  }
  return putFile({
    ...args,
    content: result.content,
    action: 'patch',
    summary: `Patched ${path} (${result.hunksApplied} hunk${result.hunksApplied === 1 ? '' : 's'})`,
  });
}

export async function deleteFile(args: {
  db: Db;
  ownerId: string;
  project: ProjectRow;
  rawPath: string;
  source: string;
  runId?: string | null;
}): Promise<{ path: string; changeId: string; bytes: number }> {
  const path = normalizeProjectPath(args.rawPath);
  const existing = await getFileRow(args.db, args.project.id, path);
  if (!existing) throw new WorkspaceError(`File not found: ${path}.`);
  const now = nowIso();
  const changeId = newId('chg', 10);
  const diff = buildUnifiedDiff(existing.content, '');
  await args.db.batch([
    args.db.stmt('DELETE FROM project_files WHERE project_id = ? AND path = ?', args.project.id, path),
    args.db.stmt(
      `INSERT INTO project_changes (id, project_id, owner_id, path, action, old_sha, new_sha, old_content, new_content, diff, summary, source, run_id, created_at)
       VALUES (?, ?, ?, ?, 'delete', ?, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
      changeId,
      args.project.id,
      args.ownerId,
      path,
      existing.sha256,
      existing.content,
      diff.unified || '(empty file)',
      `Deleted ${path} (-${diff.removed} lines)`,
      args.source,
      args.runId ?? null,
      now,
    ),
    args.db.stmt('UPDATE projects SET updated_at = ? WHERE id = ?', now, args.project.id),
  ]);
  return { path, changeId, bytes: existing.size };
}

export type SearchHit = { path: string; line: number; snippet: string; inPath: boolean };

/** Content/path search using instr() (no 50-byte LIKE limit). Up to 12 hits. */
export async function searchFiles(db: Db, projectId: string, query: string, pathPrefix?: string): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) throw new WorkspaceError('Search query is required.');
  if (q.length > 200) throw new WorkspaceError('Search query is too long (max 200 characters).');
  const prefix = pathPrefix ? normalizeProjectPath(pathPrefix) : '';
  const rows = await db.all<{ path: string; content: string }>(
    `SELECT path, content FROM project_files
     WHERE project_id = ?
       AND (? = '' OR instr(lower(path), lower(?)) = 1)
       AND (instr(lower(path), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0)
     ORDER BY path ASC LIMIT 12`,
    projectId,
    prefix,
    prefix,
    q,
    q,
  );
  const lowerQ = q.toLowerCase();
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const idxPath = row.path.toLowerCase().indexOf(lowerQ);
    const idxContent = row.content.toLowerCase().indexOf(lowerQ);
    if (idxContent < 0) {
      hits.push({ path: row.path, line: 1, snippet: '(match in file path)', inPath: true });
      continue;
    }
    const before = row.content.slice(0, idxContent);
    const line = before.split('\n').length;
    const lineStart = before.lastIndexOf('\n') + 1;
    const lineEndRaw = row.content.indexOf('\n', Math.max(0, idxContent));
    const lineEnd = lineEndRaw < 0 ? row.content.length : lineEndRaw;
    let snippet = row.content.slice(Math.max(lineStart, idxContent - 80), Math.min(lineEnd, idxContent + 160));
    if (lineStart < idxContent - 80) snippet = '…' + snippet;
    if (lineEnd > idxContent + 160) snippet = snippet + '…';
    hits.push({ path: row.path, line, snippet: snippet.replace(/\s+/g, ' ').trim(), inPath: idxPath >= 0 });
    void lineEnd;
  }
  return hits;
}

/* ------------------------------------------------------------------ changes */

export type ChangeSummary = Pick<
  ProjectChangeRow,
  'id' | 'path' | 'action' | 'summary' | 'source' | 'created_at' | 'old_sha' | 'new_sha'
> & { diff_chars: number };

export async function listChanges(db: Db, projectId: string, limit = 10, path?: string): Promise<ChangeSummary[]> {
  const lim = Math.min(Math.max(1, limit), 30);
  if (path) {
    const normalized = normalizeProjectPath(path);
    return db.all<ChangeSummary>(
      `SELECT id, path, action, summary, source, created_at, old_sha, new_sha, LENGTH(diff) AS diff_chars
       FROM project_changes WHERE project_id = ? AND path = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      projectId,
      normalized,
      lim,
    );
  }
  return db.all<ChangeSummary>(
    `SELECT id, path, action, summary, source, created_at, old_sha, new_sha, LENGTH(diff) AS diff_chars
     FROM project_changes WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    projectId,
    lim,
  );
}

export async function getChange(db: Db, ownerId: string, changeId: string): Promise<ProjectChangeRow | null> {
  return db.first<ProjectChangeRow>('SELECT * FROM project_changes WHERE id = ? AND owner_id = ?', changeId, ownerId);
}

export async function getLatestChangeForPath(db: Db, projectId: string, rawPath: string): Promise<ProjectChangeRow | null> {
  const path = normalizeProjectPath(rawPath);
  return db.first<ProjectChangeRow>(
    'SELECT * FROM project_changes WHERE project_id = ? AND path = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    projectId,
    path,
  );
}

/* ------------------------------------------------------------- bulk import */

export type ImportFileInput = { path: string; content: string };

export async function bulkImportFiles(args: {
  db: Db;
  ownerId: string;
  project: ProjectRow;
  files: ImportFileInput[];
  source: string;
  summary: string;
  updateProject?: { github_repo?: string | null; source_url?: string | null; description?: string };
}): Promise<{ imported: number; skipped: number; bytes: number; changeId: string }> {
  const { db, ownerId, project } = args;
  const usage = await db.first<{ files: number; bytes: number }>(
    'SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM project_files WHERE project_id = ?',
    project.id,
  );
  let fileCount = Number(usage?.files ?? 0);
  let totalBytes = Number(usage?.bytes ?? 0);
  const now = nowIso();
  const statements = [];
  let imported = 0;
  let skipped = 0;
  let addedBytes = 0;
  const seen = new Set<string>();
  for (const file of args.files) {
    let path: string;
    try {
      path = normalizeProjectPath(file.path);
    } catch {
      skipped++;
      continue;
    }
    if (seen.has(path) || path === '.git' || path.startsWith('.git/')) {
      skipped++;
      continue;
    }
    seen.add(path);
    const content = file.content;
    const size = byteLength(content);
    if (size > MAX_FILE_BYTES) {
      skipped++;
      continue;
    }
    if (fileCount >= MAX_FILES_PER_PROJECT || totalBytes + size > MAX_PROJECT_BYTES) {
      skipped++;
      continue;
    }
    const sha256 = await sha256Hex(content);
    statements.push(
      db.stmt(
        `INSERT INTO project_files (project_id, path, content, size, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, path) DO UPDATE SET content = excluded.content, size = excluded.size, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
        project.id,
        path,
        content,
        size,
        sha256,
        now,
      ),
    );
    fileCount++;
    totalBytes += size;
    addedBytes += size;
    imported++;
  }
  const changeId = newId('chg', 10);
  statements.push(
    db.stmt(
      `INSERT INTO project_changes (id, project_id, owner_id, path, action, old_sha, new_sha, old_content, new_content, diff, summary, source, run_id, created_at)
       VALUES (?, ?, ?, ?, 'import', NULL, NULL, NULL, NULL, '', ?, ?, NULL, ?)`,
      changeId,
      project.id,
      ownerId,
      '*',
      `${args.summary} (${imported} file${imported === 1 ? '' : 's'}${skipped ? `, ${skipped} skipped` : ''})`,
      args.source,
      now,
    ),
  );
  const update = args.updateProject;
  if (update) {
    const sets: string[] = ['updated_at = ?'];
    const values: Array<string | null> = [now];
    if (update.github_repo !== undefined) {
      sets.push('github_repo = ?');
      values.push(update.github_repo);
    }
    if (update.source_url !== undefined) {
      sets.push('source_url = ?');
      values.push(update.source_url);
    }
    if (update.description !== undefined) {
      sets.push('description = ?');
      values.push(update.description);
    }
    statements.push(db.stmt(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, ...values, project.id));
  } else {
    statements.push(db.stmt('UPDATE projects SET updated_at = ? WHERE id = ?', now, project.id));
  }
  await db.batch(statements);
  return { imported, skipped, bytes: addedBytes, changeId };
}
