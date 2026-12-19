/** Small text helpers shared by the engine, tools and Telegram formatting. */

export function clip(text: string, max: number, suffix = '…'): string {
  if (text.length <= max) return text;
  if (max <= suffix.length) return text.slice(0, max);
  return text.slice(0, max - suffix.length) + suffix;
}

/** Keeps the beginning and end of long tool output; useful for logs and tool summaries. */
export function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor((max - 40) / 2);
  return `${text.slice(0, half)}\n… [${text.length - half * 2} characters omitted] …\n${text.slice(-half)}`;
}

export function estimateTokens(text: string): number {
  // Roughly 4 characters per token for English; Persian is closer to 2.5-3 chars/token.
  return Math.ceil(text.length / 3.5);
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/['"`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return slug;
}

const STOPWORDS = new Set([
  'the','a','an','and','or','but','if','then','else','for','of','to','in','on','at','by','with','from','as','is','are','was','were','be','been','being','it','its','this','that','these','those','i','you','he','she','we','they','me','my','your','our','their','what','which','who','how','when','where','why','do','does','did','can','could','should','would','will','not','no','yes','please','about','into','over','under','also','just','very','so','than','too','there','here','have','has','had',
  'و','در','به','از','که','این','آن','برای','با','را','تا','یا','اگر','هم','یک','می','شود','است','هست','بود','بر','کرد','کند','را','های','ها','من','تو','او','ما','شما','آنها','چه','چگونه','چرا','کجا','کی','نه','بله','لطفا','درباره','بعد','قبل',
]);

/** Tokenizes Latin + Persian/Arabic text for SQL-free lightweight retrieval. */
export function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[\u200c\u200f\u200e]/g, ' ') // ZWNJ and directional marks
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک');
  const matches = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const tokens: string[] = [];
  for (const raw of matches) {
    const token = raw.replace(/^[-_]+|[-_]+$/g, '');
    if (token.length < 2 || STOPWORDS.has(token)) continue;
    tokens.push(token);
  }
  return tokens;
}

/** Extracts a title from the first user message. */
export function titleFromText(text: string, max = 48): string {
  const firstLine = normalizeWhitespace(text).split('\n')[0] ?? 'New chat';
  return clip(firstLine || 'New chat', max);
}

/** Simple UTF-8 byte length (Workers and Node both provide TextEncoder). */
export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

export function maskUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[invalid url]';
  }
}
