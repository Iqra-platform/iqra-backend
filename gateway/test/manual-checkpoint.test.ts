import { expect, it } from 'vitest';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';
import type { AuthEnv } from '../src/http/auth-runtime';
import { manualCheckpoint, manualCheckpointPath } from '../src/http/manual-checkpoint';

it('requires service authentication and routes a valid request only to the configured Dev reader', async () => {
  const secret = 'Z'.repeat(43);
  const reader = 'A'.repeat(22);
  const url = 'https://gateway.example.test' + manualCheckpointPath;
  const id = 'cea3a773-d4e7-473a-a925-e7dc22f46cbc';
  let calls = 0;
  const namespace = {
    getByName: (name: string) => {
      expect(name).toBe(reader);
      return { async manualCheckpoint(payload: unknown) {
        expect(payload).toEqual({ id, reason: 'Pilot rehearsal' });
        calls++;
        return { ok: true, data: { revision: 6, backedUpRevision: 0, outcome: 'accepted' } };
      } };
    },
  } as unknown as AuthEnv['READER_LEDGER'];
  const env = { READER_LEDGER: namespace, CP_HMAC_KEY_v1: secret, READING_SYNC_POC_READER_KEY: reader };
  expect((await manualCheckpoint(new Request(url), env)).status).toBe(401);
  expect((await manualCheckpoint(new Request(url), { ...env, READING_SYNC_POC_READER_KEY: undefined })).status).toBe(404);
  expect((await manualCheckpoint(new Request(url, { method: 'DELETE' }), env)).status).toBe(405);
  const sign = async (body: string) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const canonical = await canonicalServiceRequest(timestamp, 'POST', manualCheckpointPath, new TextEncoder().encode(body));
    const signature = await crypto.subtle.sign('HMAC', await serviceKey(secret, 'sign'), canonical.bytes);
    return new Request(url, { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', 'Iqra-Key-Id': 'v1',
        'Iqra-Signature': 't=' + timestamp + ',v1=' + toHex(new Uint8Array(signature)) } });
  };
  expect((await manualCheckpoint(await sign(JSON.stringify({ id, reason: 'Pilot rehearsal', reader })), env)).status).toBe(400);
  expect(calls).toBe(0);
  expect((await manualCheckpoint(await sign(JSON.stringify({ id, reason: 'Pilot rehearsal' })), env)).status).toBe(202);
  expect(calls).toBe(1);
});
