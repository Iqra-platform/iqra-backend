import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it } from 'vitest';
import { LedgerAlarm } from '../src/adapters/cloudflare/ledger/alarm';
import { SqliteUsage } from '../src/adapters/cloudflare/ledger/usage-repository';
import { reportTime } from '../src/core/reporting';
import type { GatewayEvent } from '../src/core/types';
import { dayMs, minuteMs, utcDay } from '../src/core/usage';

const reader = 'q'.repeat(22);
const readerId = 'f0000000-0000-4000-8000-000000000000';
let sequence = 0;
const nextId = () => String(++sequence).padStart(26, '0');

async function fixture(key: string) {
  const stub = env.READER_LEDGER.getByName(key);
  await stub.signIn(key, {
    profile: { id: readerId, email: 'synthetic@example.test' },
    device: { platform: 'web', installId: 'device' }, installHash: 'synthetic', netHash: null,
    grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
  });
  return stub;
}

function harness(storage: DurableObjectStorage, key: string, clock: () => number, sendBatch: (events: readonly GatewayEvent[]) => Promise<void>) {
  const writes: Promise<void>[] = [];
  const usage = new SqliteUsage(storage.sql);
  const alarm = new LedgerAlarm({
    storage, usage, sink: { sendBatch }, now: clock,
    account: () => ({ rk: key, account_id: readerId, plan: 'free' }),
    eventId: nextId, flushFree: () => {}, freeFlushed: () => {},
    expireAccount: () => {},
    waitUntil: write => { writes.push(write); },
  });
  return { alarm, flush: () => Promise.all(writes) };
}

it('backs off for three hours with immutable event IDs, then delivers one daily report and no repeat', async () => {
  const stub = await fixture(reader);
  const day = '2099-01-01';
  const start = reportTime(day, reader);
  let time = start;
  const delivered: GatewayEvent[][] = [];
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('UPDATE outbox SET next_at = ?', time);
    state.storage.sql.exec('INSERT INTO usage_day(day, drive_units, sync_checks, marks, limit_hits) VALUES (?, ?, ?, ?, ?)',
      day, 200, 1, JSON.stringify({ 'drive.unitsPerDay': { pct: 25, at: start - 1, crossed: { 25: start - 1 } } }),
      JSON.stringify({ 'drive.unitsPerDay': 2 }));
  });
  let original: GatewayEvent[] = [];
  for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
    await runInDurableObject(stub, async (_instance, state) => {
      const { alarm, flush } = harness(state.storage, reader, () => time, async events => {
        delivered.push([...events]);
        throw new Error('synthetic queue outage');
      });
      await alarm.run();
      await flush();
      expect(await state.storage.getAlarm()).toBe(time + minutes * minuteMs);
      expect(state.storage.sql.exec('SELECT reported_at FROM usage_day WHERE day=?', day).one()).toEqual({ reported_at: null });
      expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM daily_outbox').one()).toEqual({ count: 1 });
    });
    original = delivered[0];
    expect(delivered.at(-1)?.map(event => event.id)).toEqual(original.map(event => event.id));
    await evictDurableObject(stub);
    time += minutes * minuteMs;
  }
  expect(time - start).toBeGreaterThan(180 * minuteMs);
  await runInDurableObject(stub, async (_instance, state) => {
    const received: GatewayEvent[][] = [];
    const { alarm, flush } = harness(state.storage, reader, () => time, async events => { received.push([...events]); });
    await alarm.run();
    await alarm.run();
    await flush();
    expect(received).toEqual([original]);
    expect(received[0].find(event => event.kind === 'usage.daily')).toMatchObject({
      day, driveUnits: 200, syncChecks: 1, otherRequests: 0,
      marks: { 'drive.unitsPerDay': { pct: 25, at: start - 1 } }, limitHits: { 'drive.unitsPerDay': 2 },
    });
    expect(state.storage.sql.exec('SELECT reported_at FROM usage_day WHERE day=?', day).one()).toEqual({ reported_at: time });
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM outbox').one()).toEqual({ count: 0 });
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM daily_outbox').one()).toEqual({ count: 0 });
  });
});

it('redelivers the same report when queue acceptance is followed by a SQLite acknowledgement failure', async () => {
  const key = 'r'.repeat(22);
  const stub = await fixture(key);
  const day = '2099-02-01';
  let time = reportTime(day, key);
  const received: GatewayEvent[][] = [];
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec('DELETE FROM outbox');
    const usage = new SqliteUsage(state.storage.sql);
    expect(usage.startFreeDay(day, 'otherRequests')).toBe(true);
    expect(usage.startFreeDay(day, 'otherRequests')).toBe(false);
    state.storage.sql.exec(`
      CREATE TRIGGER fail_ack BEFORE DELETE ON outbox BEGIN SELECT RAISE(ABORT, 'test acknowledgement failure'); END
    `);
    const { alarm, flush } = harness(state.storage, key, () => time, async events => { received.push([...events]); });
    await alarm.run();
    await flush();
    expect(await state.storage.getAlarm()).toBe(time + minuteMs);
    expect(state.storage.sql.exec('SELECT reported_at FROM usage_day').one()).toEqual({ reported_at: null });
    state.storage.sql.exec('DROP TRIGGER fail_ack');
  });
  time += minuteMs;
  await evictDurableObject(stub);
  await runInDurableObject(stub, async (_instance, state) => {
    const { alarm, flush } = harness(state.storage, key, () => time, async events => { received.push([...events]); });
    await alarm.run();
    await flush();
    expect(state.storage.sql.exec('SELECT reported_at FROM usage_day').one()).toEqual({ reported_at: time });
  });
  expect(received).toHaveLength(2);
  expect(received[0]).toEqual(received[1]);
  expect(received[1][0]).toMatchObject({ kind: 'usage.daily', day, otherRequests: 1 });
});

it('keeps a single earliest alarm, prunes only reported rows and cleans up idle grants', async () => {
  const key = 's'.repeat(22);
  const stub = await fixture(key);
  const now = Date.UTC(2099, 1, 16);
  await runInDurableObject(stub, async (_instance, state) => {
    const { alarm, flush } = harness(state.storage, key, () => now, async () => { throw new Error('test'); });
    state.storage.sql.exec('DELETE FROM outbox');
    state.storage.sql.exec('DELETE FROM sessions');
    state.storage.sql.exec('UPDATE google_grant SET granted_at = ?', now - 181 * dayMs);
    state.storage.sql.exec('INSERT INTO usage_day(day, reported_at) VALUES (?, ?)', utcDay(now - 42 * dayMs), now - dayMs);
    // A rolled-back write cannot leave a phantom alarm.
    expect(() => state.storage.transactionSync(() => {
      alarm.schedule();
      throw new Error('test schedule rollback');
    })).toThrow('test schedule rollback');
    await flush();
    expect(await state.storage.getAlarm()).toBeNull();
    state.storage.transactionSync(() => alarm.schedule());
    await flush();
    expect(await state.storage.getAlarm()).toBe(now - dayMs);
    await alarm.run();
    await flush();
    expect(await state.storage.getAlarm()).toBeNull();
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM usage_day').one()).toEqual({ count: 0 });
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM google_grant').one()).toEqual({ count: 0 });
  });
});
