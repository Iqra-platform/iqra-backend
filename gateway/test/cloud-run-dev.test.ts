import { base64url, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { beforeAll, expect, it, vi } from 'vitest';
import { devEventSink } from '../src/adapters/google/dev-event-sink';
import { devCloudRun, type CloudRunEnv } from '../src/adapters/google/cloud-run';
import { forwardDevFixtureEvents } from '../src/adapters/cloudflare/queue/consumer';
import type { GatewayEvent } from '../src/core/types';
import { supportClient } from '../src/http/support';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';

const origin = 'https://control-plane-dev-fixture-uc.a.run.app';
const provider = '//iam.googleapis.com/projects/12345678/locations/global/workloadIdentityPools/gateway-dev/providers/gateway-dev';
const issuer = 'https://issuer.example.test/oidc/gateway-dev';
const account = 'iqra-gateway-dev-invoker@fixture-project.iam.gserviceaccount.com';
const fixture = '910b32af-0368-4c85-9d18-d04843789574';
const secret = base64url.encode(new Uint8Array(32).fill(11));
const start = 1_800_000_000_000;
let privateKey: CryptoKey;
let publicKey: CryptoKey;
let settings: CloudRunEnv;

beforeAll(async () => {
  ({ privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true }));
  const der = (await exportPKCS8(privateKey)).replace(/-----[^-]+-----|\s+/g, '');
  settings = { DEV_CLOUD_RUN_ENABLED: 'true', DEV_CLOUD_RUN_ORIGIN: origin, DEV_WIF_PROVIDER: provider,
    DEV_WIF_ISSUER: issuer, DEV_WIF_SERVICE_ACCOUNT: account, DEV_WIF_KEY_ID: 'fixture-v1', DEV_WIF_PKCS8_B64: der };
});

function stub(clock = () => start, options: { wrongAudience?: boolean; redirect?: boolean; iamRedirect?: boolean } = {}) {
  return vi.fn<typeof fetch>(async (resource, init) => {
    const url = String(resource);
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    if (url === 'https://sts.googleapis.com/v1/token') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const { payload, protectedHeader } = await jwtVerify(String(body.subjectToken), publicKey, {
        issuer, subject: 'iqra-gateway-dev', audience: 'https:' + provider, currentDate: new Date(clock()),
      });
      expect(protectedHeader).toMatchObject({ alg: 'RS256', kid: 'fixture-v1' });
      expect(payload.exp! - payload.iat!).toBe(300);
      expect(body.audience).toBe(provider);
      return Response.json({ access_token: 'synthetic-access', expires_in: 300 });
    }
    if (url === 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/'
      + encodeURIComponent(account) + ':generateIdToken') {
      if (options.iamRedirect) return new Response(null, { status: 307, headers: { Location: 'https://wrong.example' } });
      expect(headers.get('Authorization')).toBe('Bearer synthetic-access');
      expect(JSON.parse(String(init?.body))).toEqual({ audience: origin, includeEmail: true });
      const seconds = Math.floor(clock() / 1000);
      const token = await new SignJWT({ email: account, email_verified: true }).setProtectedHeader({ alg: 'RS256' })
        .setIssuer('https://accounts.google.com').setAudience(options.wrongAudience ? 'https://other.run.app' : origin)
        .setIssuedAt(seconds).setExpirationTime(seconds + 90).sign(privateKey);
      return Response.json({ token });
    }
    expect(url.startsWith(origin + '/internal/')).toBe(true);
    expect(headers.get('X-Serverless-Authorization')).toMatch(/^Bearer ey/);
    expect(headers.has('Authorization')).toBe(false);
    expect(headers.has('Cookie')).toBe(false);
    const path = new URL(url).pathname;
    const body = init?.body as Uint8Array<ArrayBuffer>;
    const timestamp = String(Math.floor(clock() / 1000));
    const canonical = await canonicalServiceRequest(timestamp, 'POST', path, body);
    const expected = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await serviceKey(secret, 'sign'), canonical.bytes)));
    expect(headers.get('Iqra-Signature')).toBe('t=' + timestamp + ',v1=' + expected);
    expect(headers.get('Iqra-Key-Id')).toBe('v1');
    if (options.redirect) return new Response(null, { status: 302, headers: { Location: 'https://wrong.example' } });
    const received = JSON.parse(new TextDecoder().decode(body));
    if (path === '/internal/ingest') return Response.json({ accepted: (received.messages as unknown[]).length, duplicates: 0 });
    return Response.json({ received });
  });
}

const supportEnv = () => ({ ...settings, SUPPORT_ENABLED: 'true', CP_HMAC_KEY_v1: secret,
  DEV_SUPPORT_FIXTURE_ACCOUNT_IDS: fixture });
const reader = { sub: fixture, rk: 'synthetic-routing', sid: 'fixture-session', iid: 'fixture-install' };

it('authorizes exact support identities and preserves signed bytes across credential re-use and refresh', async () => {
  let time = start;
  const network = stub(() => time);
  const call = supportClient(supportEnv(), () => time, network)!;
  expect((await call('list', { ...reader, sub: '910b32af-0368-4c85-9d18-d04843789575' }, {})).status).toBe(404);
  expect(network).not.toHaveBeenCalled();
  const input = { subject: 'اقتراح', nested: { number: 9 } };
  expect(await (await call('create', reader, input)).json()).toEqual({
    received: { accountId: fixture, rk: reader.rk, input },
  });
  await call('inbox', reader, {});
  expect(network).toHaveBeenCalledTimes(4);
  time += 61_000;
  await call('list', reader, {});
  expect(network).toHaveBeenCalledTimes(6);
  time += 300_000;
  await call('list', reader, {});
  expect(network).toHaveBeenCalledTimes(9);
});

it('fails closed for partial configuration, unsupported target and remote redirects', async () => {
  const network = stub();
  expect(supportClient({ ...supportEnv(), DEV_SUPPORT_FIXTURE_ACCOUNT_IDS: fixture + ',*' }, () => start, network)).toBeUndefined();
  expect(devCloudRun({ ...settings, DEV_CLOUD_RUN_ORIGIN: 'https://redirect.example' }, network)).toBeUndefined();
  expect(devCloudRun({ ...settings, DEV_CLOUD_RUN_ENABLED: 'false' }, network)).toBeUndefined();
  const request = devCloudRun(settings, network)!;
  for (const path of ['/admin/tickets', '/internal/support/inbox?x=1', '/internal/support/inbox-not-allowed']) {
    await expect(request(new URL(path, origin), { method: 'POST' })).rejects.toThrow('Invalid Cloud Run request target');
  }
  await expect(request(new URL('/internal/ingest', origin), { method: 'POST' })).rejects.toThrow('Unsigned');
  expect(network).not.toHaveBeenCalled();
  for (const options of [{ wrongAudience: true }, { iamRedirect: true }, { redirect: true }]) {
    const remote = stub(() => start, options);
    const call = supportClient(supportEnv(), () => start, remote)!;
    await expect(call('list', reader, {})).rejects.toThrow();
    expect(remote.mock.calls.map(([url]) => String(url))).not.toContain('https://wrong.example');
    expect(remote).toHaveBeenCalledTimes(options.redirect ? 3 : 2);
  }
});


it('forwards only one original fixture account projection through the private ingest route', async () => {
  const network = stub();
  const event: GatewayEvent = {
    kind: 'account.created', id: '01J00000000000000000000001', v: 1, at: start,
    accountId: fixture, createdAt: start, rk: reader.rk, email: 'fixture@example.test',
    plan: 'free', installHash: 'fixture', netHash: null,
  };
  const message = { body: event, id: event.id, timestamp: new Date(start), attempts: 1, ack: vi.fn(), retry: vi.fn() };
  const batch = { messages: [message], ackAll: vi.fn(), retryAll: vi.fn() };
  const env = { ...settings, DEV_INGEST_ENABLED: 'true', DEV_INGEST_FIXTURE_ACCOUNT_IDS: fixture, CP_HMAC_KEY_v1: secret };
  await forwardDevFixtureEvents({ ...batch, messages: [message, message] }, env, network, () => start);
  await forwardDevFixtureEvents(batch, { ...env, DEV_INGEST_ENABLED: 'false' }, network, () => start);
  expect(batch.retryAll).toHaveBeenCalledTimes(2);
  expect(network).not.toHaveBeenCalled();
  await forwardDevFixtureEvents(batch, env, network, () => start);
  const [, request] = network.mock.calls[2];
  expect(JSON.parse(new TextDecoder().decode(request?.body as Uint8Array))).toEqual({ messages: [event] });
  expect(batch.ackAll).toHaveBeenCalledOnce();
});

it('projects the authenticated reader once before allowing private support calls', async () => {
  const network = stub();
  const register = vi.fn(async (identity: typeof reader): Promise<GatewayEvent> => ({
    kind: 'account.created', id: '01J00000000000000000000001', v: 1, at: start,
    accountId: identity.sub, createdAt: start, rk: identity.rk, email: 'fixture@example.test',
    plan: 'free', installHash: 'fixture', netHash: null,
  }));
  const env = { ...supportEnv(), DEV_SUPPORT_AUTO_PROJECT: 'true', DEV_SUPPORT_FIXTURE_ACCOUNT_IDS: undefined };
  expect(supportClient(env, () => start, network)).toBeUndefined();
  const support = supportClient(env, () => start, network, register)!;
  expect((await support('inbox', reader, {})).status).toBe(200);
  expect((await support('list', reader, {})).status).toBe(200);
  expect(register).toHaveBeenCalledTimes(1);
  expect(network.mock.calls.map(([url]) => new URL(String(url)).pathname).slice(2)).toEqual([
    '/internal/ingest', '/internal/support/inbox', '/internal/support/list',
  ]);
  expect((await support('inbox', { ...reader, sub: '910b32af-0368-4c85-9d18-d04843789575' }, {})).status).toBe(200);
  expect(register).toHaveBeenCalledTimes(2);
});

it('delivers durable Dev reports and coupons using the existing signed WIF transport', async () => {
  const network = stub();
  const env = { ...settings, CP_HMAC_KEY_v1: secret };
  expect(devEventSink(env, network, () => start)).toBeUndefined();
  const sink = devEventSink({ ...env, DEV_EVENT_INGEST_ENABLED: 'true' }, network, () => start)!;
  const event: GatewayEvent = {
    kind: 'account.created', id: '01J00000000000000000000001', v: 1, at: start,
    accountId: fixture, rk: reader.rk, createdAt: start, email: 'fixture@example.test',
    plan: 'free', installHash: 'fixture', netHash: null,
  };
  await sink.sendBatch([event]);
  expect(network).toHaveBeenCalledTimes(3);
  const [url, request] = network.mock.calls[2];
  expect(new URL(String(url)).pathname).toBe('/internal/ingest');
  expect(JSON.parse(new TextDecoder().decode(request?.body as Uint8Array))).toEqual({messages:[event]});
  const support = supportClient({ ...supportEnv(), COUPONS_ENABLED: 'true' }, () => start, network)!;
  expect((await support('redeem-coupon', reader, { code: 'SYNTHETIC' })).status).toBe(200);
  expect(new URL(String(network.mock.calls.at(-1)![0])).pathname).toBe('/internal/support/redeem-coupon');
});
