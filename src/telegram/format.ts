/**
 * Telegram HTML formatting: a small Markdown -> Telegram HTML converter plus
 * fence-aware chunking and a plain-text fallback used when Telegram rejects HTML.
 */

export const TELEGRAM_SAFE_CHUNK = 3600;

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Applies emphasis markdown to already-escaped text (no code spans / links inside). */
function emphasize(escaped: string): string {
  let s = escaped;
  // Bold: **text** or __text__
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?![\w])/g, '$1<b>$2</b>');
  // Strikethrough
  s = s.replace(/~~(?=\S)([^~\n]*?\S)~~/g, '<s>$1</s>');
  // Italic: *text* (single asterisks, no leading/trailing space)
  s = s.replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/g, '$1<i>$2</i>');
  // Italic: _text_ with word boundaries so snake_case survives
  s = s.replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?![\w])/g, '$1<i>$2</i>');
  return s;
}

/** Converts inline markdown (code, links, emphasis) of already-safe plain text into Telegram HTML. */
export function inlineToTelegramHtml(raw: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    tokens.push(html);
    return `\u0000${tokens.length - 1}\u0000`;
  };
  let text = String(raw ?? '').replace(/\u0000/g, '');
  text = escapeHtml(text);
  // Inline code first (content is never formatted).
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${code}</code>`));
  // Markdown links [label](url) — allow only http(s), mailto and tg links.
  text = text.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{3,2000}|mailto:[^\s)]{3,200}|tg:\/\/[^\s)]{1,200})\)/g, (_m, label: string, url: string) => {
    return stash(`<a href="${escapeAttr(unescapeHtml(url))}">${emphasize(label)}</a>`);
  });
  text = emphasize(text);
  let guard = 0;
  while (text.includes('\u0000') && guard++ < 8) {
    text = text.replace(/\u0000(\d+)\u0000/g, (_m, idx: string) => tokens[Number(idx)] ?? '');
  }
  return text;
}

const FENCE_RE = /^\s*```([A-Za-z0-9_+.#-]{0,20})\s*$/;

function codeBlockHtml(code: string, lang: string): string {
  const cleanLang = /^[A-Za-z0-9_+.#-]{1,20}$/.test(lang) ? lang.toLowerCase() : '';
  const cls = cleanLang ? ` class="language-${cleanLang}"` : '';
  return `<pre><code${cls}>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`;
}

/** Converts Markdown text into Telegram HTML (headings, lists, quotes, fenced code, inline styles, links). */
export function markdownToTelegramHtml(markdown: string): string {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const lines = src.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence
      out.push(codeBlockHtml(codeLines.join('\n'), lang));
      continue;
    }
    // Blockquote group
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quote.push(inlineToTelegramHtml(lines[i]!.replace(/^\s*>\s?/, '')));
        i++;
      }
      out.push(`<blockquote>${quote.join('\n')}</blockquote>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      out.push(`<b>${inlineToTelegramHtml(heading[2]!.replace(/\s+#+\s*$/, ''))}</b>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('──────────');
      i++;
      continue;
    }
    // List item: keep the bullet/number, format the rest.
    const bullet = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const marker = /^\d/.test(bullet[2]!) ? bullet[2]! : '•';
      out.push(`${bullet[1] ?? ''}${marker} ${inlineToTelegramHtml(bullet[3] ?? '')}`);
      i++;
      continue;
    }
    if (line.trim() === '') {
      out.push('');
      i++;
      continue;
    }
    out.push(inlineToTelegramHtml(line));
    i++;
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Removes Telegram HTML tags, producing readable plain text (fallback when HTML parsing fails). */
export function stripTelegramHtml(html: string): string {
  return unescapeHtml(
    String(html ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(pre|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\n{3,}/g, '\n\n').trim();
}

/** Splits text into chunks for plain-text messages (≤ max code units per chunk), preferring line breaks. */
export function splitPlainText(text: string, max = 3800): string[] {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src) return [''];
  const chunks: string[] = [];
  let rest = src;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    const piece = rest.slice(0, cut).replace(/\s+$/, '');
    chunks.push(piece);
    rest = rest.slice(cut).replace(/^\n+/, '');
    if (!rest) break;
  }
  if (rest) chunks.push(rest);
  return chunks.length ? chunks : [''];
}

/**
 * Splits Markdown into chunks whose source length is ≤ `maxChars`, without
 * breaking fenced code blocks across chunks (long code blocks become several
 * complete fenced blocks). Each chunk can be converted to valid Telegram HTML
 * independently.
 */
export function splitMarkdownChunks(markdown: string, maxChars = TELEGRAM_SAFE_CHUNK): string[] {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  if (src.length <= maxChars) return [src];
  const lines = src.split('\n');
  const units: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1] ?? '';
      const open = line.trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i]!)) {
        body.push(lines[i]!);
        i++;
      }
      const closed = i < lines.length;
      if (closed) i++;
      const close = closed ? '```' : '';
      const block = `${open}\n${body.join('\n')}\n${close}`;
      if (block.length <= maxChars) {
        units.push(block);
      } else {
        // Split long code block by lines into several complete fenced blocks.
        const room = Math.max(200, maxChars - open.length - close.length - 4);
        let cur: string[] = [];
        let curLen = 0;
        const flush = () => {
          if (cur.length) units.push(`${open}\n${cur.join('\n')}\n${close}`);
          cur = [];
          curLen = 0;
        };
        for (const b of body) {
          const pieceLines = b.length > room ? splitPlainText(b, room) : [b];
          for (const piece of pieceLines) {
            if (curLen + piece.length + 1 > room && cur.length) flush();
            cur.push(piece);
            curLen += piece.length + 1;
          }
        }
        flush();
      }
      continue;
    }
    // Non-fence block: gather lines until a blank line, a fence, or the block gets long.
    const blockLines: string[] = [];
    let blockLen = 0;
    while (i < lines.length) {
      const l = lines[i]!;
      if (FENCE_RE.test(l)) break;
      if (l.trim() === '' && blockLines.length) break;
      if (blockLines.length && blockLen + l.length + 1 > maxChars) break;
      if (l.length > maxChars) {
        // Hard-split a single huge line.
        const pieces = splitPlainText(l, maxChars);
        if (blockLines.length) break;
        for (const p of pieces) units.push(p);
        i++;
        blockLen = -1;
        break;
      }
      blockLines.push(l);
      blockLen += l.length + 1;
      i++;
    }
    if (blockLen === -1) continue;
    if (blockLines.length) units.push(blockLines.join('\n'));
    else if (i < lines.length && lines[i]!.trim() === '') i++;
  }
  const chunks: string[] = [];
  let cur = '';
  for (const unit of units) {
    if (!unit) continue;
    const candidate = cur ? `${cur}\n\n${unit}` : unit;
    if (candidate.length <= maxChars) {
      cur = candidate;
    } else {
      if (cur) chunks.push(cur);
      cur = unit.length <= maxChars ? unit : unit.slice(0, maxChars);
    }
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [''];
}

/** Converts final assistant markdown into chunked Telegram HTML messages. */
export function formatFinalChunks(markdown: string, maxChars = TELEGRAM_SAFE_CHUNK): string[] {
  const safe = String(markdown ?? '').trim() || '…';
  return splitMarkdownChunks(safe, maxChars).map((chunk) => markdownToTelegramHtml(chunk) || '…');
}

/** Escapes plain text for HTML parse mode. */
export function plainToHtml(text: string): string {
  return escapeHtml(text).replace(/\n/g, '\n');
}
