import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, it, vi } from 'vitest';
import { governorPort, type Governor, type GovernorEnv } from '../src/adapters/cloudflare/governor/governor-object';
import { governorShard } from '../src/core/governor';
import type { GatewayEvent } from '../src/core/types';
import { minuteMs, utcDay } from '../src/core/usage';
import { GovernorMiddleware } from '../src/http/middleware/governor';

it('persists SQLite samples, applies both quotas, and shields restarts until the minute rolls over', async () => {
  const stub = env.GOVERNOR.getByName('2');
  const base = Math.ceil(Date.now() / minuteMs) * minuteMs + minuteMs;
  try {
    // An empty shard gives deferrable traffic a conservative startup level.
    await stub.level();
    await runInDurableObject(stub, async (object, state) => {
      const instance = object as unknown as Governor;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
      try {
        expect(await instance.report({ driveUnits: 43_749, egressBytes: 0 })).toBe('normal');
        expect(await instance.report({ driveUnits: 1, egressBytes: 0 })).toBe('defer');
        expect(state.storage.sql.exec('SELECT * FROM governor_days').toArray()).toEqual([]);
        clock.mockReturnValue(base + 5_000);
        await instance.alarm();
        expect(state.storage.sql.exec('SELECT drive_units, defer_minutes FROM governor_days').one())
          .toEqual({ drive_units: 43_750, defer_minutes: 1 });
        expect(await instance.report({ driveUnits: 0, egressBytes: Math.ceil((2 ** 40) * 0.9 / 16) })).toBe('essential');
      } finally {
        clock.mockRestore();
        await state.storage.deleteAlarm();
      }
    });
    await evictDurableObject(stub);
    expect(await stub.level()).toBe('defer');
    await runInDurableObject(stub, async object => {
      const instance = object as unknown as Governor;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base + minuteMs);
      try { expect(await instance.level()).toBe('normal'); }
      finally { clock.mockRestore(); }
    });
  } finally {
    await runInDurableObject(stub, async (_instance, state) => { await state.storage.deleteAlarm(); });
  }
});

it('retries a daily report with its original ID and sends each shard day once', async () => {
  const stub = env.GOVERNOR.getByName('3');
  const events: GatewayEvent[] = [];
  await runInDurableObject(stub, async (object, state) => {
    const instance = object as unknown as Governor;
    const bindings = (instance as unknown as { env: GovernorEnv }).env;
    const previous = bindings.CP_INBOX;
    let fail = true;
    bindings.CP_INBOX = { sendBatch: async (messages: Iterable<{ body: GatewayEvent }>) => {
      events.push(...Array.from(messages, message => message.body));
      if (fail) throw new Error('offline');
    } } as unknown as Queue<GatewayEvent>;
    const today = Date.parse(utcDay(Date.now()));
    const day = utcDay(today - 1);
    state.storage.sql.exec("INSERT INTO governor_days VALUES (?,1200,2048,300,2,1,0,0,'normal',NULL)", day);
    try {
      await expect(instance.sendDaily(3, today)).rejects.toThrow('offline');
      fail = false;
      await instance.sendDaily(3, today);
      await instance.sendDaily(3, today);
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual(events[1]);
      expect(events[1]).toMatchObject({ kind: 'governor.daily', shard: 3, day, egressBytes: 2048, peakUnitsPerMin: 300 });
    } finally {
      if (previous) bindings.CP_INBOX = previous;
      else delete bindings.CP_INBOX;
    }
  });
});

it('batches on count and elapsed time and latches quota failures across shards for 60 seconds', async () => {
  let now = 100_000;
  const reader = 'reader-test';
  const report = vi.fn(async () => 'defer' as const);
  const middleware = new GovernorMiddleware({ level: async () => 'normal', report }, () => now);
  const usage = { driveUnits: 2, egressBytes: 1 };
  for (let i = 0; i < 99; i++) await middleware.record(reader, usage);
  expect(report).not.toHaveBeenCalled();
  await middleware.record(reader, usage);
  expect(report).toHaveBeenLastCalledWith(governorShard(reader), { driveUnits: 200, egressBytes: 100 });
  expect((await middleware.admit(reader, 'restore'))?.status).toBe(503);
  expect(await middleware.admit(reader, 'upload', 50_000_000)).toBeUndefined();
  expect((await middleware.admit(reader, 'upload', 50_000_001))?.status).toBe(503);
  await middleware.record(reader, usage, { status: 403, reason: 'rateLimitExceeded' });
  expect((await middleware.admit('other-reader', 'other'))?.headers.get('Retry-After')).toBe('60');
  expect(await middleware.admit(reader, 'open_current_book')).toBeUndefined();
  expect(await middleware.admit(reader, 'save_edits')).toBeUndefined();
  await middleware.flushAfterInterval(reader, async ms => { now += ms; });
  expect(report).toHaveBeenLastCalledWith(governorShard(reader), usage);
  now += 50_000;
  expect(await middleware.admit(reader, 'other')).toBeUndefined();
  await middleware.record(reader, usage, { status: 429 });
  expect((await middleware.admit(reader, 'other'))?.status).toBe(503);
});

it('routes usage to the stable shard through the Durable Object port', async () => {
  const port = governorPort(env.GOVERNOR);
  expect(await port.report(4, { driveUnits: 57_000, egressBytes: 0 })).toBe('essential');
  expect(await port.level(4)).toBe('essential');
});

