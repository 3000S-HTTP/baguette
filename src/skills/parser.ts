import { parse as parseYaml } from 'yaml';
import { slugify } from '../core/text.js';
import type { SkillFile } from '../db/types.js';

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillParseError';
  }
}

export type SkillMeta = {
  name: string;
  slug: string;
  description: string;
  version: string | null;
  tools: string[] | null;
  triggers: string[];
  frontmatter: Record<string, unknown>;
  instructions: string;
};

function toStringList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value
      .flatMap((v) => (typeof v === 'string' || typeof v === 'number' ? [String(v)] : []))
      .map((v) => v.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeToolList(values: string[]): string[] | null {
  const cleaned = Array.from(
    new Set(
      values
        .map((v) => v.trim().toLowerCase())
        .filter((v) => /^[a-z][a-z0-9_]{1,48}$/.test(v)),
    ),
  );
  return cleaned.length ? cleaned : null;
}

function normalizeTriggers(values: string[]): string[] {
  return Array.from(
    new Set(
      values
        .flatMap((v) => v.split(/[,،]/))
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length >= 2 && v.length <= 60),
    ),
  ).slice(0, 16);
}

/** Splits YAML frontmatter from the markdown body. */
export function splitFrontmatter(content: string): { yamlText: string; body: string } {
  const text = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!text.startsWith('---\n') && text.trim() !== '---') {
    throw new SkillParseError('SKILL.md must start with YAML frontmatter delimited by --- lines.');
  }
  const lines = text.split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---' || lines[i] === '...') {
      end = i;
      break;
    }
  }
  if (end < 0) throw new SkillParseError('SKILL.md frontmatter is missing its closing --- line.');
  return {
    yamlText: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n').replace(/^\n+/, ''),
  };
}

function deriveDescription(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`\-\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, 220);
}

/** Parses an OpenCode-style SKILL.md file (YAML frontmatter + markdown instructions). */
export function parseSkillMd(content: string, opts: { fallbackName?: string } = {}): SkillMeta {
  if (content.length > 200_000) throw new SkillParseError('SKILL.md is larger than 200 KB.');
  const { yamlText, body } = splitFrontmatter(content);
  let data: unknown;
  try {
    data = parseYaml(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n')[0] : 'invalid YAML';
    throw new SkillParseError(`Invalid YAML frontmatter: ${message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SkillParseError('YAML frontmatter must be a mapping of fields.');
  }
  const fm = data as Record<string, unknown>;
  const rawName = typeof fm.name === 'string' && fm.name.trim() ? fm.name.trim() : opts.fallbackName?.trim() || '';
  const slug = slugify(rawName, 40);
  if (!slug) throw new SkillParseError('Skill needs a name in frontmatter (for example: name: web-research).');
  if (rawName && rawName.length > 64) throw new SkillParseError('Skill name must be at most 64 characters.');

  const descriptionRaw =
    typeof fm.description === 'string'
      ? fm.description.replace(/\s+/g, ' ').trim()
      : typeof fm.description === 'number'
        ? String(fm.description)
        : '';
  const description = (descriptionRaw || deriveDescription(body)).slice(0, 1024);
  if (!description) throw new SkillParseError('Skill needs a description in frontmatter or a non-empty body.');

  const metadata = fm.metadata && typeof fm.metadata === 'object' && !Array.isArray(fm.metadata)
    ? (fm.metadata as Record<string, unknown>)
    : {};

  // OpenCode uses `allowed-tools` in some skills; community skills use `tools`. Accept both.
  const toolValues = [
    ...toStringList(fm['allowed-tools']),
    ...toStringList(fm.allowed_tools),
    ...toStringList(fm.tools),
    ...toStringList(metadata.tools),
    ...toStringList(metadata['allowed-tools']),
  ];
  const triggers = normalizeTriggers([
    ...toStringList(fm.triggers),
    ...toStringList(metadata.triggers),
  ]);
  const versionRaw = fm.version ?? metadata.version;
  const version = typeof versionRaw === 'string' || typeof versionRaw === 'number' ? String(versionRaw).slice(0, 40) : null;
  const instructions = body.trim();
  if (instructions.length > 60_000) throw new SkillParseError('Skill instructions are larger than 60 KB.');

  return {
    name: slug,
    slug,
    description,
    version,
    tools: normalizeToolList(toolValues),
    triggers,
    frontmatter: fm,
    instructions,
  };
}

export type ParsedSkillFile = SkillMeta & { files: SkillFile[] };

/** Parses a skill bundle where `files[0]` (path ending in SKILL.md) is the entry point. */
export function parseSkillBundle(files: SkillFile[], fallbackName?: string): ParsedSkillFile {
  const entry = files.find((f) => f.path === 'SKILL.md') ?? files.find((f) => f.path.toLowerCase().endsWith('skill.md'));
  if (!entry) throw new SkillParseError('Skill bundle has no SKILL.md file.');
  const meta = parseSkillMd(entry.content, { fallbackName });
  return { ...meta, files };
}
