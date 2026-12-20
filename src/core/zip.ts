/**
 * Minimal ZIP reader (central directory based, no external dependency) for
 * extracting text from Office Open XML files (docx/xlsx/pptx) on Workers Free.
 * Supports stored (0) and deflate (8) entries, size-capped against zip bombs.
 */

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export type ZipLimits = {
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
};

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

async function inflateRawCapped(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const source = new Blob([compressed as unknown as BlobPart]).stream();
  const decompressed = source.pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = decompressed.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.length;
      if (total > maxBytes) throw new ZipError('A compressed entry is too large after decompression.');
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ZipError) throw error;
    throw new ZipError('Could not decompress a ZIP entry.');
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

type CentralEntry = {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

function readCentralDirectory(data: Uint8Array, maxEntries: number): CentralEntry[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.byteLength < 22) throw new ZipError('File is not a valid ZIP archive.');
  let eocd = -1;
  const min = Math.max(0, data.byteLength - 22 - 0xffff);
  for (let i = data.byteLength - 22; i >= min; i--) {
    if (u32(view, i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('File is not a valid ZIP archive (missing end record).');
  const totalEntries = u16(view, eocd + 10);
  const cdSize = u32(view, eocd + 12);
  const cdOffset = u32(view, eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    throw new ZipError('ZIP64 archives are not supported.');
  }
  if (totalEntries > maxEntries) throw new ZipError(`ZIP archive has too many entries (max ${maxEntries}).`);
  if (cdOffset + cdSize > data.byteLength) throw new ZipError('ZIP central directory is out of bounds.');
  const decoder = new TextDecoder('utf-8');
  const entries: CentralEntry[] = [];
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > end || u32(view, pos) !== SIG_CENTRAL) throw new ZipError('Corrupt ZIP central directory.');
    const flags = u16(view, pos + 8);
    const method = u16(view, pos + 10);
    const compressedSize = u32(view, pos + 20);
    const uncompressedSize = u32(view, pos + 24);
    const nameLen = u16(view, pos + 28);
    const extraLen = u16(view, pos + 30);
    const commentLen = u16(view, pos + 32);
    const localOffset = u32(view, pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > end) throw new ZipError('Corrupt ZIP entry name.');
    const name = decoder.decode(data.subarray(nameStart, nameEnd));
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset });
    pos = nameEnd + extraLen + commentLen;
  }
  return entries;
}

/**
 * Extracts matching entries from a ZIP archive, enforcing per-entry and total size limits.
 * `wanted` receives the normalized entry name (forward slashes, no leading slash).
 */
export async function extractZipEntries(
  data: Uint8Array,
  wanted: (name: string) => boolean,
  limits: ZipLimits = {},
): Promise<Map<string, Uint8Array>> {
  const maxEntries = limits.maxEntries ?? 1200;
  const maxFileBytes = limits.maxFileBytes ?? 4_000_000;
  const maxTotalBytes = limits.maxTotalBytes ?? 10_000_000;
  const entries = readCentralDirectory(data, maxEntries);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Map<string, Uint8Array>();
  let total = 0;
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name || name.endsWith('/')) continue;
    if (!wanted(name)) continue;
    if (entry.flags & 0x1) throw new ZipError('Encrypted ZIP entries are not supported.');
    if (entry.uncompressedSize > maxFileBytes) throw new ZipError('An Office document entry is too large to extract.');
    if (out.has(name)) continue;
    if (entry.localOffset + 30 > data.byteLength || u32(view, entry.localOffset) !== SIG_LOCAL) {
      throw new ZipError('Corrupt ZIP local header.');
    }
    const nameLen = u16(view, entry.localOffset + 26);
    const extraLen = u16(view, entry.localOffset + 28);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    const end = start + entry.compressedSize;
    if (end > data.byteLength) throw new ZipError('ZIP entry data is out of bounds.');
    const payload = data.subarray(start, end);
    let bytes: Uint8Array;
    if (entry.method === 0) {
      if (payload.length > maxFileBytes) throw new ZipError('An Office document entry is too large to extract.');
      bytes = payload.slice();
    } else if (entry.method === 8) {
      // Cap inflate at the smaller of the declared size and the per-file limit (plus slack for malformed headers).
      const cap = Math.min(maxFileBytes, Math.max(entry.uncompressedSize, 0) + 1024);
      bytes = await inflateRawCapped(payload, cap);
    } else {
      throw new ZipError(`Unsupported ZIP compression method (${entry.method}).`);
    }
    total += bytes.length;
    if (total > maxTotalBytes) throw new ZipError('Office document text is too large to extract.');
    out.set(name, bytes);
  }
  return out;
}
