/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env, exports } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { base64url, decodeJwt, exportJWK, exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, expect, it, vi } from 'vitest';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';
import { buildAuth } from '../src/http/auth-runtime';

const origin = 'https://dev-app.example.test';
const gateway = 'https://dev-gateway.example.test';
const clientId = 'synthetic-google-client';
const version = '2.0.0-dev';
const grant = 'synthetic-google-refresh';
let googleKey: CryptoKey;
let googleJwk: Awaited<ReturnType<typeof exportJWK>>;
let pkcs8: string;
let spki: string;

beforeAll(async () => {
  const google = await generateKeyPair('RS256', { extractable: true });
  const iqra = await generateKeyPair('Ed25519', { extractable: true });
  googleKey = google.privateKey;
  googleJwk = { ...await exportJWK(google.publicKey), kid: 'g1', alg: 'RS256' };
  pkcs8 = await exportPKCS8(iqra.privateKey);
  spki = await exportSPKI(iqra.publicKey);
});

async function fixture(diagnostics = false, support?: Pick<Fetcher, 'fetch'>, coupons = false) {
  const key = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const prefix = crypto.randomUUID();
  const google = vi.fn<typeof fetch>(async (resource, init) => {
    if (String(resource) === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [googleJwk] });
    if (String(resource) !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected Google URL');
    const body = init?.body as URLSearchParams;
    if (body.get('redirect_uri') !== origin) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    const code = body.get('code');
    const subject = prefix + (code === 'other' ? '-other' : '-reader');
    const idToken = await new SignJWT({ email: 'synthetic@example.test', email_verified: true, name: 'Reader' })
      .setProtectedHeader({ alg: 'RS256', kid: 'g1' }).setIssuer('https://accounts.google.com')
      .setAudience(clientId).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(googleKey);
    return Response.json({
      access_token: 'synthetic-google-access', expires_in: 3600, scope: 'openid email drive.file',
      id_token: idToken, ...(code === 'no-grant' ? {} : { refresh_token: grant }),
    });
  });
  const handler = await buildAuth({
    READER_LEDGER: env.READER_LEDGER, SUPPORT_ENABLED: 'true', COUPONS_ENABLED: coupons ? 'true' : undefined, SUPPORT_CONTROL_PLANE: support, SUPPORT_HMAC_KEY_v1: key, AUTH_ENABLED: 'true', AUTH_WEB_ORIGINS: origin,
    AUTH_GOOGLE_DIAGNOSTICS: diagnostics ? 'true' : undefined,
    AUTH_JWT_ISSUER: gateway, AUTH_JWT_AUDIENCE: 'iqra-dev-test', GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: 'synthetic-secret', ROUTING_SECRET: key, TOKEN_KEY_v1: key,
    JWT_ED25519_v1: pkcs8, JWT_ED25519_PUBLIC_KEYS: JSON.stringify({ v1: spki }),
  }, google);
  if (!handler) throw new Error('Fixture auth did not start');
  const headers = { Origin: origin, 'Iqra-Install-Id': 'reader-install', 'Iqra-App-Version': version, 'X-Iqra-Csrf': '1' };
  return {
    google,
    supportKey: key,
    notifications: (token: string, query: string, body?: object) => handler.fetch(new Request(
      gateway + '/v1/me/notifications' + (body ? '/read' : query), {
        method: body ? 'POST' : 'GET',
        headers: { ...headers, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      },
    )),
    preferences: (token: string, body?: object, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + '/v1/me/notifications/preferences', {
        method: body ? 'PUT' : 'GET',
        headers: { ...headers, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...custom },
        body: body ? JSON.stringify(body) : undefined,
      })),
    coupon: (token: string, value: unknown, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + '/v1/me/coupons/redeem', {
        method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...custom },
        body: JSON.stringify(value),
      })),
    ticket: (token: string, value: unknown, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + '/v1/me/tickets', {
        method: 'POST', headers: { ...headers, Authorization: 'Bearer ' + token,
          'Idempotency-Key': 'synthetic-request-99', 'Content-Type': 'application/json', ...custom },
        body: JSON.stringify(value),
      })),
    readerKey: async () => {
      const hmac = await crypto.subtle.importKey('raw', Uint8Array.from(base64url.decode(key)),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const digest = await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode(prefix + '-reader'));
      return base64url.encode(new Uint8Array(digest)).slice(0, 22);
    },
    signIn: (code = 'initial', custom: Record<string, string> = {}) => handler.fetch(new Request(gateway + '/v1/auth/google', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...custom },
      body: JSON.stringify({ code, platform: 'web', redirectUri: origin, appVersion: version }),
    })),
    refresh: (cookie: string, custom: Record<string, string> = {}) => handler.fetch(new Request(gateway + '/v1/auth/refresh', {
      method: 'POST', headers: { ...headers, Cookie: cookie, ...custom },
    })),
    me: (token: string, custom: Record<string, string> = {}) => handler.fetch(new Request(gateway + '/v1/me', {
      headers: { ...headers, Authorization: 'Bearer ' + token, ...custom },
    })),
    signOut: (token: string, cookie: string, all: boolean, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + (all ? '/v1/auth/signout-all' : '/v1/auth/signout'), {
        method: 'POST', headers: { ...headers, Cookie: cookie, Authorization: 'Bearer ' + token, ...custom },
      })),
    revokeDevice: (token: string, sid: string, cookie: string, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + '/v1/me/devices/' + sid, {
        method: 'DELETE', headers: { ...headers, Cookie: cookie, Authorization: 'Bearer ' + token, ...custom },
      })),
    deleteAccount: (token: string, cookie: string, confirm: boolean, custom: Record<string, string> = {}) =>
      handler.fetch(new Request(gateway + '/v1/account', {
        method: 'DELETE',
        headers: { ...headers, Cookie: cookie, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...custom },
        body: JSON.stringify({ confirm, wipeAppData: false }),
      })),
    options: (requestedOrigin: string, path = '/v1/auth/google', method = 'POST') => handler.fetch(new Request(gateway + path, {
      method: 'OPTIONS', headers: {
        Origin: requestedOrigin, 'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'authorization, content-type, iqra-install-id, iqra-app-version, x-iqra-csrf',
      },
    })),
  };
}

async function session(response: Response) {
  const body = await response.text();
  expect(response.status, body).toBe(200);
  expect(body).not.toContain('synthetic-google-');
  const { accessToken, refreshToken, account } = JSON.parse(body) as {
    accessToken: string; refreshToken?: string; account?: { id: string; email: string };
  };
  expect(refreshToken).toBeUndefined();
  const setCookie = response.headers.get('Set-Cookie')!;
  expect(setCookie).toMatch(/; Path=\/; Max-Age=5184000; Secure; HttpOnly; SameSite=Strict$/);
  return { accessToken, cookie: setCookie.split(';')[0], account };
}

it('keeps deployed auth off without configuration and preserves the health endpoint', async () => {
  const response = await exports.default.fetch(gateway + '/v1/auth/google', { method: 'POST' });
  expect(response.status).toBe(503);
  expect((await exports.default.fetch(gateway + '/v1/health')).status).toBe(200);
});

it('requires deletion confirmation, rejects missing CSRF and clears the cookie only after acceptance', async () => {
  const app = await fixture();
  const signedIn = await session(await app.signIn());
  const { accessToken, cookie } = signedIn;
  expect((await app.options(origin, '/v1/account', 'DELETE')).headers.get('Access-Control-Allow-Methods')).toBe('DELETE');
  expect((await app.deleteAccount(accessToken, cookie, false)).status).toBe(400);
  expect((await app.deleteAccount(accessToken, cookie, true, { 'X-Iqra-Csrf': '0' })).status).toBe(403);
  const unavailable = await app.deleteAccount(accessToken, cookie, true);
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('Set-Cookie')).toBeNull();
  const stub = env.READER_LEDGER.getByName(await app.readerKey());
  await runInDurableObject(stub, object => { Object.assign(object, { maintenance: { schedule: () => {} } }); });
  const accepted = await app.deleteAccount(accessToken, cookie, true);
  expect(accepted.status).toBe(202);
  expect(accepted.headers.get('Set-Cookie')).toContain('Max-Age=0');
  expect((await app.me(accessToken)).status).toBe(401);
  expect((await app.refresh(cookie)).status).toBe(401);
});

it('rejects untrusted origins and missing CSRF before exchanging a code', async () => {
  const app = await fixture();
  const preflight = await app.options(origin);
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);
  expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  expect((await app.options('https://untrusted.example.test')).status).toBe(403);
  expect((await app.signIn('initial', { 'X-Iqra-Csrf': '' })).status).toBe(403);
  expect(app.google).not.toHaveBeenCalled();
});

it('logs only allowlisted Google failure details on diagnostic Dev sign-in', async () => {
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const app = await fixture(true);
    app.google.mockResolvedValueOnce(Response.json({
      error: 'invalid_client', error_description: 'sensitive credential detail',
    }, { status: 401 }));
    const response = await app.signIn('synthetic-private-code');
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'google_error' });
    expect(response.headers.get('Iqra-Request-Id')).toBeTruthy();
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'iqra_google_sign_in_failed', requestId: response.headers.get('Iqra-Request-Id'),
      stage: 'token_endpoint', reason: 'invalid_client', upstreamStatus: 401,
    });

    log.mockClear();
    app.google.mockResolvedValueOnce(Response.json({ error: 'sensitive unexpected provider value' }, { status: 500 }));
    const unknown = await app.signIn();
    expect(log).toHaveBeenCalledExactlyOnceWith({
      event: 'iqra_google_sign_in_failed', requestId: unknown.headers.get('Iqra-Request-Id'),
      stage: 'token_endpoint', reason: 'provider_rejected', upstreamStatus: 500,
    });

    log.mockClear();
    const standard = await fixture();
    standard.google.mockResolvedValueOnce(Response.json({ error: 'invalid_client' }, { status: 401 }));
    expect((await standard.signIn()).status).toBe(502);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it('persists encrypted grants and session hashes across eviction, then rotates and revokes through HTTP', async () => {
  const app = await fixture();
  const first = await session(await app.signIn());
  const rk = decodeJwt(first.accessToken).rk as string;
  const stub = env.READER_LEDGER.getByName(rk);
  const persisted = await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const storedGrant = sql.exec<{ refresh_enc: ArrayBuffer }>('SELECT refresh_enc FROM google_grant').one();
    const row = sql.exec<{ refresh_hash: ArrayBuffer; app_version: string }>('SELECT refresh_hash, app_version FROM sessions').one();
    return {
      schema: sql.exec<{ version: number }>('SELECT version FROM schema_version WHERE id = 1').one().version,
      encrypted: !new TextDecoder().decode(storedGrant.refresh_enc).includes('synthetic-google'),
      hashLength: row.refresh_hash.byteLength, version: row.app_version,
      eventCount: sql.exec<{ count: number }>("SELECT count(*) AS count FROM outbox WHERE kind = 'account.created'").one().count,
    };
  });
  expect(persisted).toEqual({ schema: 2, encrypted: true, hashLength: 32, version, eventCount: 1 });

  const claims = decodeJwt(first.accessToken);
  const reference = { sub: claims.sub!, sid: claims.sid as string, iid: claims.iid as string };
  expect(await stub.supportRegistration(reference)).toMatchObject({
    ok: true, data: { kind: 'account.created', accountId: reference.sub, rk },
  });
  expect(await stub.supportRegistration({ ...reference, sub: 'other-account' })).toMatchObject({
    ok: false, error: { code: 'session_revoked' },
  });

  await evictDurableObject(stub);
  const me = await app.me(first.accessToken);
  expect(me.status).toBe(200);
  expect(await me.json()).toMatchObject({ account: first.account, state: 'active' });

  const rotated = await Promise.all([app.refresh(first.cookie), app.refresh(first.cookie)]);
  const [next, retry] = await Promise.all(rotated.map(session));
  expect(next.cookie).not.toBe(first.cookie);
  expect(retry).toEqual(next);
  expect((await app.refresh(first.cookie, { 'Iqra-Install-Id': 'other-install' })).status).toBe(401);
  expect((await app.me(next.accessToken)).status).toBe(401);
  expect(await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec("SELECT revoke_reason FROM sessions").one())).toEqual({ revoke_reason: 'token_reuse' });
});

it('keeps distinct readers isolated and clears the cookie on sign-out', async () => {
  const app = await fixture();
  const first = await session(await app.signIn());
  const other = await session(await app.signIn('other', { 'Iqra-Install-Id': 'other-install' }));
  expect(first.account?.id).not.toBe(other.account?.id);
  expect((await app.me(other.accessToken)).status).toBe(401);
  const failed = await app.signOut(first.accessToken, first.cookie, true, { 'X-Iqra-Csrf': '' });
  expect(failed.status).toBe(403);
  const done = await app.signOut(first.accessToken, first.cookie, true);
  expect(done.status).toBe(204);
  expect(done.headers.get('Set-Cookie')).toContain('Max-Age=0');
  expect((await app.me(first.accessToken)).status).toBe(401);
  expect((await app.me(other.accessToken, { 'Iqra-Install-Id': 'other-install' })).status).toBe(200);
});

it('revokes only the selected device and invalidates its current and previous refresh credentials', async () => {
  const app = await fixture();
  const secondDevice = { 'Iqra-Install-Id': 'second-install' };
  const otherDevice = { 'Iqra-Install-Id': 'other-install' };
  const first = await session(await app.signIn());
  const second = await session(await app.signIn('no-grant', secondDevice));
  const other = await session(await app.signIn('other', otherDevice));
  const targetSid = decodeJwt(second.accessToken).sid as string;
  const otherSid = decodeJwt(other.accessToken).sid as string;
  const rotated = await session(await app.refresh(second.cookie, secondDevice));

  const foreign = await app.revokeDevice(first.accessToken, otherSid, first.cookie);
  expect(foreign.status).toBe(404);
  expect(await foreign.json()).toEqual({ error: 'not_found' });
  expect((await app.revokeDevice(first.accessToken, 'invalid-sid', first.cookie)).status).toBe(404);
  expect((await app.revokeDevice(first.accessToken, targetSid, first.cookie, { 'X-Iqra-Csrf': '' })).status).toBe(403);

  const revoked = await app.revokeDevice(first.accessToken, targetSid, first.cookie);
  expect(revoked.status).toBe(204);
  expect(revoked.headers.has('Set-Cookie')).toBe(false);
  expect((await app.revokeDevice(first.accessToken, targetSid, first.cookie)).status).toBe(204);
  expect((await app.me(rotated.accessToken, secondDevice)).status).toBe(401);
  expect((await app.refresh(rotated.cookie, secondDevice)).status).toBe(401);
  expect((await app.refresh(second.cookie, secondDevice)).status).toBe(401);
  expect((await app.refresh(first.cookie)).status).toBe(200);
  expect((await app.me(other.accessToken, otherDevice)).status).toBe(200);

  const resumed = await session(await app.signIn('no-grant', secondDevice));
  expect(resumed.account?.id).toBe(first.account?.id);
});

it('allows the DELETE preflight for the exact Dev origin and clears the cookie on self-revocation', async () => {
  const app = await fixture();
  const first = await session(await app.signIn());
  const currentSid = decodeJwt(first.accessToken).sid as string;
  const path = '/v1/me/devices/' + currentSid;
  const preflight = await app.options(origin, path, 'DELETE');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('DELETE');
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(origin);
  expect((await app.options('https://untrusted.example.test', path, 'DELETE')).status).toBe(403);
  expect((await app.revokeDevice(first.accessToken, currentSid, first.cookie, {
    Origin: 'https://untrusted.example.test',
  })).status).toBe(403);
  const gone = await app.revokeDevice(first.accessToken, currentSid, first.cookie);
  expect(gone.status).toBe(204);
  expect(gone.headers.get('Set-Cookie')).toBe('__Host-iqra_rt=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict');
  expect((await app.me(first.accessToken)).status).toBe(401);
  expect((await app.refresh(first.cookie)).status).toBe(401);
});

it('asks for consent when there is no grant and reuses the stored grant on a later sign-in', async () => {
  const app = await fixture();
  const withoutGrant = await app.signIn('no-grant');
  expect(withoutGrant.status).toBe(409);
  expect(await withoutGrant.json()).toEqual({ error: 'consent_required' });
  const first = await session(await app.signIn());
  const rk = decodeJwt(first.accessToken).rk as string;
  const stub = env.READER_LEDGER.getByName(rk);
  const second = await session(await app.signIn('no-grant', { 'Iqra-Install-Id': 'second-install' }));
  expect(second.account?.id).toBe(first.account?.id);
  expect(await runInDurableObject(stub, (_instance, state) => ({
    accounts: state.storage.sql.exec('SELECT account_id FROM account').toArray().length,
    events: state.storage.sql.exec('SELECT id FROM outbox').toArray().length,
    sessions: state.storage.sql.exec('SELECT sid FROM sessions WHERE revoked_at IS NULL').toArray().length,
  }))).toEqual({ accounts: 1, events: 1, sessions: 2 });
});

it('rolls back both account and grant if creating the first outbox row fails', async () => {
  const app = await fixture();
  const stub = env.READER_LEDGER.getByName(await app.readerKey());
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('DROP TABLE outbox');
  });
  expect((await app.signIn()).status).toBe(503);
  expect(await runInDurableObject(stub, (_instance, state) => ({
    accounts: state.storage.sql.exec('SELECT id FROM account').toArray().length,
    grants: state.storage.sql.exec('SELECT id FROM google_grant').toArray().length,
    sessions: state.storage.sql.exec('SELECT sid FROM sessions').toArray().length,
  }))).toEqual({ accounts: 0, grants: 0, sessions: 0 });
});

it('authenticates, signs, bounds and throttles support submissions in the reader ledger', async () => {
  const seen: Request[] = [];
  const invoker = { fetch: (url: URL, init: RequestInit) => {
    seen.push(new Request(url, init));
    return Promise.resolve(Response.json({ id: 'test-ticket' }, { status: 201 }));
  } } as Pick<Fetcher, 'fetch'>;
  const f = await fixture(false, invoker);
  const { accessToken } = await session(await f.signIn());
  const payload = { kind: 'idea', subject: 'اقتراح', body: 'تجربة' };
  expect((await f.ticket('bad', payload)).status).toBe(401);
  expect((await f.ticket(accessToken, payload, { 'X-Iqra-Csrf': '0' })).status).toBe(403);
  expect((await f.ticket(accessToken, { ...payload, accountId: 'different' })).status).toBe(400);
  expect((await f.ticket(accessToken, { ...payload, body: 'a'.repeat(24_576) })).status).toBe(413);
  expect((await f.ticket(accessToken, payload)).status).toBe(201);
  const forwarded = seen[0];
  expect(new URL(forwarded.url).pathname).toBe('/internal/support/create');
  const bytes = new Uint8Array(await forwarded.arrayBuffer());
  const envelope = JSON.parse(new TextDecoder().decode(bytes));
  expect(envelope).toEqual({
    accountId: decodeJwt(accessToken).sub, rk: await f.readerKey(),
    input: { ...payload, key: 'synthetic-request-99' },
  });
  const timestamp = forwarded.headers.get('Iqra-Signature')!.split(',')[0].slice(2);
  const expected = await canonicalServiceRequest(timestamp, 'POST', '/internal/support/create', bytes);
  const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await serviceKey(f.supportKey, 'sign'), expected.bytes)));
  expect(forwarded.headers.get('Iqra-Signature')).toBe('t=' + timestamp + ',v1=' + signature);
  const stub = env.READER_LEDGER.getByName(await f.readerKey());
  await evictDurableObject(stub);
  const persistedAttempts = await runInDurableObject(stub, (_instance, state) => state.storage.kv.get('support-attempt-window'));
  expect(persistedAttempts).toMatchObject({ count: 3 });
  const rest = await Promise.all(Array.from({ length: 41 }, () => f.ticket(accessToken, payload)));
  expect(rest.find(response => response.status === 429)?.headers.get('Retry-After')).toMatch(/^\d+$/);
});

it('routes authenticated support notifications and marks their cursor read', async () => {
  const seen: Array<{ path: string; input: object }> = [];
  const invoker = { fetch: async (url: URL, init: RequestInit) => {
    const input = (await new Request(url, init).json<{ input: object }>()).input;
    seen.push({ path: url.pathname, input });
    if (url.pathname.endsWith('/read-inbox')) return new Response(null, { status: 204 });
    return Response.json({ items: [], nextCursor: null, unreadCount: 0, cutoff: 'opaque' });
  } } as Pick<Fetcher, 'fetch'>;
  const f = await fixture(false, invoker);
  const { accessToken } = await session(await f.signIn());
  const response = await f.notifications(accessToken, '?unread=true&locale=ar&limit=20');
  expect(response.status).toBe(200);
  expect(await f.notifications(accessToken, '?locale=ar&locale=en').then(value => value.status)).toBe(400);
  expect(await f.notifications(accessToken, '', { through: 'opaque' }).then(value => value.status)).toBe(204);
  expect(seen).toEqual([
    { path: '/internal/support/inbox', input: { unread: true, locale: 'ar', limit: 20 } },
    { path: '/internal/support/read-inbox', input: { through: 'opaque' } },
  ]);
});

it('authenticates notification preference reads and revisioned writes', async () => {
  const forwarded: object[] = [];
  const invoker = { fetch: async (url: URL, init: RequestInit) => {
    const envelope = await new Request(url, init).json<{ input: object }>();
    forwarded.push({ action: url.pathname.split('/').at(-1), input: envelope.input });
    return url.pathname.endsWith('/set-preferences') ? new Response(null, { status: 204 })
      : Response.json({ newsEnabled: false, revision: 1 });
  } } as Pick<Fetcher, 'fetch'>;
  const f = await fixture(false, invoker);
  const { accessToken } = await session(await f.signIn());
  const update = { newsEnabled: true, locale: 'ar', revision: 1 };
  expect((await f.preferences(accessToken, update, { 'X-Iqra-Csrf': '0' })).status).toBe(403);
  expect((await f.preferences(accessToken, { ...update, accountId: 'other' })).status).toBe(400);
  expect(await (await f.preferences(accessToken)).json()).toEqual({ newsEnabled: false, revision: 1 });
  expect((await f.preferences(accessToken, update)).status).toBe(204);
  expect(forwarded).toEqual([{ action: 'preferences', input: {} }, { action: 'set-preferences', input: update }]);
});


it('rejects a native reader credential when Dev Access verification is not configured', async () => {
  const app = await fixture();
  const reader = await session(await app.signIn());
  const result = await app.me(reader.accessToken, {
    Origin: '', 'Iqra-Native-Client': 'android', 'Iqra-Native-Authorization': 'Bearer ' + reader.accessToken,
    'Cf-Access-Jwt-Assertion': 'unverified-access-assertion',
  });
  expect(result.status).toBe(403);
  expect((await app.me(reader.accessToken)).status).toBe(200);
});

it('redeems a coupon only through the enabled authenticated reader route', async () => {
  const seen: Request[] = [];
  const invoker = { fetch: (url: URL, init: RequestInit) => {
    seen.push(new Request(url, init));
    return Promise.resolve(Response.json({ grantId: 'fixture-grant', status: 'pending', expiresAt: '2030-01-01T00:00:00Z' }));
  } } as Pick<Fetcher, 'fetch'>;
  const disabled = await fixture(false, invoker, false);
  const blocked = await session(await disabled.signIn());
  expect((await disabled.coupon(blocked.accessToken, { code: 'TEST-5' })).status).toBe(404);
  expect(seen).toHaveLength(0);
  const f = await fixture(false, invoker, true);
  const { accessToken } = await session(await f.signIn());
  expect((await f.coupon('bad', { code: 'TEST-5' })).status).toBe(401);
  expect((await f.coupon(accessToken, { code: 'TEST-5' }, { 'X-Iqra-Csrf': '0' })).status).toBe(403);
  expect((await f.coupon(accessToken, { code: 'TEST-5', accountId: 'different' })).status).toBe(400);
  expect((await f.coupon(accessToken, { code: 'TEST-5' })).status).toBe(200);
  expect(new URL(seen[0].url).pathname).toBe('/internal/support/redeem-coupon');
  expect(await seen[0].json()).toEqual({ accountId: decodeJwt(accessToken).sub, rk: await f.readerKey(), input: { code: 'TEST-5' } });
  const stub = env.READER_LEDGER.getByName(await f.readerKey());
  expect(await runInDurableObject(stub, (_, state) => state.storage.kv.get('coupon-attempt-window'))).toMatchObject({ count: 2 });
});
