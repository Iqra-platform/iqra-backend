import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import { GoogleOAuth } from '../src/adapters/google/oauth';
import { GoogleSignIn } from '../src/core/auth/google-sign-in';
import type { LedgerClient } from '../src/ports/ledger-client';

const clientId = 'synthetic-client';
const config = { clientId, clientSecret: 'synthetic-secret' };
const now = Date.UTC(2026, 11, 12);
const issuer = 'https://accounts.google.com';
const redirectUri = 'https://app.example.test';
const request = { code: 'synthetic-code', platform: 'web' as const, redirectUri, appVersion: '2.0.0-dev' };
const identity = { sub: '123456789', email: 'reader@example.test', email_verified: true, name: 'Synthetic Reader' };
const expiry = now / 1_000 + 90;
let signingKey: CryptoKey;
let jwk: Awaited<ReturnType<typeof exportJWK>>;
let grantKey: CryptoKey;
let routingKey: CryptoKey;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256', { extractable: true });
  signingKey = keys.privateKey;
  jwk = { ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
  grantKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  routingKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode('synthetic-routing-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
});

async function sign(claims = {}, signer = signingKey) {
  return new SignJWT({
    ...identity, iss: issuer, aud: clientId, iat: now / 1_000, exp: expiry, ...claims,
  }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).sign(signer);
}

function provider(tokenReply: Response) {
  return vi.fn<typeof fetch>(async (url) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (String(url) === 'https://oauth2.googleapis.com/token') return tokenReply.clone();
    throw new Error('Unexpected provider request');
  });
}

function signInUseCase(http: typeof fetch) {
  const grantCrypto = new WebCrypto(new Map([[1, grantKey]]));
  const ledger = vi.fn<LedgerClient['signIn']>().mockResolvedValue({
    accountId: 'stable-account', sid: 'synthetic-session', refreshToken: 'iqra-refresh', accessExpiresAt: now, plan: 'free',
  });
  const signIn = new GoogleSignIn({
    oauth: new GoogleOAuth(config, http, () => now),
    ledger: { signIn: ledger },
    grantCrypto,
    routingKey,
    grantKeyVersion: 1,
    redirectUris: { web: [redirectUri], android: [] },
    newAccountId: () => 'new-account',
  });
  return { signIn, ledger, grantCrypto };
}

function decodeUrlBase64(encoded: string) {
  return Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0));
}

describe('Google OAuth', () => {
  it('uses a native Workers request with manual redirects and rejects an upstream redirect', async () => {
    const replies = [
      Response.json({ access_token: 'synthetic-access', expires_in: 600, scope: 'openid', id_token: 'synthetic-id-token' }),
      Response.redirect('https://redirect.example.test/token', 307),
    ];
    const seen: Request[] = [];
    const http: typeof fetch = async (url, options) => {
      seen.push(new Request(url, options));
      const reply = replies.shift();
      if (!reply) throw new Error('Unexpected outbound request');
      return reply;
    };
    const oauth = new GoogleOAuth(config, http);
    await expect(oauth.exchange(request.code, redirectUri)).resolves.toMatchObject({
      accessToken: 'synthetic-access', idToken: 'synthetic-id-token',
    });
    await expect(oauth.exchange(request.code, redirectUri)).rejects.toMatchObject({
      code: 'google_error',
      diagnostic: { stage: 'token_endpoint', reason: 'unexpected_redirect', upstreamStatus: 307 },
    });
    expect(seen).toHaveLength(2);
    for (const outbound of seen) {
      expect(outbound.url).toBe('https://oauth2.googleapis.com/token');
      expect(outbound.method).toBe('POST');
      expect(outbound.redirect).toBe('manual');
    }
  });

  it('posts the code, verifies the signed ID token and only hands an encrypted grant to the ledger', async () => {
    const http = provider(Response.json({
      access_token: 'google-access', refresh_token: 'google-refresh', expires_in: 600,
      scope: 'scope-b scope-a', id_token: await sign(),
    }));
    const { signIn, ledger, grantCrypto } = signInUseCase(http);
    const result = await signIn.execute(request, 'install-123', 'network-123');
    const body = http.mock.calls[0][1]?.body;
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(Object.fromEntries(body as URLSearchParams)).toEqual({
      client_id: clientId, client_secret: config.clientSecret, grant_type: 'authorization_code',
      code: request.code, redirect_uri: redirectUri,
    });
    expect(ledger).toHaveBeenCalledOnce();
    const [rk, input] = ledger.mock.calls[0];
    expect(rk).toBe('B_b0Gz04B2sXtJ5Y7j8z0g');
    expect(input.installHash).not.toContain('install-123');
    expect(input.netHash).not.toContain('network-123');
    expect(input.grant).toMatchObject({ keyVersion: 1, scopes: 'scope-b scope-a', status: 'ok' });
    const sealed = decodeUrlBase64(input.grant!.refreshEnc);
    expect(new TextDecoder().decode(await grantCrypto.open(sealed, 1))).toBe('google-refresh');
    expect(JSON.stringify(result)).not.toMatch(/google-(access|refresh)/);
    expect(result.profile.id).toBe('stable-account');
  });

  it.each([
    { aud: 'different-client' }, { aud: [clientId, 'different-client'] }, { iss: 'https://different.example.test' }, { exp: now / 1_000 },
    { azp: 'different-client' }, { email_verified: false },
  ])('rejects invalid identity claims %o before writing to the ledger', async (claims) => {
    const { signIn, ledger } = signInUseCase(provider(Response.json({
      access_token: 'google-access', expires_in: 600, scope: 'scope', id_token: await sign(claims),
    })));
    await expect(signIn.execute(request, 'install-123', null)).rejects.toMatchObject({ code: 'reauth_required' });
    expect(ledger).not.toHaveBeenCalled();
  });

  it('rejects an invalid signature and caches the downloaded keys', async () => {
    const { privateKey: differentKey } = await generateKeyPair('RS256');
    const http = provider(Response.json({}));
    const oauth = new GoogleOAuth(config, http, () => now);
    await expect(oauth.verifyIdentity(await sign())).resolves.toMatchObject({ subject: identity.sub });
    await expect(oauth.verifyIdentity(await sign({}, differentKey))).rejects.toMatchObject({ code: 'reauth_required' });
    expect(http).toHaveBeenCalledOnce();
  });

  it('refuses unapproved redirect URIs before sending the code to Google', async () => {
    const http = provider(Response.json({}));
    const { signIn, ledger } = signInUseCase(http);
    await expect(signIn.execute({ ...request, redirectUri: 'https://other.example.test' }, 'install-123', null))
      .rejects.toMatchObject({ detail: { code: 'bad_request' } });
    expect(http).not.toHaveBeenCalled();
    expect(ledger).not.toHaveBeenCalled();
  });

  it('leaves the stored grant intact when Google returns no new refresh token', async () => {
    const { signIn, ledger } = signInUseCase(provider(Response.json({
      access_token: 'google-access', expires_in: 600, scope: 'scope', id_token: await sign(),
    })));
    await signIn.execute(request, 'install-123', null);
    expect(ledger.mock.calls[0][1].grant).toBeUndefined();
  });

  it('redacts provider errors and distinguishes an invalid code from an outage', async () => {
    const invalid = new GoogleOAuth(config, provider(Response.json({
      error: 'invalid_grant', error_description: 'sensitive details',
    }, { status: 400 })));
    await expect(invalid.exchange(request.code, redirectUri)).rejects
      .toMatchObject({ code: 'reauth_required', message: 'reauth_required' });
    const outage = new GoogleOAuth(config, provider(new Response('sensitive details', { status: 503 })));
    await expect(outage.exchange(request.code, redirectUri)).rejects
      .toMatchObject({ code: 'google_error', message: 'google_error' });
  });

  it('refreshes and revokes through the configured Google endpoints', async () => {
    const http = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      access_token: 'fresh-access', expires_in: 120,
    })).mockResolvedValueOnce(new Response(null, { status: 200 }));
    const oauth = new GoogleOAuth(config, http, () => now);
    await expect(oauth.refresh('old-refresh')).resolves.toEqual({ accessToken: 'fresh-access', expiresAt: now + 120_000 });
    await oauth.revoke('old-refresh');
    expect((http.mock.calls[0][1]?.body as URLSearchParams).get('grant_type')).toBe('refresh_token');
    expect(String(http.mock.calls[1][0])).toBe('https://oauth2.googleapis.com/revoke');
    expect((http.mock.calls[1][1]?.body as URLSearchParams).get('token')).toBe('old-refresh');
  });

  it('uses a fresh encryption nonce and refuses a different grant key', async () => {
    const otherKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const cipher = new WebCrypto(new Map([[1, grantKey], [2, otherKey]]));
    const data = new TextEncoder().encode('synthetic-token');
    const first = await cipher.seal(data, 1);
    const second = await cipher.seal(data, 1);
    expect(first).not.toEqual(second);
    await expect(cipher.open(first, 1)).resolves.toEqual(data);
    await expect(cipher.open(first, 2)).rejects.toThrow();
  });
});
