import { base64url } from 'jose';

const encoder = new TextEncoder();

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function serviceKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  const bytes = Uint8Array.from(base64url.decode(secret));
  if (bytes.length !== 32) throw new Error('Invalid service signing key length');
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

export async function canonicalServiceRequest(timestamp: string, method: string, path: string, body: Uint8Array<ArrayBuffer>) {
  const bodyHash = toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', body)));
  return { bodyHash, bytes: encoder.encode([timestamp, method, path, bodyHash].join('\n')) };
}
