import { describe, expect, it } from 'vitest';
import { Budget, BudgetExceededError } from '../src/core/budget.js';
import { SecretBox, randomToken, safeEqual, sha256Hex, base64UrlEncode, base64UrlDecode } from '../src/core/crypto.js';
import { redact, safeErrorText } from '../src/core/redact.js';
import {
  decodeHtmlEntities,
  htmlToText,
  isPrivateHost,
  validateProviderBaseUrl,
  validatePublicUrl,
  UrlError,
  readBodyCapped,
} from '../src/core/http.js';
import { applyUnifiedPatch, buildUnifiedDiff, PatchError, diffStats } from '../src/core/diff.js';
import { extractTar, extractTarGz, TarError } from '../src/core/tar.js';
import { clip, clipMiddle, slugify, titleFromText, tokenize, normalizeWhitespace, byteLength } from '../src/core/text.js';
import { ConfigError, configStatus, parseOwnerIds, resolveConfig, type Env } from '../src/env.js';
import { gzipSync } from 'node:zlib';

function key(bytes: number, fill: number): string {
  return Buffer.alloc(bytes, fill).toString('base64');
}

/** Builds a small ustar archive for tests. */
function makeTar(entries: Array<{ name: string; content: string | Uint8Array }>): Uint8Array {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : Buffer.from(entry.content);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    chunks.push(header);
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(Buffer.concat(chunks));
}

describe('Budget', () => {
  it('tracks soft and hard limits', () => {
    const b = new Budget(42);
    expect(b.hardLimit).toBe(50);
    expect(b.softLimit).toBe(42);
    expect(b.canAfford(42)).toBe(true);
    expect(b.canAfford(43)).toBe(false);
    b.spend(40, 'test');
    expect(b.remainingSoft()).toBe(2);
    expect(b.remainingHard()).toBe(10);
    expect(b.canAfford(3)).toBe(false);
    b.spend(10);
    expect(b.remainingHard()).toBe(0);
    expect(() => b.spend(1, 'overflow')).toThrow(BudgetExceededError);
    try {
      b.spend(1, 'overflow');
    } catch (error) {
      expect(error).toBeInstanceOf(BudgetExceededError);
      expect((error as BudgetExceededError).kind).toBe('overflow');
    }
  });

  it('trySpend never throws and clamps soft limit below hard limit', () => {
    const b = new Budget(60, 50);
    expect(b.softLimit).toBe(46);
    expect(b.trySpend(50)).toBe(true);
    expect(b.trySpend(1)).toBe(false);
    expect(b.used).toBe(50);
  });
});

describe('SecretBox (AES-256-GCM)', () => {
  it('round-trips secrets and never returns plaintext-shaped ciphertext', async () => {
    const box = await SecretBox.fromBase64(key(32, 1));
    const sealed = await box.seal('sk-super-secret-value');
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain('sk-super-secret-value');
    expect(await box.open(sealed)).toBe('sk-super-secret-value');
    const sealedAgain = await box.seal('sk-super-secret-value');
    expect(sealedAgain).not.toBe(sealed); // random IV each time
  });

  it('returns null for tampered or wrongly-keyed ciphertext', async () => {
    const box = await SecretBox.fromBase64(key(32, 2));
    const other = await SecretBox.fromBase64(key(32, 3));
    const sealed = await box.seal('hello');
    expect(await other.open(sealed)).toBeNull();
    const tampered = sealed.slice(0, -4) + (sealed.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(await box.open(tampered)).toBeNull();
    expect(await box.open('not-v1:abc')).toBeNull();
    expect(await box.open(null)).toBeNull();
    expect(await box.open('v1:')).toBeNull();
  });

  it('rejects malformed master keys', async () => {
    await expect(SecretBox.fromBase64('not base64 !!!')).rejects.toThrow(/base64/);
    await expect(SecretBox.fromBase64(key(16, 1))).rejects.toThrow(/32 bytes/);
  });

  it('helpers: randomToken, sha256Hex, base64url, safeEqual', async () => {
    const a = randomToken(24);
    const b = randomToken(24);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(base64UrlDecode(base64UrlEncode('سلام baguette'))).toBe('سلام baguette');
    expect(safeEqual('secret-token', 'secret-token')).toBe(true);
    expect(safeEqual('secret-token', 'secret-tokeN')).toBe(false);
    expect(safeEqual('short', 'much-longer-value')).toBe(false);
  });
});

describe('redaction', () => {
  it('redacts literal secrets and well-known token shapes', () => {
    const out = redact('key sk-abcdefghijklmnop and ghp_abcdefghijklmnop and 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi', [
      'my-custom-secret-value',
    ]);
    expect(out).not.toContain('sk-abcdefghijklmnop');
    expect(out).not.toContain('ghp_abcdefghijklmnop');
    expect(out).not.toContain('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const out2 = redact('using my-custom-secret-value here', ['my-custom-secret-value']);
    expect(out2).toBe('using [redacted] here');
    expect(safeErrorText(new Error('bad key sk-abcdefghijklmnop'), [], 100)).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('URL safety guards', () => {
  it('detects private, loopback and metadata hosts', () => {
    for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', 'metadata.google.internal', '[::1]', 'fc00::1', 'fd12::1', 'fe80::1', '0.0.0.0', 'intranet']) {
      expect(isPrivateHost(host), host).toBe(true);
    }
    for (const host of ['example.com', 'api.openai.com', '8.8.8.8', 'sub.domain.co.uk']) {
      expect(isPrivateHost(host), host).toBe(false);
    }
  });

  it('validatePublicUrl only accepts public http(s) URLs without credentials', () => {
    expect(validatePublicUrl('https://example.com/a?b=1').hostname).toBe('example.com');
    expect(validatePublicUrl('/docs', 'https://example.com/base/').href).toBe('https://example.com/docs');
    expect(() => validatePublicUrl('file:///etc/passwd')).toThrow(UrlError);
    expect(() => validatePublicUrl('http://127.0.0.1:8080')).toThrow(UrlError);
    expect(() => validatePublicUrl('https://user:pass@example.com')).toThrow(UrlError);
    expect(() => validatePublicUrl('http://169.254.169.254/latest/meta-data')).toThrow(UrlError);
    expect(() => validatePublicUrl('https://example.com/' + 'a'.repeat(2100))).toThrow(UrlError);
  });

  it('validateProviderBaseUrl requires https and allows loopback http only when enabled', () => {
    expect(validateProviderBaseUrl('https://api.example.com/v1/')).toBe('https://api.example.com/v1');
    expect(() => validateProviderBaseUrl('http://api.example.com/v1')).toThrow(UrlError);
    expect(() => validateProviderBaseUrl('http://127.0.0.1:8787/v1')).toThrow(UrlError);
    expect(validateProviderBaseUrl('http://127.0.0.1:8787/v1', true)).toBe('http://127.0.0.1:8787/v1');
    expect(validateProviderBaseUrl('http://localhost:9999/v1', true)).toBe('http://localhost:9999/v1');
    expect(() => validateProviderBaseUrl('http://example.com/v1', true)).toThrow(UrlError);
    expect(() => validateProviderBaseUrl('https://api.example.com/v1?key=1')).toThrow(UrlError);
    expect(() => validateProviderBaseUrl('https://user:pw@api.example.com/v1')).toThrow(UrlError);
    expect(() => validateProviderBaseUrl('ftp://api.example.com')).toThrow(UrlError);
  });

  it('htmlToText strips scripts/styles and decodes entities', () => {
    const html = '<html><head><title>x</title><style>.a{color:red}</style></head><body><h1>Hello &amp; World</h1><script>alert(1)</script><p>First&nbsp;para</p><ul><li>One</li><li>Two</li></ul></body></html>';
    const text = htmlToText(html);
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('color:red');
    expect(text).toContain('Hello & World');
    expect(text).toContain('- One');
    expect(text).toContain('- Two');
    expect(decodeHtmlEntities('&#65;&#x42;&unknown;')).toBe('AB&unknown;');
  });

  it('readBodyCapped truncates oversized bodies', async () => {
    const res = new Response('abcdefghij', { status: 200 });
    const { bytes, truncated } = await readBodyCapped(res, 4);
    expect(new TextDecoder().decode(bytes)).toBe('abcd');
    expect(truncated).toBe(true);
    const small = await readBodyCapped(new Response('abc'), 10);
    expect(small.truncated).toBe(false);
    expect(new TextDecoder().decode(small.bytes)).toBe('abc');
  });
});

describe('diff and unified patches', () => {
  it('produces a unified diff and applies it back cleanly', () => {
    const oldText = ['line one', 'line two', 'line three', 'line four', 'line five', ''].join('\n');
    const newText = ['line one', 'line two changed', 'line three', 'line four', 'line five', 'line six', ''].join('\n');
    const diff = buildUnifiedDiff(oldText, newText);
    expect(diff.added).toBe(2);
    expect(diff.removed).toBe(1);
    expect(diff.unified).toContain('@@');
    expect(diff.unified).toContain('-line two');
    expect(diff.unified).toContain('+line two changed');
    const applied = applyUnifiedPatch(oldText, diff.unified);
    expect(applied.content).toBe(newText);
    expect(applied.hunksApplied).toBe(diff.hunks);
    expect(diffStats(diff)).toContain('+2');
    expect(diffStats(diff)).toContain('-1');
  });

  it('identical inputs produce an empty diff', () => {
    const diff = buildUnifiedDiff('same\ntext\n', 'same\ntext\n');
    expect(diff.unified).toBe('');
    expect(diff.hunks).toBe(0);
  });

  it('rejects patches whose context does not match', () => {
    const patch = ['--- a/file.txt', '+++ b/file.txt', '@@ -1,2 +1,2 @@', ' alpha', '-beta', '+gamma', ''].join('\n');
    expect(() => applyUnifiedPatch('different\ncontent\n', patch)).toThrow(PatchError);
  });

  it('handles pure insertion into an empty file and in the middle of a file', () => {
    const emptyDiff = buildUnifiedDiff('', 'hello\nworld\n');
    expect(emptyDiff.added).toBe(2);
    expect(emptyDiff.removed).toBe(0);
    expect(emptyDiff.unified).toContain('@@ -0,0 +1,2 @@');
    expect(applyUnifiedPatch('', emptyDiff.unified).content).toBe('hello\nworld\n');

    const middle = buildUnifiedDiff('a\nb\nc\n', 'a\nb\ninserted\nc\n');
    expect(middle.added).toBe(1);
    expect(middle.removed).toBe(0);
    expect(applyUnifiedPatch('a\nb\nc\n', middle.unified).content).toBe('a\nb\ninserted\nc\n');

    const removal = buildUnifiedDiff('a\nb\nc\n', 'a\nc\n');
    expect(removal.removed).toBe(1);
    expect(applyUnifiedPatch('a\nb\nc\n', removal.unified).content).toBe('a\nc\n');

    const several = buildUnifiedDiff('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', '1\n2x\n3\n4\n5\n6\n7\n8\n9\n10x\n');
    expect(applyUnifiedPatch('1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', several.unified).content).toBe('1\n2x\n3\n4\n5\n6\n7\n8\n9\n10x\n');
  });
});

describe('tar.gz extraction', () => {
  it('extracts text files, strips the first path segment, and skips binaries', async () => {
    const tar = makeTar([
      { name: 'repo-main/README.md', content: '# Hello' },
      { name: 'repo-main/docs/guide.txt', content: 'Guide text' },
      { name: 'repo-main/bin/data.bin', content: new Uint8Array([1, 0, 2, 3]) },
      { name: 'repo-main/../evil.txt', content: 'nope' },
    ]);
    const gz = new Uint8Array(gzipSync(Buffer.from(tar)));
    const result = await extractTarGz(gz, { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 5000 });
    const paths = result.files.map((f) => f.path).sort();
    expect(paths).toEqual(['README.md', 'docs/guide.txt']);
    const readme = result.files.find((f) => f.path === 'README.md')!;
    expect(new TextDecoder().decode(readme.data)).toBe('# Hello');
    expect(result.skipped).toBe(2);
  });

  it('enforces file count and size caps', () => {
    const tar = makeTar([
      { name: 'r/a.txt', content: 'a'.repeat(100) },
      { name: 'r/b.txt', content: 'b'.repeat(100) },
      { name: 'r/c.txt', content: 'c' },
    ]);
    const limited = extractTar(tar, { maxFiles: 1, maxFileBytes: 500, maxTotalBytes: 5000 });
    expect(limited.files.map((f) => f.path)).toEqual(['a.txt']);
    expect(limited.truncated).toBe(true);
    const sizeLimited = extractTar(tar, { maxFiles: 10, maxFileBytes: 50, maxTotalBytes: 5000 });
    expect(sizeLimited.files.map((f) => f.path)).toEqual(['c.txt']);
    expect(() => extractTar(tar.subarray(0, 600), { maxFiles: 10, maxFileBytes: 500, maxTotalBytes: 5000 })).toThrow(TarError);
  });
});

describe('owner allowlist configuration', () => {
  it('parses comma/space separated ids, keeps the first as tenant and rejects invalid values', () => {
    expect(parseOwnerIds(' 555001, 555002;555001\nbad ')).toEqual(['555001', '555002']);
    expect(parseOwnerIds('not-an-id')).toEqual([]);
    expect(parseOwnerIds(undefined)).toEqual([]);
    const base = {
      DB: {} as unknown,
      TELEGRAM_BOT_TOKEN: 't',
      TELEGRAM_WEBHOOK_SECRET: 's',
      TELEGRAM_OWNER_ID: '555001, 555002',
      MASTER_ENCRYPTION_KEY: 'k',
    } as unknown as Env;
    const cfg = resolveConfig(base);
    expect(cfg.ownerId).toBe('555001');
    expect(cfg.ownerIds).toEqual(['555001', '555002']);
    expect(() => resolveConfig({ ...base, TELEGRAM_OWNER_ID: 'abc' })).toThrow(ConfigError);
    expect(configStatus({ ...base, TELEGRAM_OWNER_ID: 'abc' }).TELEGRAM_OWNER_ID).toBe(false);
    expect(configStatus(base).TELEGRAM_OWNER_ID).toBe(true);
  });
});

describe('text helpers', () => {
  it('clip, tokenize, slugify, title', () => {
    expect(clip('abcdefghij', 5)).toBe('abcd…');
    expect(clip('abc', 5)).toBe('abc');
    expect(clipMiddle('x'.repeat(100), 50)).toContain('characters omitted');
    expect(slugify('Hello World! Project')).toBe('hello-world-project');
    expect(titleFromText('  First line\nsecond line ', 20)).toBe('First line');
    expect(tokenize('The quick brown fox and سریع')).toEqual(['quick', 'brown', 'fox', 'سریع']);
    expect(normalizeWhitespace('a  \n\n\n\nb')).toBe('a\n\nb');
    expect(byteLength('سلام')).toBe(8);
  });
});
