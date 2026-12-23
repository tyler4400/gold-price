import { timingSafeEqual } from 'node:crypto';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export type TokenPurpose = 'manage' | 'unsubscribe';

export interface SignedTokenPayload {
  sub: string;
  ver: number;
  iat: number;
  exp: number;
}

export type VerifiedTokenResult =
  | { status: 'valid'; subscriberId: string; version: number; iat: number; exp: number }
  | { status: 'expired' | 'invalid' };

export type SvixCheckResult = 'valid' | 'stale' | 'invalid';

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4);
  return base64ToBytes(padded);
}

export function randomToken(byteLength = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function constantTimeEqualBytes(expected: Uint8Array, actual: Uint8Array): boolean {
  if (expected.byteLength !== actual.byteLength) return false;
  return timingSafeEqual(expected, actual);
}

export async function constantTimeEqualSecret(expected: string, supplied: string): Promise<boolean> {
  const [expectedHash, suppliedHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
    crypto.subtle.digest('SHA-256', encoder.encode(supplied)),
  ]);
  return timingSafeEqual(new Uint8Array(expectedHash), new Uint8Array(suppliedHash));
}

type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const hmacKeyCache = new Map<string, Promise<HmacKey>>();

function importHmacKey(secret: string): Promise<HmacKey> {
  let promise = hmacKeyCache.get(secret);
  if (!promise) {
    promise = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    if (hmacKeyCache.size >= 16) hmacKeyCache.clear();
    hmacKeyCache.set(secret, promise);
  }
  return promise;
}

async function hmacBase64Url(secret: string, message: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await importHmacKey(secret), encoder.encode(message));
  return toBase64Url(new Uint8Array(signature));
}

export async function signVersionedToken(
  secret: string,
  purpose: TokenPurpose,
  options: { subscriberId: string; version: number; ttlSeconds: number; issuedAtMs?: number },
): Promise<string> {
  const iat = Math.floor((options.issuedAtMs ?? Date.now()) / 1000);
  const exp = iat + options.ttlSeconds;
  const payload: SignedTokenPayload = {
    sub: options.subscriberId,
    ver: options.version,
    iat,
    exp,
  };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await hmacBase64Url(secret, `${purpose}.${payloadB64}`);
  return `v1.${payloadB64}.${sig}`;
}

export async function verifyVersionedToken(
  secret: string,
  purpose: TokenPurpose,
  token: string,
  nowMs = Date.now(),
): Promise<VerifiedTokenResult> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return { status: 'invalid' };
  const payloadB64 = parts[1];
  const providedSig = parts[2];
  if (!payloadB64 || !providedSig) return { status: 'invalid' };

  // Verify HMAC before trusting any decoded payload fields (including exp).
  const expectedSig = await hmacBase64Url(secret, `${purpose}.${payloadB64}`);
  if (!constantTimeEqualBytes(encoder.encode(expectedSig), encoder.encode(providedSig))) {
    return { status: 'invalid' };
  }

  const rawPayload = fromBase64Url(payloadB64);
  if (!rawPayload) return { status: 'invalid' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(rawPayload));
  } catch {
    return { status: 'invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'invalid' };
  const record = parsed as Record<string, unknown>;
  const sub = record.sub;
  const ver = record.ver;
  const iat = record.iat;
  const exp = record.exp;
  if (
    typeof sub !== 'string' ||
    sub.length === 0 ||
    typeof ver !== 'number' ||
    !Number.isInteger(ver) ||
    ver < 0 ||
    typeof iat !== 'number' ||
    !Number.isInteger(iat) ||
    typeof exp !== 'number' ||
    !Number.isInteger(exp) ||
    exp < iat
  ) {
    return { status: 'invalid' };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (exp < nowSec) return { status: 'expired' };
  return { status: 'valid', subscriberId: sub, version: ver, iat, exp };
}

const SVIX_TOLERANCE_SECONDS = 5 * 60;

export async function verifySvixSignature(
  secret: string,
  headers: Headers,
  rawBody: string,
  nowMs = Date.now(),
): Promise<SvixCheckResult> {
  const id = headers.get('svix-id')?.trim();
  const timestampRaw = headers.get('svix-timestamp')?.trim();
  const signatureHeader = headers.get('svix-signature')?.trim();
  if (!id || !timestampRaw || !signatureHeader) return 'invalid';

  if (!/^\d+$/.test(timestampRaw)) return 'invalid';
  const timestamp = Number.parseInt(timestampRaw, 10);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSec - timestamp) > SVIX_TOLERANCE_SECONDS) {
    return 'stale';
  }

  const secretBody = secret.trim().replace(/^whsec_/, '');
  const keyBytes = base64ToBytes(secretBody);
  if (!keyBytes || keyBytes.byteLength === 0) return 'invalid';

  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${timestampRaw}.${rawBody}`));
  const expected = encoder.encode(bytesToBase64(new Uint8Array(signed)));

  for (const entry of signatureHeader.split(/\s+/)) {
    const comma = entry.indexOf(',');
    if (comma <= 0) continue;
    const version = entry.slice(0, comma);
    const signature = entry.slice(comma + 1);
    if (version !== 'v1' || !signature) continue;
    if (constantTimeEqualBytes(expected, encoder.encode(signature))) return 'valid';
  }
  return 'invalid';
}
