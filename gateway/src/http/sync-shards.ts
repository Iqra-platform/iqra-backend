import { formatEtag, isValidShardName, maxBatchWrites, parseRevisionHeader } from '../core/shards';
import { LedgerFailure, type Ctx, type GoogleToken } from '../core/types';
import type { SessionIdentity } from '../adapters/crypto/access-jwt';
import type { ShardStateView } from '../adapters/cloudflare/ledger/shard-repository';
import { DriveSyncFailure, type ListedShard, type ReadShardResult } from '../adapters/google/sync-drive';
import type { DevDriveOpDeltas } from '../adapters/cloudflare/ledger/dev-usage-lab';

export type SyncShardMetrics = {
  driveUnits: number;
  driveRequests: number;
  driveOps: DevDriveOpDeltas;
  syncWrites: number;
  upBytes: number;
  downBytes: number;
};

export type SyncShardsDrive = {
  listShards(token: GoogleToken): Promise<ListedShard[]>;
  readShard(token: GoogleToken, fileId: string): Promise<ReadShardResult>;
  writeShard(token: GoogleToken, name: string, body: string, existingFileId?: string | null): Promise<{ driveFileId: string; size: number }>;
};

export type SyncShardsLedger = {
  observeSync?(identity: SessionIdentity): Promise<number>;
  issueLiveTicket?(identity: SessionIdentity): Promise<{ ticket: string; expiresInSec: number }>;
  googleAccessToken(identity: SessionIdentity): Promise<GoogleToken>;
  getSyncState(identity: SessionIdentity, ctx: Ctx): Promise<ShardStateView>;
  adoptShards(identity: SessionIdentity, listed: ListedShard[]): Promise<ShardStateView>;
  getShard(identity: SessionIdentity, name: string): Promise<{ driveFileId: string; rev: number; size: number }>;
  reserve(identity: SessionIdentity, ctx: Ctx, op: { kind: 'shard.read' | 'shard.write'; estimate: { driveUnits: number; bytes: number } }): Promise<{ resId: string }>;
  commit(identity: SessionIdentity, ctx: Ctx, resId: string, actual: { driveUnits: number; bytes: number }): Promise<void>;
  leaseShardWrite(identity: SessionIdentity, ctx: Ctx, name: string, expectedRev: number, sizeBytes: number): Promise<{
    leaseId: string; resId: string; driveFileId: string | null; currentRev: number;
  }>;
  commitShardWrite(identity: SessionIdentity, ctx: Ctx, input: {
    leaseId: string; resId: string; name: string; driveFileId: string; sizeBytes: number;
  }): Promise<{ rev: number; revision: number }>;
  releaseShardLease(identity: SessionIdentity, name: string, leaseId: string): Promise<void>;
};

export const shardRoutePattern = /^\/v1\/sync\/shards\/([^/]+)$/;

export function syncShardMethods(path: string): string[] | null {
  if (path === '/v1/sync/state') return ['GET'];
  if (path === '/v1/sync/batch' || path === '/v1/sync/live-ticket') return ['POST'];
  if (shardRoutePattern.test(path)) return ['GET', 'PUT'];
  return null;
}

export async function handleSyncShards(
  request: Request,
  path: string,
  identity: SessionIdentity,
  requestId: string,
  headers: Headers,
  ledger: SyncShardsLedger,
  drive: SyncShardsDrive,
  metrics?: SyncShardMetrics,
): Promise<Response | null> {
  const ctx: Ctx = { sid: identity.sid, installId: identity.iid, requestId, limitsVersion: 1, now: Date.now() };
  try {
    if (ledger.observeSync) headers.set('X-Iqra-Active-Peers', String(await ledger.observeSync(identity)));
    if (path === '/v1/sync/live-ticket' && request.method === 'POST') {
      if (!ledger.issueLiveTicket) return Response.json({ error: 'not_found' }, { status: 404, headers });
      return Response.json(await ledger.issueLiveTicket(identity), { headers });
    }
    if (path === '/v1/sync/state' && request.method === 'GET') {
      let state = await ledger.getSyncState(identity, ctx);
      if (!state.adopted) {
        const token = await ledger.googleAccessToken(identity);
        const listed = await drive.listShards(token);
        state = await ledger.adoptShards(identity, listed);
        if (metrics) {
          metrics.driveUnits += 100;
          metrics.driveRequests += 1;
          metrics.driveOps.stateList = (metrics.driveOps.stateList ?? 0) + 1;
        }
      }
      headers.set('X-Iqra-Sync-Revision', String(state.revision));
      const ifNoneMatch = parseRevisionHeader(request.headers.get('If-None-Match'));
      if (ifNoneMatch !== null && ifNoneMatch === state.revision) {
        return new Response(null, { status: 304, headers });
      }
      const payload = JSON.stringify({ revision: state.revision, shards: state.shards });
      if (metrics) metrics.downBytes += textEncoder.encode(payload).byteLength;
      headers.set('Content-Type', 'application/json');
      return new Response(payload, { status: 200, headers });
    }

    const match = shardRoutePattern.exec(path);
    if (match) {
      const name = decodeURIComponent(match[1]);
      if (!isValidShardName(name)) {
        return Response.json({ error: 'bad_request' }, { status: 400, headers });
      }
      if (request.method === 'GET') {
        const shard = await ledger.getShard(identity, name);
        const reservation = await ledger.reserve(identity, ctx, { kind: 'shard.read', estimate: { driveUnits: 200, bytes: 0 } });
        let result: Awaited<ReturnType<SyncShardsDrive['readShard']>>;
        try {
          const token = await ledger.googleAccessToken(identity);
          result = await drive.readShard(token, shard.driveFileId);
        } catch (error) {
          await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 0, bytes: 0 }).catch(() => undefined);
          throw error;
        }
        await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 200, bytes: 0 });
        if (result.status === 404) {
          return Response.json({ error: 'not_found' }, { status: 404, headers });
        }
        if (metrics) {
          metrics.driveUnits += 200;
          metrics.driveRequests += 1;
          metrics.driveOps.shardRead = (metrics.driveOps.shardRead ?? 0) + 1;
          metrics.downBytes += textEncoder.encode(result.body).byteLength;
        }
        headers.set('Content-Type', 'application/json');
        headers.set('ETag', formatEtag(shard.rev));
        return new Response(result.body, { status: 200, headers });
      }
      if (request.method === 'PUT') {
        const expectedRev = parseRevisionHeader(request.headers.get('If-Match'));
        if (expectedRev === null) {
          return Response.json({ error: 'bad_request', message: 'Missing or invalid If-Match header' }, { status: 400, headers });
        }
        const raw = await request.text();
        if (!isJsonObject(raw)) {
          return Response.json({ error: 'bad_request', message: 'Shard body must be a JSON object' }, { status: 400, headers });
        }
        const sizeBytes = textEncoder.encode(raw).byteLength;
        if (metrics) metrics.upBytes += sizeBytes;
        const result = await writeOneShard(identity, ctx, name, expectedRev, raw, sizeBytes, ledger, drive);
        if (result.ok) {
          if (metrics) {
            metrics.driveUnits += 50;
            metrics.driveRequests += 1;
            metrics.driveOps.shardWrite = (metrics.driveOps.shardWrite ?? 0) + 1;
            metrics.syncWrites += 1;
          }
          headers.set('X-Iqra-Sync-Revision', String(result.revision));
          const payload = JSON.stringify({ rev: result.rev, revision: result.revision });
          if (metrics) metrics.downBytes += textEncoder.encode(payload).byteLength;
          headers.set('Content-Type', 'application/json');
          return new Response(payload, { status: 200, headers });
        }
        return Response.json(result.body, { status: result.status, headers });
      }
    }

    if (path === '/v1/sync/batch' && request.method === 'POST') {
      const parsed = await request.json<{ writes?: unknown }>().catch(() => null);
      if (!parsed || !Array.isArray(parsed.writes) || parsed.writes.length < 1 || parsed.writes.length > maxBatchWrites) {
        return Response.json({ error: 'bad_request' }, { status: 400, headers });
      }
      const results: { name: string; status: number; rev?: number }[] = [];
      let latestRevision = (await ledger.getSyncState(identity, ctx)).revision;
      for (const entry of parsed.writes) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return Response.json({ error: 'bad_request' }, { status: 400, headers });
        }
        const { name, baseRev, content } = entry as { name?: unknown; baseRev?: unknown; content?: unknown };
        if (typeof name !== 'string' || !isValidShardName(name)
          || typeof baseRev !== 'number' || !Number.isSafeInteger(baseRev) || baseRev < 0
          || !content || typeof content !== 'object' || Array.isArray(content)) {
          return Response.json({ error: 'bad_request' }, { status: 400, headers });
        }
        const raw = JSON.stringify(content);
        const sizeBytes = textEncoder.encode(raw).byteLength;
        if (metrics) metrics.upBytes += sizeBytes;
        const outcome = await writeOneShard(identity, ctx, name, baseRev, raw, sizeBytes, ledger, drive);
        if (outcome.ok) {
          latestRevision = outcome.revision;
          if (metrics) {
            metrics.driveUnits += 50;
            metrics.driveRequests += 1;
            metrics.driveOps.shardWrite = (metrics.driveOps.shardWrite ?? 0) + 1;
            metrics.syncWrites += 1;
          }
          results.push({ name, status: 200, rev: outcome.rev });
        } else {
          results.push({ name, status: outcome.status, ...(outcome.rev !== undefined ? { rev: outcome.rev } : {}) });
        }
      }
      headers.set('X-Iqra-Sync-Revision', String(latestRevision));
      const payload = JSON.stringify({ results, revision: latestRevision });
      if (metrics) metrics.downBytes += textEncoder.encode(payload).byteLength;
      headers.set('Content-Type', 'application/json');
      return new Response(payload, { status: 200, headers });
    }
    return null;
  } catch (error) {
    if (error instanceof DriveSyncFailure) {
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

async function writeOneShard(
  identity: SessionIdentity,
  ctx: Ctx,
  name: string,
  expectedRev: number,
  raw: string,
  sizeBytes: number,
  ledger: SyncShardsLedger,
  drive: SyncShardsDrive,
): Promise<
  | { ok: true; rev: number; revision: number }
  | { ok: false; status: number; rev?: number; body: Record<string, unknown> }
> {
  let lease: Awaited<ReturnType<SyncShardsLedger['leaseShardWrite']>>;
  try {
    lease = await ledger.leaseShardWrite(identity, ctx, name, expectedRev, sizeBytes);
  } catch (error) {
    if (error instanceof LedgerFailure) {
      const detail = error.detail;
      if (detail.code === 'conflict') {
        return { ok: false, status: 409, rev: detail.rev, body: { error: 'conflict', rev: detail.rev } };
      }
      if (detail.code === 'shard_locked') {
        return { ok: false, status: 409, body: { error: 'shard_locked', retryAfterSec: detail.retryAfterSec } };
      }
      if (detail.code === 'too_large') {
        return { ok: false, status: 413, body: { error: 'too_large', maxBytes: detail.maxBytes } };
      }
      throw error;
    }
    throw error;
  }
  try {
    const token = await ledger.googleAccessToken(identity);
    const written = await drive.writeShard(token, name, raw, lease.driveFileId);
    const committed = await ledger.commitShardWrite(identity, ctx, {
      leaseId: lease.leaseId,
      resId: lease.resId,
      name,
      driveFileId: written.driveFileId,
      sizeBytes: written.size,
    });
    return { ok: true, rev: committed.rev, revision: committed.revision };
  } catch (error) {
    await ledger.releaseShardLease(identity, name, lease.leaseId).catch(() => undefined);
    if (error instanceof DriveSyncFailure) {
      return { ok: false, status: 502, body: { error: 'upstream_error' } };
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
    case 'plan_upgrade_required':
      return Response.json({ error: detail.code }, { status: 403, headers });
    case 'not_found':
      return Response.json({ error: detail.code }, { status: 404, headers });
    case 'conflict':
      return Response.json({ error: detail.code, rev: detail.rev }, { status: 409, headers });
    case 'shard_locked':
      headers.set('Retry-After', String(detail.retryAfterSec));
      return Response.json({ error: detail.code, retryAfterSec: detail.retryAfterSec }, { status: 409, headers });
    case 'too_large':
      return Response.json({ error: detail.code, maxBytes: detail.maxBytes }, { status: 413, headers });
    case 'rate_limited':
      headers.set('Retry-After', String(detail.retryAfterSec));
      return Response.json({ error: detail.code, limit: detail.limit, retryAfterSec: detail.retryAfterSec }, { status: 429, headers });
    case 'google_error':
      return Response.json({ error: detail.code }, { status: 502, headers });
    case 'busy':
      return Response.json({ error: detail.code }, { status: 503, headers });
    default:
      return Response.json({ error: detail.code }, { status: 400, headers });
  }
}

const textEncoder = new TextEncoder();

function isJsonObject(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}
