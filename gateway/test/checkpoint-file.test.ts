import { expect, it, vi } from 'vitest';
import { EncryptedCheckpointFile } from '../src/adapters/cloudflare/ledger/checkpoint-file';
import { WebCrypto } from '../src/adapters/crypto/web-crypto';
import type { ReadingRecord } from '../src/core/types';
import { FakeClock, FakeDrive, FakeIds } from './fakes/services';

const bookId = '86c50533-bef0-4312-83ef-dac359268003';
const job = { generation: 'fixture-generation', jobId: bookId, targetRev: 19, previousManifest: 'old-checkpoint' };
const token = { accessToken: 'fixture-token', expiresAt: Date.UTC(2030, 1, 1) };

it('reuses one encrypted Drive file after a lost reply and restores only its own cutoff', async () => {
  const drive = new FakeDrive(new FakeClock(), new FakeIds());
  drive.authorize(token, 'fixture-reader');
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(31), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const cryptoPort = new WebCrypto(new Map([[1, key]]));
  const create = vi.fn(async (...args: Parameters<typeof drive.createAppData>) => {
    await drive.createAppData(...args);
    throw new Error('Synthetic response loss');
  });
  const file = new EncryptedCheckpointFile({
    createAppData: create,
    download: (owner, id) => drive.download(owner, id),
    findByName: async (owner, name) => (await drive.listAppData(owner)).find(entry => entry.name === name),
  }, { seal: bytes => cryptoPort.seal(bytes, 1), open: bytes => cryptoPort.open(bytes, 1) }, 4096);
  const records: ReadingRecord[] = [{
    bookId, recordId: 'note', kind: 'annotation', modifiedAt: 1, writerId: 'fixture-device', deleted: false,
    payload: { type: 'note', body: 'synthetic private note', tags: [], createdAt: 1 },
  }];
  const readAt = vi.fn(async () => records);

  await expect(file.publish(token, job, readAt)).rejects.toThrow('Synthetic response loss');
  const published = await file.publish(token, job, readAt);
  expect(readAt).toHaveBeenCalledExactlyOnceWith(19);
  expect(create).toHaveBeenCalledOnce();
  expect(await drive.listAppData(token)).toHaveLength(1);
  const raw = await new Response(await drive.download(token, published.manifestId)).text();
  expect(raw).not.toContain('synthetic private note');
  await expect(file.restore(token, published.manifestId, job)).resolves.toEqual(records);
  await expect(file.restore(token, published.manifestId, { ...job, targetRev: 20 })).rejects.toThrow('Unexpected checkpoint file');
});
