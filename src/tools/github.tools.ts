import { clip } from '../core/text.js';
import { extractTarGz, TarError } from '../core/tar.js';
import { GitHubClient, GitHubError } from '../services/github.js';
import { findProject, createProject, bulkImportFiles, listFileRows, WorkspaceError } from '../workspace/service.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolContext, type ToolDef } from './types.js';

export function parseRepoInput(raw: string): { owner: string; repo: string } {
  let text = String(raw ?? '').trim();
  let owner = '';
  let repo = '';
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new ToolError('Invalid GitHub repository URL.');
    }
    if (!/(^|\.)github\.com$/i.test(url.hostname)) throw new ToolError('Only github.com repositories are supported.');
    const parts = url.pathname.split('/').filter(Boolean);
    owner = parts[0] ?? '';
    repo = (parts[1] ?? '').replace(/\.git$/i, '');
  } else {
    text = text.replace(/^(?:www\.)?github\.com\//i, '').replace(/\.git$/i, '');
    const parts = text.split('/').filter(Boolean);
    if (parts.length >= 2) {
      owner = parts[0]!;
      repo = parts[1]!;
    }
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo)) {
    throw new ToolError('Invalid repository. Use "owner/repo" or a https://github.com/owner/repo URL.');
  }
  return { owner, repo };
}

function validateRepoPath(raw: string): string {
  const text = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!text || text.startsWith('/') || text.length > 300) throw new ToolError('Repository file path must be a relative path like "src/index.ts".');
  const segments = text.split('/').filter(Boolean);
  if (!segments.length || segments.some((s) => s === '.' || s === '..' || s === '.git' || /[\u0000-\u001f]/.test(s))) {
    throw new ToolError('Repository file path contains invalid segments.');
  }
  return segments.join('/');
}

function client(ctx: ToolContext): GitHubClient {
  return new GitHubClient(ctx.cfg, ctx.budget, ctx.githubToken);
}

const SKIP_IMPORT_DIRS = /^(node_modules|vendor|dist|build|\.git|\.github\/workflows|cache|coverage)\//i;
const SKIP_IMPORT_FILES = /(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.min\.(js|css)|\.map|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|mov|wasm|exe|dll|so|dylib|jar|class|pyc))$/i;

export const githubTools: ToolDef[] = [
  {
    name: 'github_repo_info',
    group: 'GitHub',
    description: 'Get metadata for a public (or token-accessible private) GitHub repository using the REST API: description, default branch, stars, language.',
    parameters: objectSchema({ repo: S.str('Repository as "owner/repo" or a github.com URL.', { minLength: 3, maxLength: 200 }) }, ['repo']),
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const info = await client(ctx).getRepo(owner, repo);
      const lines = [
        `Repository: ${info.fullName}${info.private ? ' (private)' : ' (public)'}`,
        info.description ? `Description: ${info.description}` : '',
        `Default branch: ${info.defaultBranch}`,
        `Stars: ${info.stars} · Forks: ${info.forks} · Open issues: ${info.openIssues}${info.language ? ` · Language: ${info.language}` : ''}`,
        info.updatedAt ? `Updated: ${info.updatedAt}` : '',
        `URL: ${info.htmlUrl}`,
      ].filter(Boolean);
      return { ok: true, content: lines.join('\n') };
    },
  },
  {
    name: 'github_read_file',
    group: 'GitHub',
    description: 'Read a text file from a GitHub repository (raw content) at an optional ref (branch, tag or commit). Public repositories work without a token.',
    parameters: objectSchema(
      {
        repo: S.str('Repository as "owner/repo".', { minLength: 3, maxLength: 200 }),
        path: S.str('File path inside the repository, e.g. "README.md" or "src/index.ts".', { minLength: 1, maxLength: 300 }),
        ref: S.str('Optional branch, tag or commit SHA (defaults to the default branch).', { maxLength: 100 }),
      },
      ['repo', 'path'],
    ),
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const path = validateRepoPath(String(args.path ?? ''));
      const gh = client(ctx);
      let ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : '';
      if (!ref) {
        const info = await gh.getRepo(owner, repo);
        ref = info.defaultBranch;
      }
      const content = await gh.getContentFile(owner, repo, path, ref);
      if (content === null) throw new ToolError(`File "${path}" was not found in ${owner}/${repo} at ref "${ref}".`);
      const text = clip(content, 28_000);
      const suffix = text.length < content.length ? `\n… [truncated: showing ${text.length} of ${content.length} characters]` : '';
      return { ok: true, content: `GitHub file: ${owner}/${repo}@${ref} · ${path}\n${text}${suffix}` };
    },
  },
  {
    name: 'github_list_issues',
    group: 'GitHub',
    description: 'List issues (not pull requests) of a GitHub repository, most recently updated first.',
    parameters: objectSchema(
      {
        repo: S.str('Repository as "owner/repo".', { minLength: 3, maxLength: 200 }),
        state: S.str('Issue state filter.', { enum: ['open', 'closed', 'all'] }),
        limit: S.int('Maximum issues to return (1-15).', { minimum: 1, maximum: 15 }),
      },
      ['repo'],
    ),
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const state = args.state === 'closed' || args.state === 'all' ? args.state : 'open';
      const limit = typeof args.limit === 'number' ? Math.min(15, Math.max(1, args.limit)) : 8;
      const issues = await client(ctx).listIssues(owner, repo, state, limit);
      if (!issues.length) return { ok: true, content: `No ${state === 'all' ? '' : `${state} `}issues found in ${owner}/${repo}.` };
      const lines = issues.map((i) => {
        const labels = i.labels.length ? ` [${i.labels.join(', ')}]` : '';
        return `#${i.number} (${i.state}) ${i.title}${labels}\n   by ${i.user} · ${i.comments} comments · updated ${i.updatedAt.slice(0, 10)} · ${i.url}${i.bodyPreview ? `\n   ${clip(i.bodyPreview, 180)}` : ''}`;
      });
      return { ok: true, content: `Issues in ${owner}/${repo} (${state}, ${issues.length}):\n${lines.join('\n')}` };
    },
  },
  {
    name: 'github_import',
    group: 'GitHub',
    description: 'Import a public (or token-accessible) GitHub repository snapshot, or a subfolder of it, into a D1 project workspace. Text files only (bounded: ≤80 files, ≤1 MB total, ≤180 KB per file).',
    parameters: objectSchema(
      {
        repo: S.str('Repository as "owner/repo" or github.com URL.', { minLength: 3, maxLength: 200 }),
        ref: S.str('Optional branch, tag or commit (defaults to the default branch).', { maxLength: 100 }),
        path: S.str('Optional subfolder or file path inside the repository to import.', { maxLength: 300 }),
        project: S.str('Existing project name or id to import into. Omit to create a new project.', { maxLength: 80 }),
        name: S.str('Name for the new project (defaults to the repository name). Ignored when "project" is given.', { maxLength: 60 }),
      },
      ['repo'],
    ),
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const gh = client(ctx);
      const info = await gh.getRepo(owner, repo);
      const ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : info.defaultBranch;
      const commit = await gh.getCommitSha(owner, repo, ref);
      const prefix = typeof args.path === 'string' && args.path.trim() ? validateRepoPath(args.path).replace(/\/+$/, '') : '';
      const archive = await gh.downloadTarball(owner, repo, commit, 2_500_000);
      let scan;
      try {
        scan = await extractTarGz(archive, {
          maxFiles: 200,
          maxFileBytes: 180_000,
          maxTotalBytes: 4_000_000,
          skipPath: (p) => SKIP_IMPORT_DIRS.test(p) || SKIP_IMPORT_FILES.test(p),
        }, { maxDecompressedBytes: 9_000_000, stripFirstSegment: true });
      } catch (error) {
        if (error instanceof TarError) throw new ToolError(error.message);
        throw new ToolError('Could not unpack the repository archive (it may be too large or not a gzip tarball). Try importing a subfolder path instead.');
      }
      const files: Array<{ path: string; content: string }> = [];
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let notInPath = 0;
      for (const f of scan.files) {
        let rel = f.path;
        if (prefix) {
          if (rel === prefix) {
            rel = rel.split('/').pop() ?? rel;
          } else if (rel.startsWith(`${prefix}/`)) {
            rel = rel.slice(prefix.length + 1);
          } else {
            notInPath++;
            continue;
          }
        }
        if (!rel) continue;
        files.push({ path: rel, content: decoder.decode(f.data) });
      }
      if (!files.length) {
        throw new ToolError(
          prefix
            ? `No text files found under "${prefix}" in ${owner}/${repo}@${ref}. GitHub's tree may be truncated for huge repositories or the path may be wrong.`
            : `No importable text files were found in ${owner}/${repo}@${ref}.`,
        );
      }
      // Enforce workspace import budget: ≤80 files, ≤180 KB each, ≤1 MB total.
      const selected: Array<{ path: string; content: string }> = [];
      let total = 0;
      let tooBig = 0;
      const encoder = new TextEncoder();
      for (const f of files) {
        const bytes = encoder.encode(f.content).length;
        if (selected.length >= 80 || total + bytes > 1_000_000) {
          tooBig++;
          continue;
        }
        selected.push(f);
        total += bytes;
      }

      let project = null as Awaited<ReturnType<typeof createProject>> | null;
      const existingName = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : '';
      if (existingName) {
        project = await findProject(ctx.db, ctx.ownerId, existingName);
        if (!project) throw new ToolError(`Project "${existingName}" was not found. Omit "project" to create a new one.`);
      } else {
        const desired = (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : repo).slice(0, 60);
        const clash = await findProject(ctx.db, ctx.ownerId, desired);
        if (clash && clash.name.toLowerCase() === desired.toLowerCase()) {
          throw new ToolError(`A project named "${desired}" already exists. Pass project="${clash.name}" to import into it, or choose another name.`);
        }
        project = await createProject(ctx.db, ctx.ownerId, {
          name: desired,
          description: clip(info.description ?? `Imported from ${info.fullName}`, 300),
        });
      }
      const result = await bulkImportFiles({
        db: ctx.db,
        ownerId: ctx.ownerId,
        project,
        files: selected,
        source: 'github_import',
        summary: `Imported ${selected.length} file${selected.length === 1 ? '' : 's'} from ${info.fullName}@${ref} (${commit.slice(0, 7)})`,
        updateProject: { github_repo: info.fullName, source_url: info.htmlUrl },
      });
      // Make it the session's active project.
      ctx.project = { ...project, github_repo: info.fullName, source_url: info.htmlUrl };
      ctx.session.project_id = project.id;
      ctx.run.project_id = project.id;
      await ctx.db.run('UPDATE sessions SET project_id = ?, updated_at = ? WHERE id = ? AND owner_id = ?', project.id, new Date().toISOString(), ctx.session.id, ctx.ownerId);
      const listing = selected.slice(0, 30).map((f) => `- ${f.path}`).join('\n');
      const extraSkipped = scan.skipped + tooBig;
      const notes = [
        `Imported ${result.imported} file(s) (${Math.round(result.bytes / 1024)} KB) from ${info.fullName}@${ref} (commit ${commit.slice(0, 7)}) into project "${project.name}".`,
        `Active project is now "${project.name}".`,
        extraSkipped ? `Skipped ${extraSkipped} file(s): binary, oversized, ignored folders, or over the import limits (80 files / 1 MB total / 180 KB each).` : '',
        scan.truncated ? 'Archive scanning stopped early because the repository is large; import a subfolder for more complete coverage.' : '',
        `Files:\n${listing}${selected.length > 30 ? `\n… and ${selected.length - 30} more` : ''}`,
      ].filter(Boolean);
      return { ok: true, content: notes.join('\n'), summary: `Imported ${result.imported} files from ${owner}/${repo}` };
    },
  },
  {
    name: 'github_create_issue',
    group: 'GitHub',
    description: 'Open a new issue on a GitHub repository. Requires a saved GitHub token and explicit owner approval.',
    parameters: objectSchema(
      {
        repo: S.str('Repository as "owner/repo".', { minLength: 3, maxLength: 200 }),
        title: S.str('Issue title.', { minLength: 1, maxLength: 200 }),
        body: S.str('Issue body (markdown).', { maxLength: 20_000 }),
      },
      ['repo', 'title', 'body'],
    ),
    needsApproval: true,
    precheck(args, ctx) {
      if (!ctx.githubToken) return 'Creating GitHub issues requires a Personal Access Token. Ask the owner to add one in /settings first.';
      try {
        parseRepoInput(String(args.repo ?? ''));
      } catch (error) {
        return error instanceof Error ? error.message : 'Invalid repository.';
      }
      return null;
    },
    approvalSummary(args) {
      return `Create a GitHub issue in ${String(args.repo ?? '')}: "${clip(String(args.title ?? ''), 140)}"`;
    },
    async approvalPreview(args) {
      return clip(String(args.body ?? ''), 700) || '(empty body)';
    },
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const created = await client(ctx).createIssue(owner, repo, String(args.title ?? ''), String(args.body ?? ''));
      return { ok: true, content: `Created issue #${created.number} in ${owner}/${repo}: ${created.url}`, summary: `Created issue #${created.number}` };
    },
  },
  {
    name: 'github_put_file',
    group: 'GitHub',
    description: 'Create or update a file on a GitHub repository (creates a commit). Requires a saved GitHub token and explicit owner approval.',
    parameters: objectSchema(
      {
        repo: S.str('Repository as "owner/repo".', { minLength: 3, maxLength: 200 }),
        path: S.str('File path inside the repository.', { minLength: 1, maxLength: 300 }),
        content: S.str('Full new file content (UTF-8 text, max 100 KB).', { maxLength: 100_000 }),
        message: S.str('Commit message.', { minLength: 1, maxLength: 200 }),
        branch: S.str('Optional target branch (defaults to the repository default branch).', { maxLength: 100 }),
      },
      ['repo', 'path', 'content', 'message'],
    ),
    needsApproval: true,
    precheck(args, ctx) {
      if (!ctx.githubToken) return 'Writing files to GitHub requires a Personal Access Token. Ask the owner to add one in /settings first.';
      try {
        parseRepoInput(String(args.repo ?? ''));
        validateRepoPath(String(args.path ?? ''));
      } catch (error) {
        return error instanceof Error ? error.message : 'Invalid repository or path.';
      }
      return null;
    },
    approvalSummary(args) {
      const branch = typeof args.branch === 'string' && args.branch.trim() ? ` on branch ${args.branch.trim()}` : '';
      return `Push file "${String(args.path ?? '')}" to ${String(args.repo ?? '')}${branch} — commit: "${clip(String(args.message ?? ''), 120)}"`;
    },
    async approvalPreview(args) {
      return `Content preview (${String(args.content ?? '').length} chars):\n${clip(String(args.content ?? ''), 500)}`;
    },
    async execute(args, ctx) {
      const { owner, repo } = parseRepoInput(String(args.repo ?? ''));
      const path = validateRepoPath(String(args.path ?? ''));
      const branch = typeof args.branch === 'string' && args.branch.trim() ? args.branch.trim() : undefined;
      const res = await client(ctx).putFile(owner, repo, path, String(args.content ?? ''), String(args.message ?? 'Update file'), branch);
      return { ok: true, content: `Committed ${path} to ${owner}/${repo}${branch ? `@${branch}` : ''} · commit ${res.commit.slice(0, 7)} · ${res.url}`, summary: `Pushed ${path}` };
    },
  },
];

// Keep imports referenced (used by type inference helpers above).
void listFileRows;
void WorkspaceError;
void GitHubError;
