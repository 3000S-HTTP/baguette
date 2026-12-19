/**
 * Minimal .tar.gz reader for importing public GitHub repository snapshots on
 * Workers Free. Uses the native DecompressionStream("gzip") plus a small
 * ustar/PAX/GNU-longname aware tar parser. Text files only, size-capped.
 */

export type TarFile = { path: string; data: Uint8Array; size: number };

export class TarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarError';
  }
}

export async function gunzipCapped(compressed: Uint8Array, maxOutputBytes: number): Promise<Uint8Array> {
  const source = new Blob([compressed as unknown as BlobPart]).stream();
  const decompressed = source.pipeThrough(new DecompressionStream('gzip'));
  const reader = decompressed.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxOutputBytes) throw new TarError('Repository archive is too large after decompression.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function readCString(bytes: Uint8Array, start: number, length: number): string {
  let end = start;
  const max = Math.min(bytes.length, start + length);
  while (end < max && bytes[end] !== 0) end++;
  return new TextDecoder('utf-8').decode(bytes.subarray(start, end));
}

function parseOctal(bytes: Uint8Array, start: number, length: number): number {
  let s = '';
  for (let i = start; i < start + length; i++) {
    const c = bytes[i] ?? 0;
    if (c === 0 || c === 32) {
      if (s.length) break;
      continue;
    }
    s += String.fromCharCode(c);
  }
  if (!s) return 0;
  const n = Number.parseInt(s, 8);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const text = new TextDecoder('utf-8').decode(data);
  const records: Record<string, string> = {};
  let i = 0;
  while (i < text.length) {
    const space = text.indexOf(' ', i);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(i, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, i + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return records;
}

export type TarScanLimits = {
  /** Max number of regular files returned. */
  maxFiles: number;
  /** Max size of any single file (bytes). */
  maxFileBytes: number;
  /** Max total bytes of returned files. */
  maxTotalBytes: number;
  /** Optional predicate to skip paths (e.g. vendor dirs). */
  skipPath?: (path: string) => boolean;
};

export type TarScanResult = {
  files: TarFile[];
  skipped: number;
  totalFilesSeen: number;
  truncated: boolean;
};

/**
 * Parses a tar archive and returns regular files (bounded). The first path
 * segment (GitHub's `repo-ref/` prefix) is stripped when `stripFirstSegment`.
 */
export function extractTar(
  tar: Uint8Array,
  limits: TarScanLimits,
  stripFirstSegment = true,
): TarScanResult {
  const files: TarFile[] = [];
  let skipped = 0;
  let totalFilesSeen = 0;
  let truncated = false;
  let totalBytes = 0;
  let offset = 0;
  let nextNameOverride: string | null = null;
  let paxPath: string | null = null;
  let zeroBlocks = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      zeroBlocks++;
      offset += 512;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    const name = readCString(header, 0, 100);
    const size = parseOctal(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const prefix = readCString(header, 345, 155);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new TarError('Corrupt tar archive: entry extends past end of data.');
    const padded = 512 * Math.ceil(size / 512);
    offset = dataStart + padded;

    if (typeflag === 'x') {
      const record = parsePaxRecords(tar.subarray(dataStart, dataEnd));
      if (record.path) paxPath = record.path;
      continue;
    }
    if (typeflag === 'g') continue;
    if (typeflag === 'L') {
      nextNameOverride = readCString(tar.subarray(dataStart, dataEnd), 0, size);
      continue;
    }
    if (typeflag !== '0' && typeflag !== '\0') continue; // directories, links, devices etc.

    totalFilesSeen++;
    let fullPath = paxPath ?? nextNameOverride ?? (prefix ? `${prefix}/${name}` : name);
    if (paxPath) paxPath = null;
    if (nextNameOverride) nextNameOverride = null;

    fullPath = fullPath.replace(/\\/g, '/').replace(/^\.\//, '');
    let relative = fullPath;
    if (stripFirstSegment) {
      const slash = fullPath.indexOf('/');
      if (slash < 0) continue;
      relative = fullPath.slice(slash + 1);
    }
    if (!relative || relative.includes('..')) {
      skipped++;
      continue;
    }
    if (limits.skipPath?.(relative)) {
      skipped++;
      continue;
    }
    if (files.length >= limits.maxFiles) {
      skipped++;
      truncated = true;
      if (files.length >= limits.maxFiles && totalFilesSeen > limits.maxFiles + 400) break; // bound CPU on huge archives
      continue;
    }
    if (size > limits.maxFileBytes || totalBytes + size > limits.maxTotalBytes) {
      skipped++;
      truncated = true;
      continue;
    }
    const data = tar.subarray(dataStart, dataEnd);
    // Skip binary files (NUL bytes) — workspace files are stored as text.
    if (data.includes(0)) {
      skipped++;
      continue;
    }
    files.push({ path: relative, data, size });
    totalBytes += size;
  }
  return { files, skipped, totalFilesSeen, truncated };
}

export async function extractTarGz(
  compressed: Uint8Array,
  limits: TarScanLimits,
  opts: { maxDecompressedBytes?: number; stripFirstSegment?: boolean } = {},
): Promise<TarScanResult> {
  const tar = await gunzipCapped(compressed, opts.maxDecompressedBytes ?? 12_000_000);
  return extractTar(tar, limits, opts.stripFirstSegment ?? true);
}
