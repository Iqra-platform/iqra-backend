import { describe, expect, test } from 'vitest';
import type { LimitKey } from '@iqra/contracts/limits';
import type { Ctx, DeviceInfo, GatewayEvent, Rk, SignInInput } from '../../src/core/types';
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

    test('exports metadata without cached Google credentials and revokes on deletion', async () => {
      const h = await factory();
      const a = await signIn(h);
      const exported = JSON.parse(JSON.stringify(await h.ledger.exportState(rk)));
      expect(exported).toMatchObject({ format: 'iqra.ledger-export', v: 1, googleGrant: { refreshEnc: 'synthetic-ciphertext' } });
      expect(JSON.stringify(exported)).not.toContain('synthetic-google-access');
      expect(await h.ledger.deleteAccount(rk, a.ctx(), { wipeAppData: true })).toMatchObject({ id: expect.any(String) });
      await expect(h.ledger.syncState(rk, a.ctx())).rejects.toMatchObject({ detail: { code: 'session_revoked' } });
    });
  });
}
