import { Db, newId, nowIso } from '../core/db.js';
import { sha256Hex } from '../core/crypto.js';
import type { MediaFileRow, MediaKind, MediaMeta, MessageAttachmentRow } from '../db/types.js';
import { MAX_MEDIA_BYTES } from './extract.js';

/** D1-backed media store (files up to MAX_MEDIA_BYTES) plus message attachment linking. */

export const MAX_MEDIA_FILES_PER_OWNER = 250;
export const MAX_IMAGES_PER_MESSAGE = 4;
export const VISION_IMAGE_MIMES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export class MediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaError';
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  const arr = new Uint8Array(digest);
  let hex = '';
  for (const b of arr) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export type SaveMediaInput = {
  ownerId: string;
  kind: MediaKind | string;
  fileName?: string | null;
  mime?: string | null;
  bytes: Uint8Array;
  projectId?: string | null;
  sessionId?: string | null;
};

export async function saveMediaFile(db: Db, input: SaveMediaInput): Promise<MediaFileRow> {
  if (input.bytes.length > MAX_MEDIA_BYTES) {
    throw new MediaError(`File is too large (${input.bytes.length} bytes). The per-file limit is ${MAX_MEDIA_BYTES} bytes.`);
  }
  const countRow = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM media_files WHERE owner_id = ?', input.ownerId);
  if (Number(countRow?.n ?? 0) >= MAX_MEDIA_FILES_PER_OWNER) {
    throw new MediaError(`Media storage limit reached (${MAX_MEDIA_FILES_PER_OWNER} files). Delete old files with /files delete <id>.`);
  }
  const id = newId('med', 8);
  const now = nowIso();
  const dataB64 = bytesToBase64(input.bytes);
  const sha = await sha256BytesHex(input.bytes);
  const fileName = input.fileName ? String(input.fileName).slice(0, 160) : null;
  const mime = input.mime ? String(input.mime).slice(0, 100) : null;
  await db.run(
    `INSERT INTO media_files (id, owner_id, kind, file_name, mime, size, sha256, data_b64, project_id, session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.ownerId,
    String(input.kind).slice(0, 24),
    fileName,
    mime,
    input.bytes.length,
    sha,
    dataB64,
    input.projectId ?? null,
    input.sessionId ?? null,
    now,
  );
  return {
    id,
    owner_id: input.ownerId,
    kind: String(input.kind),
    file_name: fileName,
    mime,
    size: input.bytes.length,
    sha256: sha,
    data_b64: dataB64,
    project_id: input.projectId ?? null,
    session_id: input.sessionId ?? null,
    created_at: now,
  };
}

const META_COLUMNS = 'id, owner_id, kind, file_name, mime, size, sha256, project_id, session_id, created_at';

export async function listMediaFiles(db: Db, ownerId: string, limit = 20): Promise<MediaMeta[]> {
  const rows = await db.all<MediaMeta>(
    `SELECT ${META_COLUMNS} FROM media_files WHERE owner_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    ownerId,
    Math.min(Math.max(limit, 1), 100),
  );
  return rows;
}

export async function getMediaMeta(db: Db, ownerId: string, id: string): Promise<MediaMeta | null> {
  return db.first<MediaMeta>(`SELECT ${META_COLUMNS} FROM media_files WHERE owner_id = ? AND id = ?`, ownerId, id);
}

export async function getMediaWithData(db: Db, ownerId: string, id: string): Promise<MediaFileRow | null> {
  return db.first<MediaFileRow>('SELECT * FROM media_files WHERE owner_id = ? AND id = ?', ownerId, id);
}

export async function deleteMediaFile(db: Db, ownerId: string, id: string): Promise<boolean> {
  const existing = await getMediaMeta(db, ownerId, id);
  if (!existing) return false;
  await db.batch([
    db.stmt('DELETE FROM message_attachments WHERE media_id = ?', id),
    db.stmt('DELETE FROM media_files WHERE owner_id = ? AND id = ?', ownerId, id),
  ]);
  return true;
}

export type AttachmentInput = { mediaId: string; kind: string; mime: string };

/** Builds INSERT statements for message_attachments (used inside the run-creation batch). */
export function attachmentInsertStatements(db: Db, messageId: string, attachments: AttachmentInput[]): ReturnType<Db['stmt']>[] {
  return attachments.slice(0, 8).map((a, seq) =>
    db.stmt(
      'INSERT OR IGNORE INTO message_attachments (message_id, seq, media_id, kind, mime) VALUES (?, ?, ?, ?, ?)',
      messageId,
      seq,
      a.mediaId,
      a.kind,
      a.mime,
    ),
  );
}

/** Returns image attachments (with base64 data) for the given message ids, capped per message. */
export async function getImageAttachmentsForMessages(
  db: Db,
  ownerId: string,
  messageIds: string[],
): Promise<Map<string, Array<{ mime: string; dataB64: string }>>> {
  const out = new Map<string, Array<{ mime: string; dataB64: string }>>();
  const ids = Array.from(new Set(messageIds.filter(Boolean))).slice(0, 80);
  if (!ids.length) return out;
  const placeholders = ids.map(() => '?').join(', ');
  const rows = await db.all<MessageAttachmentRow>(
    `SELECT a.message_id, a.seq, a.media_id, a.kind, a.mime, m.data_b64
     FROM message_attachments a
     JOIN media_files m ON m.id = a.media_id AND m.owner_id = ?
     WHERE a.message_id IN (${placeholders}) AND a.kind IN ('photo', 'document')
     ORDER BY a.message_id ASC, a.seq ASC`,
    ownerId,
    ...ids,
  );
  for (const row of rows) {
    const mime = String(row.mime ?? '').toLowerCase();
    if (!VISION_IMAGE_MIMES.has(mime) || !row.data_b64) continue;
    const list = out.get(row.message_id) ?? [];
    if (list.length >= MAX_IMAGES_PER_MESSAGE) continue;
    list.push({ mime, dataB64: row.data_b64 });
    out.set(row.message_id, list);
  }
  return out;
}

export async function mediaCountForOwner(db: Db, ownerId: string): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM media_files WHERE owner_id = ?', ownerId);
  return Number(row?.n ?? 0);
}

export { sha256Hex };
