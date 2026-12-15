import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import { checkpointSettings } from '../src/core/checkpoint-time';
import type { ReadingRecord } from '../src/core/types';
import { dayMs, minuteMs } from '../src/core/usage';
import { LedgerAlarm } from '../src/adapters/cloudflare/ledger/alarm';
import { CheckpointAlarm } from '../src/adapters/cloudflare/ledger/checkpoint-alarm';
import { EncryptedCheckpointFile } from '../src/adapters/cloudflare/ledger/checkpoint-file';
import { migrateCheckpointJobs, SqliteCheckpointJobs } from '../src/adapters/cloudflare/ledger/checkpoint-jobs';
import { SqliteUsage } from '../src/adapters/cloudflare/ledger/usage-repository';
import { GoogleCheckpointDrive } from '../src/adapters/google/checkpoint-drive';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';
import { controlObjectName } from '../src/adapters/cloudflare/control/control-object';
import gateway from '../src/http/index';

it('runs a due backup through the shared Ledger alarm and retries a lost Drive response', async () => {
  const stub = env.READER_LEDGER.getByName('h'.repeat(22));
  const body = new TextEncoder().encode(JSON.stringify({ reason: 'Synthetic dashboard save', limits: { free: {
    'readingSync.checkpointIntervalDays': 2, 'readingSync.checkpointHourUtc': 0, 'readingSync.jitterMinutes': 0,
    'readingSync.checkpointMaxBytes': 262_144,
  } } }));
  const path = '/internal/switches';
  const secret = base64url.encode(new Uint8Array(32).fill(21));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const canonical = await canonicalServiceRequest(timestamp, 'PUT', path, body);
  const mac = await crypto.subtle.sign('HMAC', await serviceKey(secret, 'sign'), canonical.bytes);
  expect((await gateway.fetch(new Request('https://synthetic.example.test' + path, { method: 'PUT', body,
    headers: { 'Content-Type': 'application/json', 'Iqra-Key-Id': 'v1', 'Iqra-Signature': 't=' + timestamp + ',v1=' + toHex(new Uint8Array(mac)) },
  }), { CONTROL: env.CONTROL, CP_HMAC_KEY_v1: secret })).status).toBe(204);
  const settings = await env.CONTROL.getByName(controlObjectName).read();
  await runInDurableObject(stub, async (_, { storage }) => {
    const nowDay = Math.floor(Date.now() / dayMs) * dayMs + 2 * dayMs;
    let now = nowDay;
    let revision = 1;
    let available = true;
    const account = () => available ? { rk: 'fixture-rk', account_id: 'fixture-id', plan: 'free' as const } : undefined;
    migrateCheckpointJobs(storage.sql);
    const jobs = new SqliteCheckpointJobs(storage, () => ({ generation: 'fixture-generation', revision }));
    const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(31), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const cipher = new WebCrypto(new Map([[1, key]]));
    let uploaded: ArrayBuffer | undefined;
    let uploadedName = '';
    const transport = vi.fn<typeof fetch>(async (input, options) => {
      const url = new URL(String(input));
      expect(url.origin).toBe('https://www.googleapis.com');
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer synthetic');
      if (url.searchParams.has('spaces')) {
        const query = url.searchParams.get('q')!;
        return Response.json({ files: uploaded && query.includes(uploadedName) ? [{ id: 'fixture-file' }] : [] });
      }
      if (options?.method === 'POST') {
        const data = JSON.parse(String(options.body));
        expect(data.parents).toEqual(['appDataFolder']);
        uploadedName = data.name;
        return new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture' } });
      }
      if (options?.method === 'PUT') {
        uploaded = options.body as ArrayBuffer;
        throw new Error('Synthetic response loss');
      }
      return new Response(uploaded);
    });
    const drive = new GoogleCheckpointDrive(transport);
    const readAt = vi.fn(async (): Promise<ReadingRecord[]> => []);
    const backup = new CheckpointAlarm({
      jobs, account, settings: async () => settings, now: () => now,
      token: async () => ({ accessToken: 'synthetic', expiresAt: now + minuteMs }),
      file: maxBytes => {
        expect(maxBytes).toBe(262_144);
        return new EncryptedCheckpointFile(drive, { seal: bytes => cipher.seal(bytes, 1), open: bytes => cipher.open(bytes, 1) }, maxBytes);
      },
      readAt,
    });
    const writes: Promise<void>[] = [];
    const alarm = new LedgerAlarm({ storage, checkpoint: backup, usage: new SqliteUsage(storage.sql),
      account: () => undefined, now: () => now, eventId: () => 'fixture', sink: { sendBatch: async () => {} },
      flushFree: () => {}, freeFlushed: () => {}, expireAccount: () => {}, waitUntil: write => { writes.push(write); },
    });
    jobs.markDirty('fixture-rk', now, checkpointSettings('free', settings));
    alarm.schedule();
    await Promise.all(writes.splice(0));
    expect(await storage.getAlarm()).toBe(nowDay);
    await alarm.run();
    await Promise.all(writes.splice(0));
    expect(await storage.getAlarm()).toBe(nowDay + minuteMs);
    expect(storage.sql.exec('SELECT checkpoint_rev FROM checkpoint_job').one()).toEqual({ checkpoint_rev: 0 });
    revision = 2;
    now += minuteMs;
    await alarm.run();
    await Promise.all(writes.splice(0));
    expect(storage.sql.exec('SELECT checkpoint_rev,manifest_id FROM checkpoint_job').one())
      .toEqual({ checkpoint_rev: 1, manifest_id: 'fixture-file' });
    expect(readAt).toHaveBeenCalledExactlyOnceWith('fixture-generation', 1, 262_144);
    expect(await storage.getAlarm()).toBe(nowDay + 2 * dayMs);
    const calls = transport.mock.calls.length;
    available = false;
    now = nowDay + 2 * dayMs;
    await alarm.run();
    await Promise.all(writes.splice(0));
    expect(transport.mock.calls).toHaveLength(calls);
    expect(await storage.getAlarm()).toBeNull();
  });
});
