import type { Ctx, Rk } from '../../core/types';
import type { LedgerClient } from '../../ports/ledger-client';
import type { BookDownloadDrive, BookRange, DriveReadFailure } from '../../ports/book-download';
import type { GovernorMiddleware } from '../middleware/governor';

type RequestedRange = { start: number; end?: number } | { suffix: number };

type Dependencies = {
  ledger: Pick<LedgerClient, 'reserve' | 'commit'>;
  drive: BookDownloadDrive;
  token: LedgerClient['googleAccessToken'];
  governor: Pick<GovernorMiddleware, 'admit' | 'record' | 'flushAfterInterval'>;
  waitUntil: (task: Promise<unknown>) => void;
  metadataUnits: number;
  mediaUnits: number;
};

export class BookDownload {
  constructor(private readonly deps: Dependencies) {}

  async get(reader: Rk, session: Ctx, input: { fileId: string; range: string | null; restore: boolean }) {
    const { ledger, drive, token, governor, waitUntil, metadataUnits, mediaUnits } = this.deps;
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(input.fileId)) return failure(404, 'not_found');
    const requested = input.range === null ? undefined : parseRange(input.range);
    if (requested === null) return failure(416, 'range_not_satisfiable');
    const denial = await governor.admit(reader, input.restore ? 'restore' : 'open_current_book');
    if (denial) return denial;

    const kind = input.restore ? 'book.restore' : 'book.download';
    const metadataReservation = await ledger.reserve(reader, session, { kind: 'book.metadata', estimate: { driveUnits: metadataUnits, bytes: 0 } });
    let google: Awaited<ReturnType<Dependencies['token']>>;
    try {
      google = await token(reader, session);
    } catch (error) {
      await ledger.commit(reader, session, metadataReservation.resId, { driveUnits: 0, bytes: 0 });
      throw error;
    }

    let metadata: Awaited<ReturnType<BookDownloadDrive['metadata']>>;
    try {
      metadata = await drive.metadata(google, input.fileId);
    } catch {
      this.observe(reader, metadataUnits, 0);
      return failure(502, 'google_error');
    }
    this.observe(reader, metadataUnits, 0, 'size' in metadata ? undefined : metadata);
    if (!('size' in metadata)) return upstreamFailure(metadata);
    if (!Number.isSafeInteger(metadata.size) || metadata.size < 0) return failure(502, 'google_error');
    const range = requested && resolveRange(requested, metadata.size);
    if (range === null) return failure(416, 'range_not_satisfiable', { 'Content-Range': 'bytes */' + metadata.size });

    const bytes = range ? range.end - range.start + 1 : metadata.size;
    const reservation = await ledger.reserve(reader, session, { kind, estimate: { driveUnits: mediaUnits, bytes } });
    let result: Awaited<ReturnType<BookDownloadDrive['media']>>;
    let provider: DriveReadFailure | undefined;
    const settle = async (sent: number, received: number) => {
      this.observe(reader, mediaUnits, received, provider);
      if (sent !== bytes) await ledger.commit(reader, session, reservation.resId, { driveUnits: mediaUnits, bytes: sent });
    };

    try {
      result = await drive.media(google, input.fileId, range);
    } catch {
      await settle(0, 0);
      return failure(502, 'google_error');
    }
    if (!('body' in result)) {
      provider = result;
      await settle(0, 0);
      return upstreamFailure(result);
    }

    const contentRange = range && 'bytes ' + range.start + '-' + range.end + '/' + metadata.size;
    if ((result.contentEncoding && result.contentEncoding !== 'identity')
      || result.status !== (range ? 206 : 200) || result.contentRange !== (contentRange || null)) {
      await settle(0, 0);
      waitUntil(result.body.cancel().catch(() => undefined));
      return failure(502, 'google_error');
    }
    const headers = new Headers({
      'Cache-Control': 'private, no-store', 'Content-Type': metadata.mediaType,
      'Content-Length': String(bytes), 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
    });
    if (contentRange) headers.set('Content-Range', contentRange);
    if (bytes === 0) {
      await settle(0, 0);
      waitUntil(result.body.cancel().catch(() => undefined));
      return new Response(null, { status: 200, headers });
    }
    const { body, completion } = meteredStream(result.body, bytes, settle);
    waitUntil(completion);
    return new Response(body, { status: result.status, headers });
  }

  private observe(reader: Rk, driveUnits: number, egressBytes: number, provider?: DriveReadFailure) {
    const { governor, waitUntil } = this.deps;
    // Record the provider failure immediately so a Drive quota refusal latches the isolate.
    const reported = governor.record(reader, { driveUnits, egressBytes }, provider);
    waitUntil(reported.catch(() => undefined));
    waitUntil(governor.flushAfterInterval(reader, milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
      .catch(() => undefined));
  }
}

function parseRange(value: string): RequestedRange | null {
  const match = /^bytes=(\d{0,20})-(\d{0,20})$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? Number(match[1]) : undefined;
  const last = match[2] ? Number(match[2]) : undefined;
  if ((first !== undefined && !Number.isSafeInteger(first)) || (last !== undefined && !Number.isSafeInteger(last))) return null;
  if (first === undefined) return last ? { suffix: last } : null;
  if (last !== undefined && last < first) return null;
  return { start: first, end: last };
}

function resolveRange(requested: RequestedRange, size: number): BookRange | null {
  if (size === 0) return null;
  if ('suffix' in requested) return { start: Math.max(0, size - requested.suffix), end: size - 1 };
  if (requested.start >= size) return null;
  return { start: requested.start, end: Math.min(requested.end ?? size - 1, size - 1) };
}

function meteredStream(
  source: ReadableStream<Uint8Array>, limit: number, settle: (sent: number, received: number) => Promise<void>,
) {
  const reader = source.getReader();
  let complete: (result: Promise<void>) => void;
  const completion = new Promise<void>(resolve => { complete = resolve; });
  let sent = 0;
  let received = 0;
  let closed = false;
  const finish = (cancelSource: boolean, reason?: unknown) => {
    if (closed) return;
    closed = true;
    if (cancelSource) void reader.cancel(reason).catch(() => undefined);
    complete(settle(sent, received));
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (closed) return;
        if (chunk.done) {
          // Force a retry of a truncated download rather than reporting a short response as complete.
          controller.error(new Error('Incomplete book transfer'));
          finish(false);
          return;
        }
        received += chunk.value.byteLength;
        const part = chunk.value.subarray(0, Math.min(chunk.value.byteLength, limit - sent));
        if (part.byteLength) {
          controller.enqueue(part);
          sent += part.byteLength;
        }
        if (sent === limit) {
          controller.close();
          finish(true);
        }
      } catch (error) {
        controller.error(error);
        finish(true);
      }
    },
    cancel(reason) { finish(true, reason); },
  }, { highWaterMark: 0 });
  return { body, completion };
}

function upstreamFailure(error: DriveReadFailure) {
  if (error.status === 416) return failure(416, 'range_not_satisfiable');
  if (error.status === 404 || (error.status === 403 && error.reason !== 'rateLimitExceeded')) {
    return failure(404, 'not_found');
  }
  if (error.status === 429 || error.reason === 'rateLimitExceeded') return failure(503, 'busy', { 'Retry-After': '60' });
  return failure(502, 'google_error');
}

function failure(status: number, error: string, extra: Record<string, string> = {}) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'private, no-store', ...extra } });
}
