import { env } from 'cloudflare:workers';
import { base64url, exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { AccessJwt } from '../src/adapters/crypto/access-jwt';
import gateway from '../src/http/index';

it('bootstraps and pulls encrypted reading edits on a second device using the normal Gateway HTTP routes', async () => {
  const rk = 'Z'.repeat(22);
  const sub = 'fa01d0bf-6ff6-48b3-bbd3-ec9f51ca9317';
  const origin = 'https://reader.example.test';
  const stub = env.READER_LEDGER.getByName(rk);
  const session = async (iid: string) => {
    const reply = await stub.signIn(rk, { profile: { id: sub, email: 'reader@example.test' },
      device: { installId: iid, platform: 'web' },
      grant: { refreshEnc: base64url.encode('fixture'), keyVersion: 1, scopes: 'drive.appdata', status: 'ok' },
      installHash: iid, netHash: null });
    if (!reply.ok) throw new Error('Synthetic sign-in failed');
    return { sub, iid, sid: reply.data.sid, rk, plan: 'free' as const };
  };
  const writer = await session('device-a');
  const reader = await session('device-b');
  const issuer = 'https://gateway.example.test';
  const audience = 'iqra-fixture';
  const { privateKey, publicKey } = await generateKeyPair('Ed25519', { extractable: true });
  const jwt = new AccessJwt({ issuer, audience, signing: { kid: 'v1', key: privateKey },
    verification: new Map([['v1', publicKey]]) });
  const token = await jwt.issue(reader);
  const writerToken = await jwt.issue(writer);
  const workerEnv = {
    READER_LEDGER: env.READER_LEDGER, AUTH_ENABLED: 'true', AUTH_WEB_ORIGINS: origin,
    AUTH_JWT_ISSUER: issuer, AUTH_JWT_AUDIENCE: audience, GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture',
    JWT_ED25519_v1: await exportPKCS8(privateKey), JWT_ED25519_PUBLIC_KEYS: JSON.stringify({ v1: await exportSPKI(publicKey) }),
    ROUTING_SECRET: base64url.encode(new Uint8Array(32).fill(17)), TOKEN_KEY_v1: base64url.encode(new Uint8Array(32).fill(24)),
    READING_SYNC_POC_READER_KEY: rk,
  };
  const get = (path: string, applied?: string, install = reader.iid) => gateway.fetch(new Request(issuer + path, {
    headers: { Origin: origin, Authorization: 'Bearer ' + token, 'Iqra-Install-Id': install, 'Iqra-App-Version': '2.0.0',
      ...(applied ? { 'X-Iqra-Applied-Cursor': applied } : {}) },
  }), workerEnv);
  const bootstrap = '/v1/sync/bootstrap';
  const changes = '/v1/sync/changes';
  const options = await gateway.fetch(new Request(issuer + changes, { method: 'OPTIONS',
    headers: { Origin: origin, 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type' },
  }), workerEnv);
  expect(options.status).toBe(204);
  expect(options.headers.get('Access-Control-Allow-Methods')).toContain('POST');
  const blank = await get(bootstrap);
  expect(blank.status).toBe(200);
  const empty = await blank.json<{ nextCursor: string; records: unknown[] }>();
  expect(empty.records).toEqual([]);
  expect(blank.headers.get('Cache-Control')).toBe('no-store');

  const modifiedAt = Date.now();
  const append = async (page: number) => {
    const operations = [{
      opId: '018fd313-0654-7562-b346-00000000000' + page,
      bookId: sub, recordId: sub, modifiedAt: modifiedAt + page,
      kind: 'position', deleted: false, payload: { format: 'pdf', page },
    }];
    const reply = await gateway.fetch(new Request(issuer + changes, {
      method: 'POST', headers: { Origin: origin, Authorization: 'Bearer ' + writerToken,
        'Iqra-Install-Id': writer.iid, 'Iqra-App-Version': '2.0.0', 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations }),
    }), workerEnv);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('X-Iqra-Sync-Revision')).toBe(String(page));
    expect(reply.headers.get('Iqra-Config-Version')).toBeTruthy();
    expect(await reply.json()).toEqual({ accepted: [operations[0].opId], revision: page });
  };
  await append(1);
  await append(2);
  const first = await get(changes + '?limit=1&after=' + empty.nextCursor, empty.nextCursor);
  expect(first.status).toBe(200);
  expect(first.headers.get('X-Iqra-Need-Sync')).toBe('true');
  expect(first.headers.get('X-Iqra-Sync-Revision')).toBe('2');
  expect(first.headers.get('Iqra-Config-Version')).toBeTruthy();
  const body = await first.json<{ nextCursor: string; changes: unknown[]; hasMore: boolean }>();
  expect(body).toMatchObject({ changes: [{ rev: 1, payload: { page: 1 }, writerId: writer.iid }], hasMore: true });

  await append(3);
  await append(3);
  const second = await (await get(changes + '?limit=1&after=' + body.nextCursor)).json<typeof body>();
  expect(second).toMatchObject({ changes: [{ rev: 2, payload: { page: 2 } }], hasMore: false });
  const third = await (await get(changes + '?after=' + second.nextCursor)).json<typeof body>();
  expect(third).toMatchObject({ changes: [{ rev: 3, payload: { page: 3 } }], hasMore: false });
  const caughtUp = await get(changes + '?after=' + third.nextCursor, third.nextCursor);
  expect(caughtUp.headers.get('X-Iqra-Need-Sync')).toBe('false');
  expect((await get(changes + '?after=invalid')).status).toBe(410);
  expect((await get(changes + '?after=' + empty.nextCursor, undefined, writer.iid)).status).toBe(401);
  await stub.signOut(reader, false);
  expect((await get(bootstrap)).status).toBe(401);
});
