import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness } from './helpers/harness.js';
import {
  bulkImportFiles,
  createProject,
  deleteFile,
  deleteProject,
  editFile,
  findProject,
  getChange,
  getFileRow,
  getProject,
  listChanges,
  listFileRows,
  listProjects,
  MAX_FILE_BYTES,
  normalizeProjectPath,
  patchFile,
  projectStats,
  putFile,
  searchFiles,
  sliceFileLines,
  validateProjectName,
  WorkspaceError,
} from '../src/workspace/service.js';
import { buildUnifiedDiff } from '../src/core/diff.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('workspace path and name validation', () => {
  it('normalizes safe relative paths (including Persian names)', () => {
    expect(normalizeProjectPath('src\\index.ts')).toBe('src/index.ts');
    expect(normalizeProjectPath('./docs//guide.md')).toBe('docs/guide.md');
    expect(normalizeProjectPath('  notes/راهنما.md ')).toBe('notes/راهنما.md');
    expect(normalizeProjectPath('a/b/c(1).txt')).toBe('a/b/c(1).txt');
  });

  it('rejects traversal and unsafe paths', () => {
    for (const bad of ['', '/etc/passwd', 'C:\\Windows\\x', 'a/../b', '../x', 'a//..', 'foo;bar.txt', 'a/"b".txt', 'bad.', 'lead /x', 'x'.repeat(201)]) {
      expect(() => normalizeProjectPath(bad), bad).toThrow(WorkspaceError);
    }
    expect(() => normalizeProjectPath(`${'a'.repeat(81)}/b.txt`)).toThrow(WorkspaceError);
  });

  it('validates project names', () => {
    expect(validateProjectName('  My   Project  ')).toBe('My Project');
    expect(() => validateProjectName('   ')).toThrow(WorkspaceError);
    expect(() => validateProjectName('x'.repeat(61))).toThrow(WorkspaceError);
    expect(() => validateProjectName('bad\u0001name')).toThrow(WorkspaceError);
  });
});

describe('projects and files lifecycle', () => {
  it('creates, finds and dedupes projects', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Demo App', description: 'A demo' });
    expect(project.id).toMatch(/^prj_/);
    expect(project.name).toBe('Demo App');
    expect((await listProjects(h.db, h.ownerId)).map((p) => p.id)).toEqual([project.id]);
    expect((await getProject(h.db, h.ownerId, project.id))?.name).toBe('Demo App');
    expect((await findProject(h.db, h.ownerId, 'demo'))?.id).toBe(project.id);
    expect((await findProject(h.db, h.ownerId, 'nope'))).toBeNull();
    await expect(createProject(h.db, h.ownerId, { name: 'demo app' })).rejects.toThrow(/already exists/i);
  });

  it('creates, updates, no-ops identical content and records diffs', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Files' });

    const created = await putFile({
      db: h.db,
      ownerId: h.ownerId,
      project,
      rawPath: 'src/app.ts',
      content: 'const a = 1;\nconst b = 2;\n',
      action: 'create',
      source: 'agent',
    });
    expect(created).toMatchObject({ changed: true, action: 'create', path: 'src/app.ts', added: 2, removed: 0 });
    expect(created.changeId).toBeTruthy();
    expect(created.diff).toContain('+const a = 1;');

    const unchanged = await putFile({
      db: h.db,
      ownerId: h.ownerId,
      project,
      rawPath: 'src/app.ts',
      content: 'const a = 1;\nconst b = 2;\n',
      action: 'update',
      source: 'agent',
    });
    expect(unchanged).toMatchObject({ changed: false, action: 'none', changeId: null });

    const updated = await putFile({
      db: h.db,
      ownerId: h.ownerId,
      project,
      rawPath: 'src/app.ts',
      content: 'const a = 1;\nconst b = 3;\nconst c = 4;\n',
      action: 'update',
      source: 'agent',
    });
    expect(updated).toMatchObject({ changed: true, action: 'update', added: 2, removed: 1 });
    expect(updated.diff).toContain('-const b = 2;');
    expect(updated.diff).toContain('+const b = 3;');

    const row = await getFileRow(h.db, project.id, 'src/app.ts');
    expect(row?.content).toBe('const a = 1;\nconst b = 3;\nconst c = 4;\n');
    expect(row?.size).toBe(Buffer.byteLength(row!.content));

    const changes = await listChanges(h.db, project.id, 10);
    expect(changes.map((c) => c.action)).toEqual(['update', 'create']);
    const single = await listChanges(h.db, project.id, 10, 'src/app.ts');
    expect(single).toHaveLength(2);

    const change = await getChange(h.db, h.ownerId, updated.changeId!);
    expect(change?.path).toBe('src/app.ts');
    expect(change?.old_content).toContain('const b = 2;');
    expect(change?.new_content).toContain('const b = 3;');
    // Changes are owner-scoped.
    expect(await getChange(h.db, 'someone-else', updated.changeId!)).toBeNull();

    const stats = await projectStats(h.db, project.id);
    expect(stats).toEqual({ files: 1, bytes: row!.size, changes: 2 });
  });

  it('rejects oversized files and reports file listing/slicing', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Big' });
    await expect(
      putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'big.txt', content: 'x'.repeat(MAX_FILE_BYTES + 1), action: 'create', source: 'user' }),
    ).rejects.toThrow(/too large/i);

    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'b.txt', content: 'one\ntwo\nthree\nfour', action: 'create', source: 'user' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a/inner.txt', content: 'alpha', action: 'create', source: 'user' });
    expect((await listFileRows(h.db, project.id)).map((f) => f.path)).toEqual(['a/inner.txt', 'b.txt']);
    expect((await listFileRows(h.db, project.id, 'a/')).map((f) => f.path)).toEqual(['a/inner.txt']);
    expect(sliceFileLines('one\ntwo\nthree\nfour', 2, 3)).toEqual({ text: 'two\nthree', totalLines: 4, startLine: 2, endLine: 3 });
    expect(sliceFileLines('one\ntwo', 5)).toEqual({ text: 'two', totalLines: 2, startLine: 2, endLine: 2 });
  });

  it('edits via unique replacement and replace_all', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Edit' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', content: 'foo bar foo baz\n', action: 'create', source: 'agent' });

    await expect(
      editFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', oldText: 'foo', newText: 'qux', source: 'agent' }),
    ).rejects.toThrow(/occurs 2 times/);
    await expect(
      editFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', oldText: 'missing', newText: 'x', source: 'agent' }),
    ).rejects.toThrow(/not found/i);
    await expect(
      editFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'nope.txt', oldText: 'a', newText: 'b', source: 'agent' }),
    ).rejects.toThrow(/File not found/);

    const one = await editFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', oldText: 'foo bar', newText: 'FOO BAR', source: 'agent' });
    expect(one.changed).toBe(true);
    expect(one.action).toBe('edit');
    expect((await getFileRow(h.db, project.id, 'a.txt'))?.content).toBe('FOO BAR foo baz\n');

    const all = await editFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', oldText: 'foo', newText: 'qux', replaceAll: true, source: 'agent' });
    expect(all.changed).toBe(true);
    expect((await getFileRow(h.db, project.id, 'a.txt'))?.content).toBe('FOO BAR qux baz\n');
  });

  it('applies unified patches and rejects mismatched patches', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Patch' });
    const original = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'p.txt', content: original, action: 'create', source: 'agent' });

    const diff = buildUnifiedDiff(original, 'line 1\nline two\nline 3\nline 4\nline 5\nline 6\n');
    const patched = await patchFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'p.txt', patch: diff.unified, source: 'agent' });
    expect(patched.changed).toBe(true);
    expect(patched.action).toBe('patch');
    expect((await getFileRow(h.db, project.id, 'p.txt'))?.content).toBe('line 1\nline two\nline 3\nline 4\nline 5\nline 6\n');

    const badPatch = '--- a/p.txt\n+++ b/p.txt\n@@ -1,2 +1,2 @@\n not a real line\n-line 1\n+line X\n';
    await expect(patchFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'p.txt', patch: badPatch, source: 'agent' })).rejects.toThrow(/Patch failed/);
    await expect(patchFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'missing.txt', patch: diff.unified, source: 'agent' })).rejects.toThrow(
      /File not found/,
    );
    // A brand-new file can be created from an empty-file patch.
    const createPatch = buildUnifiedDiff('', 'created by patch\n');
    const created = await patchFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'new.txt', patch: createPatch.unified, source: 'agent' });
    expect(created.action).toBe('create');
    expect((await getFileRow(h.db, project.id, 'new.txt'))?.content).toBe('created by patch\n');
  });

  it('deletes files with an audit change entry', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Del' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'x.txt', content: 'bye\n', action: 'create', source: 'agent' });
    const removed = await deleteFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'x.txt', source: 'agent' });
    expect(removed.path).toBe('x.txt');
    expect(await getFileRow(h.db, project.id, 'x.txt')).toBeNull();
    const changes = await listChanges(h.db, project.id, 10);
    expect(changes[0]?.action).toBe('delete');
    await expect(deleteFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'x.txt', source: 'agent' })).rejects.toThrow(/File not found/);
  });

  it('searches file contents and paths case-insensitively', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Search' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'src/Handler.ts', content: 'export function HandleRequest() {\n  return "needle";\n}\n', action: 'create', source: 'agent' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'docs/needle-guide.md', content: 'no match inside\n', action: 'create', source: 'agent' });

    const hits = await searchFiles(h.db, project.id, 'needle');
    expect(hits.map((x) => x.path).sort()).toEqual(['docs/needle-guide.md', 'src/Handler.ts']);
    const contentHit = hits.find((x) => x.path === 'src/Handler.ts')!;
    expect(contentHit.line).toBe(2);
    expect(contentHit.snippet).toContain('needle');

    const pathHit = hits.find((x) => x.path === 'docs/needle-guide.md')!;
    expect(pathHit.inPath).toBe(true);
    expect(pathHit.snippet).toContain('match in file path');

    expect((await searchFiles(h.db, project.id, 'handle')).map((x) => x.path)).toEqual(['src/Handler.ts']);
    expect((await searchFiles(h.db, project.id, 'handle', 'docs/')).length).toBe(0);
    await expect(searchFiles(h.db, project.id, '   ')).rejects.toThrow(WorkspaceError);
    await expect(searchFiles(h.db, project.id, 'x'.repeat(201))).rejects.toThrow(/too long/);
  });

  it('bulk-imports files while skipping unsafe/oversized/duplicate entries', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Import' });
    const result = await bulkImportFiles({
      db: h.db,
      ownerId: h.ownerId,
      project,
      files: [
        { path: 'README.md', content: '# Imported' },
        { path: 'src/main.ts', content: 'export {};\n' },
        { path: 'src/main.ts', content: 'duplicate' },
        { path: '../escape.txt', content: 'bad' },
        { path: '.git/config', content: 'bad' },
        { path: 'huge.txt', content: 'x'.repeat(MAX_FILE_BYTES + 1) },
        { path: 'empty.txt', content: '' },
      ],
      source: 'github_import',
      summary: 'Imported demo/repo',
      updateProject: { github_repo: 'demo/repo', source_url: 'https://github.com/demo/repo', description: 'Imported repo' },
    });
    expect(result.imported).toBe(3);
    expect(result.skipped).toBe(4);
    expect((await listFileRows(h.db, project.id)).map((f) => f.path)).toEqual(['README.md', 'empty.txt', 'src/main.ts']);
    const refreshed = await getProject(h.db, h.ownerId, project.id);
    expect(refreshed?.github_repo).toBe('demo/repo');
    expect(refreshed?.description).toBe('Imported repo');
    const changes = await listChanges(h.db, project.id, 5);
    expect(changes[0]?.source).toBe('github_import');
    expect(changes[0]?.summary).toContain('3 files');
  });

  it('deleting a project cleans up files, changes, settings and sessions', async () => {
    const h = await createHarness();
    const project = await createProject(h.db, h.ownerId, { name: 'Cleanup' });
    await putFile({ db: h.db, ownerId: h.ownerId, project, rawPath: 'a.txt', content: 'a', action: 'create', source: 'agent' });
    const now = new Date().toISOString();
    await h.db.run('UPDATE settings SET active_project_id = ? WHERE owner_id = ?', project.id, h.ownerId);
    await h.db.run(
      `INSERT INTO sessions (id, owner_id, title, agent_id, project_id, active_skills, summary_upto, message_count, archived, created_at, updated_at)
       VALUES ('s_test', ?, 'T', 'general', ?, '[]', 0, 0, 0, ?, ?)`,
      h.ownerId,
      project.id,
      now,
      now,
    );
    await deleteProject(h.db, h.ownerId, project.id);
    expect(await getProject(h.db, h.ownerId, project.id)).toBeNull();
    expect(await listFileRows(h.db, project.id)).toEqual([]);
    expect(await listChanges(h.db, project.id)).toEqual([]);
    const settings = await h.db.first<{ active_project_id: string | null }>('SELECT active_project_id FROM settings WHERE owner_id = ?', h.ownerId);
    expect(settings?.active_project_id).toBeNull();
    const session = await h.db.first<{ project_id: string | null }>("SELECT project_id FROM sessions WHERE id = 's_test'");
    expect(session?.project_id).toBeNull();
  });
});
