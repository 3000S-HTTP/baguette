import { extractZipEntries, ZipError } from '../core/zip.js';

/** File type detection and text extraction for uploaded Telegram files (text/code + Office Open XML). */

export type ExtractedFile =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'office'; format: 'docx' | 'xlsx' | 'pptx'; text: string; truncated: boolean }
  | { kind: 'unsupported'; reason: string };

const MAX_EXTRACT_CHARS = 180_000;

export const MAX_MEDIA_BYTES = 1_200_000;

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'rst', 'log', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'svg', 'sql', 'graphql', 'gql',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'java', 'kt', 'kts', 'py', 'rb', 'php', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'hpp',
  'cs', 'swift', 'scala', 'lua', 'pl', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'dockerfile', 'makefile', 'gradle', 'properties',
  'vue', 'svelte', 'astro', 'dart', 'r', 'm', 'tex', 'bib', 'diff', 'patch', 'srt', 'vtt', 'gitignore', 'editorconfig',
]);

const TEXT_MIME_HINTS = /^(text\/|application\/(json|xml|javascript|x-javascript|x-typescript|typescript|x-yaml|yaml|toml|x-sh|x-httpd-php|x-python|x-ruby|x-shellscript|sql|graphql|ld\+json))/i;

const STRICT_TEXT_MIMES = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/x-yaml', 'application/yaml', 'application/toml', 'application/sql', 'application/graphql']);

export function extensionOf(fileName: string | null | undefined): string {
  const name = String(fileName ?? '').trim().toLowerCase();
  if (!name) return '';
  const base = name.split(/[\\/]/).pop() ?? '';
  if (base === 'dockerfile' || base === 'makefile') return base;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).slice(0, 16);
}

export function baseNameOf(fileName: string | null | undefined, fallback: string): string {
  const raw = String(fileName ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned.slice(0, 80) || fallback;
}

/** Classifies a file as text, Office XML or unsupported based on extension/MIME and binary sniffing. */
export function detectFileKind(fileName: string | null | undefined, mime: string | null | undefined, bytes: Uint8Array): 'text' | 'docx' | 'xlsx' | 'pptx' | 'unsupported' {
  const ext = extensionOf(fileName);
  const normalizedMime = String(mime ?? '').toLowerCase().split(';')[0]!.trim();
  if (ext === 'docx' || normalizedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (ext === 'xlsx' || normalizedMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (ext === 'pptx' || normalizedMime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (TEXT_MIME_HINTS.test(normalizedMime) && !STRICT_TEXT_MIMES.has(normalizedMime)) return 'text';
  if (isProbablyText(bytes)) return 'text';
  return 'unsupported';
}

/** Heuristic binary detection: rejects NUL bytes/control-heavy data, requires valid UTF-8 decoding. */
export function isProbablyText(bytes: Uint8Array): boolean {
  if (!bytes.length) return true;
  const sampleLen = Math.min(bytes.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i]!;
    if (b === 0) return false;
    if (b < 9 || (b > 13 && b < 32)) suspicious++;
  }
  if (suspicious / sampleLen > 0.02) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, sampleLen));
  } catch {
    return false;
  }
  return true;
}

export function decodeUtf8(bytes: Uint8Array): string {
  let text = new TextDecoder('utf-8').decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r\n?/g, '\n');
}

function capText(text: string): { text: string; truncated: boolean } {
  const cleaned = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned.length <= MAX_EXTRACT_CHARS) return { text: cleaned, truncated: false };
  return { text: `${cleaned.slice(0, MAX_EXTRACT_CHARS)}\n\n… [extracted text truncated]`, truncated: true };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlToText(xml: string, breaks: Record<string, string>): string {
  let out = '';
  // Keep only text nodes and convert configured tags into separators.
  const re = /<[^>]+>|[^<]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const token = m[0]!;
    if (token.startsWith('<')) {
      const tag = /^<\/?\s*([A-Za-z0-9_:.-]+)/.exec(token);
      const name = tag?.[1]?.toLowerCase() ?? '';
      if (/^<\//.test(token)) {
        const br = breaks[name];
        if (br) out += br;
      } else if (breaks[name] && (name === 'w:tab' || name === 'tab')) {
        out += breaks[name];
      }
    } else {
      out += decodeXmlEntities(token);
    }
  }
  return out;
}

async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const entries = await extractZipEntries(bytes, (name) => name === 'word/document.xml' || /^word\/(header|footer)\d*\.xml$/.test(name));
  const doc = entries.get('word/document.xml');
  if (!doc) throw new ZipError('This DOCX has no word/document.xml.');
  const xml = new TextDecoder('utf-8').decode(doc);
  // Paragraphs and breaks on the main document; tables use tabs/newlines naturally through w:tc/w:p.
  return xmlToText(xml, { 'w:p': '\n', 'w:tr': '\n', 'w:tc': '\t', 'w:tab': '\t', 'w:br': '\n', 'w:cr': '\n' });
}

async function extractPptxText(bytes: Uint8Array): Promise<string> {
  const entries = await extractZipEntries(bytes, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  const slides = Array.from(entries.keys())
    .map((name) => ({ name, index: Number(/(\d+)\.xml$/.exec(name)?.[1] ?? 0) }))
    .sort((a, b) => a.index - b.index);
  if (!slides.length) throw new ZipError('This PPTX has no slides.');
  const parts: string[] = [];
  for (const slide of slides) {
    const xml = new TextDecoder('utf-8').decode(entries.get(slide.name)!);
    const text = xmlToText(xml, { 'a:p': '\n', 'a:br': '\n' }).trim();
    if (text) parts.push(`## Slide ${slide.index}\n${text}`);
  }
  return parts.join('\n\n');
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const body = m[1]!;
    // Plain <t> text, ignoring phonetic runs (<rPh>).
    const cleaned = body.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
    let text = '';
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(cleaned)) !== null) text += decodeXmlEntities(tm[1]!);
    out.push(text);
  }
  return out;
}

function columnIndex(ref: string): number {
  const letters = /^([A-Z]+)/i.exec(ref)?.[1]?.toUpperCase() ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return Math.max(0, n - 1);
}

async function extractXlsxText(bytes: Uint8Array): Promise<string> {
  const entries = await extractZipEntries(
    bytes,
    (name) => name === 'xl/sharedStrings.xml' || name === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(name),
  );
  const sharedXml = entries.get('xl/sharedStrings.xml');
  const shared = sharedXml ? parseSharedStrings(new TextDecoder('utf-8').decode(sharedXml)) : [];
  const sheetNames = new Map<number, string>();
  const wb = entries.get('xl/workbook.xml');
  if (wb) {
    const wbXml = new TextDecoder('utf-8').decode(wb);
    const re = /<sheet\b[^>]*>/g;
    let m: RegExpExecArray | null;
    let idx = 1;
    while ((m = re.exec(wbXml)) !== null) {
      const tag = m[0];
      const name = /name="([^"]*)"/.exec(tag)?.[1];
      const sheetId = /sheetId="(\d+)"/.exec(tag)?.[1];
      if (name && sheetId) sheetNames.set(idx, decodeXmlEntities(name));
      idx++;
    }
  }
  const sheets = Array.from(entries.keys())
    .map((name) => ({ name, index: Number(/sheet(\d+)\.xml$/.exec(name)?.[1] ?? 0) }))
    .filter((s) => s.index > 0)
    .sort((a, b) => a.index - b.index);
  if (!sheets.length) throw new ZipError('This XLSX has no worksheets.');
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  for (const sheet of sheets) {
    const xml = decoder.decode(entries.get(sheet.name)!);
    const rows: string[] = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowBody = rm[1]!;
      const cells: string[] = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm: RegExpExecArray | null;
      let nextCol = 0;
      while ((cm = cellRe.exec(rowBody)) !== null) {
        const attrs = cm[1] ?? '';
        const inner = cm[2] ?? '';
        const ref = /\br="([A-Z]+\d+)"/i.exec(attrs)?.[1] ?? '';
        const col = ref ? columnIndex(ref) : nextCol;
        nextCol = col + 1;
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? '';
        let value = '';
        if (type === 'inlineStr') {
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) value += decodeXmlEntities(tm[1]!);
        } else {
          const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
          if (v !== undefined) {
            if (type === 's') {
              const si = Number.parseInt(v, 10);
              value = Number.isInteger(si) && si >= 0 && si < shared.length ? (shared[si] ?? '') : '';
            } else if (type === 'b') {
              value = v.trim() === '1' ? 'TRUE' : 'FALSE';
            } else {
              value = decodeXmlEntities(v);
            }
          }
        }
        while (cells.length < col) cells.push('');
        cells[col] = value.replace(/\s+/g, ' ').trim();
      }
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      if (cells.some((c) => c !== '')) rows.push(cells.join('\t'));
    }
    const title = sheetNames.get(sheet.index) ?? `Sheet${sheet.index}`;
    parts.push(`## ${title}\n${rows.join('\n')}`);
  }
  return parts.join('\n\n');
}

/** Extracts readable text from a text/code or Office (docx/xlsx/pptx) upload. */
export async function extractFileText(args: {
  fileName: string | null | undefined;
  mime: string | null | undefined;
  bytes: Uint8Array;
}): Promise<ExtractedFile> {
  const kind = detectFileKind(args.fileName, args.mime, args.bytes);
  try {
    if (kind === 'text') {
      const capped = capText(decodeUtf8(args.bytes));
      return { kind: 'text', ...capped };
    }
    if (kind === 'docx' || kind === 'xlsx' || kind === 'pptx') {
      const raw =
        kind === 'docx' ? await extractDocxText(args.bytes) : kind === 'xlsx' ? await extractXlsxText(args.bytes) : await extractPptxText(args.bytes);
      const capped = capText(raw);
      return { kind: 'office', format: kind, ...capped };
    }
  } catch (error) {
    if (error instanceof ZipError) return { kind: 'unsupported', reason: error.message };
    return { kind: 'unsupported', reason: 'Could not read this Office document.' };
  }
  return { kind: 'unsupported', reason: 'This file format is not text-extractable; it is stored and can be re-sent.' };
}
