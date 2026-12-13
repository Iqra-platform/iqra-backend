import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { base64url, generateKeyPair } from 'jose';
import { expect, it, vi } from 'vitest';
import { fromNamespace } from '../src/adapters/cloudflare/ledger/session-ledger';
import { AccessJwt } from '../src/adapters/crypto/access-jwt';
import { GoogleBookDownloadDrive } from '../src/adapters/google/book-download-drive';
import { LedgerFailure, type Ctx } from '../src/core/types';
import { BookDownload } from '../src/http/books/download';
import type { BookDownloadDrive } from '../src/ports/book-download';

async function fixture(drive: BookDownloadDrive) {
  const rk = base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
  const stub = env.READER_LEDGER.getByName(rk);
  const ledger = fromNamespace(env.READER_LEDGER);
  const signed = await ledger.signIn(rk, {
    profile: { id: crypto.randomUUID(), email: 'synthetic@example.test' },
    device: { installId: 'synthetic-device', platform: 'web' }, installHash: 'synthetic', netHash: null,
    grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
  });
  const ctx: Ctx = { sid: signed.sid, installId: 'synthetic-device', requestId: 'test', limitsVersion: 1, now: Date.now() };
  const tasks: Promise<unknown>[] = [];
  const governor = {
    record: vi.fn(async () => {}), admit: vi.fn<() => Promise<Response | undefined>>(async () => undefined),
    flushAfterInterval: vi.fn(async () => {}),
  };
  const download = new BookDownload({
    ledger, drive, governor, waitUntil: task => { tasks.push(task); },
    token: async () => ({ accessToken: 'synthetic-drive-token', expiresAt: 1 }), metadataUnits: 20, mediaUnits: 200,
  });
  return {
    ctx, signed, stub, ledger, download,
    governor, range: (range: string | null, restore = false) => download.get(rk, ctx, { fileId: 'synthetic-book', range, restore }),
    done: async () => { for (const task of tasks) await task; },
    usage: async () => (await ledger.me(rk, { sid: signed.sid, iid: ctx.installId, sub: signed.accountId })).usageToday,
    override: (key: string, value: number) => runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec('INSERT INTO overrides VALUES (?,?,\'fixture\',\'fixture\',0,NULL)', key, String(value));
    }),
  };
}

it('verifies a signed download request, meters its bytes and resumes only with a live session', async () => {
  const metadata = vi.fn<BookDownloadDrive['metadata']>(async () => ({ size: 100, mediaType: 'application/pdf' }));
  const media = vi.fn<BookDownloadDrive['media']>(async (...[, , range]) => {
    if (!range) throw new Error('Expected a byte range');
    return { status: 206, contentRange: 'bytes ' + range.start + '-' + range.end + '/100',
      body: source(range.end - range.start + 1, 20) };
  });
  const app = await fixture({ metadata, media });
  const { privateKey, publicKey } = await generateKeyPair('Ed25519');
  const origin = 'https://gateway.example.test';
  const endpoint = origin + '/v1/books/files/synthetic-book';
  const jwt = new AccessJwt({
    issuer: origin, audience: 'iqra-fixtures', signing: { kid: 'v1', key: privateKey },
    verification: new Map([['v1', publicKey]]),
  });
  const identity = { sub: app.signed.accountId, rk: app.stub.id.name!, sid: app.ctx.sid, iid: app.ctx.installId, plan: app.signed.plan };
  const access = await jwt.issue(identity);

  // Compose the real session verifier, SQLite ledger and streaming service behind a local-only endpoint.
  const gateway = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/v1/books/files/synthetic-book') return new Response(null, { status: 404 });
    const token = /^Bearer (\S+)$/.exec(request.headers.get('Authorization') ?? '')?.[1];
    const installId = request.headers.get('Iqra-Install-Id');
    if (!token || !installId || !request.headers.has('Iqra-App-Version')) return new Response(null, { status: 401 });
    try {
      const session = await jwt.verify(token, installId);
      const authorized = await env.READER_LEDGER.getByName(session.rk).authorize(session, 'transfer.downloads.enabled');
      if (!authorized.ok) throw new LedgerFailure(authorized.error);
      return await app.download.get(session.rk, { ...app.ctx, sid: session.sid, installId: session.iid },
        { fileId: 'synthetic-book', range: request.headers.get('Range'), restore: url.searchParams.get('restore') === '1' });
    } catch (error) {
      if (error instanceof LedgerFailure && error.detail.code === 'session_revoked') return new Response(null, { status: 401 });
      throw error;
    }
  };
  const download = (range: string, installId = identity.iid) => gateway(new Request(endpoint, {
    headers: { Authorization: 'Bearer ' + access, 'Iqra-Install-Id': installId, 'Iqra-App-Version': '2.0.0-dev', Range: range },
  }));

  expect((await download('bytes=0-', 'another-install')).status).toBe(401);
  expect(metadata).not.toHaveBeenCalled();

  const first = await download('bytes=0-');
  expect(first.status).toBe(206);
  const reader = first.body!.getReader();
  expect((await reader.read()).value?.byteLength).toBe(20);
  await reader.cancel();
  await app.done();
  expect(await app.usage()).toMatchObject({ downBytes: 20 });

  const resumed = await download('bytes=20-');
  expect(resumed.headers.get('Content-Range')).toBe('bytes 20-99/100');
  expect((await resumed.arrayBuffer()).byteLength).toBe(80);
  await app.done();
  expect(await app.usage()).toMatchObject({ downBytes: 100, downCount: 2, driveUnits: 440 });

  await app.ledger.signOut(identity.rk, identity, false);
  expect((await download('bytes=99-')).status).toBe(401);
  expect(media).toHaveBeenCalledTimes(2);
});

function source(size: number, chunkSize: number, hooks: { read?: () => void; cancelled?: () => void } = {}) {
  const data = new Uint8Array(chunkSize);
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= size) return controller.close();
      hooks.read?.();
      const count = Math.min(size - sent, chunkSize);
      controller.enqueue(data.subarray(0, count));
      sent += count;
    },
    cancel() { hooks.cancelled?.(); },
  }, { highWaterMark: 0 });
}

it('reserves before Drive and charges the 60% actually streamed on cancellation', async () => {
  const media = vi.fn<BookDownloadDrive['media']>(async () => {
    expect(await app.usage()).toMatchObject({ driveUnits: 220, downCount: 1, downBytes: 100 });
    return { status: 200, contentRange: null, body: source(100, 20, { cancelled }) };
  });
  const cancelled = vi.fn();
  const app = await fixture({
    metadata: async () => {
      expect(await app.usage()).toMatchObject({ driveUnits: 20, downCount: 0 });
      return { size: 100, mediaType: 'application/pdf' };
    }, media,
  });
  const response = await app.range(null);
  const reader = response.body!.getReader();
  for (let i = 0; i < 3; i++) expect((await reader.read()).value?.length).toBe(20);
  await reader.cancel();
  await app.done();
  expect(cancelled).toHaveBeenCalledOnce();
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(await app.usage()).toMatchObject({ driveUnits: 220, downCount: 1, downBytes: 60 });
  expect(app.governor.record).toHaveBeenCalledWith(expect.any(String), { driveUnits: 200, egressBytes: 60 }, undefined);
});

it('normalizes suffix and open ranges, rejects invalid ranges and accounts restores separately', async () => {
  const media = vi.fn<BookDownloadDrive['media']>(async (...args) => {
    const range = args[2];
    if (!range) throw new Error('Expected range');
    return { status: 206, contentRange: 'bytes ' + range.start + '-' + range.end + '/100',
      body: source(range.end - range.start + 1, 25) };
  });
  const app = await fixture({ metadata: async () => ({ size: 100, mediaType: 'application/epub+zip' }), media });
  await app.override('books.down.bytesPerDay', 30);
  const partial = await app.range('bytes=-35', true);
  expect(partial.status).toBe(206);
  expect(partial.headers.get('Content-Range')).toBe('bytes 65-99/100');
  expect((await partial.arrayBuffer()).byteLength).toBe(35);
  const open = await app.range('bytes=80-');
  expect(open.status).toBe(206);
  expect((await open.arrayBuffer()).byteLength).toBe(20);
  expect((await app.range('bytes=100-')).headers.get('Content-Range')).toBe('bytes */100');
  expect((await app.range('bytes=0-1,5-6')).status).toBe(416);
  await expect(app.range('bytes=0-30')).rejects.toMatchObject({ detail: { code: 'rate_limited' } });
  await app.done();
  expect(media).toHaveBeenCalledTimes(2);
  expect(await app.usage()).toMatchObject({ downBytes: 20, restoreBytes: 35 });
});

it('keeps inaccessible files private and refuses a deferred restore before a Drive call', async () => {
  const metadata = vi.fn<BookDownloadDrive['metadata']>(async () => ({ status: 403, reason: 'forbidden' }));
  const media = vi.fn<BookDownloadDrive['media']>(async () => ({ status: 404 }));
  const app = await fixture({ metadata, media });
  app.governor.admit.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await app.range(null, true)).status).toBe(503);
  expect(metadata).not.toHaveBeenCalled();
  expect((await app.range(null)).status).toBe(404);
  expect(media).not.toHaveBeenCalled();
  await app.done();
  expect(await app.usage()).toMatchObject({ downCount: 0, downBytes: 0, driveUnits: 20 });
});

it('streams 300 MB with demand-driven reads and stops output at the reservation', async () => {
  const size = 300_000_000;
  const read = vi.fn();
  const app = await fixture({
    metadata: async () => ({ size, mediaType: 'application/pdf' }),
    media: async () => ({ status: 200, contentRange: null, body: source(size + 128, 1_000_128, { read }) }),
  });
  const response = await app.range(null);
  expect(read).not.toHaveBeenCalled();
  const reader = response.body!.getReader();
  let seen = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    expect(value.byteLength).toBeLessThanOrEqual(1_000_128);
    seen += value.byteLength;
  }
  await app.done();
  expect(seen).toBe(size);
  expect(read.mock.calls.length).toBe(Math.ceil(size / 1_000_128));
  expect(await app.usage()).toMatchObject({ downBytes: size, downCount: 1 });
});

it('fails a truncated transfer and adjusts its reservation to the delivered prefix', async () => {
  const app = await fixture({ metadata: async () => ({ size: 100, mediaType: 'application/pdf' }),
    media: async () => ({ status: 200, contentRange: null, body: source(20, 20) }),
  });
  const response = await app.range(null);
  await expect(response.arrayBuffer()).rejects.toThrow();
  await app.done();
  expect(await app.usage()).toMatchObject({ downBytes: 20 });
});

it('sends an authenticated Drive metadata request and Range without forwarding a redirect', async () => {
  const request = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://www.googleapis.com');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture');
    expect(init?.redirect).toBe('manual');
    if (url.searchParams.has('fields')) return Response.json({ size: '40', capabilities: { canDownload: true }, mimeType: 'application/pdf' });
    expect(new Headers(init?.headers).get('Range')).toBe('bytes=0-4');
    return new Response(null, { status: 302, headers: { Location: 'https://synthetic.example.test' } });
  });
  const drive = new GoogleBookDownloadDrive(request);
  const token = { accessToken: 'fixture', expiresAt: 1 };
  expect(await drive.metadata(token, 'book_1')).toEqual({ size: 40, mediaType: 'application/pdf' });
  expect(await drive.media(token, 'book_1', { start: 0, end: 4 })).toEqual({ status: 302 });
  expect(request).toHaveBeenCalledTimes(2);
});
