import { base64url } from 'jose';
import type { Crypto } from '../../ports/services';

const readerKeyPattern = /^[A-Za-z0-9_-]{22}$/;
const sessionIdPattern = /^s_[A-Za-z0-9]{8}$/;
const randomPartPattern = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();

export function isReaderKey(value: unknown): value is string {
  return typeof value === 'string' && readerKeyPattern.test(value);
}

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && sessionIdPattern.test(value);
}

export function parseRefreshToken(token: string) {
  if (token.length !== 77) return null;
  const [rk, sid, randomPart, extra] = token.split('.');
  if (extra !== undefined || !isReaderKey(rk) || !isSessionId(sid) || !randomPartPattern.test(randomPart)) return null;
  if (base64url.encode(base64url.decode(randomPart)) !== randomPart) return null;
  return { rk, sid };
}

export class RefreshTokens {
  constructor(private readonly crypto: Pick<Crypto, 'randomBytes' | 'digest'>) {}

  async issue(rk: string, sid: string) {
    if (!isReaderKey(rk) || !isSessionId(sid)) throw new Error('Invalid refresh token routing fields');
    const token = [rk, sid, base64url.encode(this.crypto.randomBytes(32))].join('.');
    return { token, hash: await this.hash(token) };
  }

  hash(token: string) {
    return this.crypto.digest(encoder.encode(token));
  }
}
