import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import { limits, type LimitKey } from '@iqra/contracts/limits';
import { fromNamespace } from '../src/adapters/cloudflare/ledger/session-ledger';
import { SqliteUsage } from '../src/adapters/cloudflare/ledger/usage-repository';
import { nextLadder, protectionExpired } from '../src/core/protection';
import type { CostedOp, Ctx } from '../src/core/types';
import { dayMs, utcDay } from '../src/core/usage';

const download = (bytes: number, driveUnits = 200): CostedOp => ({ kind: 'book.download', estimate: { driveUnits, bytes } });
const restore = (bytes: number): CostedOp => ({ kind: 'book.restore', estimate: { driveUnits: 100, bytes } });

async function fixture() {
  const rk = base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
  const stub = env.READER_LEDGER.getByName(rk);
  const ledger = fromNamespace(env.READER_LEDGER);
  async function signIn(installId: string) {
    const result = await ledger.signIn(rk, {
      profile: { id: crypto.randomUUID(), email: 'reader@example.test' },
      device: { installId, platform: 'web' }, installHash: 'synthetic', netHash: null,
      grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
    });
    return {
      ctx: { sid: result.sid, installId, requestId: crypto.randomUUID(), limitsVersion: 1, now: Date.now() } satisfies Ctx,
      session: { sid: result.sid, iid: installId, sub: result.accountId },
    };
  }
  return { rk, ledger, stub, a: await signIn('device-a'), signIn };
}

it('stores the estimate before a Drive callback and settles it once across eviction', async () => {
  const { rk, ledger, stub, a, signIn } = await fixture();
  const b = await signIn('device-b');
  const settings = await ledger.me(rk, a.session);
  expect(settings.usageToday).toMatchObject({ downBytes: 0, otherRequests: 1 });
  await ledger.countSyncCheck(rk, a.ctx);
  const held = await ledger.reserve(rk, a.ctx, download(1000));
  expect(held.estimate).toEqual({ driveUnits: 200, bytes: 1000 });
  await evictDurableObject(stub);
  const drive = vi.fn(async () => {
    expect((await ledger.me(rk, a.session)).usageToday).toMatchObject({
      driveUnits: 200, downBytes: 1000, downCount: 1, syncChecks: 1, otherRequests: 2,
    });
    return { driveUnits: 100, bytes: 240 };
  });
  const anotherReader = await fixture();
  expect((await anotherReader.ledger.me(anotherReader.rk, anotherReader.a.session)).usageToday.downBytes).toBe(0);
  await expect(ledger.commit(rk, b.ctx, held.resId, { driveUnits: 0, bytes: 1 }))
    .rejects.toMatchObject({ detail: { code: 'not_found' } });
  await ledger.commit(rk, a.ctx, held.resId, await drive());
  await evictDurableObject(stub);
  await ledger.commit(rk, a.ctx, held.resId, { driveUnits: 0, bytes: 0 });
  const final = await ledger.me(rk, a.session);
  expect(final.usageToday).toMatchObject({ driveUnits: 100, downBytes: 240, downCount: 1 });
  expect(final.usageMonth).toMatchObject({ driveUnits: 100, downBytes: 240 });
});

it('does not call Drive or charge usage when a limit or authorization denies a reservation', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('books.down.bytesPerDay','900','test','test',0)",
    );
  });
  const drive = vi.fn();
  const attempt = async () => {
    await ledger.reserve(rk, a.ctx, download(1000));
    drive();
  };
  await expect(attempt()).rejects.toMatchObject({ detail: { code: 'rate_limited', limit: 'books.down.bytesPerDay' } });
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("UPDATE account SET state = 'suspended', state_reason = 'test'");
  });
  await expect(attempt()).rejects.toMatchObject({ detail: { code: 'account_suspended' } });
  await ledger.signOut(rk, a.session, false);
  await expect(attempt()).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
  expect(drive).not.toHaveBeenCalled();
  expect(await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec('SELECT drive_units, down_bytes, limit_hits FROM usage_day').one()))
    .toEqual({ drive_units: 0, down_bytes: 0, limit_hits: '{"books.down.bytesPerDay":1}' });
});

it('serializes competing reservations across devices without exceeding the available balance', async () => {
  const { rk, ledger, stub, a, signIn } = await fixture();
  const b = await signIn('device-b');
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('drive.unitsPerDay','300','test','test',0)",
    );
  });
  const results = await Promise.allSettled([
    ledger.reserve(rk, a.ctx, download(50)), ledger.reserve(rk, b.ctx, download(50)),
  ]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(result => result.status === 'rejected')).toMatchObject({
    reason: { detail: { code: 'rate_limited', limit: 'drive.unitsPerDay' } },
  });
  expect((await ledger.me(rk, a.session)).usageToday).toMatchObject({ driveUnits: 200, downBytes: 50 });
});

it('preserves quota bounds across mixed settlements, clamped values, retries and restarts', async () => {
  const { rk, ledger, stub, a } = await fixture();
  let minimum = 0;
  let maximum = 0;
  for (let i = 1; i <= 12; i++) {
    const estimate = i * 100;
    const held = await ledger.reserve(rk, a.ctx, download(estimate, 100));
    maximum += estimate;
    if (i % 4 === 0) {
      await evictDurableObject(stub);
      minimum += estimate;
    } else {
      const bytes = i % 3 === 0 ? estimate + 50 : i * 10;
      const billed = Math.min(bytes, estimate);
      const actual = { driveUnits: 80, bytes };
      await ledger.commit(rk, a.ctx, held.resId, actual);
      await ledger.commit(rk, a.ctx, held.resId, { driveUnits: 0, bytes: 0 });
      minimum += billed;
    }
    const total = (await ledger.me(rk, a.session)).usageToday.downBytes;
    expect(total).toBeGreaterThanOrEqual(minimum);
    expect(total).toBeLessThanOrEqual(maximum);
  }
  expect((await ledger.me(rk, a.session)).usageToday.downBytes).toBe(minimum);
});

it('checks UTC minute and rolling days, and applies late settlement to the original day and restore window', async () => {
  const { stub } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    const usage = new SqliteUsage(state.storage.sql);
    const now = Date.UTC(2026, 0, 8, 12);
    const limit = (key: LimitKey) => ({
      'books.down.bytesPer7Days': 100, 'books.restore.bytesPer30Days': 500, 'sync.writes.perMinute': 1,
    } as Partial<Record<LimitKey, number>>)[key] ?? Number(limits[key].defaults.free);
    const tx = <T>(fn: () => T) => state.storage.transactionSync(fn);
    tx(() => usage.seed([
      { day: '2026-01-01', driveUnits: 1, downBytes: 90 },
      { day: '2026-01-02', driveUnits: 1, downBytes: 45 },
      { day: '2026-01-04', driveUnits: 1, downBytes: 30 },
      { day: '2026-01-08', driveUnits: 1, downBytes: 10 },
    ]));
    expect(() => tx(() => usage.reserve(download(70), 'device', now, limit))).toThrow(expect.objectContaining({
      detail: { code: 'rate_limited', limit: 'books.down.bytesPer7Days', retryAfterSec: 216_000 },
    }));
    expect(usage.view(now, new Map()).month.downBytes).toBe(175);
    const write = { kind: 'shard.write', estimate: { driveUnits: 50, bytes: 200 } } satisfies CostedOp;
    const earlier = tx(() => usage.reserve(write, 'device', now, limit));
    expect(() => tx(() => usage.reserve(write, 'device', now + 59_999, limit))).toThrow(expect.objectContaining({
      detail: { code: 'rate_limited', limit: 'sync.writes.perMinute', retryAfterSec: 1 },
    }));
    tx(() => usage.reserve(write, 'device', now + 60_000, limit));
    tx(() => usage.commit(earlier.resId, 'device', { driveUnits: 10, bytes: 20 }));
    expect(state.storage.sql.exec('SELECT minute_units FROM usage_day WHERE day = ?', utcDay(now)).one())
      .toEqual({ minute_units: 50 });

    const held = tx(() => usage.reserve(restore(400), 'device', now, limit, [50]));
    tx(() => usage.reserve(restore(450), 'other-device', now, limit));
    expect(() => tx(() => usage.reserve(restore(110), 'device', now, limit))).toThrow(expect.objectContaining({
      detail: { code: 'rate_limited', limit: 'books.restore.bytesPer30Days', retryAfterSec: 30 * dayMs / 1000 },
    }));
    tx(() => usage.reserve(restore(450), 'device', now + 30 * dayMs, limit, [50]));
    tx(() => usage.commit(held.resId, 'device', { driveUnits: 30, bytes: 200 }));
    expect(usage.view(now, new Map()).today.restoreBytes).toBe(650);
    expect(usage.view(now + 30 * dayMs, new Map()).today.restoreBytes).toBe(450);
    expect(state.storage.sql.exec("SELECT bytes_used FROM restore_grants WHERE install_id = 'device'").one())
      .toEqual({ bytes_used: 450 });
    expect(state.storage.sql.exec("SELECT window_start, crossed FROM restore_usage_marks WHERE install_id = 'device'").one())
      .toEqual({ window_start: now + 30 * dayMs, crossed: JSON.stringify({ 50: now + 30 * dayMs }) });
    const pruned = tx(() => usage.reserve(download(1), 'device', now, limit));
    state.storage.sql.exec('DELETE FROM usage_day WHERE day = ?', utcDay(now));
    tx(() => usage.commit(pruned.resId, 'device', { driveUnits: 0, bytes: 0 }));
    expect(usage.view(now, new Map()).today.restoreBytes).toBe(0);
  });
});

it('rolls back an incomplete reserve and leaves buffered counters available to retry', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await ledger.countSyncCheck(rk, a.ctx);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`
      CREATE TRIGGER simulate_reservation_failure BEFORE INSERT ON usage_reservations BEGIN
        SELECT RAISE(ABORT, 'synthetic failure');
      END;
    `);
  });
  await expect(ledger.reserve(rk, a.ctx, download(1000))).rejects.toThrow('synthetic failure');
  await runInDurableObject(stub, (_instance, state) => {
    expect(state.storage.sql.exec('SELECT COUNT(*) AS used FROM usage_day').one()).toEqual({ used: 0 });
    state.storage.sql.exec('DROP TRIGGER simulate_reservation_failure');
  });
  await ledger.reserve(rk, a.ctx, download(1000));
  expect((await ledger.me(rk, a.session)).usageToday).toMatchObject({ downBytes: 1000, syncChecks: 1 });
});

it('adds the usage tables to an existing Ledger and preserves recovered floors on settlement', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('DROP TABLE usage_reservations; DROP TABLE usage_seed_floors');
    state.storage.sql.exec('INSERT INTO usage_day (day, down_bytes) VALUES (?, 20)', utcDay(Date.now()));
  });
  await evictDurableObject(stub);
  expect((await ledger.me(rk, a.session)).usageToday.downBytes).toBe(20);
  const held = await ledger.reserve(rk, a.ctx, download(1000));
  const day = held.resId.slice(0, 10);
  await stub.seedUsage([{ day, driveUnits: 0, downBytes: 800 }]);
  await ledger.commit(rk, a.ctx, held.resId, { driveUnits: 100, bytes: 100 });
  expect((await ledger.me(rk, a.session)).usageToday.downBytes).toBe(800);
  expect(await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec('SELECT version FROM schema_version').one())).toEqual({ version: 2 });
});

it('persists each configured crossing with its first timestamp even when usage falls and recrosses', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(`
      INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES
        ('books.down.bytesPerDay','1000','test','test',0),
        ('usage.thresholds','[20,45,90,100]','test','test',0)
    `);
  });
  const marks = () => runInDurableObject(stub, (_instance, state) => {
    const row = state.storage.sql.exec<{ marks: string }>('SELECT marks FROM usage_day').one();
    return JSON.parse(row.marks)['books.down.bytesPerDay'] as { pct: number; at: number; crossed: Record<string, number> };
  });
  const first = await ledger.reserve(rk, a.ctx, download(250));
  const mark = await marks();
  expect(mark).toMatchObject({ pct: 20, crossed: { 20: mark.at } });
  await ledger.commit(rk, a.ctx, first.resId, { driveUnits: 200, bytes: 100 });
  await evictDurableObject(stub);
  await ledger.reserve(rk, a.ctx, download(150));
  expect(await marks()).toEqual(mark);
  await ledger.reserve(rk, a.ctx, download(300));
  await ledger.reserve(rk, a.ctx, download(450));
  const final = await marks();
  expect(final.pct).toBe(100);
  expect(Object.keys(final.crossed)).toEqual(['20', '45', '90', '100']);
  expect(final.crossed['20']).toBe(mark.at);
  await expect(ledger.reserve(rk, a.ctx, download(1))).rejects.toMatchObject({
    detail: { code: 'rate_limited', limit: 'books.down.bytesPerDay' },
  });
  expect(await marks()).toEqual(final);
});

it('durably throttles to half the budget, suspends on a repeat flag, and expires on access', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('books.down.bytesPerDay','1000','test','test',0)",
    );
  });
  const refused = () => expect(ledger.reserve(rk, a.ctx, download(1100))).rejects.toMatchObject({
    detail: { code: 'rate_limited', limit: 'books.down.bytesPerDay' },
  });
  for (let i = 0; i < 3; i++) await refused();
  await evictDurableObject(stub);
  expect(await ledger.me(rk, a.session)).toMatchObject({
    state: 'throttled', limits: { 'books.down.bytesPerDay': 500, 'session.maxDevices': 5 },
  });
  await ledger.reserve(rk, a.ctx, download(500));
  for (let i = 0; i < 3; i++) await refused();
  expect(await ledger.me(rk, a.session)).toMatchObject({ state: 'suspended' });
  await expect(ledger.reserve(rk, a.ctx, download(1))).rejects.toMatchObject({
    detail: { code: 'account_suspended', reasonCode: 'ladder_step_3' },
  });
  const persisted = await runInDurableObject(stub, (_instance, state) => {
    const row = state.storage.sql.exec<{ state_until: number }>('SELECT state_until FROM account').one();
    const usage = state.storage.sql.exec<{ down_bytes: number; limit_hits: string }>('SELECT down_bytes, limit_hits FROM usage_day').one();
    const events = state.storage.sql.exec<{ kind: string; payload: string }>(
      'SELECT kind, payload FROM outbox ORDER BY created_at',
    ).toArray().map(({ kind, payload }) => ({ kind, body: JSON.parse(payload) }));
    state.storage.sql.exec('UPDATE account SET state_until = 1');
    return { row, usage, events };
  });
  expect(persisted.usage).toEqual({ down_bytes: 500, limit_hits: '{"books.down.bytesPerDay":6}' });
  const refusals = persisted.events.filter(event => event.kind === 'limit.hit');
  const flags = persisted.events.filter(event => event.kind === 'abuse.flag');
  const transitions = persisted.events.filter(event => event.kind === 'account.state');
  expect(refusals).toHaveLength(6);
  expect(flags).toHaveLength(2);
  expect(flags.map(event => event.body.step).sort()).toEqual([2, 3]);
  const throttled = transitions.find(event => event.body.to === 'throttled')!.body;
  const suspended = transitions.find(event => event.body.to === 'suspended')!.body;
  expect(throttled.until - throttled.at).toBe(dayMs);
  expect(persisted.row.state_until - suspended.at).toBe(3 * dayMs);
  await evictDurableObject(stub);
  expect(await ledger.me(rk, a.session)).toMatchObject({ state: 'active', until: null, limits: { 'books.down.bytesPerDay': 1000 } });
  await ledger.reserve(rk, a.ctx, download(500));
  const expiry = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec(
    "SELECT COUNT(*) AS count FROM outbox WHERE kind = 'account.state' AND json_extract(payload, '$.reason') = 'protection_expired'",
  ).one());
  expect(expiry).toEqual({ count: 1 });
});

it('keeps limit evidence atomic when writing the outbox fails', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('ladder.throttleEvents','1','test','test',0)");
    state.storage.sql.exec(`
      CREATE TRIGGER fail_abuse_evidence BEFORE INSERT ON outbox WHEN NEW.kind = 'abuse.flag'
      BEGIN SELECT RAISE(ABORT, 'synthetic abuse outbox failure'); END;
    `);
  });
  await expect(ledger.reserve(rk, a.ctx, download(1, 40_000))).rejects.toThrow('synthetic abuse outbox failure');
  expect(await ledger.me(rk, a.session)).toMatchObject({ state: 'active', usageToday: { driveUnits: 0 } });
  await runInDurableObject(stub, (_instance, state) => {
    expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM usage_day').one()).toEqual({ count: 0 });
    expect(state.storage.sql.exec("SELECT COUNT(*) AS count FROM outbox WHERE kind = 'limit.hit'").one()).toEqual({ count: 0 });
  });
});

it('uses daily booked amounts, configurable medians and the fallback floors in the ladder', () => {
  const now = Date.UTC(2026, 11, 12, 10);
  const account = { state: 'active' as const, flagged_at: null, ladder_hour: null, ladder_events: 0 };
  const config = { events: 3, throttleX: 3, suspendX: 10, suspendHours: 48, medianUnits: 0, medianBytes: 0 };
  expect(nextLadder(account, now, { driveUnits: 15_000, downBytes: 0 }, config).step).toBe(0);
  expect(nextLadder(account, now, { driveUnits: 15_001, downBytes: 0 }, config).step).toBe(2);
  expect(nextLadder(account, now, { driveUnits: 50_001, downBytes: 0 }, config)).toMatchObject({
    step: 3, until: now + 2 * dayMs,
  });
  expect(nextLadder(account, now, { driveUnits: 50_001, downBytes: 0 }, { ...config, medianUnits: 20_000 }).step).toBe(0);
  expect(nextLadder(account, now, { driveUnits: 0, downBytes: 1_000_000_001 }, config).step).toBe(3);
  expect(nextLadder({ ...account, ladder_hour: 0, ladder_events: 2 }, now, { driveUnits: 0, downBytes: 0 }, config))
    .toMatchObject({ hits: 1, step: 0 });
  expect(protectionExpired('throttled', now, now - 1)).toBe(false);
  expect(protectionExpired('throttled', now, now)).toBe(true);
  expect(protectionExpired('suspended', null, now)).toBe(false);
});

it('records only settled usage under the policy captured at reservation', async () => {
  const { stub } = await fixture();
  const now = Date.now();
  await runInDurableObject(stub, (_instance, state) => state.storage.transactionSync(() => {
    const usage = new SqliteUsage(state.storage.sql);
    const limit = (key: LimitKey) => key === 'books.down.bytesPerDay' ? 100 : 10_000;
    const first = usage.reserve(download(90, 0), 'device-a', now, limit, [25, 90], 'free');
    expect(usage.report(utcDay(now)).measurements).toBeUndefined();
    usage.commit(first.resId, 'device-a', { driveUnits: 0, bytes: 20 });
    const initial = usage.report(utcDay(now)).measurements!.find(row => row.limitKey === 'books.down.bytesPerDay');
    expect(initial).toEqual({ limitKey: 'books.down.bytesPerDay', plan: 'free', configured: [25, 90], reached: [] });
    expect(usage.commit(first.resId, 'device-a', { driveUnits: 0, bytes: 90 })).toBe(false);
    const second = usage.reserve(download(70, 0), 'device-a', now, limit, [25, 90], 'subscriber');
    usage.commit(second.resId, 'device-a', { driveUnits: 0, bytes: 70 });
    const rows = usage.report(utcDay(now)).measurements!.filter(row => row.limitKey === 'books.down.bytesPerDay');
    expect(rows).toEqual([
      { limitKey: 'books.down.bytesPerDay', plan: 'free', configured: [25, 90], reached: [] },
      { limitKey: 'books.down.bytesPerDay', plan: 'subscriber', configured: [25, 90], reached: [25, 90] },
    ]);
  }));
});

it('records one consented foreground sample per reader UTC day', async () => {
  const { stub } = await fixture();
  const day = utcDay(Date.now());
  await runInDurableObject(stub, (_instance, state) => state.storage.transactionSync(() => {
    const usage = new SqliteUsage(state.storage.sql);
    usage.recordForeground(day, 'free', 'EG');
    usage.recordForeground(day, 'subscriber', 'US');
    expect(usage.report(day).activity).toEqual({ country: 'EG', plan: 'free' });
    expect(usage.report(day).syncWrites).toBe(0);
    usage.recordReadingJournal(day, 5);
    const held = usage.reserve({kind: 'reading.checkpoint', estimate: {driveUnits: 50, bytes: 0}}, 'reading-checkpoint', Date.now(), () => 1000);
    usage.commit(held.resId, 'reading-checkpoint', {driveUnits: 50, bytes: 0});
    expect(usage.report(day).syncActivity).toEqual({journalOps: 5, checkpointRequests: 1, checkpointUnits: 50});
  }));
});

it('allows explicit per-plan overage while measuring the nominal threshold', async () => {
  const { rk, ledger, stub, a } = await fixture();
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('books.down.bytesPerDay','100','test','test',0), ('usage.overage.books.down.bytesPerDay','50','test','test',0)");
  });
  const held = await ledger.reserve(rk, a.ctx, download(125, 0));
  await ledger.commit(rk, a.ctx, held.resId, { driveUnits: 0, bytes: 125 });
  const report = await runInDurableObject(stub, (_instance, state) => new SqliteUsage(state.storage.sql).report(utcDay(Date.now())));
  expect(report.measurements?.find(row => row.limitKey === 'books.down.bytesPerDay')?.reached).toContain(100);
  await expect(ledger.reserve(rk, a.ctx, download(26, 0))).rejects.toMatchObject({ detail: { code: 'rate_limited', limit: 'books.down.bytesPerDay' } });
});

it.each([
  { plan: 'free', devices: 5, sockets: 0, daily: 300_000_000, weekly: 1_000_000_000, restore: 2_000_000_000 },
  { plan: 'subscriber', devices: 10, sockets: 10, daily: 1_500_000_000, weekly: 6_000_000_000, restore: 5_000_000_000 },
])('enforces the $plan device and transfer defaults and exposes live capability', async ({ plan, devices, sockets, daily, weekly, restore: restoreBytes }) => {
  const { rk, ledger, stub, a, signIn } = await fixture();
  if (plan === 'subscriber') {
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("UPDATE account SET plan='subscriber', plan_until=?", Date.now() + 86_400_000);
    });
  }
  const me = await ledger.me(rk, a.session);
  expect(me.limits).toMatchObject({
    'session.maxDevices': devices, 'sync.live.maxSocketsPerReader': sockets,
    'sync.live.switch': true, 'sync.live.peerTtlSec': 600,
    'books.down.bytesPerDay': daily, 'books.down.bytesPer7Days': weekly,
    'books.restore.bytesPer30Days': restoreBytes,
  });
  await expect(ledger.reserve(rk, a.ctx, download(daily + 1, 0))).rejects.toMatchObject({ detail: { code: 'rate_limited', limit: 'books.down.bytesPerDay' } });
  await expect(ledger.reserve(rk, a.ctx, restore(restoreBytes + 1))).rejects.toMatchObject({ detail: { code: 'rate_limited', limit: 'books.restore.bytesPer30Days' } });
  for (let i = 1; i < devices; i++) await signIn(`device-${i}`);
  expect((await ledger.me(rk, a.session)).devices).toHaveLength(devices);
  // Make the first install unambiguously oldest before the next new install.
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec('UPDATE sessions SET last_used_at = last_used_at - 1000 WHERE sid = ?', a.ctx.sid);
  });
  const next = await signIn('extra-device');
  expect((await ledger.me(rk, next.session)).devices).toHaveLength(devices);
  await expect(ledger.me(rk, a.session)).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
  expect(await runInDurableObject(stub, (_, state) => state.storage.sql.exec('SELECT revoke_reason FROM sessions WHERE sid=?', a.ctx.sid).one())).toMatchObject({ revoke_reason: 'device_limit' });
});