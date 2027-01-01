/**
 * Receipts: how a public relay knows a sender again without keeping anything.
 *
 * When Apple accepts a push, the relay signs "this token was good" with a key
 * only it holds and returns that with its answer. The daemon keeps it and sends
 * it along with the next push to the same token. A valid receipt proves that a
 * push to this token has reached Apple's yes before; it says nothing about who
 * is sending, and it is worth nothing for any other token.
 *
 * `v1.<expiry, epoch seconds>.<base64url HMAC-SHA-256>`. One that is forged,
 * expired or for another token counts as none. It is never an error, so a
 * changed key only means everybody earns a new one.
 */

/** How long a receipt is good. */
export const RECEIPT_TTL_SECONDS = 30 * 24 * 3600;
/** A new one is given when less than this is left, so daemons rarely store one. */
export const RECEIPT_RENEW_SECONDS = 15 * 24 * 3600;
/** 32 random bytes are 44 characters of base64. */
export const RECEIPT_SECRET_MIN_CHARS = 32;

const RECEIPT_PATTERN = /^v1\.(\d{10})\.([A-Za-z0-9_-]{43})$/;

/** The public relay serves one Apple stage, and its receipts say so. */
const STAGE = 'production';

function message(token: string, expiry: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`wmux-receipt\nv1\n${STAGE}\n${token.toLowerCase()}\n${expiry}`);
}

function importKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function toBase64Url(bytes: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export async function signReceipt(secret: string, token: string, nowMs: number): Promise<string> {
  const expiry = Math.floor(nowMs / 1000) + RECEIPT_TTL_SECONDS;
  const mac = await crypto.subtle.sign('HMAC', await importKey(secret, 'sign'), message(token, expiry));
  return `v1.${expiry}.${toBase64Url(mac)}`;
}

/** Seconds a receipt for this token is still good for; 0 when it is not valid. */
export async function receiptSecondsLeft(
  secret: string,
  token: string,
  receipt: string | undefined,
  nowMs: number,
): Promise<number> {
  const match = receipt === undefined ? null : RECEIPT_PATTERN.exec(receipt);
  if (!match) return 0;
  const expiry = Number(match[1]);
  const left = expiry - Math.floor(nowMs / 1000);
  if (left <= 0) return 0;
  // `verify` compares in constant time.
  const valid = await crypto.subtle.verify('HMAC', await importKey(secret, 'verify'), fromBase64Url(match[2]), message(token, expiry));
  return valid ? left : 0;
}
