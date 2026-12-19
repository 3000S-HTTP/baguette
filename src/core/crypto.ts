/**
 * AES-256-GCM encryption for owner-supplied secrets stored in D1.
 * Web Crypto only (works identically in Workers and Node 22+ tests).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const AAD = encoder.encode('baguette-secret-v1');

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Copies a view into a fresh ArrayBuffer-backed Uint8Array (satisfies BufferSource typings). */
function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.length));
  copy.set(bytes);
  return copy;
}

export class SecretBox {
  private constructor(private readonly key: CryptoKey) {}

  /** `masterKey` must be base64-encoded 32 bytes. */
  static async fromBase64(masterKey: string): Promise<SecretBox> {
    let raw: Uint8Array<ArrayBuffer>;
    try {
      raw = fromBase64(masterKey.trim());
    } catch {
      throw new Error('MASTER_ENCRYPTION_KEY must be valid base64.');
    }
    if (raw.length !== 32) throw new Error('MASTER_ENCRYPTION_KEY must decode to exactly 32 bytes.');
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
    return new SecretBox(key);
  }

  async seal(plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: AAD },
      this.key,
      encoder.encode(plaintext),
    );
    const cipherBytes = new Uint8Array(cipher);
    const combined = new Uint8Array(iv.length + cipherBytes.length);
    combined.set(iv, 0);
    combined.set(cipherBytes, iv.length);
    return `v1:${toBase64(combined)}`;
  }

  /** Returns null when the value cannot be decrypted (wrong key or corrupted data). */
  async open(sealed: string | null | undefined): Promise<string | null> {
    if (!sealed) return null;
    try {
      if (!sealed.startsWith('v1:')) return null;
      const combined = fromBase64(sealed.slice(3));
      if (combined.length < 13) return null;
      const iv = asBufferSource(combined.subarray(0, 12));
      const cipher = asBufferSource(combined.subarray(12));
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: AAD },
        this.key,
        cipher,
      );
      return decoder.decode(plain);
    } catch {
      return null;
    }
  }
}

export function randomToken(bytes = 24): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function base64UrlEncode(text: string): string {
  return toBase64(encoder.encode(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(text: string): string {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  return decoder.decode(fromBase64(padded));
}

/** Constant-time-ish string comparison for webhook secrets. */
export function safeEqual(a: string, b: string): boolean {
  const encA = encoder.encode(a);
  const encB = encoder.encode(b);
  let diff = encA.length ^ encB.length;
  const max = Math.max(encA.length, encB.length);
  for (let i = 0; i < max; i++) diff |= (encA[i] ?? 0) ^ (encB[i] ?? 0);
  return diff === 0;
}
