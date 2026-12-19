/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { base64url, exportJWK, exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, expect, it, vi } from 'vitest';
import { buildAuth } from '../src/http/auth-runtime';
import { handleBooks, type BooksDrive, type BooksLedger } from '../src/http/books';
import type { DownloadResult } from '../src/adapters/google/books-drive';

const origin = 'https://dev-app.example.test';
const gateway = 'https://dev-gateway.example.test';
const clientId = 'synthetic-google-client';
const version = '2.0.0-dev';
const sampleSha = 'a'.repeat(64);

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

async function fixture(initialFiles: Record<string, Uint8Array> = {}) {
  const key = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const subject = crypto.randomUUID() + '-reader';
  const files = new Map(Object.entries(initialFiles));
  const uploadStarts: { name: string; kind: string; folderId?: string; origin?: string }[] = [];
  let folderEnsureCalls = 0;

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

  const booksDrive: BooksDrive = {
    async ensureBooksFolder(_token, cachedId) {
      folderEnsureCalls++;
      return cachedId ?? 'folder_iqra_1';
    },
    async startResumableUpload(_token, input) {
      uploadStarts.push({ name: input.name, kind: input.kind, folderId: input.folderId, origin: input.origin });
      return { uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc123' };
    },
    async getFileMetadata(_token, fileId) {
      const data = files.get(fileId);
      return data ? { id: fileId, size: data.byteLength } : null;
    },
    async downloadFile(_token, fileId, rangeHeader): Promise<DownloadResult> {
      const data = files.get(fileId);
      if (!data) return { status: 404 };
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
        if (!m) return { status: 416 };
        const start = Number(m[1]);
        const end = m[2] === '' ? data.byteLength - 1 : Math.min(Number(m[2]), data.byteLength - 1);
        if (start >= data.byteLength || end < start) return { status: 416 };
        const slice = data.slice(start, end + 1);
        return {
          status: 206,
          body: new ReadableStream({ start(c) { c.enqueue(slice); c.close(); } }),
          contentType: 'application/pdf',
          contentLength: slice.byteLength,
          contentRange: `bytes ${start}-${end}/${data.byteLength}`,
          acceptRanges: 'bytes',
        };
      }
      return {
        status: 200,
        body: new ReadableStream({ start(c) { c.enqueue(data); c.close(); } }),
        contentType: 'application/pdf',
        contentLength: data.byteLength,
        contentRange: null,
        acceptRanges: 'bytes',
      };
    },
    async deleteFile(_token, fileId) {
      return files.delete(fileId) ? 'deleted' : 'not_found';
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
    booksDrive,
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

  return {
    handler,
    rk,
    files,
    uploadStarts,
    folderEnsureCalls: () => folderEnsureCalls,
    authHeaders: { ...baseHeaders, Authorization: 'Bearer ' + accessToken },
  };
}

it('starts resumable uploads for books and covers, caches folder ID, and completes upload', async () => {
  const f = await fixture();
  const bookStart = await f.handler.fetch(new Request(gateway + '/v1/books/uploads', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'book.pdf', mimeType: 'application/pdf', sizeBytes: 1024, sha256: sampleSha, kind: 'book' }),
  }));
  expect(bookStart.status).toBe(200);
  const bookJson = await bookStart.json<{ uploadUrl: string }>();
  expect(bookJson.uploadUrl).toContain('https://www.googleapis.com/upload/drive/v3/files');
  expect(f.uploadStarts[0]).toEqual({ name: 'book.pdf', kind: 'book', folderId: 'folder_iqra_1', origin });

  const coverStart = await f.handler.fetch(new Request(gateway + '/v1/books/uploads', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'cover.png', mimeType: 'image/png', sizeBytes: 256, sha256: sampleSha, kind: 'cover' }),
  }));
  expect(coverStart.status).toBe(200);
  expect(f.uploadStarts[1]).toEqual({ name: 'cover.png', kind: 'cover', folderId: undefined, origin });
  expect(f.folderEnsureCalls()).toBe(1);

  const seenOrigins: (string | undefined)[] = [];
  const nativeDrive: BooksDrive = {
    async ensureBooksFolder() { return 'folder_iqra_1'; },
    async startResumableUpload(_token, input) {
      seenOrigins.push(input.origin);
      return { uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=native1' };
    },
    async getFileMetadata() { return null; },
    async downloadFile() { return { status: 404 }; },
    async deleteFile() { return 'not_found'; },
  };
  const nativeLedger: BooksLedger = {
    googleAccessToken: async () => ({ accessToken: 'cached', expiresAt: Date.now() + 3_600_000 }),
    getBooksFolder: async () => 'folder_iqra_1',
    setBooksFolder: async () => {},
    reserve: async () => ({ resId: 'r1' }),
    commit: async () => {},
  };
  const nativeReq = new Request(gateway + '/v1/books/uploads', {
    method: 'POST',
    headers: { 'Iqra-Native-Client': 'android', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'android.pdf', mimeType: 'application/pdf', sizeBytes: 512, sha256: sampleSha, kind: 'book' }),
  });
  const nativeStart = await handleBooks(
    nativeReq, '/v1/books/uploads', new URL(nativeReq.url),
    { sub: 'sub-1', rk: f.rk, sid: 'sid-1', iid: 'inst-1', plan: 'free' },
    'req-native', new Headers(), nativeLedger, nativeDrive,
  );
  expect(nativeStart?.status).toBe(200);
  expect(seenOrigins).toEqual(['https://localhost']);

  const miss = await f.handler.fetch(new Request(gateway + '/v1/books/uploads/missing_1/complete', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sizeBytes: 1024 }),
  }));
  expect(miss.status).toBe(404);

  f.files.set('book_file_1', new Uint8Array(1024));
  const done = await f.handler.fetch(new Request(gateway + '/v1/books/uploads/book_file_1/complete', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sizeBytes: 1024 }),
  }));
  expect(done.status).toBe(200);
  expect(await done.json()).toEqual({ fileId: 'book_file_1' });
});

it('streams full and Range downloads, meters restore separately, and deletes files', async () => {
  const bytes = new TextEncoder().encode('0123456789abcdef');
  const f = await fixture({ book_1: bytes });

  const full = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', { headers: f.authHeaders }));
  expect(full.status).toBe(200);
  expect(full.headers.get('Cache-Control')).toBe('private, no-store');
  expect(new Uint8Array(await full.arrayBuffer())).toEqual(bytes);

  const partial = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', {
    headers: { ...f.authHeaders, Range: 'bytes=4-7' },
  }));
  expect(partial.status).toBe(206);
  expect(partial.headers.get('Content-Range')).toBe('bytes 4-7/16');
  expect(await partial.text()).toBe('4567');

  const badRange = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', {
    headers: { ...f.authHeaders, Range: 'bytes=bad' },
  }));
  expect(badRange.status).toBe(416);

  const restore = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1?restore=1', { headers: f.authHeaders }));
  expect(restore.status).toBe(200);
  await restore.arrayBuffer();

  const meRes = await f.handler.fetch(new Request(gateway + '/v1/me', { headers: f.authHeaders }));
  const me = await meRes.json<{ usageToday: { downBytes: number; restoreBytes: number } }>();
  expect(me.usageToday.downBytes).toBe(20);
  expect(me.usageToday.restoreBytes).toBe(16);

  const del = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', {
    method: 'DELETE',
    headers: f.authHeaders,
  }));
  expect(del.status).toBe(204);

  const delAgain = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', {
    method: 'DELETE',
    headers: f.authHeaders,
  }));
  expect(delAgain.status).toBe(404);
});

it('enforces transfer kill switches and download budget limits', async () => {
  const f = await fixture({ book_1: new Uint8Array(100) });
  await runInDurableObject(env.READER_LEDGER.getByName(f.rk), async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at, expires_at) VALUES ('transfer.uploads.enabled', 'false', 'test', 'admin', ?, NULL)",
      Date.now(),
    );
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at, expires_at) VALUES ('books.down.bytesPerDay', '50', 'test', 'admin', ?, NULL)",
      Date.now(),
    );
  });

  const upBlocked = await f.handler.fetch(new Request(gateway + '/v1/books/uploads', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 10, sha256: sampleSha, kind: 'book' }),
  }));
  expect(upBlocked.status).toBe(403);

  const downOver = await f.handler.fetch(new Request(gateway + '/v1/books/files/book_1', { headers: f.authHeaders }));
  expect(downOver.status).toBe(429);
});
