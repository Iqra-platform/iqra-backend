import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import type { ReaderLedger } from '../src/adapters/cloudflare/ledger/reader-ledger';
import { SqliteReadingJournal } from '../src/adapters/cloudflare/ledger/reading-journal';
import { readingCheckpointCodec, readingRecordCodec } from '../src/adapters/crypto/reading-content';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import { dayMs } from '../src/core/usage';
import type { ReadingOperation } from '../src/core/types';

it('acknowledges an authenticated append together with the checkpoint due time and replays safely after restart', async () => {
  const rk = 'u'.repeat(22);
  const accountId = '86c50533-bef0-4312-83ef-dac359268003';
  const installId = 'synthetic-install';
  const stub = env.READER_LEDGER.getByName(rk);
  const result = await stub.signIn(rk, {
    profile: { id: accountId, email: 'fixture@example.test' }, device: { installId, platform: 'web' },
    grant: { refreshEnc: base64url.encode('fixture'), keyVersion: 1, scopes: 'drive.appdata', status: 'ok' },
    installHash: 'fixture', netHash: null,
  });
  if (!result.ok) throw new Error('Fixture sign-in failed');
  const reference = { sid: result.data.sid, iid: installId, sub: accountId };
  const operation: ReadingOperation = {
    opId: '018fd313-0654-7562-b346-000000000001', bookId: accountId, recordId: 'fixture-note', modifiedAt: Date.now(),
    kind: 'annotation', deleted: false, payload: { type: 'note', body: 'synthetic private text', tags: [], createdAt: Date.now() },
  };
  const payload = { operations: [operation] };
  expect(await stub.appendReading(reference, payload)).toMatchObject({ ok: false, error: { code: 'not_found' } });
  const contentKey = base64url.encode(new Uint8Array(32).fill(29));
  const withReading = <T>(fn: (ledger: ReaderLedger, storage: DurableObjectStorage) => Promise<T>) =>
    runInDurableObject(stub, async (object, { storage }) => {
      const ledger = object as unknown as ReaderLedger;
      const bindings = (object as unknown as { env: { READING_SYNC_POC_READER_KEY?: string; READING_CONTENT_KEY_v1?: string } }).env;
      const old = { rk: bindings.READING_SYNC_POC_READER_KEY, key: bindings.READING_CONTENT_KEY_v1 };
      bindings.READING_SYNC_POC_READER_KEY = rk;
      bindings.READING_CONTENT_KEY_v1 = contentKey;
      try { return await fn(ledger, storage); }
      finally {
        if (old.rk === undefined) delete bindings.READING_SYNC_POC_READER_KEY;
        else bindings.READING_SYNC_POC_READER_KEY = old.rk;
        if (old.key === undefined) delete bindings.READING_CONTENT_KEY_v1;
        else bindings.READING_CONTENT_KEY_v1 = old.key;
      }
    });
  await withReading(async (ledger, storage) => {
    const { sql } = storage;
    expect(await ledger.appendReading({ ...reference, iid: 'another-install' }, payload))
      .toMatchObject({ ok: false, error: { code: 'session_revoked' } });
    // Prepare schema through the same handler before injecting a failure into checkpoint scheduling.
    expect(await ledger.appendReading(reference, { operations: [] })).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    sql.exec("CREATE TRIGGER fail_schedule BEFORE INSERT ON checkpoint_job BEGIN SELECT RAISE(ABORT, 'synthetic scheduling failure'); END");
    await expect(ledger.appendReading(reference, payload)).rejects.toThrow('synthetic scheduling failure');
    expect(sql.exec('SELECT head FROM sync_state').one()).toEqual({ head: 0 });
    expect(sql.exec('SELECT COUNT(*) AS n FROM change_log').one()).toEqual({ n: 0 });
    sql.exec('DROP TRIGGER fail_schedule');
    expect(await ledger.appendReading(reference, payload)).toMatchObject({ ok: true, data: { revision: 1 } });
    expect(sql.exec('SELECT wake_at FROM checkpoint_job').one()).toMatchObject({ wake_at: expect.any(Number) });
    const stored = sql.exec<{ payload_enc: ArrayBuffer }>('SELECT payload_enc FROM change_log').one();
    expect(new TextDecoder().decode(stored.payload_enc)).not.toContain(operation.payload.body);
    const wrong = new SqliteReadingJournal(storage,
      await readingRecordCodec(contentKey, { reader: 'foreign-reader', generation: accountId }));
    await expect(wrong.readCheckpoint(accountId, 1, 4096)).rejects.toThrow();
  });
  await evictDurableObject(stub);
  await withReading(async (ledger, storage) => {
    expect(await ledger.appendReading(reference, payload)).toMatchObject({ ok: true, data: { revision: 1 } });
    const journal = new SqliteReadingJournal(storage, await readingRecordCodec(contentKey, { reader: rk, generation: accountId }));
    expect(await journal.readCheckpoint(accountId, 1, 4096)).toMatchObject([{ payload: { body: 'synthetic private text' } }]);
    expect(ledger.signOut(reference, false).ok).toBe(true);
    expect(await ledger.appendReading(reference, payload)).toMatchObject({ ok: false, error: { code: 'session_revoked' } });
  });
});

it('runs the scheduled backup in the real Reader Ledger with a synthetic Drive transport and charges its Drive units', async () => {
  const rk = 'Z'.repeat(22);
  const stub = env.READER_LEDGER.getByName(rk);
  const accountId = '98765432-1234-4123-8123-123456789abc';
  const installId = 'fixture-install';
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(24), 'AES-GCM', false, ['encrypt']);
  const grantCrypto = new WebCrypto(new Map([[1, key]]));
  const refreshEnc = base64url.encode(await grantCrypto.seal(new TextEncoder().encode('fixture-refresh'), 1));
  const signed = await stub.signIn(rk, {
    profile: { id: accountId, email: 'fixture@example.test' }, device: { installId, platform: 'web' },
    grant: { refreshEnc, keyVersion: 1, scopes: 'https://www.googleapis.com/auth/drive.appdata', status: 'ok' },
    installHash: 'fixture', netHash: null,
  });
  if (!signed.ok) throw new Error('Fixture login failed');
  const reference = { iid: installId, sub: accountId, sid: signed.data.sid };
  await runInDurableObject(stub, async (instance, { storage }) => {
    const ledger = instance as unknown as ReaderLedger;
    const date = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + dayMs);
    const modifiedAt = Date.now();
    const payload = { operations: [{
      opId: '018fd313-0654-7562-b346-000000000001', bookId: accountId, recordId: accountId, modifiedAt,
      kind: 'position', deleted: false, payload: { format: 'pdf', page: 41 },
    }] };
    let uploaded: Uint8Array<ArrayBuffer> | undefined;
    const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.href === 'https://oauth2.googleapis.com/token') {
        expect((init?.body as URLSearchParams).get('refresh_token')).toBe('fixture-refresh');
        return Response.json({ access_token: 'fixture-access', expires_in: 3600 });
      }
      expect(url.origin).toBe('https://www.googleapis.com');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-access');
      if (url.searchParams.has('spaces')) return Response.json({ files: [] });
      if (init?.method === 'POST') return new Response(null, {
        headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture' },
      });
      if (init?.method === 'PUT') {
        uploaded = new Uint8Array(init.body as ArrayBuffer);
        return Response.json({ id: 'fixture-file' });
      }
      throw new Error('Unexpected network request');
    });
    try {
      expect(await ledger.appendReading(reference, payload)).toMatchObject({ ok: true, data: { revision: 1 } });
      const due = await storage.getAlarm();
      expect(due).not.toBeNull();
      date.mockReturnValue(due!);
      await ledger.alarm();
      expect(network).toHaveBeenCalledTimes(4);
      expect(storage.sql.exec('SELECT checkpoint_rev,manifest_id FROM checkpoint_job').one())
        .toEqual({ checkpoint_rev: 1, manifest_id: 'fixture-file' });
      expect(storage.sql.exec('SELECT SUM(drive_units) AS units FROM usage_day').one()).toEqual({ units: 200 });
      expect(storage.sql.exec('SELECT COUNT(*) AS n FROM usage_reservations WHERE settled=1').one()).toEqual({ n: 3 });
      const codec = await readingCheckpointCodec(base64url.encode(new Uint8Array(32).fill(23)), { reader: rk, generation: accountId });
      const plain = await codec.open(uploaded!);
      expect(JSON.parse(new TextDecoder().decode(plain))).toMatchObject({ targetRev: 1, records: [{ payload: { page: 41 } }] });
      expect(await storage.getAlarm()).toBeNull();
    } finally {
      network.mockRestore();
      date.mockRestore();
      await storage.deleteAlarm();
    }
  });
});
