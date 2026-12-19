import {
  isValidFileId, parseCompleteUpload, parseRangeHeader, parseStartUpload, type StartUploadRequest,
} from '../core/books';
import { LedgerFailure, type Ctx, type GoogleToken } from '../core/types';
import type { SessionIdentity } from '../adapters/crypto/access-jwt';
import { DriveBooksFailure, type DownloadResult, type FileMetadata } from '../adapters/google/books-drive';

export type BooksDrive = {
  ensureBooksFolder(token: GoogleToken, cachedId?: string | null): Promise<string>;
  startResumableUpload(token: GoogleToken, input: StartUploadRequest & { folderId?: string; origin?: string }): Promise<{ uploadUrl: string }>;
  getFileMetadata(token: GoogleToken, fileId: string): Promise<FileMetadata | null>;
  downloadFile(token: GoogleToken, fileId: string, rangeHeader?: string | null): Promise<DownloadResult>;
  deleteFile(token: GoogleToken, fileId: string): Promise<'deleted' | 'not_found'>;
};

export type BooksLedger = {
  googleAccessToken(identity: SessionIdentity): Promise<GoogleToken>;
  getBooksFolder(identity: SessionIdentity): Promise<string | null>;
  setBooksFolder(identity: SessionIdentity, folderId: string): Promise<void>;
  reserve(
    identity: SessionIdentity,
    ctx: Ctx,
    op: { kind: 'book.upload' | 'book.download' | 'book.restore'; estimate: { driveUnits: number; bytes: number } },
  ): Promise<{ resId: string }>;
  commit(identity: SessionIdentity, ctx: Ctx, resId: string, actual: { driveUnits: number; bytes: number }): Promise<void>;
};

const completeRoute = /^\/v1\/books\/uploads\/([^/]+)\/complete$/;
const fileRoute = /^\/v1\/books\/files\/([^/]+)$/;

export function booksMethods(path: string): string[] | null {
  if (path === '/v1/books/uploads') return ['POST'];
  if (completeRoute.test(path)) return ['POST'];
  if (fileRoute.test(path)) return ['GET', 'DELETE'];
  return null;
}

export async function handleBooks(
  request: Request,
  path: string,
  url: URL,
  identity: SessionIdentity,
  requestId: string,
  headers: Headers,
  ledger: BooksLedger,
  drive: BooksDrive,
): Promise<Response | null> {
  const ctx: Ctx = { sid: identity.sid, installId: identity.iid, requestId, limitsVersion: 1, now: Date.now() };
  try {
    if (path === '/v1/books/uploads' && request.method === 'POST') {
      const body = parseStartUpload(await request.json().catch(() => null));
      if (!body) return Response.json({ error: 'bad_request' }, { status: 400, headers });

      const reservation = await ledger.reserve(identity, ctx, {
        kind: 'book.upload',
        estimate: { driveUnits: 50, bytes: body.sizeBytes },
      });
      const token = await ledger.googleAccessToken(identity);
      let folderId: string | undefined;
      if (body.kind === 'book') {
        const cached = await ledger.getBooksFolder(identity);
        folderId = await drive.ensureBooksFolder(token, cached);
        if (folderId !== cached) await ledger.setBooksFolder(identity, folderId);
      }
      let session: { uploadUrl: string };
      const uploadOrigin = request.headers.get('Origin')
        ?? (request.headers.get('Iqra-Native-Client') === 'android' ? 'https://localhost' : undefined);
      try {
        session = await drive.startResumableUpload(token, { ...body, folderId, origin: uploadOrigin });
      } catch (error) {
        await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 50, bytes: 0 }).catch(() => undefined);
        throw error;
      }
      await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 50, bytes: 0 });
      return Response.json({ uploadUrl: session.uploadUrl }, { status: 200, headers });
    }

    const completeMatch = completeRoute.exec(path);
    if (completeMatch && request.method === 'POST') {
      const fileId = decodeURIComponent(completeMatch[1]);
      const body = parseCompleteUpload(await request.json().catch(() => null));
      if (!isValidFileId(fileId) || !body) {
        return Response.json({ error: 'bad_request' }, { status: 400, headers });
      }
      const token = await ledger.googleAccessToken(identity);
      const meta = await drive.getFileMetadata(token, fileId);
      if (!meta) return Response.json({ error: 'not_found' }, { status: 404, headers });
      const actualBytes = meta.size > 0 ? meta.size : body.sizeBytes;
      const reservation = await ledger.reserve(identity, ctx, {
        kind: 'book.upload',
        estimate: { driveUnits: 50, bytes: actualBytes },
      });
      await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 50, bytes: actualBytes });
      return Response.json({ fileId: meta.id }, { status: 200, headers });
    }

    const fileMatch = fileRoute.exec(path);
    if (fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1]);
      if (!isValidFileId(fileId)) {
        return Response.json({ error: 'bad_request' }, { status: 400, headers });
      }
      if (request.method === 'DELETE') {
        const token = await ledger.googleAccessToken(identity);
        const outcome = await drive.deleteFile(token, fileId);
        if (outcome === 'not_found') return Response.json({ error: 'not_found' }, { status: 404, headers });
        return new Response(null, { status: 204, headers });
      }
      if (request.method === 'GET') {
        const rangeHeader = request.headers.get('Range');
        const parsedRange = parseRangeHeader(rangeHeader);
        if (parsedRange === 'invalid') {
          return Response.json({ error: 'range_not_satisfiable' }, { status: 416, headers });
        }
        const restore = url.searchParams.get('restore') === '1';
        const opKind = restore ? 'book.restore' : 'book.download';
        const token = await ledger.googleAccessToken(identity);
        const meta = await drive.getFileMetadata(token, fileId);
        if (!meta) return Response.json({ error: 'not_found' }, { status: 404, headers });

        const estimateBytes = parsedRange && parsedRange.end !== null
          ? Math.max(0, Math.min(meta.size, parsedRange.end + 1) - parsedRange.start)
          : parsedRange
            ? Math.max(0, meta.size - parsedRange.start)
            : meta.size;
        const reservation = await ledger.reserve(identity, ctx, {
          kind: opKind,
          estimate: { driveUnits: 200, bytes: Math.max(0, estimateBytes) },
        });
        const download = await drive.downloadFile(token, fileId, rangeHeader);
        if (!('body' in download)) {
          await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 200, bytes: 0 }).catch(() => undefined);
          return Response.json({ error: download.status === 404 ? 'not_found' : 'range_not_satisfiable' }, {
            status: download.status,
            headers,
          });
        }

        let sentBytes = 0;
        let settled = false;
        const settle = async () => {
          if (settled) return;
          settled = true;
          await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 200, bytes: sentBytes }).catch(() => undefined);
        };
        const sourceReader = download.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await sourceReader.read();
              if (done) {
                await settle();
                controller.close();
                return;
              }
              sentBytes += value.byteLength;
              controller.enqueue(value);
            } catch (err) {
              await settle();
              controller.error(err);
            }
          },
          async cancel(reason) {
            await sourceReader.cancel(reason).catch(() => undefined);
            await settle();
          },
        });
        headers.set('Cache-Control', 'private, no-store');
        headers.set('Content-Type', download.contentType);
        if (download.acceptRanges) headers.set('Accept-Ranges', download.acceptRanges);
        if (download.contentRange) headers.set('Content-Range', download.contentRange);
        if (download.contentLength !== null) headers.set('Content-Length', String(download.contentLength));
        return new Response(stream, { status: download.status, headers });
      }
    }
    return null;
  } catch (error) {
    if (error instanceof DriveBooksFailure) {
      return Response.json({ error: error.status === 404 ? 'not_found' : 'upstream_error' }, {
        status: error.status === 404 ? 404 : 502,
        headers,
      });
    }
    if (error instanceof LedgerFailure) {
      return ledgerErrorResponse(error, headers);
    }
    throw error;
  }
}

function ledgerErrorResponse(error: LedgerFailure, headers: Headers): Response {
  const detail = error.detail;
  switch (detail.code) {
    case 'session_revoked':
    case 'token_expired':
    case 'reauth_required':
      return Response.json({ error: detail.code }, { status: 401, headers });
    case 'consent_required':
    case 'account_suspended':
    case 'feature_disabled':
      return Response.json({ error: detail.code }, { status: 403, headers });
    case 'not_found':
      return Response.json({ error: detail.code }, { status: 404, headers });
    case 'too_large':
      return Response.json({ error: detail.code, maxBytes: detail.maxBytes }, { status: 413, headers });
    case 'rate_limited':
      headers.set('Retry-After', String(detail.retryAfterSec));
      return Response.json({ error: detail.code, limit: detail.limit, retryAfterSec: detail.retryAfterSec }, { status: 429, headers });
    case 'busy':
      return Response.json({ error: detail.code }, { status: 503, headers });
    default:
      return Response.json({ error: detail.code }, { status: 400, headers });
  }
}
