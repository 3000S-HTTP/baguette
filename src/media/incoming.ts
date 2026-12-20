import type { TelegramIncomingMessage } from '../telegram/api.js';
import type { MediaKind } from '../db/types.js';
import { baseNameOf, extensionOf, MAX_MEDIA_BYTES } from './extract.js';

/** Describes the media carried by an incoming Telegram message (largest photo / document / etc.). */

export type IncomingMediaRef = {
  kind: MediaKind;
  fileId: string;
  fileName: string | null;
  mime: string;
  /** Declared size from Telegram, when provided. */
  size: number | null;
};

const DEFAULT_NAMES: Record<string, { name: string; mime: string; ext: string }> = {
  photo: { name: 'photo', mime: 'image/jpeg', ext: 'jpg' },
  video: { name: 'video', mime: 'video/mp4', ext: 'mp4' },
  audio: { name: 'audio', mime: 'audio/mpeg', ext: 'mp3' },
  voice: { name: 'voice', mime: 'audio/ogg', ext: 'ogg' },
  video_note: { name: 'video-note', mime: 'video/mp4', ext: 'mp4' },
  animation: { name: 'animation', mime: 'video/mp4', ext: 'mp4' },
  sticker: { name: 'sticker', mime: 'image/webp', ext: 'webp' },
  document: { name: 'document', mime: 'application/octet-stream', ext: 'bin' },
};

export function extractIncomingMedia(msg: TelegramIncomingMessage): IncomingMediaRef | null {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    // Telegram sends several sizes; pick the largest by pixel count, then file size.
    let best = msg.photo[0]!;
    let bestScore = -1;
    for (const p of msg.photo) {
      if (!p?.file_id) continue;
      const score = (p.width ?? 0) * (p.height ?? 0) * 1000 + (p.file_size ?? 0);
      if (score > bestScore) {
        best = p;
        bestScore = score;
      }
    }
    if (!best.file_id) return null;
    return {
      kind: 'photo',
      fileId: best.file_id,
      fileName: null,
      mime: 'image/jpeg',
      size: typeof best.file_size === 'number' ? best.file_size : null,
    };
  }
  const fields: Array<[MediaKind, TelegramIncomingMessage['document'] | undefined]> = [
    ['document', msg.document],
    ['video', msg.video],
    ['animation', msg.animation],
    ['audio', msg.audio],
    ['voice', msg.voice],
    ['video_note', msg.video_note],
    ['sticker', msg.sticker],
  ];
  for (const [kind, ref] of fields) {
    if (!ref || !ref.file_id) continue;
    const defaults = DEFAULT_NAMES[kind]!;
    const mime = (ref.mime_type && ref.mime_type.trim()) || defaults.mime;
    const rawName = ref.file_name && ref.file_name.trim() ? ref.file_name.trim() : null;
    const fileName = rawName ?? `${defaults.name}-${msg.message_id}.${defaults.ext}`;
    return {
      kind,
      fileId: ref.file_id,
      fileName,
      mime,
      size: typeof ref.file_size === 'number' ? ref.file_size : null,
    };
  }
  return null;
}

/** True when the uploaded document looks like a SKILL.md / text file for /skill upload. */
export function looksLikeSkillUpload(ref: IncomingMediaRef): boolean {
  if (ref.kind !== 'document') return false;
  const ext = extensionOf(ref.fileName);
  const mime = ref.mime.toLowerCase();
  return ext === 'md' || ext === 'markdown' || ext === 'txt' || mime === 'text/markdown' || mime === 'text/plain' || mime === 'text/x-markdown';
}

/** Caps text so its UTF-8 byte length stays under the project per-file limit. */
export function capUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return { text, truncated: false };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encoder.encode(text.slice(0, mid)).length <= maxBytes) low = mid;
    else high = mid - 1;
  }
  // Avoid splitting a surrogate pair.
  let cut = low;
  const code = text.charCodeAt(cut - 1);
  if (cut > 0 && code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return { text: `${text.slice(0, cut)}\n\n… [truncated to fit the project file limit]`, truncated: true };
}

/** Builds a safe, unique-ish project path for an uploaded file (base name only, uploads/ prefix). */
export function uploadProjectPath(fileName: string | null | undefined, fallback: string): string {
  const base = baseNameOf(fileName, fallback);
  return `uploads/${base}`;
}

export { MAX_MEDIA_BYTES };
