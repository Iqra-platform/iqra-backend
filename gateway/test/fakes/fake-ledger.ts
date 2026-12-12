import { limits, type LimitKey } from '@iqra/contracts/limits';
import {
  LedgerFailure, type Actual, type AdminCommand, type CheckpointResult, type CostedOp, type Ctx,
  type DeviceInfo, type LedgerExportV1, type Lease, type MeView, type ReadingOperation, type RefreshResult, type Rk, type ShardCommit, type SignInInput, type SyncState,
} from '../../src/core/types';
import type { LedgerClient, LedgerMaintenance } from '../../src/ports/ledger-client';
import type { AccountRow, SessionRow } from '../../src/ports/ledger-repository';
import type { Clock, EventSink, Ids } from '../../src/ports/services';
import { FakeBudgets, utcDay } from './budgets';
import { MemoryLedgerRepository } from './memory-ledger-repository';
import { FakeReadingJournal } from './reading-journal';
import { FakeClock, FakeIds, RecordingEventSink } from './services';

const dayMs = 86_400_000;
const refreshRetryWindowMs = 10_000;
type Reader = {
  repo: MemoryLedgerRepository;
  budgets: FakeBudgets;
  journal: FakeReadingJournal;
  leases: Map<string, Lease & { name: string; sid: string; baseRev: number }>;
  checks: { minute: number; count: number };
  refreshRetries: Map<string, { previousHash: string; expiresAt: number; result: RefreshResult }>;
  sending: boolean;
  deletion?: { id: string; wipeAppData: boolean };
};
type Access = { account: AccountRow; session: SessionRow; reader: Reader };

export class FakeLedger implements LedgerClient, LedgerMaintenance {
  private readonly readers = new Map<Rk, Reader>();
  private readonly disabled = new Set<LimitKey>();

  constructor(
    private readonly clock: Clock = new FakeClock(),
    private readonly ids: Ids = new FakeIds(),
    private readonly sink: EventSink = new RecordingEventSink(),
  ) {}

  setEnabled(key: LimitKey, enabled: boolean) {
    if (enabled) this.disabled.delete(key);
    else this.disabled.add(key);
  }

  nextWake(rk: Rk) { return this.get(rk).repo.wakeAt; }

  private get(rk: Rk): Reader {
    const reader = this.readers.get(rk);
    if (!reader) throw new LedgerFailure({ code: 'not_found' });
    return reader;
  }

  private account(reader: Reader): AccountRow {
    const account = reader.repo.getAccount();
    if (!account) throw new LedgerFailure({ code: 'not_found' });
    return account;
  }

  private enabled(key?: LimitKey) {
    if (key && this.disabled.has(key)) throw new LedgerFailure({ code: 'feature_disabled', retryAfterSec: 60 });
  }

  private checkState(account: AccountRow, now: number) {
    if (account.state === 'deleting') throw new LedgerFailure({ code: 'session_revoked' });
    if (account.state === 'blocked' || (account.state === 'suspended' && (account.until === null || account.until > now))) {
      throw new LedgerFailure({ code: 'account_suspended', until: account.until, reasonCode: account.reasonCode });
    }
  }

  private liveSession(session: SessionRow | undefined, installId: string, now: number): SessionRow {
    if (!session || session.revoked || session.installId !== installId || session.expiresAt <= now) {
      throw new LedgerFailure({ code: 'session_revoked' });
    }
    return session;
  }

  private authorize(rk: Rk, ctx: Ctx, key?: LimitKey, allowSuspended = false): Access {
    const reader = this.readers.get(rk);
    if (!reader) throw new LedgerFailure({ code: 'session_revoked' });
    const session = this.liveSession(reader.repo.getSession(ctx.sid), ctx.installId, ctx.now);
    if (session.accessExpiresAt <= ctx.now) throw new LedgerFailure({ code: 'token_expired' });
    const account = this.account(reader);
    if (!allowSuspended) this.checkState(account, ctx.now);
    this.enabled(key);
    return { reader, session, account };
  }

  private numericLimit(reader: Reader, account: AccountRow, key: LimitKey) {
    const value = reader.repo.getOverrides()[key] ?? limits[key].defaults[account.plan];
    if (typeof value !== 'number') throw new TypeError(`Non-numeric limit ${key}`);
    return value;
  }

  private revoke(reader: Reader, sessions: readonly SessionRow[]) {
    for (const session of sessions) {
      reader.refreshRetries.delete(session.sid);
      reader.repo.putSession({ ...session, revoked: true });
    }
  }

  private issueSession(reader: Reader, account: AccountRow, device: DeviceInfo, now: number, previous?: SessionRow) {
    const token = this.ids.next();
    const session = {
      ...device, sid: previous?.sid ?? this.ids.next(), usedAt: now,
      // This value is synthetic. Real adapters must hash their refresh tokens.
      refreshHash: 'fake:' + token,
      priorRefreshHashes: previous ? [...previous.priorRefreshHashes, previous.refreshHash] : [],
      accessExpiresAt: now + this.numericLimit(reader, account, 'session.accessTtlSec') * 1000,
      expiresAt: now + this.numericLimit(reader, account, 'session.idleDays') * dayMs,
      revoked: false,
    };
    reader.repo.putSession(session);
    return { sid: session.sid, refreshToken: token, accessExpiresAt: session.accessExpiresAt };
  }

  async signIn(rk: Rk, input: SignInInput) {
    const now = this.clock.now();
    let reader = this.readers.get(rk);
    if (!reader && !input.grant) throw new LedgerFailure({ code: 'consent_required' });
    if (!reader) {
      const repo = new MemoryLedgerRepository(this.ids.next());
      reader = {
        repo,
        budgets: new FakeBudgets(repo, this.ids, rk),
        journal: new FakeReadingJournal(repo, this.ids),
        leases: new Map(),
        checks: { minute: -1, count: 0 },
        refreshRetries: new Map(),
        sending: false,
      };
      this.readers.set(rk, reader);
    }
    const current = reader.repo.getAccount();
    const account: AccountRow = current ? { ...current, profile: { ...input.profile, id: current.profile.id } } : {
      profile: input.profile, plan: 'free', state: 'active', until: null, reasonCode: '', createdAt: now,
    };
    this.checkState(account, now);
    if (input.grant) reader.repo.putGrant(input.grant);
    if (reader.repo.getGrant()?.status !== 'ok') throw new LedgerFailure({ code: 'consent_required' });
    reader.repo.putAccount(account);
    if (!current) reader.repo.enqueue({
      id: this.ids.event(), v: 1, kind: 'account.created', at: now, rk, accountId: account.profile.id,
      createdAt: now, email: account.profile.email, plan: account.plan,
      installHash: input.installHash, netHash: input.netHash,
    }, now);
    const live = reader.repo.listSessions().filter((row) => !row.revoked && row.expiresAt > now);
    const other = live.filter((row) => row.installId !== input.device.installId).sort((a, b) => a.usedAt - b.usedAt);
    const max = this.numericLimit(reader, account, 'session.maxDevices');
    this.revoke(reader, [...live.filter((row) => row.installId === input.device.installId), ...other.slice(0, Math.max(0, other.length - max + 1))]);
    return { ...this.issueSession(reader, account, input.device, now), accountId: account.profile.id, plan: account.plan };
  }

  async refresh(rk: Rk, token: string, device: DeviceInfo) {
    const reader = this.readers.get(rk);
    if (!reader) throw new LedgerFailure({ code: 'session_revoked' });
    const now = this.clock.now();
    const account = this.account(reader);
    this.checkState(account, now);
    const hash = 'fake:' + token;
    const sessions = reader.repo.listSessions();
    for (const [sid, retry] of reader.refreshRetries) {
      if (retry.expiresAt <= now) reader.refreshRetries.delete(sid);
    }
    const old = sessions.find((row) => row.priorRefreshHashes.includes(hash));
    if (old) {
      const retry = reader.refreshRetries.get(old.sid);
      if (retry?.previousHash === hash && !old.revoked && old.expiresAt > now
        && old.installId === device.installId && old.platform === device.platform) {
        return { ...retry.result };
      }
      this.revoke(reader, [old]);
      throw new LedgerFailure({ code: 'session_revoked' });
    }
    const live = this.liveSession(sessions.find((row) => row.refreshHash === hash), device.installId, now);
    if (live.platform !== device.platform) throw new LedgerFailure({ code: 'session_revoked' });
    const result = this.issueSession(reader, account, device, now, live);
    reader.refreshRetries.set(live.sid, {
      previousHash: hash, expiresAt: now + refreshRetryWindowMs, result: { ...result },
    });
    return result;
  }

  async signOut(rk: Rk, ctx: Ctx, scope: 'this' | 'all') {
    const { reader, session } = this.authorize(rk, ctx, undefined, true);
    this.revoke(reader, scope === 'this' ? [session] : reader.repo.listSessions());
  }

  async me(rk: Rk, ctx: Ctx): Promise<MeView> {
    const { reader, account, session } = this.authorize(rk, ctx);
    const today = utcDay(ctx.now);
    const month = reader.repo.getUsageDays(today.slice(0, 7) + '-01', today);
    const usageMonth: Record<string, number> = {};
    for (const row of month) {
      for (const [key, value] of Object.entries(row.counters)) usageMonth[key] = (usageMonth[key] ?? 0) + value;
    }
    return {
      account: account.profile, plan: account.plan, state: account.state, until: account.until,
      devices: reader.repo.listSessions().filter((row) => !row.revoked && row.expiresAt > ctx.now)
        .map((row) => ({ sid: row.sid, platform: row.platform, lastUsedAt: row.usedAt, current: row.sid === session.sid })),
      usageToday: reader.repo.getUsageDays(today, today)[0]?.counters ?? {}, usageMonth,
      limits: Object.fromEntries(Object.entries(limits).map(([key, entry]) => {
        const value = reader.repo.getOverrides()[key as LimitKey] ?? entry.defaults[account.plan];
        return [key, this.disabled.has(key as LimitKey) ? false : typeof value === 'object' ? [...value] : value];
      })),
    };
  }

  private revision(reader: Reader) { return reader.repo.listShards().reduce((sum, shard) => sum + shard.rev, 0); }

  async syncState(rk: Rk, ctx: Ctx, ifNoneMatch?: number): Promise<SyncState | 'not-modified'> {
    const { reader, account } = this.authorize(rk, ctx, 'sync.enabled');
    const minute = Math.floor(ctx.now / 60_000);
    const count = reader.checks.minute === minute ? reader.checks.count + 1 : 1;
    if (count > this.numericLimit(reader, account, 'sync.checks.perMinute')) {
      throw new LedgerFailure({ code: 'rate_limited', limit: 'sync.checks.perMinute', retryAfterSec: Math.ceil(((minute + 1) * 60_000 - ctx.now) / 1000) });
    }
    reader.checks = { minute, count };
    const revision = this.revision(reader);
    if (ifNoneMatch === revision) return 'not-modified';
    return { revision, shards: Object.fromEntries(reader.repo.listShards().map(({ name, rev, size }) => [name, { rev, size }])) };
  }

  async shardRead(rk: Rk, ctx: Ctx, name: string) {
    const { reader, account } = this.authorize(rk, ctx, 'sync.enabled');
    const shard = reader.repo.getShard(name);
    if (!shard) throw new LedgerFailure({ code: 'not_found' });
    const reservation = reader.budgets.reserve({ kind: 'shard.read', estimate: { driveUnits: 200, bytes: shard.size } }, ctx.now, ctx.installId, account.plan);
    return { fileId: shard.driveFileId, rev: shard.rev, size: shard.size, reservation };
  }

  async shardLease(rk: Rk, ctx: Ctx, name: string, baseRev: number) {
    const { reader, account } = this.authorize(rk, ctx, 'sync.enabled');
    const rev = reader.repo.getShard(name)?.rev ?? 0;
    if (rev !== baseRev) throw new LedgerFailure({ code: 'conflict', rev });
    const active = [...reader.leases.values()].find((lease) => lease.name === name && lease.expiresAt > ctx.now);
    if (active) throw new LedgerFailure({ code: 'shard_locked', retryAfterSec: Math.ceil((active.expiresAt - ctx.now) / 1000) });
    const leaseId = this.ids.next();
    const expiresAt = ctx.now + this.numericLimit(reader, account, 'sync.lease.sec') * 1000;
    const reservation = reader.budgets.reserve({ kind: 'shard.write', estimate: { driveUnits: 100, bytes: 0 } }, ctx.now, ctx.installId, account.plan);
    reader.leases.set(leaseId, { leaseId, expiresAt, reservation, name, sid: ctx.sid, baseRev });
    return { leaseId, expiresAt, reservation };
  }

  async shardCommit(rk: Rk, ctx: Ctx, change: ShardCommit) {
    const { reader, account } = this.authorize(rk, ctx, 'sync.enabled');
    const old = reader.repo.getShard(change.name);
    const rev = old?.rev ?? 0;
    if (rev !== change.baseRev) throw new LedgerFailure({ code: 'conflict', rev });
    const lease = reader.leases.get(change.leaseId);
    if (!lease || lease.name !== change.name || lease.sid !== ctx.sid || lease.baseRev !== change.baseRev) {
      throw new LedgerFailure({ code: 'conflict', rev });
    }
    const maxBytes = this.numericLimit(reader, account, 'sync.shard.maxBytes');
    if (!Number.isSafeInteger(change.size) || change.size < 0) throw new LedgerFailure({ code: 'bad_request' });
    if (change.size > maxBytes) throw new LedgerFailure({ code: 'too_large', maxBytes });
    if (!reader.repo.casShard(change.name, change.baseRev, { name: change.name, driveFileId: change.newFileId, rev: rev + 1, size: change.size })) {
      throw new LedgerFailure({ code: 'conflict', rev: reader.repo.getShard(change.name)?.rev ?? 0 });
    }
    reader.leases.delete(change.leaseId);
    return { rev: rev + 1, revision: this.revision(reader), oldFileId: old?.driveFileId };
  }

  async reserve(rk: Rk, ctx: Ctx, operation: CostedOp) {
    const key = operation.kind.startsWith('shard.') ? 'sync.enabled'
      : operation.kind === 'book.upload' ? 'transfer.uploads.enabled'
      : operation.kind === 'book.download' || operation.kind === 'book.restore' ? 'transfer.downloads.enabled' : undefined;
    const { reader, account } = this.authorize(rk, ctx, key);
    return reader.budgets.reserve(operation, ctx.now, ctx.installId, account.plan);
  }

  async commit(rk: Rk, ctx: Ctx, resId: string, actual: Actual) {
    const { reader } = this.authorize(rk, ctx);
    reader.budgets.commit(resId, ctx.installId, actual);
  }

  async googleAccessToken(rk: Rk, ctx: Ctx) {
    const { reader } = this.authorize(rk, ctx);
    const grant = reader.repo.getGrant();
    if (!grant || grant.status !== 'ok' || !grant.cached || grant.cached.expiresAt <= ctx.now) {
      throw new LedgerFailure({ code: 'reauth_required' });
    }
    return grant.cached;
  }

  async admin(rk: Rk, cmd: AdminCommand) {
    const reader = this.get(rk);
    const account = this.account(reader);
    const now = this.clock.now();
    switch (cmd.kind) {
      case 'plan':
        reader.repo.putAccount({ ...account, plan: cmd.plan });
        break;
      case 'state':
        if (account.state === 'deleting') throw new LedgerFailure({ code: 'session_revoked' });
        reader.repo.putAccount({ ...account, state: cmd.state, until: cmd.until, reasonCode: cmd.reason });
        reader.repo.enqueue({ id: this.ids.event(), v: 1, kind: 'account.state', at: now, rk, accountId: account.profile.id, from: account.state, to: cmd.state, until: cmd.until, reason: cmd.reason }, now);
        break;
      case 'revoke':
        this.revoke(reader, reader.repo.listSessions());
        break;
      case 'overrides':
        for (const [key, value] of Object.entries(cmd.values)) reader.repo.putOverride(key as LimitKey, value);
        break;
      case 'usage-seed':
        for (const { day, ...usage } of cmd.days) {
          const current = reader.repo.getUsageDays(day, day)[0]?.counters;
          reader.repo.applyUsage(day, {
            driveUnits: Math.max(0, usage.driveUnits - (current?.driveUnits ?? 0)),
            downBytes: Math.max(0, usage.downBytes - (current?.downBytes ?? 0)),
          });
        }
    }
    return { accountId: account.profile.id };
  }

  async exportState(rk: Rk): Promise<LedgerExportV1> {
    const { repo } = this.get(rk);
    const { profile, plan, state, createdAt } = this.account(this.get(rk));
    const grant = repo.getGrant();
    return {
      format: 'iqra.ledger-export', v: 1, exportedAt: this.clock.now(),
      account: { accountId: profile.id, rk, plan, state, createdAt },
      googleGrant: grant ? { refreshEnc: grant.refreshEnc, keyVersion: grant.keyVersion, scopes: grant.scopes, status: grant.status } : null,
      sessions: repo.listSessions().filter((row) => !row.revoked)
        .map(({ sid, installId, platform, refreshHash, expiresAt }) => ({ sid, installId, platform, refreshHash, expiresAt })),
      shards: repo.listShards(),
      usageDays: repo.getUsageDays('0000-01-01', '9999-12-31')
        .map(({ day, counters }) => ({ day, ...counters, driveUnits: counters.driveUnits ?? 0, downBytes: counters.downBytes ?? 0 })),
      restoreGrants: [], overrides: Object.entries(repo.getOverrides()).map(([key, value]) => ({ key, value })), outbox: repo.dueOutbox(Infinity).map(({ message }) => message),
    };
  }

  async deleteAccount(rk: Rk, ctx: Ctx, opts: { wipeAppData: boolean }) {
    const { reader, account } = this.authorize(rk, ctx, undefined, true);
    reader.repo.putAccount({ ...account, state: 'deleting' });
    this.revoke(reader, reader.repo.listSessions());
    const id = this.ids.next();
    reader.deletion = { id, wipeAppData: opts.wipeAppData };
    reader.repo.scheduleWake(ctx.now);
    return { id };
  }

  async append(rk: Rk, ctx: Ctx, operations: readonly ReadingOperation[]) {
    return this.authorize(rk, ctx, 'sync.enabled').reader.journal.append(ctx, operations);
  }

  async changesAfter(rk: Rk, ctx: Ctx, after: string, limit = 50) {
    return this.authorize(rk, ctx, 'sync.enabled').reader.journal.changesAfter(after, this.pageSize(limit));
  }

  async snapshot(rk: Rk, ctx: Ctx, cursor?: string, limit = 50) {
    return this.authorize(rk, ctx, 'sync.enabled').reader.journal.snapshot(cursor, this.pageSize(limit));
  }

  private pageSize(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new LedgerFailure({ code: 'bad_request' });
    return limit;
  }

  async beginCheckpoint(rk: Rk) {
    const reader = this.get(rk);
    if (this.account(reader).state === 'deleting') return null;
    return reader.journal.beginCheckpoint(this.clock.now());
  }

  async completeCheckpoint(rk: Rk, result: CheckpointResult) {
    const reader = this.get(rk);
    if (this.account(reader).state === 'deleting') throw new LedgerFailure({ code: 'session_revoked' });
    reader.journal.completeCheckpoint(result, this.clock.now());
    this.scheduleNext(reader);
  }

  private scheduleNext(reader: Reader) {
    const due = [reader.journal.nextCheckpointAt, reader.repo.nextOutboxAt(), reader.deletion ? this.clock.now() : null].filter((value) => value !== null);
    reader.repo.scheduleWake(due.length ? Math.min(...due) : null);
  }

  async runOutbox(rk: Rk) {
    const reader = this.get(rk);
    if (reader.sending) return;
    const now = this.clock.now();
    const rows = reader.repo.dueOutbox(now);
    if (!rows.length) return;
    reader.sending = true;
    try {
      await this.sink.sendBatch(rows.map(({ message }) => message));
      reader.repo.ackOutbox(rows.map(({ message }) => message.id));
    } catch {
      reader.repo.deferOutbox(rows, now);
    } finally {
      reader.sending = false;
      this.scheduleNext(reader);
    }
  }
}
