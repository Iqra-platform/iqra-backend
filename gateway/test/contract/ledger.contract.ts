import { describe, expect, test } from 'vitest';
import type { LimitKey } from '@iqra/contracts/limits';
import type { Ctx, DeviceInfo, GatewayEvent, ReadingOperation, Rk, SignInInput } from '../../src/core/types';
import type { LedgerClient, LedgerMaintenance } from '../../src/ports/ledger-client';

export type LedgerHarness = {
  ledger: LedgerClient & LedgerMaintenance;
  now(): number;
  advance(ms: number): void;
  setEnabled(key: LimitKey, enabled: boolean): void;
  failNextSend(): void;
  sent(): readonly GatewayEvent[];
  nextWake(rk: Rk): number | null;
};

const rk = 'reader-a';
const bookId = '86c50533-bef0-4312-83ef-dac359268003';
const deviceA = { installId: 'phone', platform: 'android' } as const;
const deviceB = { installId: 'tablet', platform: 'web' } as const;
const accountId = '65d690f3-fb59-4205-99d7-a5bfb2cb5ef2';
const dayMs = 86_400_000;
const shard = 'library.json';

function signInInput(h: LedgerHarness, device: DeviceInfo): SignInInput {
  return {
    device, profile: { id: accountId, email: 'reader@example.test' },
    installHash: 'synthetic-hash', netHash: null,
    grant: { refreshEnc: 'synthetic-ciphertext', keyVersion: 1, scopes: 'drive.file', status: 'ok',
      cached: { accessToken: 'synthetic-google-access', expiresAt: h.now() + 3600_000 } },
  };
}

async function signIn(h: LedgerHarness, device: DeviceInfo = deviceA, reader = rk) {
  const result = await h.ledger.signIn(reader, signInInput(h, device));
  return { ...result, ctx: (): Ctx => ({
    sid: result.sid, installId: device.installId, requestId: 'request-example', limitsVersion: 1, now: h.now(),
  }) };
}

function position(sequence: number, modifiedAt: number, page: number): ReadingOperation {
  return {
    opId: '018fd313-0654-7562-b346-' + String(sequence).padStart(12, '0'),
    kind: 'position', bookId, recordId: bookId, modifiedAt, deleted: false,
    payload: { format: 'pdf', page },
  };
}

function day(h: LedgerHarness) { return new Date(h.now()).toISOString().slice(0, 10); }

export function ledgerContract(name: string, factory: () => LedgerHarness | Promise<LedgerHarness>) {
  describe(name, () => {
    test('binds a live session to its reader and install, and honors revocation', async () => {
      const h = await factory();
      const a = await signIn(h);
      const b = await signIn(h, deviceB);
      expect((await h.ledger.me(rk, a.ctx())).devices).toHaveLength(2);
      await expect(h.ledger.me(rk, { ...a.ctx(), installId: deviceB.installId })).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      await expect(h.ledger.me('another-reader', a.ctx())).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      await h.ledger.signOut(rk, a.ctx(), 'this');
      await expect(h.ledger.me(rk, a.ctx())).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      await expect(h.ledger.me(rk, b.ctx())).resolves.toMatchObject({ account: { id: accountId } });
      await h.ledger.admin(rk, { kind: 'revoke' });
      await expect(h.ledger.me(rk, b.ctx())).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });

    test('updates a returning profile without changing its account ID or requiring a new Google grant', async () => {
      const h = await factory();
      await signIn(h);
      const input = signInInput(h, deviceB);
      const result = await h.ledger.signIn(rk, {
        ...input,
        profile: { id: 'ea8d8287-8ed0-4dbd-b14f-74c3ab8cd427', email: 'updated@example.test' },
        grant: undefined,
      });
      expect(result.accountId).toBe(accountId);
      const ctx = { sid: result.sid, installId: deviceB.installId, requestId: 'profile-test', limitsVersion: 1, now: h.now() };
      expect((await h.ledger.me(rk, ctx)).account).toMatchObject({ id: accountId, email: 'updated@example.test' });
    });

    test('checks feature switches and suspended accounts before charging usage', async () => {
      const h = await factory();
      const a = await signIn(h);
      h.setEnabled('sync.enabled', false);
      await expect(h.ledger.shardLease(rk, a.ctx(), shard, 0)).rejects.toMatchObject({ detail: { code: 'feature_disabled' } });
      h.setEnabled('sync.enabled', true);
      await h.ledger.admin(rk, { kind: 'state', state: 'suspended', until: h.now() + 1000, reason: 'example' });
      await expect(h.ledger.me(rk, a.ctx())).rejects.toMatchObject({ detail: { code: 'account_suspended' } });
      h.advance(1001);
      expect((await h.ledger.me(rk, a.ctx())).usageToday.driveUnits ?? 0).toBe(0);
    });

    test('expires access, rotates a refresh token and revokes the session on reuse', async () => {
      const h = await factory();
      const a = await signIn(h);
      h.advance(3_600_000);
      await expect(h.ledger.me(rk, a.ctx())).rejects.toMatchObject({ detail: { code: 'token_expired' } });
      const [renewed, duplicate] = await Promise.all([
        h.ledger.refresh(rk, a.refreshToken, deviceA),
        h.ledger.refresh(rk, a.refreshToken, deviceA),
      ]);
      expect(renewed.refreshToken).not.toEqual(a.refreshToken);
      expect(duplicate).toEqual(renewed);
      const renewedCtx = { ...a.ctx(), sid: renewed.sid };
      await expect(h.ledger.me(rk, renewedCtx)).resolves.toMatchObject({ account: { id: accountId } });
      h.advance(9_999);
      await expect(h.ledger.refresh(rk, a.refreshToken, deviceA)).resolves.toEqual(renewed);
      h.advance(1);
      await expect(h.ledger.refresh(rk, a.refreshToken, deviceA)).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      await expect(h.ledger.me(rk, renewedCtx)).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });

    test('revokes a rotated token presented by a different install inside the retry window', async () => {
      const h = await factory();
      const a = await signIn(h);
      const renewed = await h.ledger.refresh(rk, a.refreshToken, deviceA);
      await expect(h.ledger.refresh(rk, a.refreshToken, deviceB))
        .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      await expect(h.ledger.refresh(rk, renewed.refreshToken, deviceA))
        .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });

    test('expires an idle session and revokes the least recently used install at the device limit', async () => {
      const h = await factory();
      const first = await signIn(h);
      await h.ledger.admin(rk, { kind: 'overrides', values: { 'session.maxDevices': 2 }, reason: 'synthetic test' });
      h.advance(1);
      await signIn(h, deviceB);
      h.advance(1);
      const third = { installId: 'third', platform: 'web' } as const;
      const active = await signIn(h, third);
      await expect(h.ledger.refresh(rk, first.refreshToken, deviceA))
        .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
      h.advance(60 * dayMs);
      await expect(h.ledger.refresh(rk, active.refreshToken, third))
        .rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });

    test('reserves before work, adjusts a late settlement once and cannot increase a reservation', async () => {
      const h = await factory();
      const a = await signIn(h);
      const reservedDay = day(h);
      const op = { kind: 'book.download', estimate: { driveUnits: 200, bytes: 5000 } } as const;
      const reservation = await h.ledger.reserve(rk, a.ctx(), op);
      expect((await h.ledger.me(rk, a.ctx())).usageToday).toMatchObject({ driveUnits: 200, downBytes: 5000 });
      await expect(h.ledger.commit(rk, a.ctx(), reservation.resId, { driveUnits: 201, bytes: 1 }))
        .rejects.toMatchObject({ detail: { code: 'bad_request' } });
      h.advance(dayMs);
      const renewed = await h.ledger.refresh(rk, a.refreshToken, deviceA);
      const ctx = { ...a.ctx(), sid: renewed.sid };
      await h.ledger.commit(rk, ctx, reservation.resId, { driveUnits: 120, bytes: 1500 });
      await h.ledger.commit(rk, ctx, reservation.resId, { driveUnits: 120, bytes: 1500 });
      expect((await h.ledger.exportState(rk)).usageDays).toContainEqual(expect.objectContaining({ day: reservedDay, driveUnits: 120, downBytes: 1500 }));
      expect((await h.ledger.me(rk, ctx)).usageToday.driveUnits ?? 0).toBe(0);
    });

    test('concurrent reservations cannot cross the budget and one limit event is emitted', async () => {
      const h = await factory();
      const a = await signIn(h);
      await h.ledger.admin(rk, { kind: 'overrides', values: { 'drive.unitsPerDay': 100 }, reason: 'synthetic test' });
      const op = { kind: 'book.download', estimate: { driveUnits: 60, bytes: 500 } } as const;
      const results = await Promise.allSettled([h.ledger.reserve(rk, a.ctx(), op), h.ledger.reserve(rk, a.ctx(), op)]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { detail: { code: 'rate_limited', limit: 'drive.unitsPerDay' } } });
      expect((await h.ledger.me(rk, a.ctx())).usageToday.driveUnits).toBe(60);
      await h.ledger.runOutbox(rk);
      expect(h.sent().filter(({ kind }) => kind === 'limit.hit')).toHaveLength(1);
    });

    test('keeps failed outbox events, retries on the alarm and acknowledges once accepted', async () => {
      const h = await factory();
      await signIn(h);
      expect(h.nextWake(rk)).toBeLessThanOrEqual(h.now());
      h.failNextSend();
      await h.ledger.runOutbox(rk);
      expect(h.sent()).toEqual([]);
      expect(h.nextWake(rk)).toBe(h.now() + 60_000);
      await h.ledger.runOutbox(rk);
      expect(h.sent()).toEqual([]);
      h.advance(60_000);
      await Promise.all([h.ledger.runOutbox(rk), h.ledger.runOutbox(rk)]);
      expect(h.sent()).toHaveLength(1);
      expect(h.sent()[0].kind).toBe('account.created');
      expect((await h.ledger.exportState(rk)).outbox).toEqual([]);
    });

    test('checks shard CAS after a lease expires and preserves the winning file', async () => {
      const h = await factory();
      const a = await signIn(h);
      const b = await signIn(h, deviceB);
      const first = await h.ledger.shardLease(rk, a.ctx(), shard, 0);
      await expect(h.ledger.shardLease(rk, b.ctx(), shard, 0)).rejects.toMatchObject({ detail: { code: 'shard_locked' } });
      h.advance(first.expiresAt - h.now());
      const second = await h.ledger.shardLease(rk, b.ctx(), shard, 0);
      const commit = (leaseId: string, newFileId: string) => ({ name: shard, leaseId, baseRev: 0, newFileId, size: 42 });
      const results = await Promise.allSettled([
        h.ledger.shardCommit(rk, b.ctx(), commit(second.leaseId, 'tablet-file')),
        h.ledger.shardCommit(rk, a.ctx(), commit(first.leaseId, 'phone-file')),
      ]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect(results.find(({ status }) => status === 'rejected')).toMatchObject({ reason: { detail: { code: 'conflict', rev: 1 } } });
      const read = await h.ledger.shardRead(rk, b.ctx(), shard);
      const winner = results[0].status === 'fulfilled' ? 'tablet-file' : 'phone-file';
      expect(read).toMatchObject({ fileId: winner, rev: 1, size: 42 });
      await expect(h.ledger.syncState(rk, b.ctx(), 1)).resolves.toBe('not-modified');
    });

    test('deduplicates journal retries, rejects atomic batch conflicts and serves the other device before checkpoint', async () => {
      const h = await factory();
      const a = await signIn(h);
      const b = await signIn(h, deviceB);
      const before = await h.ledger.snapshot(rk, b.ctx());
      const edit = position(1, h.now(), 41);
      await expect(h.ledger.append(rk, a.ctx(), [edit])).resolves.toMatchObject({ accepted: [edit.opId], revision: 1 });
      await expect(h.ledger.append(rk, a.ctx(), [edit, edit])).resolves.toMatchObject({ accepted: [edit.opId], revision: 1 });
      await expect(h.ledger.append(rk, a.ctx(), [position(2, h.now(), 42), position(1, h.now(), 90)]))
        .rejects.toMatchObject({ detail: { code: 'conflict', rev: 1 } });
      const pull = await h.ledger.changesAfter(rk, b.ctx(), before.nextCursor);
      expect(pull.changes).toEqual([expect.objectContaining({ rev: 1, writerId: deviceA.installId, payload: { format: 'pdf', page: 41 } })]);
      expect((await h.ledger.me(rk, b.ctx())).usageToday.driveUnits ?? 0).toBe(0);
      expect(await h.ledger.beginCheckpoint(rk)).toBeNull();
    });

    test('paginates through a pinned revision and rejects a different reader cursor', async () => {
      const h = await factory();
      const a = await signIn(h);
      const cursor = (await h.ledger.snapshot(rk, a.ctx())).nextCursor;
      await h.ledger.append(rk, a.ctx(), [position(1, h.now(), 41), position(2, h.now() + 1, 42)]);
      const first = await h.ledger.changesAfter(rk, a.ctx(), cursor, 1);
      expect(first.hasMore).toBe(true);
      await h.ledger.append(rk, a.ctx(), [position(3, h.now() + 2, 43)]);
      const second = await h.ledger.changesAfter(rk, a.ctx(), first.nextCursor, 1);
      expect(second.hasMore).toBe(false);
      expect(second.changes.map(({ rev }) => rev)).toEqual([2]);
      const third = await h.ledger.changesAfter(rk, a.ctx(), second.nextCursor, 1);
      expect(third.changes.map(({ rev }) => rev)).toEqual([3]);
      const other = await signIn(h, deviceA, 'reader-b');
      await expect(h.ledger.changesAfter('reader-b', other.ctx(), cursor)).rejects.toMatchObject({ detail: { code: 'reset_required' } });
    });

    test('bootstraps a stable snapshot while a record changes between pages', async () => {
      const h = await factory();
      const a = await signIn(h);
      const annotation: ReadingOperation = {
        opId: position(2, h.now(), 1).opId, kind: 'annotation', bookId, recordId: 'synthetic-note',
        modifiedAt: h.now(), deleted: false,
        payload: { type: 'note', page: 41, body: 'Before', tags: [], createdAt: h.now() },
      };
      await h.ledger.append(rk, a.ctx(), [position(1, h.now(), 41), annotation]);
      const first = await h.ledger.snapshot(rk, a.ctx(), undefined, 1);
      expect(first).toMatchObject({ hasMore: true, revision: 2 });
      await h.ledger.append(rk, a.ctx(), [{
        ...annotation, opId: position(3, h.now(), 1).opId,
        modifiedAt: h.now() + 1, payload: { ...annotation.payload, body: 'After' },
      }]);
      const last = await h.ledger.snapshot(rk, a.ctx(), first.nextCursor, 1);
      expect(last).toMatchObject({ hasMore: false, revision: 2 });
      expect([...first.records, ...last.records]).toContainEqual(expect.objectContaining({
        recordId: 'synthetic-note', payload: expect.objectContaining({ body: 'Before' }),
      }));
      expect((await h.ledger.changesAfter(rk, a.ctx(), last.nextCursor)).changes).toMatchObject([
        { rev: 3, recordId: 'synthetic-note', payload: { body: 'After' } },
      ]);
    });

    test('keeps the current reading winner across offline conflicts and preserves tombstones', async () => {
      const h = await factory();
      const a = await signIn(h);
      const b = await signIn(h, deviceB);
      const recent = position(1, h.now(), 60);
      await h.ledger.append(rk, b.ctx(), [recent]);
      await h.ledger.append(rk, a.ctx(), [position(2, h.now() - 1000, 23)]);
      expect((await h.ledger.snapshot(rk, a.ctx())).records).toMatchObject([{ payload: { page: 60 } }]);
      const tombstone = { opId: position(3, h.now(), 1).opId, kind: 'position', bookId, recordId: bookId, modifiedAt: h.now() + 1, deleted: true } as const;
      await h.ledger.append(rk, a.ctx(), [tombstone]);
      expect((await h.ledger.snapshot(rk, b.ctx())).records).toMatchObject([{ deleted: true }]);
    });

    test('checkpoints only the pinned generation and returns a stable retry job', async () => {
      const h = await factory();
      const a = await signIn(h);
      await h.ledger.append(rk, a.ctx(), [position(1, h.now(), 41)]);
      h.advance(dayMs);
      const renewed = await h.ledger.refresh(rk, a.refreshToken, deviceA);
      const ctx = () => ({ ...a.ctx(), sid: renewed.sid });
      const job = await h.ledger.beginCheckpoint(rk);
      expect(job).toMatchObject({ targetRev: 1, previousManifest: null });
      if (!job) throw new Error('Checkpoint was not scheduled');
      await h.ledger.append(rk, ctx(), [position(2, h.now(), 42)]);
      expect(await h.ledger.beginCheckpoint(rk)).toEqual(job);
      await expect(h.ledger.completeCheckpoint(rk, { ...job, targetRev: 2, manifestId: 'wrong-manifest' }))
        .rejects.toMatchObject({ detail: { code: 'conflict' } });
      await h.ledger.completeCheckpoint(rk, { ...job, manifestId: 'manifest-rev-1' });
      await h.ledger.completeCheckpoint(rk, { ...job, manifestId: 'manifest-rev-1' });
      expect(await h.ledger.beginCheckpoint(rk)).toBeNull();
      h.advance(dayMs);
      expect(await h.ledger.beginCheckpoint(rk)).toMatchObject({ targetRev: 2, previousManifest: 'manifest-rev-1' });
    });

    test('exports metadata without note payloads or cached Google credentials and revokes on deletion', async () => {
      const h = await factory();
      const a = await signIn(h);
      await h.ledger.append(rk, a.ctx(), [position(1, h.now(), 41)]);
      const exported = JSON.parse(JSON.stringify(await h.ledger.exportState(rk)));
      expect(exported).toMatchObject({ format: 'iqra.ledger-export', v: 1, googleGrant: { refreshEnc: 'synthetic-ciphertext' } });
      expect(JSON.stringify(exported)).not.toContain('synthetic-google-access');
      expect(JSON.stringify(exported)).not.toContain('"page":41');
      expect(await h.ledger.deleteAccount(rk, a.ctx(), { wipeAppData: true })).toMatchObject({ id: expect.any(String) });
      await expect(h.ledger.snapshot(rk, a.ctx())).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });
  });
}
