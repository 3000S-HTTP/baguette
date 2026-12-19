import { clip } from '../core/text.js';
import { listProjects, createProject, findProject, getProject, listFileRows, getFileRow, putFile, editFile, patchFile, deleteFile, searchFiles, listChanges, getChange, getLatestChangeForPath, sliceFileLines, normalizeProjectPath, WorkspaceError } from '../workspace/service.js';
import type { ProjectRow } from '../db/types.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolContext, type ToolDef } from './types.js';

function requireProject(ctx: ToolContext): ProjectRow {
  if (!ctx.project) {
    throw new ToolError('No active project in this session. Use project_list to see projects, project_open to open one, or project_create to make a new one.');
  }
  return ctx.project;
}

async function activateProject(ctx: ToolContext, project: ProjectRow): Promise<void> {
  ctx.project = project;
  ctx.session.project_id = project.id;
  ctx.run.project_id = project.id;
  await ctx.db.run('UPDATE sessions SET project_id = ?, updated_at = ? WHERE id = ? AND owner_id = ?', project.id, new Date().toISOString(), ctx.session.id, ctx.ownerId);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === 'string' ? v : undefined;
}

function asInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined;
}

export const workspaceTools: ToolDef[] = [
  {
    name: 'project_list',
    group: 'Workspace',
    description: 'List the D1-backed projects of the owner. Projects hold text files and change history.',
    parameters: objectSchema({}),
    async execute(_args, ctx) {
      const projects = await listProjects(ctx.db, ctx.ownerId);
      if (!projects.length) {
        return { ok: true, content: 'No projects yet. Create one with project_create {name, description} or import a repository with github_import.' };
      }
      const lines = projects.map((p) => {
        const active = p.id === ctx.project?.id ? ' [active]' : '';
        return `- ${p.name} (id: ${p.id})${active}${p.github_repo ? ` · github: ${p.github_repo}` : ''}${p.description ? ` — ${clip(p.description, 100)}` : ''}`;
      });
      return { ok: true, content: `Projects (${projects.length}):\n${lines.join('\n')}` };
    },
  },
  {
    name: 'project_create',
    group: 'Workspace',
    description: 'Create a new empty project and make it the active project of this session.',
    parameters: objectSchema(
      {
        name: S.str('Project name (1-60 chars, unique).', { minLength: 1, maxLength: 60 }),
        description: S.str('Optional short description.', { maxLength: 400 }),
      },
      ['name'],
    ),
    async execute(args, ctx) {
      const project = await createProject(ctx.db, ctx.ownerId, {
        name: String(args.name ?? ''),
        description: str(args, 'description') ?? '',
      });
      await activateProject(ctx, project);
      return { ok: true, content: `Created project "${project.name}" (id: ${project.id}) and made it the active project of this session. It has no files yet.` };
    },
  },
  {
    name: 'project_open',
    group: 'Workspace',
    description: 'Open an existing project by name or id as the active project for this session and list its files.',
    parameters: objectSchema({ project: S.str('Project name or id.', { minLength: 1, maxLength: 80 }) }, ['project']),
    async execute(args, ctx) {
      const query = String(args.project ?? '');
      const project = await findProject(ctx.db, ctx.ownerId, query);
      if (!project) {
        const all = await listProjects(ctx.db, ctx.ownerId);
        const names = all.map((p) => p.name).join(', ');
        throw new ToolError(`Project "${query}" was not found.${names ? ` Existing projects: ${names}.` : ' There are no projects yet - create one with project_create.'}`);
      }
      await activateProject(ctx, project);
      const files = await listFileRows(ctx.db, project.id);
      const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
      const listing = files.length
        ? files.slice(0, 60).map((f) => `- ${f.path} (${formatBytes(f.size)})`).join('\n') + (files.length > 60 ? `\n… and ${files.length - 60} more` : '')
        : '(empty project)';
      const summary = [
        `Opened project "${project.name}" (id: ${project.id}) as the active project.`,
        project.description ? `Description: ${project.description}` : '',
        project.github_repo ? `GitHub: ${project.github_repo}` : '',
        `Files (${files.length}, ${formatBytes(totalBytes)}):`,
        listing,
      ].filter(Boolean);
      return { ok: true, content: summary.join('\n') };
    },
  },
  {
    name: 'file_list',
    group: 'Workspace',
    description: 'List files in the active project, optionally filtered by a path prefix (e.g. "src").',
    parameters: objectSchema({ prefix: S.str('Optional path prefix filter, e.g. "src" or "docs/".', { maxLength: 120 }) }),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      let prefix: string | undefined;
      const rawPrefix = str(args, 'prefix')?.trim();
      if (rawPrefix) prefix = normalizeProjectPath(rawPrefix);
      const files = await listFileRows(ctx.db, project.id, prefix);
      if (!files.length) {
        return { ok: true, content: prefix ? `No files under "${prefix}" in project "${project.name}".` : `Project "${project.name}" has no files yet. Use file_write to create one.` };
      }
      const lines = files.map((f) => `${f.path} (${formatBytes(f.size)})`);
      const text = `Files in "${project.name}"${prefix ? ` under "${prefix}"` : ''} (${files.length}):\n${lines.join('\n')}`;
      return { ok: true, content: clip(text, 14_000) };
    },
  },
  {
    name: 'file_read',
    group: 'Workspace',
    description: 'Read a text file from the active project. Use start_line/end_line for long files. Content is returned verbatim so it can be used with file_edit.',
    parameters: objectSchema(
      {
        path: S.str('File path relative to the project root, e.g. "src/index.ts".', { minLength: 1, maxLength: 200 }),
        start_line: S.int('First line to return (1-based).', { minimum: 1 }),
        end_line: S.int('Last line to return (inclusive).', { minimum: 1 }),
      },
      ['path'],
    ),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const path = normalizeProjectPath(String(args.path ?? ''));
      const row = await getFileRow(ctx.db, project.id, path);
      if (!row) {
        const files = await listFileRows(ctx.db, project.id);
        const hint = files.length ? ` Available files: ${files.slice(0, 15).map((f) => f.path).join(', ')}${files.length > 15 ? ', …' : ''}` : ' The project is empty.';
        throw new ToolError(`File not found: ${path}.${hint}`);
      }
      const slice = sliceFileLines(row.content, asInt(args.start_line), asInt(args.end_line));
      const header = `File: ${path} · lines ${slice.startLine}-${slice.endLine} of ${slice.totalLines} · ${formatBytes(row.size)}`;
      let body = slice.text;
      let suffix = '';
      const maxChars = 28_000;
      if (body.length > maxChars) {
        body = body.slice(0, maxChars);
        suffix = `\n… [truncated: showing ${body.length} of ${slice.text.length} chars in this range. Use start_line/end_line to read further.]`;
      }
      return { ok: true, content: `${header}\n${body}${suffix}` };
    },
  },
  {
    name: 'file_write',
    group: 'Workspace',
    description: 'Create a new file or replace a whole file in the active project (max 200 KB). Records a diff snapshot. For small changes prefer file_edit.',
    parameters: objectSchema(
      {
        path: S.str('File path relative to the project root.', { minLength: 1, maxLength: 200 }),
        content: S.str('Full file content.', { maxLength: 200_000 }),
      },
      ['path', 'content'],
    ),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const result = await putFile({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        rawPath: String(args.path ?? ''),
        content: String(args.content ?? ''),
        action: 'overwrite',
        source: 'agent',
        runId: ctx.run.id,
      });
      if (!result.changed) {
        return { ok: true, content: `No changes: ${result.path} already has exactly this content.`, summary: `No changes to ${result.path}` };
      }
      const note = result.coarse ? ' (large rewrite: diff is shown as a coarse block)' : '';
      return {
        ok: true,
        content: `${result.action === 'create' ? 'Created' : 'Replaced'} ${result.path} · +${result.added} -${result.removed} lines · ${formatBytes(result.size)} · change_id: ${result.changeId}${note}`,
        summary: `${result.action === 'create' ? 'Created' : 'Updated'} ${result.path}`,
      };
    },
  },
  {
    name: 'file_edit',
    group: 'Workspace',
    description: 'Replace an exact text snippet in an existing file. old_text must match exactly once unless replace_all is true. Returns a diff preview.',
    parameters: objectSchema(
      {
        path: S.str('File path relative to the project root.', { minLength: 1, maxLength: 200 }),
        old_text: S.str('Exact text to find (must match once unless replace_all).', { minLength: 1, maxLength: 60_000 }),
        new_text: S.str('Replacement text (may be empty to delete).', { maxLength: 60_000 }),
        replace_all: S.bool('Replace every occurrence instead of requiring a unique match.'),
      },
      ['path', 'old_text', 'new_text'],
    ),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const result = await editFile({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        rawPath: String(args.path ?? ''),
        oldText: String(args.old_text ?? ''),
        newText: String(args.new_text ?? ''),
        replaceAll: args.replace_all === true,
        source: 'agent',
        runId: ctx.run.id,
      });
      if (!result.changed) return { ok: true, content: 'No changes were made (content identical).' };
      return {
        ok: true,
        content: `Edited ${result.path} · +${result.added} -${result.removed} lines · change_id: ${result.changeId}\n${clip(result.diff, 1400)}`,
        summary: `Edited ${result.path}`,
      };
    },
  },
  {
    name: 'file_patch',
    group: 'Workspace',
    description: 'Apply a unified diff (one file, @@ -a,b +c,d @@ hunks) to a file in the active project. Context lines must match the current file exactly.',
    parameters: objectSchema(
      {
        path: S.str('File path relative to the project root.', { minLength: 1, maxLength: 200 }),
        patch: S.str('Unified diff hunks for this single file.', { minLength: 1, maxLength: 60_000 }),
      },
      ['path', 'patch'],
    ),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const result = await patchFile({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        rawPath: String(args.path ?? ''),
        patch: String(args.patch ?? ''),
        source: 'agent',
        runId: ctx.run.id,
      });
      if (!result.changed) return { ok: true, content: 'Patch applied but the file content is unchanged.' };
      return {
        ok: true,
        content: `Patched ${result.path} · +${result.added} -${result.removed} lines · change_id: ${result.changeId}\n${clip(result.diff, 1400)}`,
        summary: `Patched ${result.path}`,
      };
    },
  },
  {
    name: 'file_delete',
    group: 'Workspace',
    description: 'Delete a file from the active project. Destructive: always waits for the owner to approve via Telegram buttons.',
    parameters: objectSchema(
      {
        path: S.str('File path to delete.', { minLength: 1, maxLength: 200 }),
        reason: S.str('Short reason shown to the owner in the approval prompt.', { maxLength: 200 }),
      },
      ['path'],
    ),
    needsApproval: true,
    approvalSummary(args) {
      const reason = typeof args.reason === 'string' && args.reason.trim() ? ` — reason: ${clip(args.reason.trim(), 160)}` : '';
      return `Delete file "${String(args.path ?? '')}"${reason}`;
    },
    async approvalPreview(args, ctx) {
      if (!ctx.project) return null;
      try {
        const path = normalizeProjectPath(String(args.path ?? ''));
        const row = await getFileRow(ctx.db, ctx.project.id, path);
        if (!row) return 'The file does not exist (nothing will be deleted).';
        return `Project: ${ctx.project.name}\nFile: ${path} (${formatBytes(row.size)}, ${row.content.split('\n').length} lines)\nPreview:\n${clip(row.content, 500)}`;
      } catch {
        return null;
      }
    },
    precheck(args, ctx) {
      if (!ctx.project) return 'No active project. Use project_open or project_create first.';
      try {
        normalizeProjectPath(String(args.path ?? ''));
      } catch (error) {
        return error instanceof WorkspaceError ? error.message : 'Invalid path.';
      }
      return null;
    },
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const result = await deleteFile({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        rawPath: String(args.path ?? ''),
        source: 'agent',
        runId: ctx.run.id,
      });
      return { ok: true, content: `Deleted ${result.path} (${formatBytes(result.bytes)} removed) · change_id: ${result.changeId}`, summary: `Deleted ${result.path}` };
    },
  },
  {
    name: 'file_search',
    group: 'Workspace',
    description: 'Search file paths and contents in the active project (case-insensitive substring, no regex). Returns matching lines with line numbers.',
    parameters: objectSchema(
      {
        query: S.str('Text to search for (case-insensitive).', { minLength: 1, maxLength: 200 }),
        path_prefix: S.str('Optional folder prefix to limit the search, e.g. "src".', { maxLength: 120 }),
      },
      ['query'],
    ),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const prefix = str(args, 'path_prefix')?.trim() || undefined;
      const hits = await searchFiles(ctx.db, project.id, String(args.query ?? ''), prefix);
      if (!hits.length) return { ok: true, content: `No matches for "${String(args.query ?? '')}"${prefix ? ` under "${prefix}"` : ''} in project "${project.name}".` };
      const lines = hits.map((h) => `${h.path}:${h.line}: ${clip(h.snippet, 180)}`);
      return { ok: true, content: `Matches (${hits.length}) in "${project.name}":\n${lines.join('\n')}` };
    },
  },
  {
    name: 'project_diff',
    group: 'Workspace',
    description: 'Show the unified diff of a change in the active project: by path (latest change), by change_id, or list recent changes when neither is given.',
    parameters: objectSchema({
      path: S.str('File path whose latest change diff should be shown.', { maxLength: 200 }),
      change_id: S.str('Specific change id from project_changes or a previous edit result.', { maxLength: 40 }),
      limit: S.int('Number of recent changes to list when no path/change_id is given (1-20).', { minimum: 1, maximum: 20 }),
    }),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const changeId = str(args, 'change_id')?.trim();
      const path = str(args, 'path')?.trim();
      if (changeId || path) {
        const change = changeId ? await getChange(ctx.db, ctx.ownerId, changeId) : await getLatestChangeForPath(ctx.db, project.id, path!);
        if (!change || change.project_id !== project.id) {
          throw new ToolError(changeId ? `Change "${changeId}" was not found in project "${project.name}".` : `No recorded changes for "${path}" in project "${project.name}".`);
        }
        const header = `Change ${change.id} · ${change.path} · ${change.action} · ${change.summary ?? ''} · ${change.created_at}`;
        const body = change.diff && change.diff.trim() ? clip(change.diff, 3800) : '(no diff text stored for this change)';
        return { ok: true, content: `${header}\n${body}` };
      }
      const limit = asInt(args.limit) ?? 10;
      const changes = await listChanges(ctx.db, project.id, limit);
      if (!changes.length) return { ok: true, content: `No changes recorded yet in project "${project.name}".` };
      const lines = changes.map((c, i) => `${i + 1}. ${c.id} · ${c.path} · ${c.action} · ${c.summary ?? ''} · ${c.created_at}`);
      return { ok: true, content: `Recent changes in "${project.name}" (use path or change_id to view a diff):\n${lines.join('\n')}` };
    },
  },
  {
    name: 'project_changes',
    group: 'Workspace',
    description: 'List the change history of the active project, optionally filtered by file path.',
    parameters: objectSchema({
      path: S.str('Optional file path filter.', { maxLength: 200 }),
      limit: S.int('How many changes to return (1-30).', { minimum: 1, maximum: 30 }),
    }),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const lim = asInt(args.limit) ?? 10;
      const path = str(args, 'path')?.trim() || undefined;
      const changes = await listChanges(ctx.db, project.id, lim, path);
      if (!changes.length) {
        return { ok: true, content: path ? `No changes recorded for "${path}" in project "${project.name}".` : `No changes recorded yet in project "${project.name}".` };
      }
      const lines = changes.map((c) => `- ${c.id} · ${c.path} · ${c.action} · +${c.diff_chars} diff chars · ${c.summary ?? ''} · ${c.created_at}`);
      return { ok: true, content: `Changes in "${project.name}"${path ? ` for ${path}` : ''} (${changes.length}):\n${lines.join('\n')}` };
    },
  },
  {
    name: 'file_send',
    group: 'Workspace',
    description: 'Queue a file from the active project to be sent to the owner as a Telegram document together with the final answer.',
    parameters: objectSchema({ path: S.str('File path to send.', { minLength: 1, maxLength: 200 }) }, ['path']),
    async execute(args, ctx) {
      const project = requireProject(ctx);
      const path = normalizeProjectPath(String(args.path ?? ''));
      const row = await getFileRow(ctx.db, project.id, path);
      if (!row) throw new ToolError(`File not found: ${path}.`);
      if (ctx.outgoing.some((f) => f.path === path)) {
        return { ok: true, content: `File "${path}" is already queued for delivery.`, summary: `Queued ${path}` };
      }
      if (ctx.outgoing.length >= 3) {
        throw new ToolError('At most 3 files can be sent per run. Send fewer files or combine them into one.');
      }
      ctx.outgoing.push({ path, content: row.content });
      return { ok: true, content: `File "${path}" (${formatBytes(row.size)}) queued for delivery with the final answer.`, summary: `Queued ${path}` };
    },
  },
];

export { getProject };
