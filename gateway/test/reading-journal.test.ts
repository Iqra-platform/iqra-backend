import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import { toHex } from '../src/adapters/crypto/service-signature';
import { SqliteReadingJournal, type ReadingRecordCodec } from '../src/adapters/cloudflare/ledger/reading-journal';
import { migrateReadingJournal } from '../src/adapters/cloudflare/ledger/reading-schema';
import { validateReadingBatch } from '../src/core/reading-validation';
import type { ReadingOperation } from '../src/core/types';

const generation = 'synthetic-generation-a';
const now = Date.UTC(2026, 11, 12);
const bookId = '86c50533-bef0-4312-83ef-dac359268003';
const limits = { maxBatchOps: 50, maxBatchBytes: 262_144, latestModifiedAt: now + 20_000, opsPerMinute: 120, opsPerDay: 1500 };
const page = { count: 50, bytes: 262_144 };
const opts = { generation, kind: 'pull' as const, after: 0 };
const encoder = new TextEncoder();

function position(sequence: number, index: number, modifiedAt = now): ReadingOperation {
  return { opId: '018fd313-0654-7562-b346-' + String(sequence).padStart(12, '0'), kind: 'position', bookId,
    recordId: bookId, modifiedAt, deleted: false, payload: { format: 'pdf', page: index } };
}

function note(sequence: number, body: string, modifiedAt = now): ReadingOperation {
  return { opId: position(sequence, 1).opId, kind: 'annotation', bookId, recordId: 'synthetic-note',
    modifiedAt, deleted: false, payload: { type: 'note', body, tags: [], createdAt: now } };
}

it('reads a bounded checkpoint across pages as of the requested revision', async () => {
  const { stub, withJournal } = await fixture('V');
  await withJournal(async journal => {
    const notes = Array.from({ length: 24 }, (_, i) => ({
      ...note(i + 2, 'ملاحظة ' + i), recordId: 'fixture-note-' + i,
    }));
    await journal.append(generation, 'device-a', { operations: [position(1, 40), ...notes] }, now, limits);
    await journal.append(generation, 'device-b', { operations: [position(30, 70, now + 1)] }, now, limits);
  });
  await evictDurableObject(stub);
  await withJournal(async (journal, storage) => {
    const records = await journal.readCheckpoint(generation, 25, 100_000);
    expect(records).toHaveLength(25);
    expect(records.find(record => record.kind === 'position')).toMatchObject({ payload: { page: 40 } });
    const bytes = encoder.encode(JSON.stringify(records)).byteLength;
    expect(await journal.readCheckpoint(generation, 25, bytes)).toEqual(records);
    await expect(journal.readCheckpoint(generation, 25, bytes - 1)).rejects.toThrow('too_large');
    await expect(journal.readCheckpoint('another-generation', 25, bytes)).rejects.toThrow('reset_required');
    storage.sql.exec('UPDATE sync_state SET floor=26');
    await expect(journal.readCheckpoint(generation, 25, bytes)).rejects.toThrow('reset_required');
  });
});

async function codec(): Promise<ReadingRecordCodec> {
  const content = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(17), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const dedup = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(23), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const cipher = new WebCrypto(new Map([[1, content]]));
  return {
    async fingerprint(scope, canonical) {
      const mac = await crypto.subtle.sign('HMAC', dedup, encoder.encode(scope + '\n' + canonical));
      return toHex(new Uint8Array(mac));
    },
    async seal(context, record) {
      const body = await cipher.seal(encoder.encode(JSON.stringify({ ...context, record })), 1);
      return { payload: body.buffer, keyVersion: 1 };
    },
    async open(context, sealed) {
      const raw = await cipher.open(new Uint8Array(sealed.payload), sealed.keyVersion);
      const parsed = JSON.parse(new TextDecoder().decode(raw));
      if (context.generation !== parsed.generation || context.operationId !== parsed.operationId) throw new Error('Invalid scope');
      return parsed.record;
    },
  };
}

async function fixture(key: string) {
  const stub = env.READER_LEDGER.getByName(key.repeat(22));
  return { stub, async withJournal<T>(fn: (journal: SqliteReadingJournal, storage: DurableObjectStorage) => Promise<T>) {
    return runInDurableObject(stub, async (_, { storage }) => {
      migrateReadingJournal(storage.sql);
      const journal = new SqliteReadingJournal(storage, await codec());
      journal.initialize(generation);
      return fn(journal, storage);
    });
  } };
}

it('validates PDF and EPUB record payloads, malformed tombstones and oversize batches', () => {
  const annotation = { ...note(2, 'synthetic'), payload: { type: 'highlight', tags: ['كتاب'], createdAt: now,
    epub: { version: 1, path: 'OPS/a.xhtml', offset: 1, end: 3, quote: 'qa', prefix: '', suffix: '' } } };
  const epub = { ...position(3, 1), payload: { format: 'epub', location: { version: 1, path: 'OPS/a.xhtml', offset: 10 } } };
  expect(validateReadingBatch({ operations: [position(1, 3), annotation, epub] }, limits)).toHaveLength(3);
  for (const mutation of [
    position(4, 0),
    { ...position(4, 1), deleted: true },
    { ...position(4, 1), modifiedAt: limits.latestModifiedAt + 1 },
    { ...position(4, 1), recordId: 'alias' },
    { ...position(4, 1), writerId: 'client-supplied' },
    { ...annotation, payload: { ...annotation.payload, epub: { ...annotation.payload.epub, offset: -1 } } },
  ]) expect(() => validateReadingBatch({ operations: [mutation] }, limits)).toThrow('bad_request');
  expect(() => validateReadingBatch({ operations: [note(2, '😀'.repeat(300))] }, { ...limits, maxBatchBytes: 1024 }))
    .toThrow('too_large');
});

it('accepts and encrypts an atomic batch, deduplicates after restart and charges only new operations', async () => {
  const { stub, withJournal } = await fixture('j');
  const operation = note(1, 'synthetic-private-text');
  await withJournal(async (journal, { sql }) => {
    expect(await journal.append(generation, 'device-a', { operations: [operation, operation] }, now, limits))
      .toEqual({ accepted: [operation.opId], revision: 1 });
    const persisted = sql.exec<{ payload_enc: ArrayBuffer; fingerprint: string }>('SELECT * FROM change_log').one();
    expect(new TextDecoder().decode(persisted.payload_enc)).not.toContain('synthetic-private-text');
    expect(persisted.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(sql.exec('SELECT day_count FROM sync_admission').one()).toEqual({ day_count: 1 });
    sql.exec(`CREATE TRIGGER force_rollback BEFORE INSERT ON change_log WHEN NEW.rev=3 BEGIN SELECT RAISE(ABORT,'synthetic fault'); END`);
    await expect(journal.append(generation, 'device-a', { operations: [position(2, 20), note(3, 'fail')] }, now, limits)).rejects.toThrow('synthetic fault');
    expect(sql.exec('SELECT COUNT(*) AS n FROM change_log').one()).toEqual({ n: 1 });
    expect(sql.exec('SELECT day_count FROM sync_admission').one()).toEqual({ day_count: 1 });
    sql.exec('DROP TRIGGER force_rollback');
  });
  await evictDurableObject(stub);
  await withJournal(async journal => {
    const low = { ...limits, opsPerMinute: 1 };
    expect(await journal.append(generation, 'device-a', { operations: [operation] }, now, low)).toMatchObject({ revision: 1 });
    await expect(journal.append(generation, 'device-a', { operations: [position(2, 42)] }, now, low))
      .rejects.toMatchObject({ detail: { code: 'rate_limited', limit: 'readingSync.appendOpsPerMinute' } });
    await expect(journal.append(generation, 'device-b', { operations: [position(2, 41), operation] }, now, limits))
      .rejects.toMatchObject({ detail: { code: 'conflict', rev: 1 } });
    const pull = await journal.pull(generation, opts, page);
    expect(pull.changes).toMatchObject([{ writerId: 'device-a', rev: 1, payload: { body: 'synthetic-private-text' } }]);
  });
});

it('pins pull and bootstrap while devices write and preserves offline winner and tombstone', async () => {
  const { stub, withJournal } = await fixture('k');
  const { first, snapshot } = await withJournal(async journal => {
    await journal.append(generation, 'device-a', { operations: [position(1, 40), note(2, 'Before')] }, now, limits);
    const first = await journal.pull(generation, opts, { ...page, count: 1 });
    const snapshot = await journal.snapshot(generation, undefined, { ...page, count: 1 }, now, 5000);
    expect(first.hasMore).toBe(true);
    expect(snapshot).toMatchObject({ hasMore: true, revision: 2 });
    return { first, snapshot };
  });
  await evictDurableObject(stub);
  await withJournal(async journal => {
    await Promise.all([
      journal.append(generation, 'device-b', { operations: [note(3, 'After', now + 3)] }, now, limits),
      journal.append(generation, 'device-a', { operations: [position(4, 13, now - 1000)] }, now, limits),
    ]);
    const last = await journal.pull(generation, first.next, { ...page, count: 1 });
    expect(last.changes.map(row => row.rev)).toEqual([2]);
    expect((await journal.pull(generation, last.next, page)).changes).toHaveLength(2);
    if (snapshot.next.kind !== 'snapshot') throw new Error('Expected continuation');
    const stable = await journal.snapshot(generation, snapshot.next, page, now + 1000, 5000);
    expect([...snapshot.records, ...stable.records]).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ body: 'Before' }) }));
    await expect(journal.snapshot(generation, snapshot.next, page, now + 5000, 5000)).rejects.toThrow('reset_required');
    const tombstone = { opId: position(5, 1).opId, bookId, recordId: 'synthetic-note', kind: 'annotation',
      modifiedAt: now + 4, deleted: true };
    await journal.append(generation, 'device-a', { operations: [tombstone] }, now, limits);
    const current = await journal.snapshot(generation, undefined, page, now, 5000);
    expect(current.records).toMatchObject([{ recordId: 'synthetic-note', deleted: true }, { payload: { page: 40 } }]);
    await expect(journal.pull(generation, { ...opts, generation: 'another-reader' }, page)).rejects.toThrow('reset_required');
  });
});

it('keeps a pulled revision available until consumed when the result byte limit splits a page', async () => {
  const { withJournal } = await fixture('l');
  await withJournal(async journal => {
    await journal.append(generation, 'device-a', { operations: [note(1, 'x'.repeat(320)), note(2, 'y'.repeat(320))] }, now, limits);
    const first = await journal.pull(generation, opts, { count: 10, bytes: 700 });
    expect(first.changes.map(change => change.rev)).toEqual([1]);
    expect(first.hasMore).toBe(true);
    const second = await journal.pull(generation, first.next, { count: 10, bytes: 700 });
    expect(second.changes.map(change => change.rev)).toEqual([2]);
    expect(second.hasMore).toBe(false);
  });
});
