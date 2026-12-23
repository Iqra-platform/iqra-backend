import { limits } from '@iqra/contracts/limits';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import { cacheControl } from '../src/adapters/cloudflare/control/cached-control';
import { controlObjectName } from '../src/adapters/cloudflare/control/control-object';
import { canonicalJson } from '../src/core/canonical-json';
import { parseControlPatch, resolveLimit, type ControlSnapshot } from '../src/core/control';
import type { Plan } from '../src/core/types';
import worker from '../src/http/index';

const endpoint = 'https://gateway.example.test/internal/switches';
const at = Date.UTC(2026, 11, 12);
const syntheticKey = new Uint8Array(32).fill(17);
const encoder = new TextEncoder();

async function signed(body: string, clock = at, transmitted = body, keyId = 'v1', target = endpoint) {
  const timestamp = String(Math.floor(clock / 1000));
  const key = await crypto.subtle.importKey('raw', syntheticKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(body));
  const canonical = [timestamp, 'PUT', new URL(target).pathname, hex(digest)].join('\n');
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(canonical));
  return new Request(target, {
    method: 'PUT', body: transmitted,
    headers: {
      'Content-Type': 'application/json',
      'Iqra-Key-Id': keyId,
      'Iqra-Signature': 't=' + timestamp + ',v1=' + hex(mac),
    },
  });
}

it('seeds only the signed reader and keeps recovered counters when a report is retried', async () => {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const rk = 'H'.repeat(22);
  const target = new URL('/internal/readers/' + rk + '/usage-seed', endpoint).href;
  const config = { READER_LEDGER: env.READER_LEDGER, CP_HMAC_KEY_v1: base64url.encode(syntheticKey) };
  const payload = JSON.stringify({ days: [{ day, driveUnits: 912, downBytes: 144, syncReads: 4 }] });
  const invalid = JSON.stringify({ days: [{ day: '2026-02-31', driveUnits: 0, downBytes: 0 }] });
  expect((await worker.fetch(await signed(invalid, now, invalid, 'v1', target), config)).status).toBe(400);
  const wrongPath = await signed(payload, now, payload, 'v1', new URL('/internal/readers/' + 'I'.repeat(22) + '/usage-seed', endpoint).href);
  expect((await worker.fetch(new Request(target, { method: 'PUT', body: payload, headers: wrongPath.headers }), config)).status).toBe(401);
  expect((await worker.fetch(await signed(payload, now, payload, 'v1', target), config)).status).toBe(204);
  expect((await worker.fetch(await signed(payload, now, payload, 'v1', target), config)).status).toBe(204);
  const older = JSON.stringify({ days: [{ day, driveUnits: 300, downBytes: 100 }] });
  expect((await worker.fetch(await signed(older, now, older, 'v1', target), config)).status).toBe(204);
  const recovered = env.READER_LEDGER.getByName(rk);
  expect(await runInDurableObject(recovered, (_instance, state) =>
    state.storage.sql.exec('SELECT drive_units, down_bytes, sync_reads FROM usage_day WHERE day = ?', day).one()))
    .toEqual({ drive_units: 912, down_bytes: 144, sync_reads: 4 });
});

function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), n => n.toString(16).padStart(2, '0')).join('');
}

it('verifies signed Control updates and merges typed plan settings atomically', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    const config = { CONTROL: env.CONTROL, CP_HMAC_KEY_v1: base64url.encode(syntheticKey) };
    const control = env.CONTROL.getByName(controlObjectName);
    const input = JSON.stringify({ switches: { 'sync.enabled': false }, reason: 'synthetic pause' });
    const initial = await control.read();
    let cacheTime = at;
    const cached = cacheControl(async () => control.read(), () => cacheTime);
    expect(await cached()).toEqual(initial);

    expect((await exports.default.fetch(endpoint, { method: 'PUT' })).status).toBe(404);
    for (const request of [
      await signed(input, at - 301_000), await signed(input, at + 301_000),
      await signed(input, at, JSON.stringify({ switches: { 'sync.enabled': true }, reason: 'modified' })),
      await signed(input, at, input, 'unknown'),
    ]) {
      expect((await worker.fetch(request, config)).status).toBe(401);
    }
    for (const invalid of [
      { switches: { 'session.maxDevices': false } },
      { limits: { free: { 'session.maxDevices': 0 } } },
      { limits: { free: { 'usage.thresholds': [101] } } },
      { limits: { free: { 'sync.lease.sec': 301 } } },
      { limits: { guest: { 'session.maxDevices': 3 } } },
    ]) {
      const request = await signed(JSON.stringify({ ...invalid, reason: 'synthetic validation' }));
      expect((await worker.fetch(request, config)).status).toBe(400);
    }
    expect(await control.read()).toEqual(initial);

    const plans = JSON.stringify({
      limits: { free: { 'session.maxDevices': 4, 'sync.lease.sec': 2 } }, reason: 'synthetic limit',
    });
    const premium = JSON.stringify({
      limits: { subscriber: { 'session.maxDevices': 8, 'sync.lease.sec': 3 } }, reason: 'synthetic limit',
    });
    const replies = await Promise.all([input, plans, premium].map(async body => worker.fetch(await signed(body), config)));
    expect(replies.map(reply => reply.status)).toEqual([204, 204, 204]);
    await evictDurableObject(control);
    expect(await control.read()).toEqual({
      switches: { 'sync.enabled': false },
      limits: {
        free: { 'session.maxDevices': 4, 'sync.lease.sec': 2 },
        subscriber: { 'session.maxDevices': 8, 'sync.lease.sec': 3 },
      },
    });
    cacheTime += 59_999;
    expect(await cached()).toEqual(initial);
    cacheTime += 1;
    expect((await cached()).switches['sync.enabled']).toBe(false);
    const resumed = JSON.stringify({ switches: { 'sync.enabled': true }, reason: 'synthetic resume' });
    expect((await worker.fetch(await signed(resumed), config)).status).toBe(204);
    expect((await worker.fetch(await signed(input), config)).status).toBe(204);
    expect((await control.read()).switches['sync.enabled']).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

it('keeps the confirmed Admin sync settings when an older signed publish arrives late', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    const control = env.CONTROL.getByName('managed-settings-fixture');
    const namespace = { getByName: () => control };
    const config = { CONTROL: namespace, CP_HMAC_KEY_v1: base64url.encode(syntheticKey) };
    const first = { controlRevision: 1, limits: { free: { 'sync.lease.sec': 3 } }, reason: 'fixture' };
    const next = { controlRevision: 2, limits: { free: {
      'sync.lease.sec': 2, 'sync.shard.maxBytes': 1_048_576,
    } }, reason: 'fixture' };
    const publish = async (value: object, time = at) => worker.fetch(await signed(JSON.stringify(value), time), config);
    expect((await publish(first)).status).toBe(204);
    expect((await publish(next)).status).toBe(204);
    await evictDurableObject(control);
    expect((await publish(next, at + 1000)).status).toBe(204);
    expect((await publish(first, at + 1000)).status).toBe(409);
    expect((await publish({ ...first, controlRevision: 2 }, at + 1000)).status).toBe(409);
    expect((await publish({ ...first, controlRevision: undefined }, at + 1000)).status).toBe(409);
    expect((await control.read()).limits.free).toMatchObject(next.limits.free);
  } finally {
    clock.mockRestore();
  }
});

it('refreshes cached settings at 60 seconds and keeps the last-started concurrent read', async () => {
  let time = at;
  let snapshot: ControlSnapshot = { switches: { 'sync.enabled': true }, limits: {} };
  const load = vi.fn(async () => snapshot);
  const read = cacheControl(load, () => time);
  expect(await read()).toEqual(snapshot);
  expect(await read()).toEqual(snapshot);
  expect(load).toHaveBeenCalledTimes(1);
  snapshot = { switches: { 'sync.enabled': false }, limits: {} };
  time += 59_999;
  expect((await read()).switches['sync.enabled']).toBe(true);
  time += 1;
  expect((await read()).switches['sync.enabled']).toBe(false);
  expect(load).toHaveBeenCalledTimes(2);
  time += 60_000;
  let finishOld!: (value: ControlSnapshot) => void;
  load.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  const older = read();
  expect((await read()).switches['sync.enabled']).toBe(false);
  finishOld({ switches: { 'sync.enabled': true }, limits: {} });
  expect((await older).switches['sync.enabled']).toBe(false);
  expect((await read()).switches['sync.enabled']).toBe(false);
});

it('applies account state, reader isolation, global switches and limit precedence on the SQLite Ledger', async () => {
  const control = env.CONTROL.getByName(controlObjectName);
  await control.update({ switches: { 'sync.enabled': false }, limits: { free: { 'session.maxDevices': 4 } } }, {
    id: 'direct-test-settings', now: 0, expiresAt: 300,
  });
  const rk = 'E'.repeat(22);
  const ledger = env.READER_LEDGER.getByName(rk);
  const info = { installId: 'synthetic-install', platform: 'web' } as const;
  const profile = { id: crypto.randomUUID(), email: 'reader@example.test' };
  const created = await ledger.signIn(rk, {
    profile, device: info, installHash: 'synthetic-install-hash', netHash: null,
    grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
  });
  if (!created.ok) throw new Error('Test account was not created');
  const caller = { sid: created.data.sid, iid: info.installId, sub: profile.id };
  const denied = { ok: false, error: { code: 'session_revoked' } };
  const otherLedger = env.READER_LEDGER.getByName('F'.repeat(22));
  expect(await otherLedger.authorize(caller, 'sync.enabled')).toEqual(denied);
  expect(await ledger.authorize({ ...caller, iid: 'different-install' }, 'sync.enabled')).toEqual(denied);
  expect(await ledger.authorize(caller, 'sync.enabled')).toEqual({
    ok: false, error: { code: 'feature_disabled', retryAfterSec: 60 },
  });
  expect(await ledger.me(caller)).toMatchObject({ ok: true, data: { limits: { 'session.maxDevices': 4, 'session.idleDays': 60 } } });

  await runInDurableObject(ledger, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at) VALUES ('session.maxDevices', '2', 'test', 'test', 0)",
    );
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at) VALUES ('sync.enabled', 'true', 'test', 'test', 0)",
    );
    state.storage.sql.exec("UPDATE account SET state = 'suspended', state_reason = 'synthetic'");
  });
  expect(await ledger.authorize(caller, 'sync.enabled')).toEqual({
    ok: false, error: { code: 'account_suspended', until: null, reasonCode: 'synthetic' },
  });
  expect(await ledger.me(caller)).toMatchObject({ ok: true, data: { state: 'suspended', limits: { 'session.maxDevices': 2 } } });

  await runInDurableObject(ledger, (_instance, state) => {
    state.storage.sql.exec("UPDATE account SET state_until = 1");
    state.storage.sql.exec("UPDATE overrides SET expires_at = 1 WHERE key = 'session.maxDevices'");
  });
  expect(await ledger.authorize(caller, 'sync.enabled')).toMatchObject({ error: { code: 'feature_disabled' } });
  expect(await ledger.me(caller)).toMatchObject({ ok: true, data: { limits: { 'session.maxDevices': 4 } } });
  expect(await ledger.signOut(caller, false)).toMatchObject({ ok: true });
  expect(await ledger.authorize(caller, 'sync.enabled')).toEqual(denied);
});

it('reopens a version-one SQLite Ledger and retains its existing session and account', async () => {
  const rk = 'G'.repeat(22);
  const ledger = env.READER_LEDGER.getByName(rk);
  const profile = { id: crypto.randomUUID(), email: 'existing@example.test' };
  const created = await ledger.signIn(rk, {
    profile, device: { installId: 'legacy', platform: 'web' }, installHash: 'legacy-synthetic', netHash: null,
    grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
  });
  if (!created.ok) throw new Error('Test account was not created');
  const caller = { sid: created.data.sid, iid: 'legacy', sub: profile.id };
  await runInDurableObject(ledger, (_instance, state) => {
    expect(state.storage.sql.exec('SELECT version FROM schema_version').one()).toEqual({ version: 2 });
    state.storage.sql.exec('ALTER TABLE account DROP COLUMN name; ALTER TABLE account DROP COLUMN picture');
    state.storage.sql.exec('UPDATE schema_version SET version = 1');
  });
  await evictDurableObject(ledger);
  expect(await ledger.me(caller)).toMatchObject({ ok: true, data: { account: profile, devices: [{ sid: caller.sid }] } });
  await evictDurableObject(ledger);
  expect(await ledger.me(caller)).toMatchObject({ ok: true, data: { account: profile } });
});

it('publishes complete dynamic tier policies without changing existing plan limits', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    const control = env.CONTROL.getByName('dynamic-plan-fixture');
    const config = { CONTROL: { getByName: () => control }, CP_HMAC_KEY_v1: base64url.encode(syntheticKey) };
    const publish = async (value: object) => worker.fetch(await signed(JSON.stringify({ reason: 'fixture', ...value })), config);
    await publish({ controlRevision: 1, limits: { free: { 'session.maxDevices': 4 } } });
    const defaults = Object.fromEntries(Object.entries(limits)
      .filter(([, definition]) => definition.type !== 'boolean')
      .map(([key, definition]) => [key, definition.defaults.subscriber]));
    expect((await publish({ controlRevision: 2, limits: { plus: defaults } })).status).toBe(400);
    expect((await publish({ controlRevision: 2, planCatalog: true, limits: { plus: { 'session.maxDevices': 9 } } })).status).toBe(400);
    expect((await publish({ controlRevision: 2, planCatalog: true, limits: { constructor: defaults } })).status).toBe(400);
    const second = {
      controlRevision: 2, planCatalog: true, limits: { plus: { ...defaults, 'session.maxDevices': 9 }, premium: defaults },
    };
    expect((await publish(second)).status).toBe(204);
    await evictDurableObject(control);
    expect((await publish(second)).status).toBe(204);
    expect((await control.read()).limits).toMatchObject({
      free: { 'session.maxDevices': 4 }, plus: { 'session.maxDevices': 9 }, premium: defaults,
    });
    expect((await publish({ ...second, limits: { plus: defaults } })).status).toBe(409);
    expect((await publish({ controlRevision: 3, limits: { free: { 'session.maxDevices': 6 } } })).status).toBe(409);
    expect((await publish({ controlRevision: 3, planCatalog: true, limits: { premium: defaults } })).status).toBe(204);
    expect((await control.read()).limits).toEqual({
      free: { 'session.maxDevices': 4 }, subscriber: {}, premium: defaults,
    });
  } finally {
    clock.mockRestore();
  }
});

it('hides retired limits from a stored snapshot while preserving a managed publication retry', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
  try {
    const control = env.CONTROL.getByName('retired-reading-fixture');
    const config = { CONTROL: { getByName: () => control }, CP_HMAC_KEY_v1: base64url.encode(syntheticKey) };
    const old = { controlRevision: 8, limits: { free: { 'readingSync.checkpointIntervalDays': 3, 'session.maxDevices': 4 } } };
    await runInDurableObject(control, (_, state) => {
      state.storage.kv.put('settings', { switches: {}, limits: old.limits });
      state.storage.kv.put('managedSettings', { revision: 8, payload: canonicalJson(old) });
    });
    expect((await control.read()).limits.free).toEqual({ 'session.maxDevices': 4 });
    const publish = async (value: object) => worker.fetch(await signed(JSON.stringify({ reason: 'fixture', ...value })), config);
    expect((await publish(old)).status).toBe(204);
    expect((await publish({ ...old, controlRevision: undefined })).status).toBe(400);
    const next = { controlRevision: 9, limits: { free: { 'sync.lease.sec': 15 } } };
    expect((await publish(next)).status).toBe(204);
    expect((await control.read()).limits.free).toEqual({ 'session.maxDevices': 4, 'sync.lease.sec': 15 });
    expect(await runInDurableObject(control, (_, state) => state.storage.kv.get('settings'))).not.toMatchObject({ limits: { free: { 'readingSync.checkpointIntervalDays': expect.anything() } } });
  } finally { clock.mockRestore(); }
});

it('accepts pre-live custom plans and defaults them to free socket access', () => {
  const previous = Object.fromEntries(Object.entries(limits)
    .filter(([key, definition]) => definition.type !== 'boolean' && !key.startsWith('sync.live.'))
    .map(([key, definition]) => [key, definition.defaults.subscriber]));
  const patch = parseControlPatch({ reason: 'legacy snapshot', controlRevision: 1, planCatalog: true, limits: { plus: previous } });
  expect(patch).not.toBeNull();
  const control = { switches: {}, limits: patch!.limits! };
  const plan = 'plus' as Plan;
  expect(resolveLimit('sync.live.maxSocketsPerReader', plan, control)).toBe(2);
  expect(resolveLimit('sync.live.peerTtlSec', plan, control)).toBe(600);
  expect(resolveLimit('sync.live.switch', plan, control)).toBe(true);
  expect(resolveLimit('sync.live.maxSocketsPerReader', 'subscriber', control)).toBe(10);
  expect(resolveLimit('sync.live.switch', 'subscriber', { ...control, switches: { 'sync.live.switch': false } })).toBe(false);
  expect(parseControlPatch({ reason: 'invalid', limits: { subscriber: { 'sync.live.maxSocketsPerReader': 21 } } })).toBeNull();
});