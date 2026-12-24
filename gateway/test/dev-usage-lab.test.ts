/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { base64url } from 'jose';
import { describe, expect, it } from 'vitest';
import { SqliteDevUsageLab, parseDevActions } from '../src/adapters/cloudflare/ledger/dev-usage-lab';
import { fromNamespace } from '../src/adapters/cloudflare/ledger/session-ledger';
import { signedInternal } from '../src/http/control';
import { canonicalServiceRequest, serviceKey, toHex } from '../src/adapters/crypto/service-signature';

describe('parseDevActions', () => {
  it('accepts valid non-negative integer deltas and ignores zeros', () => {
    expect(parseDevActions({ highlights: 2, notes: 0, uploadBytes: 4096 })).toEqual({
      highlights: 2,
      uploadBytes: 4096,
    });
  });

  it('rejects unknown keys, negative values, floats, arrays, and oversized deltas', () => {
    expect(parseDevActions(null)).toBeNull();
    expect(parseDevActions([])).toBeNull();
    expect(parseDevActions({ title: 1 })).toBeNull();
    expect(parseDevActions({ highlights: -1 })).toBeNull();
    expect(parseDevActions({ highlights: 1.5 })).toBeNull();
    expect(parseDevActions({ highlights: 100_001 })).toBeNull();
    expect(parseDevActions({ uploadBytes: 50_000_000_001 })).toBeNull();
  });
});

describe('SqliteDevUsageLab', () => {
  it('tracks per-device counters, reader actions, and resets cleanly without touching usage_day', async () => {
    const rk = base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
    const stub = env.READER_LEDGER.getByName(rk);
    const ledger = fromNamespace(env.READER_LEDGER);
    const signedIn = await ledger.signIn(rk, {
      profile: { id: crypto.randomUUID(), email: 'reader@example.test' },
      device: { installId: 'web-device-1', platform: 'web' },
      installHash: 'synthetic',
      netHash: null,
      grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
    });
    const ctx = { sid: signedIn.sid, installId: 'web-device-1', requestId: crypto.randomUUID(), limitsVersion: 1, now: Date.now() };
    const held = await ledger.reserve(rk, ctx, { kind: 'shard.read', estimate: { driveUnits: 200, bytes: 0 } });
    await ledger.commit(rk, ctx, held.resId, { driveUnits: 200, bytes: 0 });

    const snapshot = await runInDurableObject(stub, (_instance, state) => {
      const lab = new SqliteDevUsageLab(state.storage.sql);
      lab.recordRequest({
        installId: 'web-device-1',
        platform: 'web',
        route: 'state304',
        status: 304,
        estSqliteReads: 2,
      }, 1000);
      lab.recordRequest({
        installId: 'android-device-2',
        platform: 'android',
        route: 'shardPut',
        status: 200,
        driveUnits: 50,
        driveRequests: 1,
        driveOps: { shardWrite: 1 },
        syncWrites: 1,
        upBytes: 512,
        estSqliteReads: 3,
        estSqliteWrites: 2,
      }, 2000);
      lab.recordRequest({
        installId: 'web-device-1',
        platform: 'web',
        route: 'wsBroadcast',
        estSqliteReads: 1,
      }, 2500);
      lab.recordRequest({
        installId: 'android-device-2',
        platform: 'android',
        route: 'books',
        status: 502,
        driveUnits: 200,
        driveRequests: 1,
        driveOps: { bookDownload: 1 },
        upBytes: 120,
        downBytes: 40,
        estSqliteReads: 2,
      }, 2700);
      lab.recordActions('android-device-2', 'android', { highlights: 3, positions: 4 }, 3000);
      return lab.read(signedIn.accountId, 4000);
    });

    expect(snapshot.totals.gatewayRequests).toBe(3);
    expect(snapshot.totals.state304).toBe(1);
    expect(snapshot.totals.shardPut).toBe(1);
    expect(snapshot.totals.wsBroadcast).toBe(1);
    expect(snapshot.totals.driveUnits).toBe(250);
    expect(snapshot.totals.driveRequests).toBe(2);
    expect(snapshot.totals.wastedDriveUnits).toBe(200);
    expect(snapshot.totals.wastedBytes).toBe(160);
    expect(snapshot.totals.errors5xx).toBe(1);
    expect(snapshot.errorsByRoute['books']).toBe(1);
    expect(snapshot.errorsByStatus['502']).toBe(1);
    expect(snapshot.driveOps.shardWrite).toBe(1);
    expect(snapshot.totals.upBytes).toBe(632);
    expect(snapshot.totals.estSqliteReads).toBe(8);
    expect(snapshot.totals.estSqliteWrites).toBe(2);
    expect(snapshot.readerActions.highlights).toBe(3);
    expect(snapshot.readerActions.positions).toBe(4);
    expect(snapshot.devices).toHaveLength(2);
    expect(snapshot.devices[0].installId).toBe('android-device-2');

    const afterReset = await runInDurableObject(stub, (_instance, state) => {
      const lab = new SqliteDevUsageLab(state.storage.sql);
      lab.reset(5000);
      return {
        lab: lab.read(signedIn.accountId, 5000),
        usageRows: state.storage.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM usage_day').toArray()[0]?.c ?? 0,
      };
    });

    expect(afterReset.lab.totals.gatewayRequests).toBe(0);
    expect(afterReset.lab.readerActions.highlights).toBe(0);
    expect(afterReset.lab.devices).toHaveLength(0);
    expect(afterReset.lab.resetAt).toBe(5000);
    expect(afterReset.usageRows).toBeGreaterThanOrEqual(1);
  });

  it('stays disabled by default on ReaderLedger RPC when neither iqra-dev nor DEV_METRICS_ENABLED is set', async () => {
    const rk = base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
    const stub = env.READER_LEDGER.getByName(rk);
    const ledger = fromNamespace(env.READER_LEDGER);
    const signedIn = await ledger.signIn(rk, {
      profile: { id: crypto.randomUUID(), email: 'reader@example.test' },
      device: { installId: 'prod-check-1', platform: 'web' },
      installHash: 'synthetic',
      netHash: null,
      grant: { refreshEnc: base64url.encode('synthetic'), keyVersion: 1, scopes: 'drive.file', status: 'ok' },
    });
    expect(await stub.devUsage(signedIn.accountId)).toBeNull();
    expect(await stub.resetDevUsage(signedIn.accountId)).toBeNull();
    const reply = await stub.recordDevActions({ sid: signedIn.sid, iid: 'prod-check-1', sub: signedIn.accountId }, 'web', { highlights: 1 });
    expect(reply.ok).toBe(false);
  });

  it('accepts signed POST with empty ReadableStream body and rejects non-empty body', async () => {
    const secret = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
    const path = '/internal/readers/AAAAAAAAAAAAAAAAAAAAAA/dev-usage/00000000-0000-0000-0000-000000000001/reset';
    const now = Math.floor(Date.now() / 1000);
    const key = await serviceKey(secret, 'sign');
    const canonical = await canonicalServiceRequest(String(now), 'POST', path, new Uint8Array());
    const sig = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, canonical.bytes)));
    const headers = { 'Iqra-Key-Id': 'v1', 'Iqra-Signature': `t=${now},v1=${sig}` };

    const emptyStream = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    const reqOk = new Request('https://gateway.example.test' + path, { method: 'POST', headers, body: emptyStream });
    const resOk = await signedInternal(reqOk, secret, 'POST', false, async (_b, _d, h) => Response.json({ ok: true }, { headers: h }), now * 1000);
    expect(resOk.status).toBe(200);

    const reqBad = new Request('https://gateway.example.test' + path, { method: 'POST', headers, body: 'x' });
    const resBad = await signedInternal(reqBad, secret, 'POST', false, async (_b, _d, h) => Response.json({ ok: true }, { headers: h }), now * 1000);
    expect(resBad.status).toBe(400);
  });
});
