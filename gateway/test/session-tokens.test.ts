import { decodeProtectedHeader, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AccessJwt, type SessionIdentity } from '../src/adapters/crypto/access-jwt';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import { parseRefreshToken, RefreshTokens } from '../src/core/sessions/refresh-token';

const issuer = 'https://gateway.example.test';
const audience = 'iqra-dev';
const now = Date.UTC(2026, 11, 12, 12);
const claims: SessionIdentity = {
  sub: '65d690f3-fb59-4205-99d7-a5bfb2cb5ef2',
  sid: 's_9A8B7C6D',
  rk: 'B_b0Gz04B2sXtJ5Y7j8z0g',
  iid: 'synthetic-install',
  plan: 'free',
};

let first: Awaited<ReturnType<typeof generateKeyPair>>;
let second: Awaited<ReturnType<typeof generateKeyPair>>;

beforeAll(async () => {
  first = await generateKeyPair('Ed25519');
  second = await generateKeyPair('Ed25519');
});

function tokens(clock = () => now) {
  return new AccessJwt({
    issuer, audience, signing: { kid: 'v2', key: second.privateKey },
    verification: new Map([['v1', first.publicKey], ['v2', second.publicKey]]),
  }, clock);
}

async function makeToken(overrides = {}, header = {}, key = first.privateKey) {
  const iat = now / 1000;
  return new SignJWT({
    ...claims, iat, exp: iat + 3600, aud: audience, iss: issuer, ...overrides,
  }).setProtectedHeader({ alg: 'Ed25519', kid: 'v1', typ: 'iqra-access+jwt', ...header }).sign(key);
}

describe('Iqra access JWT', () => {
  it('signs with the current Ed25519 key and accepts the previous public key during rotation', async () => {
    const jwt = tokens();
    const newest = await jwt.issue(claims);
    expect(decodeProtectedHeader(newest)).toMatchObject({ alg: 'Ed25519', kid: 'v2' });
    const expected = { ...claims, iat: now / 1000, exp: now / 1000 + 3600 };
    await expect(jwt.verify(newest, claims.iid)).resolves.toEqual(expected);
    await expect(jwt.verify(await makeToken(), claims.iid)).resolves.toEqual(expected);
  });

  it('refuses tokens from other deployments and unknown or retired keys', async () => {
    const jwt = tokens();
    for (const token of [
      await makeToken({ aud: 'iqra-production' }),
      await makeToken({ iss: 'https://other.example.test' }),
      await makeToken({}, { kid: 'retired' }),
      await makeToken({}, {}, second.privateKey),
      await makeToken({}, { typ: 'other+jwt' }),
    ]) {
      await expect(jwt.verify(token, claims.iid)).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    }
  });

  it('enforces install binding for current and expired credentials', async () => {
    const token = await tokens().issue(claims);
    await expect(tokens().verify(token, 'different-install'))
      .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    await expect(tokens(() => now + 3_660_000).verify(token, 'different-install'))
      .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
  });

  it('accepts clock skew but rejects expired tokens and future issue times outside the tolerance', async () => {
    const jwt = tokens();
    const token = await jwt.issue(claims);
    await expect(tokens(() => now + 3_659_000).verify(token, claims.iid)).resolves.toMatchObject(claims);
    await expect(tokens(() => now + 3_660_000).verify(token, claims.iid))
      .rejects.toMatchObject({ detail: { code: 'token_expired' } });
    await expect(jwt.verify(await makeToken({ iat: now / 1000 + 61 }), claims.iid))
      .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
  });

  it('uses the configured TTL bounds and rejects malformed signed claims', async () => {
    const jwt = tokens();
    await expect(jwt.issue(claims, 59)).rejects.toThrow();
    await expect(jwt.issue(claims, 86_401)).rejects.toThrow();
    await expect(jwt.verify(await jwt.issue(claims, 1800), claims.iid))
      .resolves.toMatchObject({ exp: now / 1000 + 1800 });
    await expect(jwt.verify(await makeToken({ sid: 'invalid-session' }), claims.iid))
      .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
  });
});

describe('Iqra opaque refresh tokens', () => {
  const refresh = new RefreshTokens(new WebCrypto(new Map()));

  it('uses fresh 32-byte secrets and hashes the full credential for persistence', async () => {
    const a = await refresh.issue(claims.rk, claims.sid);
    const b = await refresh.issue(claims.rk, claims.sid);
    expect(a.token).not.toEqual(b.token);
    expect(a.hash).not.toEqual(b.hash);
    expect(parseRefreshToken(a.token)).toEqual({ rk: claims.rk, sid: claims.sid });
    expect(a.hash).toHaveLength(32);
    expect(await refresh.hash(a.token)).toEqual(a.hash);
    expect(await refresh.hash(a.token.replace(claims.sid, 's_9A8B7C6E'))).not.toEqual(a.hash);
  });

  it('rejects incorrect routing fields, non-canonical encoding and extra token parts', async () => {
    const { token } = await refresh.issue(claims.rk, claims.sid);
    for (const value of [
      '', token + '.extra', token.slice(0, -1), token.slice(0, -1) + 'B',
      token.replace(claims.rk, 'x'.repeat(21) + '/'), token.replace(claims.sid, 'bad-prefix'),
    ]) expect(parseRefreshToken(value)).toBeNull();
  });
});
