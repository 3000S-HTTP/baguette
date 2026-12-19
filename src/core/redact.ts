/** Secret redaction + safe logging. Nothing in BAGUETTE logs message text, keys or headers. */

const TOKEN_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /gsk_[A-Za-z0-9]{10,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, // Telegram bot tokens
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}/gi,
];

/** Replaces literal secret values and common credential shapes with [redacted]. */
export function redact(text: string, secrets: Array<string | null | undefined> = []): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

/** Redacts, collapses whitespace and clips provider error text for display. */
export function safeErrorText(error: unknown, secrets: Array<string | null | undefined> = [], max = 600): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected error';
  return redact(raw, secrets).replace(/\s+/g, ' ').trim().slice(0, max);
}

type LogFields = Record<string, string | number | boolean | null | undefined>;

/** Structured log line. Never pass message content, credentials or raw headers in `fields`. */
export function logEvent(event: string, fields: LogFields = {}, secrets: Array<string | null | undefined> = []): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  // eslint-disable-next-line no-console
  console.log(redact(line, secrets));
}

export function logError(event: string, error: unknown, fields: LogFields = {}, secrets: Array<string | null | undefined> = []): void {
  const line = JSON.stringify({
    level: 'error',
    ts: new Date().toISOString(),
    event,
    error: safeErrorText(error, secrets, 400),
    ...fields,
  });
  // eslint-disable-next-line no-console
  console.error(redact(line, secrets));
}
