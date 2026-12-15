import { runInDurableObject, evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { SqliteCheckpointJobs, migrateCheckpointJobs } from '../src/adapters/cloudflare/ledger/checkpoint-jobs';
import { checkpointSettings, nextCheckpointTime } from '../src/core/checkpoint-time';
import { defaultControl, parseControlPatch } from '../src/core/control';
import { dayMs, minuteMs } from '../src/core/usage';
import type { Ctx, ReadingOperation, ReadingRecord } from '../src/core/types';
import { isNewerReadingRecord, readingKey } from '../src/core/reading-order';
import { FakeLedger } from './fakes/fake-ledger';
import { FakeClock, FakeDrive, FakeIds } from './fakes/services';

const reader = 'checkpoint-reader';
const generation = 'generation-a';
const today = Date.UTC(2026, 11, 11);
const timing = { hourUtc: 6, intervalDays: 1, jitterMinutes: 0, retryMaxSec: 90 };
const due = today + 360 * minuteMs;

it('resolves dashboard policy through the shared Control contract and defaults to one day', () => {
  expect(checkpointSettings('free', defaultControl)).toMatchObject({ intervalDays: 1, maxBytes: 4_194_304 });
  const patch = parseControlPatch({
    reason: 'Synthetic cadence',
    limits: { free: { 'readingSync.checkpointIntervalDays': 2, 'readingSync.checkpointMaxBytes': 2_097_152 },
      subscriber: { 'readingSync.checkpointIntervalDays': 3 } },
  });
  expect(patch).not.toBeNull();
  const settings = { ...defaultControl, ...patch };
  expect(checkpointSettings('free', settings)).toMatchObject({ intervalDays: 2, maxBytes: 2_097_152 });
  expect(checkpointSettings('subscriber', settings).intervalDays).toBe(3);
  for (const value of [0, 8, 1.5, '2']) {
    expect(parseControlPatch({ reason: 'Invalid cadence',
      limits: { free: { 'readingSync.checkpointIntervalDays': value } } })).toBeNull();
  }
});

const fixture = (name: string) => {
  const stub = env.READER_LEDGER.getByName(name.repeat(22));
  return {
    stub,
    withJobs<T>(fn: (jobs: SqliteCheckpointJobs, sql: SqlStorage) => T) {
      return runInDurableObject(stub, (_, { storage }) => {
        migrateCheckpointJobs(storage.sql);
        storage.sql.exec('CREATE TABLE IF NOT EXISTS synthetic_head (generation TEXT PRIMARY KEY, revision INTEGER NOT NULL)');
        const jobs = new SqliteCheckpointJobs(storage, () => storage.sql.exec<{ generation: string; revision: number }>(
          'SELECT * FROM synthetic_head',
        ).toArray()[0]);
        return fn(jobs, storage.sql);
      });
    },
  };
};

it('brings a pending checkpoint forward once and preserves a running job and its retry', async () => {
  const { withJobs } = fixture('j');
  await withJobs((jobs, sql) => {
    expect(jobs.requestNow('empty', 'No changes', today)).toBe('up_to_date');
    sql.exec('INSERT INTO synthetic_head VALUES (?,6)', generation);
    expect(jobs.markDirty(reader, today, timing)).toBe(due);
    expect(jobs.requestNow('manual', 'Pilot backup', today + 1000)).toBe('accepted');
    expect(jobs.status()).toMatchObject({ revision: 6, backedUpRevision: 0, nextRunAt: today + 1000 });
    expect(jobs.requestNow('manual', 'Pilot backup', today + 2000)).toBe('accepted');
    expect(() => jobs.requestNow('manual', 'Different reason', today)).toThrow('conflict');
    const job = jobs.begin(today + 1000)!;
    const retry = jobs.retry(generation, job.jobId, today + 1000, timing);
    expect(jobs.requestNow('during-retry', 'Pilot backup', today + 2000)).toBe('pending');
    expect(jobs.nextWake()).toBe(retry);
    expect(jobs.begin(retry)).toEqual(job);
    jobs.complete(generation, { ...job, manifestId: 'verified-drive-receipt' }, reader, retry, timing);
    expect(jobs.requestNow('clean', 'Pilot backup', retry)).toBe('up_to_date');
    expect(jobs.status()).toEqual({ revision: 6, backedUpRevision: 6, nextRunAt: null, failures: 0 });
  });
});

it('keeps idle readers idle and bounds a stable UTC jitter', async () => {
  const { withJobs } = fixture('c');
  await withJobs((jobs, sql) => {
    expect(jobs.markDirty(reader, today, timing)).toBeNull();
    expect(jobs.nextWake()).toBeNull();
    expect(sql.exec('SELECT * FROM checkpoint_job').toArray()).toEqual([]);
    sql.exec('INSERT INTO synthetic_head VALUES (?,1)', generation);
    expect(jobs.markDirty(reader, today, timing)).toBe(due);
    expect(jobs.begin(due - 1)).toBeNull();
  });
  const random = { ...timing, jitterMinutes: 30 };
  const jittered = nextCheckpointTime(today, reader, random);
  expect(jittered).toBeGreaterThanOrEqual(due);
  expect(jittered).toBeLessThanOrEqual(due + 30 * minuteMs);
  expect(nextCheckpointTime(today + dayMs, reader, random)).toBe(jittered + dayMs);
});

it('preserves the claimed cutoff across eviction and backoff, then schedules racing changes', async () => {
  const { stub, withJobs } = fixture('d');
  const claimed = await withJobs((jobs, sql) => {
    sql.exec('INSERT INTO synthetic_head VALUES (?,12)', generation);
    jobs.markDirty(reader, today, timing);
    const job = jobs.begin(due);
    if (!job) throw new Error('Expected a checkpoint');
    sql.exec('UPDATE synthetic_head SET revision=13');
    expect(jobs.markDirty(reader, due, timing)).toBe(due);
    expect(jobs.retry(generation, job.jobId, due, timing)).toBe(due + minuteMs);
    return job;
  });
  await evictDurableObject(stub);
  await withJobs(jobs => {
    expect(jobs.begin(due)).toBeNull();
    expect(jobs.begin(due + minuteMs)).toEqual(claimed);
    expect(jobs.retry(generation, claimed.jobId, due + minuteMs, timing)).toBe(due + 150_000);
    expect(() => jobs.complete(generation, { ...claimed, targetRev: 13, manifestId: 'wrong' }, reader, due, timing))
      .toThrow('conflict');
    const result = { ...claimed, manifestId: 'synthetic-manifest' };
    expect(jobs.complete(generation, result, reader, due + 150_000, timing)).toBe(due + dayMs);
    expect(jobs.complete(generation, result, reader, due + 150_000, timing)).toBe(due + dayMs);
    expect(jobs.begin(due + dayMs)).toMatchObject({ targetRev: 13, previousManifest: 'synthetic-manifest' });
  });
});

it('blocks a stale job after deletion or generation change before updating the committed manifest', async () => {
  const { withJobs } = fixture('e');
  await withJobs((jobs, sql) => {
    sql.exec('INSERT INTO synthetic_head VALUES (?,1)', generation);
    jobs.markDirty(reader, today, timing);
    const job = jobs.begin(due);
    if (!job) throw new Error('Expected a checkpoint');
    sql.exec('DELETE FROM synthetic_head');
    expect(jobs.nextWake()).toBeNull();
    expect(jobs.begin(due)).toBeNull();
    expect(() => jobs.complete(generation, { ...job, manifestId: 'stale' }, reader, due, timing)).toThrow('reset_required');
    sql.exec("INSERT INTO synthetic_head VALUES ('generation-b',1)");
    expect(() => jobs.retry(generation, job.jobId, due, timing)).toThrow('reset_required');
    expect(sql.exec('SELECT checkpoint_rev,manifest_id FROM checkpoint_job').one())
      .toEqual({ checkpoint_rev: 0, manifest_id: null });
  });
});

it('does not schedule twice on one UTC day when another edit arrives after a clean completion', async () => {
  const { withJobs } = fixture('f');
  await withJobs((jobs, sql) => {
    sql.exec('INSERT INTO synthetic_head VALUES (?,1)', generation);
    jobs.markDirty(reader, today, timing);
    const job = jobs.begin(due);
    if (!job) throw new Error('Expected a checkpoint');
    expect(jobs.complete(generation, { ...job, manifestId: 'clean' }, reader, due, timing)).toBeNull();
    sql.exec('UPDATE synthetic_head SET revision=2');
    expect(jobs.markDirty(reader, due, timing)).toBe(due + dayMs);
  });
});

it('schedules dirty readers at the configured two or three day interval and keeps an active retry pinned', async () => {
  for (const [name, intervalDays] of [['h', 2], ['i', 3]] as const) {
    const { stub, withJobs } = fixture(name);
    const policy = { ...timing, intervalDays };
    const job = await withJobs((jobs, sql) => {
      sql.exec('INSERT INTO synthetic_head VALUES (?,1)', generation);
      expect(jobs.markDirty(reader, today, timing)).toBe(due);
      const claimed = jobs.begin(due)!;
      sql.exec('UPDATE synthetic_head SET revision=2');
      expect(jobs.retry(generation, claimed.jobId, due, policy)).toBe(due + minuteMs);
      expect(jobs.markDirty(reader, due, policy)).toBe(due + minuteMs);
      return claimed;
    });
    await evictDurableObject(stub);
    await withJobs(jobs => {
      expect(jobs.begin(due + minuteMs)).toEqual(job);
      const next = due + intervalDays * dayMs;
      expect(jobs.complete(generation, { ...job, manifestId: 'synthetic-file' }, reader, due + minuteMs, policy)).toBe(next);
      expect(jobs.begin(next - 1)).toBeNull();
      expect(jobs.begin(next)).toMatchObject({ targetRev: 2, previousManifest: 'synthetic-file' });
    });
  }
});

it('restores the published cutoff and replays a racing edit after a failed Drive checkpoint', async () => {
  const { stub, withJobs } = fixture('g');
  const clock = new FakeClock(today);
  const drive = new FakeDrive(clock, new FakeIds());
  const ledger = new FakeLedger(clock);
  const fileOwner = { accessToken: 'synthetic', expiresAt: today + 4 * dayMs };
  drive.authorize(fileOwner, reader);
  const profile = { id: 'synthetic-reader', email: 'synthetic@example.test' };
  const session = await ledger.signIn(reader, {
    profile,
    device: { installId: 'install-a', platform: 'web' }, installHash: 'synthetic', netHash: null,
    grant: { refreshEnc: 'synthetic', keyVersion: 1, scopes: 'drive.appdata', status: 'ok' },
  });
  const ctx = (): Ctx => ({ sid: session.sid, installId: 'install-a', requestId: 'fixture', limitsVersion: 1, now: clock.now() });
  const bookId = '86c50533-bef0-4312-83ef-dac359268003';
  const edit = (index: number): ReadingOperation => ({
    opId: '018fd313-0654-7562-b346-00000000000' + index, kind: 'position', bookId, recordId: bookId,
    modifiedAt: today + index, deleted: false, payload: { format: 'pdf', page: index },
  });
  const before = await ledger.snapshot(reader, ctx());
  const firstAppend = await ledger.append(reader, ctx(), [edit(1)]);
  const first = await withJobs((jobs, sql) => {
    sql.exec('INSERT INTO synthetic_head VALUES (?,?)', generation, firstAppend.revision);
    jobs.markDirty(reader, today, timing);
    return jobs.begin(due)!;
  });

  // Represent a published snapshot with a synthetic Drive fixture. No production manifest format is implied.
  const stage = async (target: number) => {
    const { changes } = await ledger.changesAfter(reader, ctx(), before.nextCursor);
    const records = new Map<string, ReadingRecord>();
    for (const { rev, ...record } of changes) {
      if (rev > target) continue;
      const key = readingKey(record);
      const current = records.get(key);
      if (!current || isNewerReadingRecord(record, current)) records.set(key, record);
    }
    return drive.createAppData(fileOwner, 'synthetic-checkpoint', new Response(JSON.stringify([...records.values()])).body!);
  };
  const firstFile = await stage(first.targetRev);
  await withJobs(jobs => jobs.complete(generation, { ...first, manifestId: firstFile.id }, reader, due, timing));

  const secondAppend = await ledger.append(reader, ctx(), [edit(2)]);
  const resumeAt = (await ledger.snapshot(reader, ctx())).nextCursor;
  const nextDue = due + dayMs;
  const second = await withJobs((jobs, sql) => {
    sql.exec('UPDATE synthetic_head SET revision=?', secondAppend.revision);
    jobs.markDirty(reader, today + dayMs, timing);
    return jobs.begin(nextDue)!;
  });
  expect(second).toMatchObject({ targetRev: 2, previousManifest: firstFile.id });
  const racing = await ledger.append(reader, ctx(), [edit(3)]);
  drive.failNext('createAppData');
  await expect(stage(second.targetRev)).rejects.toThrow('Synthetic Drive failure');
  expect(await new Response(await drive.download(fileOwner, firstFile.id)).json()).toMatchObject([{ payload: { page: 1 } }]);
  await withJobs((jobs, sql) => {
    sql.exec('UPDATE synthetic_head SET revision=?', racing.revision);
    expect(sql.exec('SELECT checkpoint_rev,manifest_id FROM checkpoint_job').one())
      .toEqual({ checkpoint_rev: 1, manifest_id: firstFile.id });
    jobs.retry(generation, second.jobId, nextDue, timing);
  });
  await evictDurableObject(stub);
  const retryAt = nextDue + minuteMs;
  expect(await withJobs(jobs => jobs.begin(retryAt))).toEqual(second);
  const published = await stage(second.targetRev);
  expect(await withJobs(jobs => jobs.complete(generation, { ...second, manifestId: published.id }, reader, retryAt, timing)))
    .toBe(nextDue + dayMs);
  const restored = await new Response(await drive.download(fileOwner, published.id)).json<ReadingRecord[]>();
  expect(restored).toMatchObject([{ payload: { page: 2 } }]);
  const freshSession = await ledger.signIn(reader, {
    profile, device: { installId: 'install-b', platform: 'web' }, installHash: 'synthetic-b', netHash: null,
  });
  const fresh = { ...ctx(), installId: 'install-b', sid: freshSession.sid };
  expect(await ledger.append(reader, ctx(), [edit(3)])).toMatchObject({ revision: 3 });
  const delta = await ledger.changesAfter(reader, fresh, resumeAt);
  expect(delta.changes).toMatchObject([{ rev: 3, payload: { page: 3 } }]);
  const { rev: appliedRevision, ...latest } = delta.changes[0];
  expect(appliedRevision).toBe(3);
  expect(isNewerReadingRecord(latest, restored[0])).toBe(true);
  expect((await ledger.snapshot(reader, fresh)).records).toEqual([latest]);
  expect((await ledger.changesAfter(reader, fresh, delta.nextCursor)).changes).toEqual([]);
});
