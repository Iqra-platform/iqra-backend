/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:workers';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import worker from '../src/http/index';
import { LiveTickets } from '../src/adapters/cloudflare/ledger/live-tickets';
import { base64url, exportJWK, exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, expect, it, vi } from 'vitest';
import { buildAuth } from '../src/http/auth-runtime';
import { DriveSyncFailure, type ListedShard, type ReadShardResult } from '../src/adapters/google/sync-drive';
import type { SyncShardsDrive } from '../src/http/sync-shards';

const origin = 'https://dev-app.example.test';
const gateway = 'https://dev-gateway.example.test';
const clientId = 'synthetic-google-client';
const version = '2.0.0-dev';

let googleKey: CryptoKey;
let googleJwk: Awaited<ReturnType<typeof exportJWK>>;
let pkcs8: string;
let spki: string;

beforeAll(async () => {
  const google = await generateKeyPair('RS256', { extractable: true });
  const iqra = await generateKeyPair('Ed25519', { extractable: true });
  googleKey = google.privateKey;
  googleJwk = { ...await exportJWK(google.publicKey), kid: 'g1', alg: 'RS256' };
  pkcs8 = await exportPKCS8(iqra.privateKey);
  spki = await exportSPKI(iqra.publicKey);
});

async function fixture(initialShards: Record<string, { id: string; body: string }> = {}) {
  const key = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const subject = crypto.randomUUID() + '-reader';
  const store = new Map(Object.entries(initialShards).map(([name, val]) => [name, { ...val }]));
  let failNextRead = false;
  let failNextWrite = false;
  let listCalls = 0;
  let readCalls = 0;
  let writeCalls = 0;

  const googleFetch = vi.fn<typeof fetch>(async (resource) => {
    const url = String(resource);
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [googleJwk] });
    if (url === 'https://oauth2.googleapis.com/token') {
      const idToken = await new SignJWT({ email: 'reader@example.test', email_verified: true, name: 'Reader' })
        .setProtectedHeader({ alg: 'RS256', kid: 'g1' }).setIssuer('https://accounts.google.com')
        .setAudience(clientId).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(googleKey);
      return Response.json({
        access_token: 'synthetic-google-access',
        expires_in: 3600,
        scope: 'openid email drive.file drive.appdata',
        id_token: idToken,
        refresh_token: 'synthetic-google-refresh',
      });
    }
    throw new Error('Unexpected Google URL: ' + url);
  });

  const syncDrive: SyncShardsDrive = {
    async listShards(): Promise<ListedShard[]> {
      listCalls++;
      return [...store.entries()].map(([name, item]) => ({
        name,
        driveFileId: item.id,
        size: new TextEncoder().encode(item.body).byteLength,
      }));
    },
    async readShard(_token, fileId): Promise<ReadShardResult> {
      readCalls++;
      if (failNextRead) {
        failNextRead = false;
        throw new DriveSyncFailure(500, 'Synthetic Drive read failure');
      }
      for (const item of store.values()) {
        if (item.id === fileId) return { status: 200, body: item.body };
      }
      return { status: 404 };
    },
    async writeShard(_token, name, body, existingFileId) {
      writeCalls++;
      if (failNextWrite) {
        failNextWrite = false;
        throw new DriveSyncFailure(500, 'Synthetic Drive write failure');
      }
      const id = existingFileId ?? 'drive_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      store.set(name, { id, body });
      return { driveFileId: id, size: new TextEncoder().encode(body).byteLength };
    },
  };

  const handler = await buildAuth({
    READER_LEDGER: env.READER_LEDGER,
    AUTH_ENABLED: 'true',
    AUTH_WEB_ORIGINS: origin,
    AUTH_JWT_ISSUER: gateway,
    AUTH_JWT_AUDIENCE: 'iqra-dev-test',
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: 'synthetic-secret',
    ROUTING_SECRET: key,
    TOKEN_KEY_v1: key,
    JWT_ED25519_v1: pkcs8,
    JWT_ED25519_PUBLIC_KEYS: JSON.stringify({ v1: spki }),
  }, googleFetch, {
    syncDrive,
    accessToken: async () => ({ accessToken: 'cached-access', expiresAt: Date.now() + 3_600_000 }),
  });
  if (!handler) throw new Error('Auth handler did not start');

  const baseHeaders = { Origin: origin, 'Iqra-Install-Id': 'inst-1', 'Iqra-App-Version': version, 'X-Iqra-Csrf': '1' };
  const signInRes = await handler.fetch(new Request(gateway + '/v1/auth/google', {
    method: 'POST',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'ok', platform: 'web', redirectUri: origin, appVersion: version }),
  }));
  expect(signInRes.status).toBe(200);
  const { accessToken } = await signInRes.json<{ accessToken: string }>();

  const hmacKey = await crypto.subtle.importKey('raw', Uint8Array.from(base64url.decode(key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(subject));
  const rk = base64url.encode(new Uint8Array(digest)).slice(0, 22);

  const authHeaders = { ...baseHeaders, Authorization: 'Bearer ' + accessToken };
  return {
    handler,
    rk,
    authHeaders,
    store,
    setFailNextRead: (v: boolean) => { failNextRead = v; },
    setFailNextWrite: (v: boolean) => { failNextWrite = v; },
    counts: () => ({ listCalls, readCalls, writeCalls }),
  };
}

it('adopts existing shards once and returns 304 with zero Drive calls when unchanged', async () => {
  const f = await fixture({
    'library.json': { id: 'lib_1', body: JSON.stringify({ schema: 1, tables: { books: [] } }) },
  });
  const first = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
  expect(first.status).toBe(200);
  const body = await first.json<{ revision: number; shards: Record<string, { rev: number; size: number }> }>();
  expect(body.revision).toBe(1);
  expect(body.shards['library.json'].rev).toBe(1);
  expect(f.counts().listCalls).toBe(1);

  const second = await f.handler.fetch(new Request(gateway + '/v1/sync/state', {
    headers: { ...f.authHeaders, 'If-None-Match': '"1"' },
  }));
  expect(second.status).toBe(304);
  expect(f.counts().listCalls).toBe(1);
});

it('reads a shard with ETag and returns 404 for unknown shards', async () => {
  const content = JSON.stringify({ schema: 1, tables: { books: [{ id: 'b1' }] } });
  const f = await fixture({ 'library.json': { id: 'lib_1', body: content } });
  await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));

  const hit = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', { headers: f.authHeaders }));
  expect(hit.status).toBe(200);
  expect(hit.headers.get('ETag')).toBe('"1"');
  expect(await hit.text()).toBe(content);

  const miss = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/review.json', { headers: f.authHeaders }));
  expect(miss.status).toBe(404);
});

it('creates, updates, rejects conflicts/oversize, and rolls back lease on Drive failure', async () => {
  const f = await fixture();
  await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));

  // Create new shard at rev 0 -> 1
  const create = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"0"' },
    body: JSON.stringify({ schema: 1, tables: {} }),
  }));
  expect(create.status).toBe(200);
  expect(await create.json()).toEqual({ rev: 1, revision: 1 });

  // Stale If-Match -> 409 conflict with current rev
  const conflict = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"0"' },
    body: JSON.stringify({ schema: 1, tables: { books: [] } }),
  }));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: 'conflict', rev: 1 });

  // Drive failure rolls back lease and keeps rev at 1
  f.setFailNextWrite(true);
  const failed = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"1"' },
    body: JSON.stringify({ schema: 1, tables: { books: ['retry'] } }),
  }));
  expect(failed.status).toBe(502);

  // Retry succeeds -> rev 2
  const retry = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"1"' },
    body: JSON.stringify({ schema: 1, tables: { books: ['ok'] } }),
  }));
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({ rev: 2, revision: 2 });

  // Oversize payload -> 413
  const big = JSON.stringify({ pad: 'x'.repeat(8_000_050) });
  const tooLarge = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"2"' },
    body: big,
  }));
  expect(tooLarge.status).toBe(413);
});

it('handles POST /v1/sync/batch independently per shard', async () => {
  const f = await fixture({ 'library.json': { id: 'lib_1', body: '{}' } });
  await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));

  const batch = await f.handler.fetch(new Request(gateway + '/v1/sync/batch', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      writes: [
        { name: 'library.json', baseRev: 0, content: { stale: true } }, // conflicts (current rev=1)
        { name: 'review.json', baseRev: 0, content: { created: true } }, // succeeds (0 -> 1)
      ],
    }),
  }));
  expect(batch.status).toBe(200);
  const res = await batch.json<{ results: { name: string; status: number; rev?: number }[]; revision: number }>();
  expect(res.results).toEqual([
    { name: 'library.json', status: 409, rev: 1 },
    { name: 'review.json', status: 200, rev: 1 },
  ]);
  expect(res.revision).toBe(2);
});

it('returns 403 when sync.enabled override is false', async () => {
  const f = await fixture({ 'library.json': { id: 'lib_1', body: '{}' } });
  await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
  await runInDurableObject(env.READER_LEDGER.getByName(f.rk), async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at, expires_at) VALUES ('sync.enabled', 'false', 'test', 'admin', ?, NULL)",
      Date.now(),
    );
  });
  const res = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', { headers: f.authHeaders }));
  expect(res.status).toBe(403);
});

it.each(['positions.json', 'epub-positions.json'])('adopts, reads, updates and batches %s while rejecting invalid names', async (name) => {
  const content = { schemaVersion: 1, tables: { positions: [{ id: 'book:device', page: 3 }] } };
  const f = await fixture({ [name]: { id: 'positions_1', body: JSON.stringify(content) }, 'arbitrary.json': { id: 'bad', body: '{}' } });
  const state = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
  expect(state.status).toBe(200);
  const listing = await state.json<{ shards: Record<string, { rev: number }> }>();
  expect(Object.keys(listing.shards)).toEqual([name]);
  expect(listing.shards[name].rev).toBe(1);
  const endpoint = gateway + '/v1/sync/shards/';
  const read = await f.handler.fetch(new Request(endpoint + name, { headers: f.authHeaders }));
  expect(read.status).toBe(200);
  expect(read.headers.get('ETag')).toBe('"1"');
  expect(await read.json()).toEqual(content);
  const headers = { ...f.authHeaders, 'Content-Type': 'application/json', 'If-Match': '"1"' };
  const put = await f.handler.fetch(new Request(endpoint + name, { method: 'PUT', headers, body: JSON.stringify(content) }));
  expect(put.status).toBe(200);
  const batch = await f.handler.fetch(new Request(gateway + '/v1/sync/batch', {
    method: 'POST', headers, body: JSON.stringify({ writes: [{ name, baseRev: 2, content }] }),
  }));
  expect(batch.status).toBe(200);
  expect(await batch.json()).toMatchObject({ results: [{ name, status: 200, rev: 3 }] });
  for (const invalid of ['arbitrary.json', '../positions.json', 'book-..json']) {
    const rejected = await f.handler.fetch(new Request(endpoint + encodeURIComponent(invalid), { method: 'PUT', headers, body: '{}' }));
    expect(rejected.status).toBe(400);
    const rejectedBatch = await f.handler.fetch(new Request(gateway + '/v1/sync/batch', {
      method: 'POST', headers, body: JSON.stringify({ writes: [{ name: invalid, baseRev: 0, content }] }),
    }));
    expect(rejectedBatch.status).toBe(400);
  }
  expect(f.counts().writeCalls).toBe(2);
});

it('releases the shard.read reservation when Drive read fails', async () => {
  const f = await fixture({ 'library.json': { id: 'lib_1', body: '{}' } });
  await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));

  const beforeRes = await f.handler.fetch(new Request(gateway + '/v1/me', { headers: f.authHeaders }));
  const before = (await beforeRes.json<{ usageToday: { driveUnits: number } }>()).usageToday.driveUnits;

  f.setFailNextRead(true);

  const failed = await f.handler.fetch(new Request(gateway + '/v1/sync/shards/library.json', { headers: f.authHeaders }));
  expect(failed.status).toBe(502);

  const afterRes = await f.handler.fetch(new Request(gateway + '/v1/me', { headers: f.authHeaders }));
  const after = (await afterRes.json<{ usageToday: { driveUnits: number } }>()).usageToday.driveUnits;
  expect(after).toBe(before);
});

it('keeps old journal and checkpoint tables dormant after restart and serves standard shards only', async () => {
  const f = await fixture({ 'positions.json': { id: 'positions-fixture', body: '{}' } });
  const stub = env.READER_LEDGER.getByName(f.rk);
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec('CREATE TABLE change_log (id TEXT PRIMARY KEY); INSERT INTO change_log VALUES (\'synthetic\')');
    state.storage.sql.exec('CREATE TABLE checkpoint_job (id TEXT PRIMARY KEY); INSERT INTO checkpoint_job VALUES (\'synthetic\')');
  });
  await evictDurableObject(stub);
  const response = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ shards: { 'positions.json': { rev: 1 } } });
  expect(await runInDurableObject(stub, (_, state) => [
    state.storage.sql.exec('SELECT id FROM change_log').one(), state.storage.sql.exec('SELECT id FROM checkpoint_job').one(),
  ])).toEqual([{ id: 'synthetic' }, { id: 'synthetic' }]);
  for (const path of ['/v1/sync/changes', '/v1/sync/bootstrap', '/internal/checkpoint']) {
    expect((await worker.fetch(new Request(gateway + path, { headers: f.authHeaders }), { AUTH_ENABLED: 'true', READER_LEDGER: env.READER_LEDGER })).status).toBe(404);
  }
});
it('tracks distinct active peers, exposes presence on conditional responses, and gates live tickets to entitled sessions', async () => {
  const f = await fixture();
  const stub = env.READER_LEDGER.getByName(f.rk);
  const first = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
  expect(first.headers.get('X-Iqra-Active-Peers')).toBe('0');
  expect(first.headers.get('Access-Control-Expose-Headers')).toContain('X-Iqra-Active-Peers');
  const freeAllowed = await f.handler.fetch(new Request(gateway + '/v1/sync/live-ticket', { method: 'POST', headers: f.authHeaders }));
  expect(freeAllowed.status).toBe(200);
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at, expires_at) VALUES ('sync.live.maxSocketsPerReader', '0', 'test', 'admin', ?, NULL)",
      Date.now(),
    );
  });
  const denied = await f.handler.fetch(new Request(gateway + '/v1/sync/live-ticket', { method: 'POST', headers: f.authHeaders }));
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: 'plan_upgrade_required' });
  await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("DELETE FROM overrides WHERE key = 'sync.live.maxSocketsPerReader'");
    state.storage.sql.exec("UPDATE account SET plan='subscriber', plan_until=?", Date.now() + 86_400_000);
  });
  const secondHeaders = { ...f.authHeaders, 'Iqra-Install-Id': 'device-second' };
  const signedIn = await f.handler.fetch(new Request(gateway + '/v1/auth/google', {
    method: 'POST', headers: { ...secondHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'ok', platform: 'web', redirectUri: origin, appVersion: version }),
  }));
  expect(signedIn.status).toBe(200);
  secondHeaders.Authorization = 'Bearer ' + (await signedIn.json<{ accessToken: string }>()).accessToken;
  const second = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: { ...secondHeaders, 'If-None-Match': '"0"' } }));
  expect(second.status).toBe(304);
  expect(second.headers.get('X-Iqra-Active-Peers')).toBe('1');
  const sqliteChanges = () => runInDurableObject(stub, (_, state) =>
    state.storage.sql.exec<{ count: number }>('SELECT total_changes() AS count').one().count);
  const changesBeforeConnect = await sqliteChanges();
  const issued = await f.handler.fetch(new Request(gateway + '/v1/sync/live-ticket', { method: 'POST', headers: secondHeaders }));
  expect(issued.status).toBe(200);
  expect(issued.headers.get('Cache-Control')).toBe('no-store');
  const { ticket, expiresInSec } = await issued.json<{ ticket: string; expiresInSec: number }>();
  expect(expiresInSec).toBe(60);
  expect(ticket).toMatch(new RegExp('^' + f.rk + '\\.[A-Za-z0-9_-]{32}$'));
  const config = { AUTH_ENABLED: 'true', AUTH_WEB_ORIGINS: origin, READER_LEDGER: env.READER_LEDGER };
  const upgrade = () => worker.fetch(new Request(gateway + '/v1/sync/live?ticket=' + ticket, { headers: { Upgrade: 'websocket', Origin: origin } }), config);
  const upgraded = await upgrade();
  expect(upgraded.status).toBe(101);
  expect((await upgrade()).status).toBe(401);
  const ws = upgraded.webSocket!;
  const frames: unknown[] = [];
  let closeCode: number | undefined;
  ws.addEventListener('message', event => { frames.push(JSON.parse(String(event.data))); });
  ws.addEventListener('close', event => { closeCode = event.code; });
  ws.accept();
  const firstTicket = await f.handler.fetch(new Request(gateway + '/v1/sync/live-ticket', { method: 'POST', headers: f.authHeaders }));
  expect(firstTicket.status).toBe(200);
  const senderTicket = (await firstTicket.json<{ ticket: string }>()).ticket;
  const senderUpgrade = await worker.fetch(new Request(gateway + '/v1/sync/live?ticket=' + senderTicket, {
    headers: { Upgrade: 'websocket', Origin: origin },
  }), config);
  expect(senderUpgrade.status).toBe(101);
  const sender = senderUpgrade.webSocket!;
  const senderFrames: unknown[] = [];
  let senderCloseCode: number | undefined;
  sender.addEventListener('message', event => { senderFrames.push(JSON.parse(String(event.data))); });
  sender.addEventListener('close', event => { senderCloseCode = event.code; });
  sender.accept();
  try {
    await vi.waitFor(() => expect(frames).toContainEqual({ type: 'hello', revision: 0, activePeers: 1 }));
    await vi.waitFor(() => expect(senderFrames).toContainEqual({ type: 'hello', revision: 0, activePeers: 1 }));
    ws.send('{"type":"ping"}');
    await vi.waitFor(() => expect(frames).toContainEqual({ type: 'pong' }));
    expect(await sqliteChanges()).toBe(changesBeforeConnect);
    // The current local runtime keeps the upgrade request referenced during forced eviction.
    // Clearing ephemeral presence exercises reconstruction from the actual socket attachment.
    await runInDurableObject(stub, (instance, state) => {
      expect(state.getWebSockets().map(socket => socket.deserializeAttachment())).toEqual(expect.arrayContaining([
        expect.objectContaining({ installId: 'device-second' }), expect.objectContaining({ installId: 'inst-1' }),
      ]));
      instance['recentPeers'].clear();
    });
    const resumed = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
    expect(resumed.headers.get('X-Iqra-Active-Peers')).toBe('1');
    const write = await f.handler.fetch(new Request(gateway + '/v1/sync/batch', {
      method: 'POST', headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ writes: [
        { name: 'positions.json', baseRev: 0, content: { tables: { positions: [] } } },
        { name: 'review.json', baseRev: 0, content: { tables: { reviewCards: [] } } },
      ] }),
    }));
    expect(write.status).toBe(200);
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: 'sync.changed', revision: 1, shards: ['positions.json'] })));
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ type: 'sync.changed', revision: 2, shards: ['review.json'] })));
    sender.send('{"type":"ping"}');
    await vi.waitFor(() => expect(senderFrames).toContainEqual({ type: 'pong' }));
    expect(senderFrames).not.toContainEqual(expect.objectContaining({ type: 'sync.changed' }));
    const changesBeforeBroadcast = await sqliteChanges();
    await runInDurableObject(stub, instance => instance['broadcastShard']('inst-1', 'positions.json', 2, Date.now()));
    expect(await sqliteChanges()).toBe(changesBeforeBroadcast);
    const signOut = await f.handler.fetch(new Request(gateway + '/v1/auth/signout', { method: 'POST', headers: secondHeaders }));
    expect(signOut.status).toBe(204);
    await vi.waitFor(() => expect(closeCode).toBe(4401));
    const seconds = Math.ceil(Date.now() / 1000);
    expect(await stub.admin({ kind: 'state', state: 'suspended', reason: 'synthetic review', until: null }, {
      id: 'synthetic-live-suspend', signedAt: seconds, now: seconds, expiresAt: seconds + 300,
    })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(senderCloseCode).toBe(4403));
  } finally {
    if (sender.readyState === WebSocket.OPEN) sender.close(1000);
    if (ws.readyState === WebSocket.OPEN) ws.close(1000);
  }
});

it.each(['device limit', 'explicit revoke'])('closes an installation socket on %s', async (reason) => {
  const f = await fixture();
  const stub = env.READER_LEDGER.getByName(f.rk);
  const firstSid = await runInDurableObject(stub, (_, state) => {
    state.storage.sql.exec("UPDATE account SET plan='subscriber', plan_until=?", Date.now() + 86_400_000);
    if (reason === 'device limit') state.storage.sql.exec(
      "INSERT INTO overrides (key,value,reason,set_by,set_at) VALUES ('session.maxDevices','1','synthetic','test',0)",
    );
    return state.storage.sql.exec<{ sid: string }>("SELECT sid FROM sessions WHERE install_id='inst-1'").one().sid;
  });
  const issued = await f.handler.fetch(new Request(gateway + '/v1/sync/live-ticket', { method: 'POST', headers: f.authHeaders }));
  expect(issued.status).toBe(200);
  const { ticket } = await issued.json<{ ticket: string }>();
  const upgraded = await worker.fetch(new Request(gateway + '/v1/sync/live?ticket=' + ticket, {
    headers: { Upgrade: 'websocket', Origin: origin },
  }), { AUTH_ENABLED: 'true', AUTH_WEB_ORIGINS: origin, READER_LEDGER: env.READER_LEDGER });
  expect(upgraded.status).toBe(101);
  const socket = upgraded.webSocket!;
  let closeCode: number | undefined;
  socket.addEventListener('close', event => { closeCode = event.code; });
  socket.accept();
  try {
    const headers = { ...f.authHeaders, 'Iqra-Install-Id': 'device-other' };
    const signedIn = await f.handler.fetch(new Request(gateway + '/v1/auth/google', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'ok', platform: 'web', redirectUri: origin, appVersion: version }),
    }));
    expect(signedIn.status).toBe(200);
    if (reason === 'explicit revoke') {
      headers.Authorization = 'Bearer ' + (await signedIn.json<{ accessToken: string }>()).accessToken;
      const revoked = await f.handler.fetch(new Request(gateway + '/v1/me/devices/' + firstSid, {
        method: 'DELETE', headers,
      }));
      expect(revoked.status).toBe(204);
    }
    await vi.waitFor(() => expect(closeCode).toBe(4401));
    const revoked = await f.handler.fetch(new Request(gateway + '/v1/sync/state', { headers: f.authHeaders }));
    expect(revoked.status).toBe(401);
    if (reason === 'device limit') expect(await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec<{ revoke_reason: string }>('SELECT revoke_reason FROM sessions WHERE sid=?', firstSid).one().revoke_reason,
    )).toBe('device_limit');
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close(1000);
  }
});

it('bounds tickets, expires them and makes concurrent redemption single-use', async () => {
  const tickets = new LiveTickets();
  const rk = 'A'.repeat(22);
  const reference = { sid: 's_fixture1', iid: 'device', sub: 'account' };
  const clock = vi.spyOn(Date, 'now');
  clock.mockReturnValue(1000);
  try {
    const first = (await tickets.issue(rk, reference, () => true))!;
    for (let n = 0; n < 10; n++) await tickets.issue(rk, reference, () => true);
    expect(await tickets.consume(first)).toBeNull();
    const token = (await tickets.issue(rk, reference, () => true))!;
    const outcomes = await Promise.all([tickets.consume(token), tickets.consume(token)]);
    expect(outcomes.filter(Boolean)).toEqual([reference]);
    const expired = (await tickets.issue(rk, reference, () => true))!;
    clock.mockReturnValue(61_000);
    expect(await tickets.consume(expired)).toBeNull();
    expect(await tickets.issue(rk, reference, () => false)).toBeNull();
  } finally { clock.mockRestore(); }
});
