import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import { AccountDeletion } from '../src/adapters/cloudflare/ledger/deletion';
import { LedgerAlarm } from '../src/adapters/cloudflare/ledger/alarm';
import type { ReaderLedger } from '../src/adapters/cloudflare/ledger/reader-ledger';
import { SqliteUsage } from '../src/adapters/cloudflare/ledger/usage-repository';
import { GoogleAppDataDeletion } from '../src/adapters/google/app-data-deletion';
import { GoogleOAuth } from '../src/adapters/google/oauth';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';
import type { GatewayEvent } from '../src/core/types';
import worker from '../src/http/index';

const accountId = '12345678-1234-4123-8123-123456789abc';
const scope = 'https://www.googleapis.com/auth/drive.appdata';

async function fixture(rk: string) {
  const stub = env.READER_LEDGER.getByName(rk);
  const device = { installId: 'synthetic-device', platform: 'android' as const };
  const input = { profile: { id: accountId, email: 'synthetic@example.test' }, device,
    installHash: 'synthetic', netHash: null,
    grant: { refreshEnc: base64url.encode('synthetic credentials'), keyVersion: 1, status: 'ok' as const, scopes: scope } };
  const session = await stub.signIn(rk, input);
  if (!session.ok) throw new Error('Synthetic sign in failed');
  return { stub, input, device, session: session.data, reference: { sub: accountId, sid: session.data.sid, iid: device.installId } };
}

for (const wipe of [false, true]) {
  it('resumes deletion after revoke and queue failures with wipe=' + wipe, async () => {
    const rk = (wipe ? 'u' : 'v').repeat(22);
    const { stub, session, input, device, reference } = await fixture(rk);
    let now = Date.now();
    const revoke = vi.fn().mockRejectedValueOnce(new Error('Google unavailable')).mockResolvedValue(undefined);
    const refresh = vi.fn(async () => ({ accessToken: 'ephemeral', expiresAt: now + 1000 }));
    const drive = { wipe: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) };
    const deleted: GatewayEvent[] = [];
    const send = vi.fn(async (events: readonly GatewayEvent[]) => {
      for (const event of events) {
        if (event.kind === 'account.deleted') {
          deleted.push(event);
          if (deleted.length === 1) throw new Error('Queue unavailable');
        }
      }
    });
    const tick = async (start = false) => runInDurableObject(stub, async (object, state) => {
      const writes: Promise<void>[] = [];
      const storage = state.storage;
      const job = new AccountDeletion({
        storage, account: () => ({ rk, account_id: accountId }), now: () => now,
        provider: async () => ({ oauth: { revoke, refresh }, drive, crypto: { open: async input => Uint8Array.from(input) } }),
      });
      const alarm = new LedgerAlarm({ storage, deletion: job, usage: new SqliteUsage(storage.sql), account: () => ({ rk, account_id: accountId, plan: 'free' }),
        eventId: () => '0'.repeat(26), sink: { sendBatch: send }, now: () => now,
        expireAccount: () => {}, flushFree: () => {}, freeFlushed: () => {}, waitUntil: promise => { writes.push(promise); },
      });
      if (start) {
        const instance = object as unknown as ReaderLedger;
        Object.assign(instance, { maintenance: alarm });
        expect(instance.deleteAccount(reference, wipe)).toMatchObject({ ok: true });
        await Promise.all(writes.splice(0));
        expect(await storage.getAlarm()).not.toBeNull();
        expect(storage.sql.exec('SELECT state FROM account').one()).toEqual({ state: 'deleting' });
        expect(storage.sql.exec('SELECT revoke_reason FROM sessions').one()).toEqual({ revoke_reason: 'deleted' });
      } else {
        await alarm.run();
        await Promise.all(writes);
      }
      const tables = storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name='deletion_job'").toArray();
      if (!tables.length) {
        expect(await storage.getAlarm()).toBeNull();
        return 'gone';
      }
      const row = storage.sql.exec<{ stage: string }>('SELECT stage FROM deletion_job').one();
      // Manual advancement drives the fake clock without a concurrent real alarm.
      await storage.deleteAlarm();
      return row.stage;
    });

    expect(await tick(true)).toBe(wipe ? 'wipe' : 'revoke');
    now += 1000;
    expect(await stub.refresh(rk, session.refreshToken, device)).toMatchObject({ ok: false, error: { code: 'session_revoked' } });
    expect(await stub.signIn(rk, input)).toMatchObject({ ok: false, error: { code: 'session_revoked' } });
    if (wipe) {
      expect(await tick()).toBe('wipe');
      now += 2000;
    }
    expect(await tick()).toBe('revoke');
    await evictDurableObject(stub);
    now += 62_000;
    expect(await tick()).toBe('event');
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(drive.wipe).toHaveBeenCalledTimes(wipe ? 2 : 0);
    expect(refresh).toHaveBeenCalledTimes(wipe ? 2 : 0);
    await evictDurableObject(stub);
    now += 62_000;
    expect(await tick()).toBe('gone');
    expect(deleted).toHaveLength(2);
    expect(deleted[0]).toEqual(deleted[1]);
    expect(deleted[1]).toMatchObject({ kind: 'account.deleted', accountId, wipeAppData: wipe });

    await evictDurableObject(stub);
    const nextId = '98765432-1234-4123-8123-123456789abc';
    expect(await stub.signIn(rk, { ...input, profile: { ...input.profile, id: nextId } })).toMatchObject({ ok: true, data: { accountId: nextId } });
    expect(await stub.me(reference)).toMatchObject({ ok: false, error: { code: 'session_revoked' } });
  });
}

it('uses the app-data space and preserves covers and unrelated entries', async () => {
  const calls: [string, string][] = [];
  const drive = new GoogleAppDataDeletion(async (input, init) => {
    const url = new URL(String(input));
    calls.push([init?.method ?? '', url.pathname]);
    if (init?.method === 'DELETE') return new Response(null, { status: 404 });
    expect(url.searchParams.get('spaces')).toBe('appDataFolder');
    expect(init?.redirect).toBe('manual');
    if (!url.searchParams.has('pageToken')) return Response.json({ files: [{ id: 'cover-id', name: 'cover.jpg' }], nextPageToken: 'next' });
    return Response.json({ files: [
      { id: 'shard-id', name: 'library.json' }, { id: 'book-id', name: 'book.pdf' },
      { id: 'positions-id', name: 'positions.json' }, { id: 'epub-positions-id', name: 'epub-positions.json' },
      { id: 'checkpoint-id', name: 'iqra-reading-checkpoint-86c50533-bef0-4312-83ef-dac359268003.enc' },
    ] });
  });
  expect(await drive.wipe({ accessToken: 'synthetic', expiresAt: 1 })).toBe(true);
  expect(calls).toEqual([
    ['GET', '/drive/v3/files'], ['GET', '/drive/v3/files'],
    ['DELETE', '/drive/v3/files/shard-id'], ['DELETE', '/drive/v3/files/positions-id'],
    ['DELETE', '/drive/v3/files/epub-positions-id'], ['DELETE', '/drive/v3/files/checkpoint-id'],
  ]);
});

it('retries provider failures and treats a previously revoked Google token as already gone', async () => {
  const invoke = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ error: 'invalid_token' }, { status: 400 }));
  const oauth = new GoogleOAuth({ clientId: 'synthetic', clientSecret: 'synthetic' }, invoke);
  await expect(oauth.revoke('synthetic')).rejects.toThrow();
  await expect(oauth.revoke('synthetic')).resolves.toBeUndefined();
  expect(String(invoke.mock.calls[0][0])).toBe('https://oauth2.googleapis.com/revoke');
});

it('revokes access when blocked and completes the provider revocation after SQLite restart', async () => {
  const rk = 'x'.repeat(22);
  const { stub, input, device, session, reference } = await fixture(rk);
  const seconds = Math.floor(Date.now() / 1000);
  const delivery = { id: 'synthetic-block', signedAt: seconds, now: seconds, expiresAt: seconds + 300 };
  const command = { kind: 'state', state: 'blocked', reason: 'manual review', until: null } as const;
  const revoke = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  let now = Date.now() + 1000;
  const tick = () => runInDurableObject(stub, async (_, { storage }) => {
    const deletion = new AccountDeletion({ storage, now: () => now, account: () => ({ rk, account_id: accountId }),
      provider: async () => ({
        oauth: { revoke, refresh: async () => { throw new Error('Unexpected refresh'); } },
        drive: { wipe: async () => { throw new Error('Unexpected wipe'); } },
        crypto: { open: async input => Uint8Array.from(input) },
      }),
    });
    await deletion.run();
    return { pending: deletion.revocationPending(), grant: !!storage.sql.exec('SELECT id FROM google_grant').toArray().length };
  });
  await runInDurableObject(stub, async object => {
    Object.assign(object, { maintenance: { schedule: () => {} } });
    const instance = object as unknown as ReaderLedger;
    expect(await instance.admin(command, delivery)).toMatchObject({ ok: true });
  });
  expect(await stub.me(reference)).toMatchObject({ ok: false });
  expect(await stub.refresh(rk, session.refreshToken, device)).toMatchObject({ ok: false });
  expect(await stub.signIn(rk, input)).toMatchObject({ ok: false, error: { code: 'account_suspended' } });
  expect(await tick()).toEqual({ pending: true, grant: true });
  await evictDurableObject(stub);
  now += 62_000;
  expect(await tick()).toEqual({ pending: false, grant: false });
  expect(revoke).toHaveBeenCalledTimes(2);
});

it('authenticates admin requests, applies typed updates and exports the contracted encrypted data', async () => {
  const rk = 'w'.repeat(22);
  const { stub, input, session, reference, device } = await fixture(rk);
  const secret = base64url.encode(new Uint8Array(32).fill(17));
  const config = { READER_LEDGER: env.READER_LEDGER, CP_HMAC_KEY_v1: secret };
  const url = 'https://gateway.example.test/internal/readers/' + rk;
  const stamp = String(Math.floor(Date.now() / 1000));
  const key = await serviceKey(secret, 'sign');
  const request = async (suffix: string, method = 'GET', body?: unknown, signedSuffix = suffix) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const { bytes } = await canonicalServiceRequest(stamp, method, new URL(url + signedSuffix).pathname,
      new TextEncoder().encode(text ?? ''));
    const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes)));
    return worker.fetch(new Request(url + suffix, { method, body: text,
      headers: { 'Iqra-Signature': 't=' + stamp + ',v1=' + signature, 'Iqra-Key-Id': 'v1', 'Content-Type': 'application/json' },
    }), config);
  };
  expect((await worker.fetch(new Request(url + '/export'), config)).status).toBe(401);
  expect((await request('/export', 'GET', undefined, '')).status).toBe(401);
  const proof = { plan: 'subscriber', until: Date.now() + 60_000 } as const;
  const seconds = Number(stamp);
  expect(await stub.admin({ kind: 'plan', ...proof }, {
    id: 'synthetic-older-generation', now: seconds, signedAt: seconds - 5, expiresAt: seconds + 295,
  })).toMatchObject({ ok: false, error: { code: 'not_found' } });
  expect((await request('/plan', 'PUT', proof)).status).toBe(204);
  expect((await request('/limits', 'PUT', { reason: 'support', overrides: { 'session.maxDevices': 0 } })).status).toBe(400);
  expect((await request('/limits', 'PUT', { reason: 'support', overrides: { 'session.maxDevices': 4, 'sync.enabled': false } })).status).toBe(204);
  const result = await request('/export');
  expect(result.status).toBe(200);
  const exported = await result.json<{ account: object; googleGrant: { refreshEnc: string }; sessions: { refreshHash: string }[] }>();
  expect(exported.account).toMatchObject({ accountId, rk, plan: 'subscriber' });
  expect(exported.googleGrant.refreshEnc).toBe(input.grant.refreshEnc);
  expect(exported.sessions[0].refreshHash).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(exported)).not.toContain(session.refreshToken);
  expect(await (await request('')).json()).toMatchObject({ state: 'active', plan: 'subscriber', usage7Days: {} });
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec('UPDATE account SET plan_until=?', Date.now() - 1);
  });
  expect(await (await request('')).json()).toMatchObject({ plan: 'free' });
  expect((await request('/state', 'POST', { state: 'suspended', reason: 'manual', until: Date.now() + 60_000 })).status).toBe(204);
  expect(await stub.authorize(reference, 'sync.enabled')).toMatchObject({ ok: false, error: { code: 'account_suspended' } });
  expect((await request('/sessions/revoke', 'POST')).status).toBe(204);
  expect(await stub.refresh(rk, session.refreshToken, device)).toMatchObject({ ok: false });
  const fresh = await stub.signIn(rk, input);
  expect(fresh.ok).toBe(true);
  expect((await request('/sessions/revoke', 'POST')).status).toBe(204);
  if (fresh.ok) expect(await stub.me({ ...reference, sid: fresh.data.sid })).toMatchObject({ ok: true });
});

it('fences entitlement revisions, account generations and legacy writes across eviction', async () => {
  const rk = 'z'.repeat(22);
  const { stub } = await fixture(rk);
  const secret = base64url.encode(new Uint8Array(32).fill(17));
  const config = { READER_LEDGER: env.READER_LEDGER, CP_HMAC_KEY_v1: secret };
  const url = 'https://gateway.example.test/internal/readers/' + rk;
  const key = await serviceKey(secret, 'sign');
  const request = async (suffix: string, body: unknown) => {
    const text = JSON.stringify(body);
    const stamp = String(Math.floor(Date.now() / 1000));
    const { bytes } = await canonicalServiceRequest(stamp, 'PUT', new URL(url + suffix).pathname, new TextEncoder().encode(text));
    const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes)));
    return worker.fetch(new Request(url + suffix, { method: 'PUT', body: text,
      headers: { 'Iqra-Signature': 't=' + stamp + ',v1=' + signature, 'Iqra-Key-Id': 'v1', 'Content-Type': 'application/json' },
    }), config);
  };
  const active = { accountId, revision: 2, plan: 'subscriber', until: Date.now() + 60_000 };
  expect((await worker.fetch(new Request(url + '/entitlement', { method: 'PUT', body: JSON.stringify(active) }), config)).status).toBe(401);
  expect((await request('/entitlement', { ...active, accountId: '12345678-1234-4123-8123-123456789abd' })).status).toBe(404);
  expect((await request('/entitlement', { ...active, revision: 1.5 })).status).toBe(400);
  expect((await request('/entitlement', active)).status).toBe(204);
  expect(await stub.summary()).toMatchObject({ plan: 'subscriber' });
  expect(await stub.customerUsage(accountId)).toMatchObject({ accountId, asOf: expect.any(Number) });
  expect(await stub.customerUsage('12345678-1234-4123-8123-123456789abd')).toBeNull();
  const hold = { accountId, revision: 2, blocked: true };
  expect((await request('/access', { ...hold, accountId: '12345678-1234-4123-8123-123456789abd' })).status).toBe(404);
  expect((await request('/access', hold)).status).toBe(204);
  expect(await stub.summary()).toMatchObject({ state: 'blocked', plan: 'subscriber' });
  await evictDurableObject(stub);
  expect((await request('/access', { ...hold, revision: 1, blocked: false })).status).toBe(409);
  expect((await request('/access', hold)).status).toBe(204);
  expect((await request('/access', { ...hold, revision: 3, blocked: false })).status).toBe(204);
  expect(await stub.summary()).toMatchObject({ state: 'active', plan: 'subscriber' });
  await evictDurableObject(stub);
  expect((await request('/entitlement', active)).status).toBe(204);
  expect((await request('/entitlement', { ...active, revision: 1, plan: 'free', until: null })).status).toBe(409);
  expect((await request('/entitlement', { ...active, plan: 'free', until: null })).status).toBe(409);
  expect((await request('/plan', { plan: 'free', until: null })).status).toBe(409);
  expect(await stub.summary()).toMatchObject({ plan: 'subscriber' });
  expect((await request('/entitlement', { ...active, revision: 3, until: Date.now() - 1 })).status).toBe(204);
  expect(await stub.summary()).toMatchObject({ plan: 'free' });
  expect((await request('/entitlement', active)).status).toBe(409);
  expect((await request('/entitlement', { ...active, revision: 4 })).status).toBe(204);
  expect(await stub.summary()).toMatchObject({ plan: 'subscriber' });
});
