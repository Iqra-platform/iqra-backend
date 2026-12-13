import { runInDurableObject, evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { SqliteCheckpointJobs, migrateCheckpointJobs } from '../src/adapters/cloudflare/ledger/checkpoint-jobs';
import { nextCheckpointTime } from '../src/core/checkpoint-time';
import { dayMs, minuteMs } from '../src/core/usage';

const reader = 'checkpoint-reader';
const generation = 'generation-a';
const today = Date.UTC(2026, 11, 11);
const timing = { hourUtc: 6, jitterMinutes: 0, retryMaxSec: 90 };
const due = today + 360 * minuteMs;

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
