import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it } from 'vitest';
import { EncryptedCheckpointFile } from '../src/adapters/cloudflare/ledger/checkpoint-file';
import { SqliteReadingJournal } from '../src/adapters/cloudflare/ledger/reading-journal';
import { migrateReadingJournal } from '../src/adapters/cloudflare/ledger/reading-schema';
import { readingCheckpointCodec, readingRecordCodec } from '../src/adapters/crypto/reading-content';
import { isNewerReadingRecord, readingKey } from '../src/core/reading-order';
import type { ReadingOperation, ReadingRecord } from '../src/core/types';
import { FakeClock, FakeDrive, FakeIds } from './fakes/services';

it('restores an encrypted checkpoint into separate SQLite storage, then replays the later journal change once', async () => {
  const reader = 'V'.repeat(22);
  const generation = 'synthetic-restore-generation';
  const key = base64url.encode(new Uint8Array(32).fill(42));
  const bookId = '4c783228-6f63-42d3-beb2-2581c1234567';
  const job = { generation, jobId: '399b1c06-1611-4bc2-b434-e2c1092e351f', targetRev: 4, previousManifest: null };
  const writer = 'synthetic-device';
  const now = 20_000;
  const token = { accessToken: 'synthetic-restore-token', expiresAt: now + 60_000 };
  const source = env.READER_LEDGER.getByName(reader);
  const destination = env.READER_LEDGER.getByName('W'.repeat(22));
  const drive = new FakeDrive(new FakeClock(now), new FakeIds());
  drive.authorize(token, reader);
  const codec = await readingCheckpointCodec(key, { reader, generation });
  const file = new EncryptedCheckpointFile({
    createAppData: (owner, name, content) => drive.createAppData(owner, name, content),
    download: (owner, id) => drive.download(owner, id),
    findByName: async (owner, name) => (await drive.listAppData(owner)).find(entry => entry.name === name),
  }, codec, 16_384);
  const base = (n: number) => ({
    opId: 'fa08e573-9350-4e25-aca4-00000000000' + n, bookId, modifiedAt: n,
  });
  const first: ReadingOperation[] = [
    { ...base(1), kind: 'position', recordId: bookId, deleted: false, payload: { format: 'pdf', page: 7 } },
    { ...base(2), kind: 'annotation', recordId: 'note', deleted: false,
      payload: { type: 'note', body: 'synthetic note at checkpoint', tags: [], createdAt: 2 } },
    { ...base(3), kind: 'annotation', recordId: 'highlight', deleted: false,
      payload: { type: 'highlight', page: 7, color: 'yellow', tags: [], createdAt: 3 } },
    { ...base(4), kind: 'annotation', recordId: 'deleted-note', deleted: true },
  ];
  const later: ReadingOperation = {
    ...base(5), kind: 'position', recordId: bookId, deleted: false, payload: { format: 'pdf', page: 10 },
  };
  const { receipt, laterRecords } = await runInDurableObject(source, async (_, { storage }) => {
    migrateReadingJournal(storage.sql);
    const journal = new SqliteReadingJournal(storage, await readingRecordCodec(key, { reader, generation }));
    journal.initialize(generation);
    const limits = { maxBatchOps: 10, maxBatchBytes: 16_384, latestModifiedAt: now, opsPerDay: 30, opsPerMinute: 20 };
    await journal.append(generation, writer, { operations: first }, now, limits);
    await journal.append(generation, writer, { operations: [later] }, now, limits);
    const receipt = await file.publish(token, job, revision => journal.readCheckpoint(generation, revision, 16_384));
    const page = await journal.pull(generation, { kind: 'pull', generation, after: receipt.targetRev }, { count: 10, bytes: 16_384 });
    return { receipt, laterRecords: page.changes };
  });
  expect(receipt.targetRev).toBe(4);
  expect(laterRecords).toHaveLength(1);
  expect(await drive.listAppData(token)).toHaveLength(1);
  const restored = await file.restore(token, receipt.manifestId, job);
  await expect(file.restore(token, receipt.manifestId, { ...job, targetRev: 5 })).rejects.toThrow('Unexpected checkpoint file');

  await runInDurableObject(destination, (_, { storage }) => {
    const { sql } = storage;
    sql.exec('CREATE TABLE restored_records (record_key TEXT PRIMARY KEY, payload TEXT NOT NULL)');
    expect(sql.exec('SELECT COUNT(*) AS count FROM restored_records').one()).toEqual({ count: 0 });
    const apply = (record: ReadingRecord) => {
      const id = readingKey(record);
      const prior = sql.exec<{ payload: string }>('SELECT payload FROM restored_records WHERE record_key=?', id).toArray()[0];
      if (prior && !isNewerReadingRecord(record, JSON.parse(prior.payload) as ReadingRecord)) return false;
      sql.exec('INSERT INTO restored_records VALUES (?,?) ON CONFLICT DO UPDATE SET payload=excluded.payload',
        id, JSON.stringify(record));
      return true;
    };
    storage.transactionSync(() => restored.forEach(apply));
    const read = () => sql.exec<{ payload: string }>('SELECT payload FROM restored_records ORDER BY record_key')
      .toArray().map(row => JSON.parse(row.payload) as ReadingRecord);
    expect(read()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'position', payload: { format: 'pdf', page: 7 } }),
      expect.objectContaining({ recordId: 'note', payload: expect.objectContaining({ body: 'synthetic note at checkpoint' }) }),
      expect.objectContaining({ recordId: 'highlight', payload: expect.objectContaining({ color: 'yellow' }) }),
      expect.objectContaining({ recordId: 'deleted-note', deleted: true }),
    ]));
    expect(read()).toHaveLength(4);
    const [{ rev: revision, ...change }] = laterRecords;
    expect(revision).toBe(5);
    expect(storage.transactionSync(() => apply(change))).toBe(true);
    expect(storage.transactionSync(() => apply(change))).toBe(false);
    expect(read()).toHaveLength(4);
    expect(read().find(record => record.kind === 'position')).toMatchObject({ payload: { format: 'pdf', page: 10 } });
  });
});
