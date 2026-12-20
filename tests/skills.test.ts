import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSkillMd, parseSkillBundle, SkillParseError, splitFrontmatter } from '../src/skills/parser.js';
import { BUILTIN_SKILLS, BUILTIN_SKILL_SLUGS } from '../src/skills/builtin.js';
import {
  builtinSkillStatements,
  deleteSkill,
  describeSkillSource,
  findSkillBySlugOrName,
  getSkill,
  installFromGitHub,
  installManualSkill,
  listSkills,
  parseInstallSpec,
  restoreBuiltinSkill,
  rowFiles,
  rowTools,
  rowTriggers,
  sanitizeFiles,
  sanitizeSkillTools,
  setSkillFlag,
  SkillError,
  updateSkill,
} from '../src/skills/manager.js';
import { installFetch, jsonResponse, textResponse, createHarness } from './helpers/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const VALID_SKILL = `---
name: Release Notes Writer
description: Turns merged pull requests into tidy release notes.
version: 1.2.0
allowed-tools: [file_read, file_search, made_up_tool]
triggers:
  - release notes, changelog
  - انتشار
metadata:
  author: someone
---
# Release Notes Writer

Group changes into Added / Changed / Fixed sections.
`;

const SECOND_SKILL = `---
name: beta-helper
description: A second helper skill.
tools: file_read file_write
---
Follow the beta checklist.
`;

describe('SKILL.md parser', () => {
  it('parses frontmatter, body, tools and triggers', () => {
    const meta = parseSkillMd(VALID_SKILL);
    expect(meta.name).toBe('release-notes-writer');
    expect(meta.slug).toBe('release-notes-writer');
    expect(meta.description).toBe('Turns merged pull requests into tidy release notes.');
    expect(meta.version).toBe('1.2.0');
    expect(meta.tools).toEqual(['file_read', 'file_search', 'made_up_tool']);
    expect(meta.triggers).toEqual(['release notes', 'changelog', 'انتشار']);
    expect(meta.instructions).toContain('Group changes into Added / Changed / Fixed');
    expect(meta.frontmatter.author).toBeUndefined();
    expect((meta.frontmatter.metadata as any).author).toBe('someone');
  });

  it('handles CRLF, BOM, fallback names and derived descriptions', () => {
    const raw = '\uFEFF---\r\nname: ""\r\ntools: read_file\r\n---\r\n\r\n# Heading\r\nUseful body text for the skill.\r\n';
    const meta = parseSkillMd(raw, { fallbackName: 'Folder Skill' });
    expect(meta.name).toBe('folder-skill');
    expect(meta.tools).toEqual(['read_file']);
    expect(meta.description).toBe('Heading Useful body text for the skill.');
    expect(splitFrontmatter('---\na: 1\n---\nbody').body).toBe('body');
  });

  it('rejects malformed skills with clear errors', () => {
    expect(() => parseSkillMd('no frontmatter')).toThrow(SkillParseError);
    expect(() => parseSkillMd('---\nname: x\n')).toThrow(/closing/);
    expect(() => parseSkillMd('---\nname: [unclosed\n---\nbody')).toThrow(/Invalid YAML/);
    expect(() => parseSkillMd('---\nname: ""\n---\n')).toThrow(SkillParseError);
    expect(() => parseSkillMd('---\nname: ok\n---\n   ')).toThrow(/description/);
    expect(() => parseSkillMd('---\nname: ' + 'x'.repeat(80) + '\ndescription: d\n---\nbody')).toThrow(/64 characters/);
    expect(() => parseSkillMd('---\nname: big\ndescription: d\n---\n' + 'x'.repeat(61_000))).toThrow(/60 KB/);
  });

  it('parseSkillBundle requires a SKILL.md entry', () => {
    const parsed = parseSkillBundle(
      [
        { path: 'docs/notes.md', content: 'notes' },
        { path: 'SKILL.md', content: VALID_SKILL },
      ],
      'fallback',
    );
    expect(parsed.slug).toBe('release-notes-writer');
    expect(parsed.files).toHaveLength(2);
    expect(() => parseSkillBundle([{ path: 'README.md', content: 'x' }])).toThrow(/no SKILL.md/i);
  });
});

describe('skill sanitization', () => {
  it('drops unknown tools and warns', () => {
    const filtered = sanitizeSkillTools(['file_read', 'nope', 'web_fetch']);
    expect(filtered.tools).toEqual(['file_read', 'web_fetch']);
    expect(filtered.warnings[0]).toMatch(/nope/);
    const allUnknown = sanitizeSkillTools(['nope', 'also_nope']);
    expect(allUnknown.tools).toBeNull();
    expect(allUnknown.warnings.join(' ')).toMatch(/does not restrict/i);
    expect(sanitizeSkillTools(null)).toEqual({ tools: null, warnings: [] });
  });

  it('sanitizes bundle files: traversal, size caps and SKILL.md normalization', () => {
    const files = sanitizeFiles([
      { path: '../evil.md', content: 'bad' },
      { path: 'sub/SKILL.md', content: 'entry' },
      { path: 'big.txt', content: 'x'.repeat(5000) },
    ]);
    expect(files.some((f) => f.path.includes('..'))).toBe(false);
    expect(files[0]).toEqual({ path: 'SKILL.md', content: 'entry' });
    expect(files.find((f) => f.path === 'big.txt')!.content.length).toBe(5000);
  });
});

describe('install spec parsing', () => {
  it('parses shorthand and GitHub URLs', () => {
    expect(parseInstallSpec('acme/skills')).toEqual({ owner: 'acme', repo: 'skills', path: '', ref: null });
    expect(parseInstallSpec('acme/skills/skills/alpha@v2')).toEqual({ owner: 'acme', repo: 'skills', path: 'skills/alpha', ref: 'v2' });
    expect(parseInstallSpec('acme/skills.git')).toEqual({ owner: 'acme', repo: 'skills', path: '', ref: null });
    expect(parseInstallSpec('https://github.com/acme/skills/tree/main/skills/alpha')).toEqual({
      owner: 'acme',
      repo: 'skills',
      path: 'skills/alpha',
      ref: 'main',
    });
    expect(parseInstallSpec('https://github.com/acme/skills/blob/main/skills/alpha/SKILL.md')).toEqual({
      owner: 'acme',
      repo: 'skills',
      path: 'skills/alpha',
      ref: 'main',
    });
    expect(parseInstallSpec('github.com/acme/skills')).toEqual({ owner: 'acme', repo: 'skills', path: '', ref: null });
  });

  it('rejects unsafe or malformed specs', () => {
    for (const bad of ['', 'onlyowner', 'https://gitlab.com/a/b', 'acme/skills/../secrets', 'bad owner/repo', '-bad/repo', 'acme/skills/path with space']) {
      expect(() => parseInstallSpec(bad), bad).toThrow(SkillError);
    }
  });
});

describe('built-in, manual and GitHub skills in D1', () => {
  it('seeds built-in skills during bootstrap and exposes their metadata', async () => {
    const h = await createHarness();
    const rows = await listSkills(h.db, h.ownerId);
    expect(rows.length).toBeGreaterThanOrEqual(BUILTIN_SKILL_SLUGS.length);
    const builtins = rows.filter((r) => r.source === 'builtin');
    expect(builtins.map((r) => r.id).sort()).toEqual([...BUILTIN_SKILL_SLUGS].sort());
    for (const slug of BUILTIN_SKILL_SLUGS) {
      const row = await getSkill(h.db, h.ownerId, slug);
      expect(row, slug).toBeTruthy();
      expect(row!.enabled).toBe(1);
      expect(row!.instructions.length).toBeGreaterThan(40);
      expect(rowFiles(row!).length).toBeGreaterThanOrEqual(1);
      expect(describeSkillSource(row!)).toBe('built-in');
    }
    // Built-ins with a tool list only reference real tools.
    for (const def of BUILTIN_SKILLS) {
      const row = await getSkill(h.db, h.ownerId, def.slug);
      const tools = rowTools(row!);
      if (tools) expect(tools.every((t) => sanitizeSkillTools([t]).tools?.includes(t))).toBe(true);
      expect(Array.isArray(rowTriggers(row!))).toBe(true);
    }
  });

  it('restores/updates built-in skills without touching enabled flags', async () => {
    const h = await createHarness();
    const slug = BUILTIN_SKILL_SLUGS[0]!;
    await setSkillFlag(h.db, h.ownerId, slug, 'enabled', false);
    await h.db.run('UPDATE skills SET instructions = ? WHERE owner_id = ? AND id = ?', 'tampered', h.ownerId, slug);
    const skill = (await getSkill(h.db, h.ownerId, slug))!;
    const msg = await updateSkill({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, skill, budget: h.budget, token: null });
    expect(msg).toMatch(/Restored built-in/);
    const restored = (await getSkill(h.db, h.ownerId, slug))!;
    expect(restored.instructions).not.toBe('tampered');
    expect(restored.enabled).toBe(0); // flag preserved
    expect(await restoreBuiltinSkill(h.db, h.ownerId, 'does-not-exist')).toBe(false);
    // builtinSkillStatements can re-seed overwriting definitions.
    await h.db.batch(builtinSkillStatements(h.db, h.ownerId, true));
    expect((await getSkill(h.db, h.ownerId, slug))!.instructions).not.toBe('tampered');
  });

  it('installs manual SKILL.md text, updates it and finds it by name', async () => {
    const h = await createHarness();
    const first = await installManualSkill(h.db, h.ownerId, VALID_SKILL);
    expect(first.skill).toMatchObject({ name: 'release-notes-writer', updated: false, fileCount: 1 });
    expect(first.skill.tools).toEqual(['file_read', 'file_search']);
    expect(first.skill.warnings.join(' ')).toMatch(/made_up_tool/);
    const row = await findSkillBySlugOrName(h.db, h.ownerId, 'release notes writer');
    expect(row?.source).toBe('manual');
    expect(row?.id).toBe('release-notes-writer');
    expect(describeSkillSource(row!)).toBe('manual (D1)');

    const second = await installManualSkill(h.db, h.ownerId, VALID_SKILL.replace('1.2.0', '2.0.0'));
    expect(second.skill.updated).toBe(true);
    expect((await getSkill(h.db, h.ownerId, 'release-notes-writer'))?.version).toBe('2.0.0');
    expect(rowTools((await getSkill(h.db, h.ownerId, 'release-notes-writer'))!)).toEqual(['file_read', 'file_search']);

    await expect(installManualSkill(h.db, h.ownerId, 'bad text')).rejects.toThrow(SkillError);
    const manual = (await getSkill(h.db, h.ownerId, 'release-notes-writer'))!;
    await expect(updateSkill({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, skill: manual, budget: h.budget, token: null })).rejects.toThrow(/Manual, uploaded and agent-created/);
  });

  it('installs skills from a public GitHub repository and updates them by commit', async () => {
    const h = await createHarness({ GITHUB_API_BASE: 'https://gh.test', GITHUB_RAW_BASE: 'https://raw.test' });
    const commit = '1111111111111111111111111111111111111111';
    let version = '1.2.0';
    const skillsOnRaw: Record<string, () => string> = {
      [`/acme/skills/${commit}/skills/alpha/SKILL.md`]: () => VALID_SKILL.replace('1.2.0', version),
      [`/acme/skills/${commit}/skills/alpha/reference.md`]: () => '# Reference\nDetails.',
      [`/acme/skills/${commit}/skills/beta/SKILL.md`]: () => SECOND_SKILL,
      [`/acme/skills/${commit}/skills/beta/ignore.bin`]: () => 'binary-ish',
    };
    const rawCalls: string[] = [];
    installFetch([
      async (call) => {
        const u = new URL(call.url);
        if (u.origin === 'https://gh.test' && u.pathname === '/repos/acme/skills') {
          return jsonResponse({ full_name: 'acme/skills', default_branch: 'main', owner: { login: 'acme' } });
        }
        if (u.origin === 'https://gh.test' && u.pathname === '/repos/acme/skills/commits/main') {
          return jsonResponse({ sha: commit });
        }
        if (u.origin === 'https://gh.test' && u.pathname === `/repos/acme/skills/git/trees/${commit}`) {
          return jsonResponse({
            truncated: false,
            tree: [
              { path: 'skills/alpha/SKILL.md', type: 'blob', size: 400, sha: 'a1' },
              { path: 'skills/alpha/reference.md', type: 'blob', size: 20, sha: 'a2' },
              { path: 'skills/beta/SKILL.md', type: 'blob', size: 120, sha: 'b1' },
              { path: 'skills/beta/ignore.bin', type: 'blob', size: 20, sha: 'b2' },
              { path: 'skills', type: 'tree', sha: 't1' },
            ],
          });
        }
        if (u.origin === 'https://raw.test') {
          rawCalls.push(u.pathname);
          const body = skillsOnRaw[u.pathname];
          return body ? textResponse(body()) : textResponse('not found', 404);
        }
        return undefined;
      },
    ]);

    const result = await installFromGitHub({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, rawSpec: 'acme/skills', budget: h.budget, token: null });
    expect(result.repo).toBe('acme/skills');
    expect(result.commit).toBe(commit);
    expect(result.skills.map((s) => s.name).sort()).toEqual(['beta-helper', 'release-notes-writer']);
    expect(rawCalls).not.toContain(`/acme/skills/${commit}/skills/beta/ignore.bin`);
    expect(rawCalls).toContain(`/acme/skills/${commit}/skills/alpha/reference.md`);

    const alpha = (await getSkill(h.db, h.ownerId, 'release-notes-writer'))!;
    expect(alpha.source).toBe('github');
    expect(alpha.source_commit).toBe(commit);
    expect(alpha.source_ref).toBe(`acme/skills/skills/alpha@main`);
    expect(alpha.version).toBe('1.2.0');
    expect(rowTools(alpha)).toEqual(['file_read', 'file_search']);
    expect(rowFiles(alpha).map((f) => f.path).sort()).toEqual(['SKILL.md', 'reference.md']);
    expect(describeSkillSource(alpha)).toBe('acme/skills/skills/alpha@main');

    // Update: a new commit changes the skill content.
    version = '3.0.0';
    const updateCommit = '2222222222222222222222222222222222222222';
    skillsOnRaw[`/acme/skills/${updateCommit}/skills/alpha/SKILL.md`] = () => VALID_SKILL.replace('1.2.0', version);
    skillsOnRaw[`/acme/skills/${updateCommit}/skills/alpha/reference.md`] = () => '# Reference\nDetails.';
    installFetch([
      async (call) => {
        const u = new URL(call.url);
        if (u.pathname === '/repos/acme/skills') return jsonResponse({ full_name: 'acme/skills', default_branch: 'main' });
        if (u.pathname === '/repos/acme/skills/commits/main') return jsonResponse({ sha: updateCommit });
        if (u.pathname === `/repos/acme/skills/git/trees/${updateCommit}`) {
          return jsonResponse({
            tree: [
              { path: 'skills/alpha/SKILL.md', type: 'blob', size: 400 },
              { path: 'skills/alpha/reference.md', type: 'blob', size: 20 },
              { path: 'skills/beta/SKILL.md', type: 'blob', size: 120 },
            ],
          });
        }
        if (u.origin === 'https://raw.test') {
          const body = skillsOnRaw[u.pathname];
          return body ? textResponse(body()) : textResponse('not found', 404);
        }
        return undefined;
      },
    ]);
    const message = await updateSkill({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, skill: alpha, budget: h.budget, token: null });
    expect(message).toMatch(/Updated "release-notes-writer"/);
    const updated = (await getSkill(h.db, h.ownerId, 'release-notes-writer'))!;
    expect(updated.version).toBe('3.0.0');
    expect(updated.source_commit).toBe(updateCommit);
    expect((await getSkill(h.db, h.ownerId, 'beta-helper'))!.source_commit).toBe(commit); // untouched
  });

  it('installs a single subdirectory skill and reports missing skills clearly', async () => {
    const h = await createHarness({ GITHUB_API_BASE: 'https://gh.test', GITHUB_RAW_BASE: 'https://raw.test' });
    const commit = 'abcabcabcabcabcabcabcabcabcabcabcabcabca';
    installFetch([
      async (call) => {
        const u = new URL(call.url);
        if (u.pathname === '/repos/acme/skills') return jsonResponse({ full_name: 'acme/skills', default_branch: 'main' });
        if (u.pathname === '/repos/acme/skills/commits/main') return jsonResponse({ sha: commit });
        if (u.pathname === `/repos/acme/skills/git/trees/${commit}`) {
          return jsonResponse({ tree: [{ path: 'skills/beta/SKILL.md', type: 'blob', size: 120 }] });
        }
        if (u.origin === 'https://raw.test') return textResponse(SECOND_SKILL);
        return undefined;
      },
    ]);
    const result = await installFromGitHub({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, rawSpec: 'acme/skills/skills/beta', budget: h.budget, token: null });
    expect(result.skills.map((s) => s.name)).toEqual(['beta-helper']);
    expect((await getSkill(h.db, h.ownerId, 'beta-helper'))?.source_ref).toBe('acme/skills/skills/beta@main');

    await expect(
      installFromGitHub({ db: h.db, cfg: h.cfg, ownerId: h.ownerId, rawSpec: 'acme/skills/skills/missing', budget: h.budget, token: null }),
    ).rejects.toThrow(/No SKILL.md found at "skills\/missing".*Available skills: skills\/beta\/SKILL.md/s);
  });

  it('flags, deletion and builtin protection helpers work', async () => {
    const h = await createHarness();
    await installManualSkill(h.db, h.ownerId, SECOND_SKILL);
    expect(await setSkillFlag(h.db, h.ownerId, 'beta-helper', 'enabled', false)).toBe(true);
    expect((await getSkill(h.db, h.ownerId, 'beta-helper'))?.enabled).toBe(0);
    expect(await setSkillFlag(h.db, h.ownerId, 'nope', 'enabled', true)).toBe(false);
    expect(await deleteSkill(h.db, h.ownerId, 'beta-helper')).toBe(true);
    expect(await getSkill(h.db, h.ownerId, 'beta-helper')).toBeNull();
    expect(await setSkillFlag(h.db, h.ownerId, 'beta-helper', 'auto_activate', true)).toBe(false);
  });
});
