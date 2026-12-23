import { DurableObject } from 'cloudflare:workers';
import { base64url } from 'jose';
import { limits, type LimitKey } from '@iqra/contracts/limits';
import { featureError, resolveLimit, type ControlSnapshot, type SwitchKey } from '../../../core/control';
import { isBudgetKey, protectionExpired, type BudgetObservation } from '../../../core/protection';
import {
  LedgerFailure, type AccountState, type Actual, type CostedOp, type Ctx, type DeviceInfo,
  type GatewayEvent, type MeView, type Plan, type Reservation, type SignInInput,
} from '../../../core/types';
import { isCostedKind, minuteMs, operationPolicy, utcDay, validActual, type UsageDeltas, type UsageSeed } from '../../../core/usage';
import { isReaderKey, isSessionId, parseRefreshToken, RefreshTokens } from '../../../core/sessions/refresh-token';
import { WebCrypto } from '../../crypto/web-crypto';
import { cachedControl } from '../control/cached-control';
import type { Control } from '../control/control-object';
import { migrate } from './migrations';
import type { LedgerReply, SessionReference, SessionResult } from './session-ledger';
import { BudgetLimitFailure, SqliteUsage } from './usage-repository';
import { SqliteProtection } from './protection-repository';
import { LedgerAlarm } from './alarm';
import { QueueEventSink } from '../queue/producer';
import { devEventSink, type DevEventEnv } from '../../google/dev-event-sink';
import { AccountDeletion, deletionProvider, refreshAppDataGrant, type ProviderEnv } from './deletion';
import { exportLedger, readSummary } from './reader-admin';
import type { AdminDelivery, ReaderCommand } from '../../../core/account-admin';
import { canonicalJson } from '../../../core/reading-order';
import { checkpointSettings } from '../../../core/checkpoint-time';
import { readingCheckpointCodec, readingCursorCodec, readingRecordCodec } from '../../crypto/reading-content';
import { migrateCheckpointJobs, SqliteCheckpointJobs } from './checkpoint-jobs';
import { SqliteReadingJournal } from './reading-journal';
import { migrateReadingJournal } from './reading-schema';
import { CheckpointAlarm } from './checkpoint-alarm';
import { EncryptedCheckpointFile } from './checkpoint-file';
import { GoogleCheckpointDrive } from '../../google/checkpoint-drive';
import { GoogleOAuth } from '../../google/oauth';
import { GoogleOAuthFailure } from '../../../ports/services';
import { SqliteShards, type ShardStateView } from './shard-repository';
import type { ListedShard } from '../../google/sync-drive';
import { isValidShardName } from '../../../core/shards';

const dayMs = 86_400_000;
const retryWindowMs = 10_000;
const readingSnapshotTtl = 15 * 60_000;
const readingPageBytes = 2_097_152;
const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

async function readingConfigVersion(settings: ControlSnapshot) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(settings)));
  return base64url.encode(new Uint8Array(hash));
}

type Account = {
  account_id: string; rk: string; email: string; name: string | null; picture: string | null; created_at: number;
  plan: Plan; state: AccountState; state_until: number | null; state_reason: string | null;
  ladder_hour: number | null; ladder_events: number; flagged_at: number | null;
};

type Session = {
  sid: string; install_id: string; platform: DeviceInfo['platform']; refresh_hash: ArrayBuffer;
  prev_refresh_hash: ArrayBuffer | null; last_used_at: number; expires_at: number; revoked_at: number | null;
};

type Retry = { priorHash: ArrayBuffer; deadline: number; session: SessionResult };

type ReaderLedgerEnv = ProviderEnv & DevEventEnv & { CONTROL?: DurableObjectNamespace<Control>; CP_INBOX?: Queue<GatewayEvent>;
  READING_SYNC_POC_READER_KEY?: string; READING_CONTENT_KEY_v1?: string };

export class ReaderLedger extends DurableObject<ReaderLedgerEnv> {
  private readonly sql = this.ctx.storage.sql;
  private readonly crypto = new WebCrypto(new Map());
  private readonly tokens = new RefreshTokens(this.crypto);
  private readonly recent = new Map<string, Retry>();
  private readonly settings = cachedControl(this.env.CONTROL);
  private readonly usage = new SqliteUsage(this.sql);
  private readonly shards = new SqliteShards(this.ctx.storage);
  private readonly shardLeases = new Map<string, { leaseId: string; resId: string; currentRev: number; expiresAt: number }>();
  private readonly protection = new SqliteProtection(this.sql, now => this.eventId(now));
  private readonly freeRequests = new Map<string, UsageDeltas>();
  private readonly deletion = new AccountDeletion({
    storage: this.ctx.storage,
    account: () => this.account(),
    provider: () => deletionProvider(this.env),
  });
  private readonly checkpoint = this.buildReadingCheckpoint();
  private readonly eventSink = this.env.CP_INBOX ? new QueueEventSink(this.env.CP_INBOX) : devEventSink(this.env);
  private readonly maintenance = this.eventSink && new LedgerAlarm({
    storage: this.ctx.storage,
    usage: this.usage,
    sink: this.eventSink,
    account: () => this.account(),
    eventId: now => this.eventId(now),
    flushFree: () => this.usage.recordFree(this.freeRequests),
    freeFlushed: () => this.freeRequests.clear(),
    expireAccount: now => {
      const account = this.account();
      if (account && protectionExpired(account.state, account.state_until, now)) this.protection.expire(account, now);
    },
    waitUntil: write => this.ctx.waitUntil(write),
    deletion: this.deletion,
    checkpoint: this.checkpoint,
    afterErase: () => {
      this.recent.clear();
      this.freeRequests.clear();
      this.syncChecks = { minute: -1, count: 0 };
      migrate(this.ctx.storage);
    },
  });
  private readonly readingMaintenance = !this.maintenance && this.checkpoint && new LedgerAlarm({
    storage: this.ctx.storage, usage: this.usage, account: () => this.account(),
    eventId: now => this.eventId(now), flushFree: () => {}, freeFlushed: () => {}, expireAccount: () => {},
    checkpoint: this.checkpoint, waitUntil: write => this.ctx.waitUntil(write),
  });
  private syncChecks = { minute: -1, count: 0 };

  constructor(ctx: DurableObjectState, env: ReaderLedgerEnv) {
    super(ctx, env);
    migrate(ctx.storage);
    if (this.checkpoint) this.migrateReading();
    const alarm = this.maintenance || this.readingMaintenance;
    if (alarm) ctx.storage.transactionSync(() => alarm.schedule());
  }

  async alarm(): Promise<void> {
    await (this.maintenance || this.readingMaintenance || undefined)?.run();
  }

  async manualCheckpoint(request?: { id: string; reason: string }) {
    if (!this.checkpoint) return fail('not_found');
    const settings = await this.settings();
    try {
      const account = this.checkCheckpointAccess(settings);
      const jobs = new SqliteCheckpointJobs(this.ctx.storage, () =>
        this.sql.exec<{ generation: string; revision: number }>(
          'SELECT generation,head AS revision FROM sync_state WHERE id=1 AND generation=?', account.account_id,
        ).toArray()[0]);
      return this.ctx.storage.transactionSync(() => {
        const outcome = request ? jobs.requestNow(request.id, request.reason, Date.now()) : undefined;
        if (outcome === 'accepted') (this.maintenance || this.readingMaintenance || undefined)?.schedule();
        return { ok: true as const, data: { ...jobs.status(), outcome } };
      });
    } catch (error) {
      if (error instanceof LedgerFailure) return { ok: false as const, error: error.detail };
      throw error;
    }
  }

  async appendReading(reference: SessionReference, body: unknown, appliedCursor?: string) {
    const contentKey = this.readingKey();
    if (!contentKey) return fail('not_found');
    const settings = await this.settings();
    const verify = () => this.checkReadingSession(reference, settings);
    try {
      const account = verify();
      const generation = account.account_id;
      const scope = { reader: account.rk, generation };
      const [codec, configVersion, applied] = await Promise.all([
        readingRecordCodec(contentKey, scope),
        readingConfigVersion(settings),
        appliedCursor ? readingCursorCodec(contentKey, scope).then(cursors =>
          cursors.decode(appliedCursor).catch(() => undefined)) : undefined,
      ]);
      verify();
      const journal = new SqliteReadingJournal(this.ctx.storage, codec);
      const jobs = new SqliteCheckpointJobs(this.ctx.storage, () => this.sql.exec<{ generation: string; revision: number }>(
        'SELECT generation,head AS revision FROM sync_state WHERE id=1 AND generation=?', generation,
      ).toArray()[0]);
      this.ctx.storage.transactionSync(() => {
        this.migrateReading();
        journal.initialize(generation);
      });
      const now = Date.now();
      const readLimit = (key: LimitKey) => this.numericLimit(account.plan, key, now, settings);
      const result = await journal.append(generation, reference.iid, body, now, {
        maxBatchOps: readLimit('readingSync.maxBatchOps'), maxBatchBytes: readLimit('readingSync.maxBatchBytes'),
        latestModifiedAt: now + minuteMs, opsPerMinute: readLimit('readingSync.appendOpsPerMinute'),
        opsPerDay: readLimit('readingSync.appendOpsPerDay'),
      }, {
        assertAuthorized: verify,
        afterWrite: () => {
          const { minute_count, day_count } = this.sql.exec<{ minute_count: number; day_count: number }>(
            'SELECT minute_count, day_count FROM sync_admission WHERE day=?', utcDay(now)).one();
          this.usage.recordReadingJournal(utcDay(now), day_count);
          const thresholds = resolveLimit('usage.thresholds', account.plan, settings, this.override('usage.thresholds', now));
          if (Array.isArray(thresholds)) {
            this.usage.recordThresholdSample(utcDay(now), 'readingSync.appendOpsPerMinute', account.plan, thresholds, minute_count, readLimit('readingSync.appendOpsPerMinute'));
            this.usage.recordThresholdSample(utcDay(now), 'readingSync.appendOpsPerDay', account.plan, thresholds, day_count, readLimit('readingSync.appendOpsPerDay'));
          }
          jobs.markDirty(account.rk, now, checkpointSettings(account.plan, settings));
          (this.maintenance || this.readingMaintenance || undefined)?.schedule();
        },
      });
      return { ok: true as const, data: { ...result, configVersion,
        needsSync: (applied?.kind === 'pull' ? applied.after : 0) < result.revision } };
    } catch (error) {
      if (error instanceof LedgerFailure) {
        if (error.detail.code === 'rate_limited' && ['readingSync.appendOpsPerMinute', 'readingSync.appendOpsPerDay'].includes(error.detail.limit)) {
          const limit = error.detail.limit;
          this.usageCommand(() => this.usage.recordHit(utcDay(Date.now()), limit));
        }
        return { ok: false as const, error: error.detail };
      }
      throw error;
    }
  }

  async readReading(reference: SessionReference, input: {
    kind: 'pull' | 'snapshot'; cursor?: string; applied?: string; limit: number; requestId: string;
  }) {
    const contentKey = this.readingKey();
    if (!contentKey) return fail('not_found');
    const settings = await this.settings();
    try {
      const account = this.checkReadingSession(reference, settings);
      const counted = await this.countSyncCheck({ sid: reference.sid, installId: reference.iid,
        requestId: input.requestId, limitsVersion: 0, now: Date.now() });
      if (!counted.ok) return counted;
      const generation = account.account_id;
      const scope = { reader: account.rk, generation };
      const [recordCodec, cursors] = await Promise.all([
        readingRecordCodec(contentKey, scope), readingCursorCodec(contentKey, scope),
      ]);
      const cursor = input.cursor === undefined ? undefined : await cursors.decode(input.cursor);
      const applied = input.applied === input.cursor ? cursor : input.applied === undefined
        ? undefined : await cursors.decode(input.applied).catch(() => undefined);
      this.checkReadingSession(reference, settings);
      const journal = new SqliteReadingJournal(this.ctx.storage, recordCodec);
      this.ctx.storage.transactionSync(() => {
        this.migrateReading();
        journal.initialize(generation);
      });
      const bounds = { count: input.limit, bytes: readingPageBytes };
      const snapshot = async () => {
        if (cursor && cursor.kind !== 'snapshot') throw new LedgerFailure({ code: 'reset_required' });
        const page = await journal.snapshot(generation, cursor, bounds, Date.now(), readingSnapshotTtl);
        return { records: page.records, revision: page.revision, hasMore: page.hasMore, nextCursor: await cursors.encode(page.next) };
      };
      const pull = async () => {
        if (cursor?.kind !== 'pull') throw new LedgerFailure({ code: 'reset_required' });
        const page = await journal.pull(generation, cursor, bounds);
        return { changes: page.changes, hasMore: page.hasMore, nextCursor: await cursors.encode(page.next) };
      };
      const [body, configVersion] = await Promise.all([
        input.kind === 'pull' ? pull() : snapshot(),
        readingConfigVersion(settings),
      ]);
      this.checkReadingSession(reference, settings);
      const { head } = this.sql.exec<{ head: number }>('SELECT head FROM sync_state WHERE id=1 AND generation=?', generation).one();
      return { ok: true as const, data: { body, head, needsSync: (applied?.kind === 'pull' ? applied.after : 0) < head,
        configVersion } };
    } catch (error) {
      if (error instanceof LedgerFailure) return { ok: false as const, error: error.detail };
      throw error;
    }
  }

  private readingKey() {
    const reader = this.env.READING_SYNC_POC_READER_KEY;
    return reader && this.ctx.id.name === reader ? this.env.READING_CONTENT_KEY_v1 : undefined;
  }

  private checkReadingSession(reference: SessionReference, settings: ControlSnapshot) {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) throw new LedgerFailure({ code: 'session_revoked' });
    const denied = this.featureDenied(account, 'sync.enabled', settings, now);
    if (denied) throw new LedgerFailure(denied);
    return account;
  }

  private migrateReading() {
    migrateReadingJournal(this.sql);
    migrateCheckpointJobs(this.sql);
  }

  private readingAccount() {
    const account = this.account();
    if (!account || account.state === 'deleting' || account.state === 'blocked'
      || account.rk !== this.env.READING_SYNC_POC_READER_KEY || this.deletion.revocationPending()) return undefined;
    return account;
  }

  private buildReadingCheckpoint() {
    const { READING_CONTENT_KEY_v1: key, READING_SYNC_POC_READER_KEY: reader, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, TOKEN_KEY_v1 } = this.env;
    if (!key || !reader || reader !== this.ctx.id.name || !GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !TOKEN_KEY_v1) return undefined;
    const jobs = new SqliteCheckpointJobs(this.ctx.storage, () => this.sql.exec<{ generation: string; revision: number }>(
      'SELECT generation,head AS revision FROM sync_state WHERE id=1',
    ).toArray()[0]);
    return new CheckpointAlarm({
      jobs,
      settings: this.settings,
      account: () => this.readingAccount(),
      token: async () => {
        const settings = await this.settings();
        this.checkCheckpointAccess(settings);
        return refreshAppDataGrant(this.sql, this.env);
      },
      file: async maxBytes => {
        const settings = await this.settings();
        const account = this.checkCheckpointAccess(settings);
        const codec = await readingCheckpointCodec(key, { reader, generation: account.account_id });
        const drive = new GoogleCheckpointDrive(async (url, init) => {
          const current = this.checkCheckpointAccess(settings);
          if (current.account_id !== account.account_id) throw new LedgerFailure({ code: 'reset_required' });
          const now = Date.now();
          // Google distinguishes a list search, a media download and a write. Reserve each before sending it.
          const uri = new URL(String(url));
          const driveUnits = uri.searchParams.has('spaces') ? 100 : uri.searchParams.get('alt') === 'media' ? 200 : 50;
          const installId = 'reading-checkpoint';
          const estimate = { driveUnits, bytes: 0 };
          const thresholds = resolveLimit('usage.thresholds', current.plan, settings, this.override('usage.thresholds', now));
          const reservation = this.ctx.storage.transactionSync(() => {
            try {
              return this.usage.reserve({ kind: 'reading.checkpoint', estimate }, installId, now,
                limit => this.budgetLimit(current, limit, now, settings), Array.isArray(thresholds) ? thresholds : [], current.plan, key => this.nominalBudgetLimit(current, key, now, settings));
            } catch (error) {
              if (!(error instanceof BudgetLimitFailure)) throw error;
              this.recordBudgetHit(current, error.observation, 'reading.checkpoint', now, settings);
              return error;
            }
          });
          if (reservation instanceof BudgetLimitFailure) throw reservation;
          try {
            return await fetch(url, init);
          } finally {
            // The attempt may have reached Drive even when the network response was lost.
            this.ctx.storage.transactionSync(() => this.usage.commit(reservation.resId, installId, estimate));
          }
        });
        return new EncryptedCheckpointFile(drive, codec, maxBytes);
      },
      readAt: async (generation, revision, maxBytes) => {
        const journal = new SqliteReadingJournal(this.ctx.storage, await readingRecordCodec(key, { reader, generation }));
        return journal.readCheckpoint(generation, revision, maxBytes);
      },
    });
  }

  private checkCheckpointAccess(settings: ControlSnapshot) {
    const account = this.readingAccount();
    if (!account) throw new LedgerFailure({ code: 'session_revoked' });
    const denied = this.featureDenied(account, 'sync.enabled', settings, Date.now());
    if (denied) throw new LedgerFailure(denied);
    return account;
  }

  async signIn(rk: string, input: SignInInput): Promise<LedgerReply<SessionResult>> {
    if (!isReaderKey(rk) || this.ctx.id.name !== rk) return fail('bad_request');
    const sid = 's_' + encode32(this.crypto.randomBytes(5), 8);
    const [credential, settings] = await Promise.all([this.tokens.issue(rk, sid), this.settings()]);
    const hash = Uint8Array.from(credential.hash).buffer;
    const grant = input.grant;
    const sealed = grant && Uint8Array.from(base64url.decode(grant.refreshEnc)).buffer;
    const now = Date.now();
    this.pruneRetries(now);
    return this.ctx.storage.transactionSync(() => {
      const current = this.account();
      if (current?.state === 'deleting') return fail('session_revoked');
      if (current?.state === 'blocked') return { ok: false, error: {
        code: 'account_suspended', until: current.state_until, reasonCode: 'admin_blocked',
      } };
      if (this.deletion.revocationPending()) return fail('busy');
      const storedGrant = this.sql.exec<{ status: string }>('SELECT status FROM google_grant WHERE id = 1').toArray()[0];
      if (!grant && storedGrant?.status !== 'ok') return fail('consent_required');

      this.sql.exec(`
        INSERT INTO account (id, account_id, rk, email, created_at, name, picture)
        VALUES (1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name, picture = excluded.picture
      `, input.profile.id, rk, input.profile.email, now, input.profile.name ?? null, input.profile.picture ?? null);
      if (grant && sealed) {
        this.sql.exec(`
          INSERT INTO google_grant (id, refresh_enc, key_version, scopes, granted_at, status)
          VALUES (1, ?, ?, ?, ?, 'ok')
          ON CONFLICT(id) DO UPDATE SET refresh_enc = excluded.refresh_enc, key_version = excluded.key_version,
            scopes = excluded.scopes, granted_at = excluded.granted_at, status = 'ok', access_enc = NULL,
            access_expires_at = NULL, last_refresh_at = NULL
        `, sealed, grant.keyVersion, grant.scopes, now);
      }

      const account = this.account()!;
      if (!current) {
        const id = this.eventId(now);
        const event: GatewayEvent = {
          id, v: 1, kind: 'account.created', at: now, rk, accountId: account.account_id,
          createdAt: now, email: account.email, plan: account.plan, installHash: input.installHash, netHash: input.netHash,
        };
        this.sql.exec('INSERT INTO outbox (id, kind, payload, created_at, next_at) VALUES (?, ?, ?, ?, ?)',
          id, event.kind, JSON.stringify(event), now, now);
      }

      this.sql.exec(`
        UPDATE sessions SET revoked_at = ?, revoke_reason = 'signed_out'
        WHERE install_id = ? AND revoked_at IS NULL
      `, now, input.device.installId);
      const max = this.numericLimit(account.plan, 'session.maxDevices', now, settings);
      this.sql.exec(`
        UPDATE sessions SET revoked_at = ?, revoke_reason = 'device_limit' WHERE sid IN (
          SELECT sid FROM sessions WHERE revoked_at IS NULL AND expires_at > ?
          ORDER BY last_used_at DESC, created_at DESC, sid LIMIT -1 OFFSET ?
        )
      `, now, now, max - 1);

      const session = this.result(account, sid, credential.token, now, settings);
      this.sql.exec(`
        INSERT INTO sessions (sid, install_id, platform, app_version, refresh_hash, created_at, last_used_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, sid, input.device.installId, input.device.platform, input.device.appVersion ?? '', hash, now, now,
      now + session.idleDays * dayMs);
      this.maintenance?.schedule();
      return { ok: true, data: session };
    });
  }

  async refresh(rk: string, token: string, device: DeviceInfo): Promise<LedgerReply<SessionResult>> {
    const parts = parseRefreshToken(token);
    if (!parts || parts.rk !== rk || this.ctx.id.name !== rk) return fail('session_revoked');
    const [hash, next, settings] = await Promise.all([this.tokens.hash(token), this.tokens.issue(rk, parts.sid), this.settings()]);
    const now = Date.now();
    this.pruneRetries(now);

    let revoked = false;
    const reply = this.ctx.storage.transactionSync((): LedgerReply<{ session: SessionResult; retry?: Retry }> => {
      const account = this.account();
      const row = this.session(parts.sid);
      if (!account || account.state === 'deleting' || !live(row, now)) return fail('session_revoked');
      const sameDevice = row.install_id === device.installId && row.platform === device.platform;
      if (equalHash(row.prev_refresh_hash, hash)) {
        const retry = this.recent.get(row.sid);
        if (sameDevice && retry && equalHash(retry.priorHash, hash)) return { ok: true, data: { session: retry.session } };
        this.sql.exec("UPDATE sessions SET revoked_at = ?, revoke_reason = 'token_reuse' WHERE sid = ?", now, row.sid);
        this.maintenance?.schedule();
        revoked = true;
        return fail('session_revoked');
      }
      if (!sameDevice || !equalHash(row.refresh_hash, hash)) return fail('session_revoked');

      const session = this.result(account, row.sid, next.token, now, settings);
      this.sql.exec(`
        UPDATE sessions SET prev_refresh_hash = refresh_hash, refresh_hash = ?, app_version = ?,
          last_used_at = ?, expires_at = ? WHERE sid = ?
      `, Uint8Array.from(next.hash).buffer, device.appVersion ?? '', now, now + session.idleDays * dayMs, row.sid);
      this.maintenance?.schedule();
      return { ok: true, data: { session, retry: { priorHash: row.refresh_hash, deadline: now + retryWindowMs, session } } };
    });
    if (revoked) this.recent.delete(parts.sid);
    if (!reply.ok) return reply;
    if (reply.data.retry) {
      const retry = reply.data.retry;
      this.recent.set(parts.sid, retry);
      setTimeout(() => {
        if (this.recent.get(parts.sid) === retry) this.recent.delete(parts.sid);
      }, retryWindowMs);
    }
    return { ok: true, data: reply.data.session };
  }

  recordForeground(reference: SessionReference, country: string | null): LedgerReply<void> {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    if (country !== null && !/^[A-Z]{2}$/.test(country)) return fail('bad_request');
    return this.usageCommand(() => { this.usage.recordForeground(utcDay(now), account.plan, country); });
  }

  authorizeSupport(reference: SessionReference, mutation: false | 'ticket' | 'inbox' | 'coupon'): LedgerReply<number | null> {
    const now = Date.now();
    if (!this.authorized(reference, now)) return fail('session_revoked');
    if (!mutation) return { ok: true, data: null };
    const window = now - now % minuteMs;
    const key = mutation === 'coupon' ? 'coupon-attempt-window' : mutation === 'inbox' ? 'support-inbox-attempt-window' : 'support-attempt-window';
    const stored = this.ctx.storage.kv.get<{ window: number; count: number }>(key);
    const count = stored?.window === window ? stored.count : 0;
    if (count >= 20) return { ok: true, data: window + minuteMs };
    this.ctx.storage.kv.put(key, { window, count: count + 1 });
    return { ok: true, data: null };
  }

  supportRegistration(reference: SessionReference): LedgerReply<GatewayEvent | null> {
    const account = this.authorized(reference, Date.now());
    if (!account) return fail('session_revoked');
    const row = this.sql.exec<{ payload: string }>("SELECT payload FROM outbox WHERE kind = 'account.created' LIMIT 1")
      .toArray()[0];
    const event = row ? JSON.parse(row.payload) as GatewayEvent : null;
    if (event && (event.kind !== 'account.created' || event.accountId !== account.account_id || event.rk !== account.rk)) {
      return fail('not_found');
    }
    return { ok: true, data: event };
  }

  async me(reference: SessionReference): Promise<LedgerReply<MeView>> {
    const settings = await this.settings();
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const overrides = Object.fromEntries(this.sql.exec<{ key: string; value: string }>(
      'SELECT key, value FROM overrides WHERE expires_at IS NULL OR expires_at > ?', now,
    ).toArray().map(({ key, value }) => [key, parseOverride(value)]));
    const effectiveLimits = Object.fromEntries((Object.keys(limits) as (keyof typeof limits)[]).map(key => {
      const value = resolveLimit(key, account.plan, settings, overrides[key]);
      if (typeof value === 'number' && account.state === 'throttled' && isBudgetKey(key)) return [key, Math.floor(value / 2)];
      return [key, typeof value === 'object' ? [...value] : value];
    }));
    const idle = Number(effectiveLimits['session.idleDays']);
    this.ctx.storage.transactionSync(() => {
      this.recordFree(utcDay(now), 'otherRequests');
      this.sql.exec('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE sid = ?',
        now, now + idle * dayMs, reference.sid);
      this.maintenance?.schedule();
    });
    const usage = this.usage.view(now, this.freeRequests);
    const devices = this.sql.exec<Pick<Session, 'sid' | 'platform' | 'last_used_at'>>(`
      SELECT sid, platform, last_used_at FROM sessions WHERE revoked_at IS NULL AND expires_at > ?
      ORDER BY last_used_at DESC, sid
    `, now).toArray().map(({ sid, platform, last_used_at }) => ({
      sid, platform, lastUsedAt: last_used_at, current: sid === reference.sid,
    }));
    return { ok: true, data: {
      account: { id: account.account_id, email: account.email, name: account.name, picture: account.picture },
      plan: account.plan, state: account.state, until: account.state_until, devices,
      usageToday: usage.today, usageMonth: usage.month,
      limits: effectiveLimits,
    } };
  }

  async authorize(reference: SessionReference, feature: SwitchKey): Promise<LedgerReply<void>> {
    const settings = await this.settings();
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const error = this.featureDenied(account, feature, settings, now);
    return error ? { ok: false, error } : { ok: true, data: undefined };
  }

  async reserve(ctx: Ctx, op: CostedOp): Promise<LedgerReply<Reservation>> {
    if (!op || !isCostedKind(op.kind) || !validActual(op.estimate)) return fail('bad_request');
    const settings = await this.settings();
    const now = Date.now();
    const account = this.liveAccount(ctx.sid, ctx.installId, now);
    if (!account) return fail('session_revoked');
    const error = this.featureDenied(account, operationPolicy(op.kind).feature, settings, now);
    if (error) return { ok: false, error };

    const thresholds = resolveLimit('usage.thresholds', account.plan, settings, this.override('usage.thresholds', now));
    const result = this.usageCommand<LedgerReply<Reservation>>(() => {
      try {
        const reservation = this.usage.reserve(op, ctx.installId, now, key => this.budgetLimit(account, key, now, settings),
          Array.isArray(thresholds) ? thresholds : [], account.plan, key => this.nominalBudgetLimit(account, key, now, settings));
        return { ok: true, data: reservation };
      } catch (error) {
        if (!(error instanceof BudgetLimitFailure)) throw error;
        this.recordBudgetHit(account, error.observation, op.kind, now, settings);
        return { ok: false, error: error.detail };
      }
    });
    return result.ok ? result.data : result;
  }

  commit(ctx: Ctx, resId: string, actual: Actual): LedgerReply<void> {
    if (!validActual(actual)) return fail('bad_request');
    const account = this.liveAccount(ctx.sid, ctx.installId, Date.now());
    if (!account) return fail('session_revoked');
    const result = this.usageCommand(() => this.usage.commit(resId, ctx.installId, actual));
    if (!result.ok) return result;
    if (result.data) console.warn({ event: 'usage_actual_clamped', requestId: ctx.requestId, accountId: account.account_id });
    return { ok: true, data: undefined };
  }

  seedUsage(days: readonly UsageSeed[]): void {
    this.ctx.storage.transactionSync(() => {
      if (this.deletion.deleteInProgress()) return;
      this.usage.seed(days, Date.now());
      this.maintenance?.schedule();
    });
  }

  async countSyncCheck(ctx: Ctx): Promise<LedgerReply<void>> {
    const settings = await this.settings();
    const now = Date.now();
    const account = this.liveAccount(ctx.sid, ctx.installId, now);
    if (!account) return fail('session_revoked');
    const error = this.featureDenied(account, 'sync.enabled', settings, now);
    if (error) return { ok: false, error };
    const minute = Math.floor(now / minuteMs);
    const count = this.syncChecks.minute === minute ? this.syncChecks.count + 1 : 1;
    const limit = 'sync.checks.perMinute';
    const limitValue = this.budgetLimit(account, limit, now, settings);
    if (count > limitValue) {
      const observation = { key: limit, value: count, limitValue, window: 'minute', retryAt: (minute + 1) * minuteMs } as const;
      const hit = this.usageCommand(() => this.recordBudgetHit(account, observation, 'sync.check', now, settings));
      return hit.ok ? { ok: false, error: new BudgetLimitFailure(observation, now).detail } : hit;
    }
    this.syncChecks = { minute, count };
    if (this.maintenance) {
      this.ctx.storage.transactionSync(() => {
        this.recordFree(utcDay(now), 'syncChecks');
        const thresholds = resolveLimit('usage.thresholds', account.plan, settings, this.override('usage.thresholds', now));
        if (Array.isArray(thresholds)) this.usage.recordThresholdSample(utcDay(now), limit, account.plan, thresholds, count, limitValue);
        this.maintenance?.schedule();
      });
    } else this.recordFree(utcDay(now), 'syncChecks');
    return { ok: true, data: undefined };
  }

  async googleAccessToken(reference: SessionReference): Promise<LedgerReply<{ accessToken: string; expiresAt: number }>> {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const row = this.sql.exec<{
      refresh_enc: ArrayBuffer; key_version: number; access_enc: ArrayBuffer | null;
      access_expires_at: number | null; status: string;
    }>('SELECT refresh_enc, key_version, access_enc, access_expires_at, status FROM google_grant WHERE id = 1').toArray()[0];
    if (!row || row.status !== 'ok') return fail('consent_required');
    if (!this.env.TOKEN_KEY_v1 || !this.env.GOOGLE_CLIENT_ID || !this.env.GOOGLE_CLIENT_SECRET) return fail('busy');
    const rawKey = base64url.decode(this.env.TOKEN_KEY_v1);
    if (rawKey.length !== 32) return fail('busy');
    const key = await crypto.subtle.importKey('raw', Uint8Array.from(rawKey), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const codec = new WebCrypto(new Map([[1, key]]));
    if (row.access_enc && row.access_expires_at && row.access_expires_at > now + 120_000) {
      const accessToken = new TextDecoder('utf-8', { fatal: true }).decode(
        await codec.open(new Uint8Array(row.access_enc), row.key_version),
      );
      return { ok: true, data: { accessToken, expiresAt: row.access_expires_at } };
    }
    const refreshToken = new TextDecoder('utf-8', { fatal: true }).decode(
      await codec.open(new Uint8Array(row.refresh_enc), row.key_version),
    );
    const oauth = new GoogleOAuth({ clientId: this.env.GOOGLE_CLIENT_ID, clientSecret: this.env.GOOGLE_CLIENT_SECRET });
    let fresh: { accessToken: string; expiresAt: number };
    try {
      fresh = await oauth.refresh(refreshToken);
    } catch (error) {
      if (error instanceof GoogleOAuthFailure) {
        if (error.code === 'reauth_required') {
          this.sql.exec("UPDATE google_grant SET status = 'invalid', access_enc = NULL, access_expires_at = NULL WHERE id = 1");
        }
        return fail(error.code);
      }
      throw error;
    }
    const sealed = Uint8Array.from(await codec.seal(new TextEncoder().encode(fresh.accessToken), 1)).buffer;
    this.sql.exec(
      'UPDATE google_grant SET access_enc = ?, access_expires_at = ?, last_refresh_at = ? WHERE id = 1',
      sealed, fresh.expiresAt, Date.now(),
    );
    return { ok: true, data: fresh };
  }

  async getSyncState(reference: SessionReference, ctx: Ctx): Promise<LedgerReply<ShardStateView>> {
    const account = this.authorized(reference, Date.now());
    if (!account) return fail('session_revoked');
    const checked = await this.countSyncCheck(ctx);
    if (!checked.ok) return checked;
    return { ok: true, data: this.shards.state() };
  }

  adoptShards(reference: SessionReference, listed: ListedShard[]): LedgerReply<ShardStateView> {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    return { ok: true, data: this.shards.adopt(listed, now) };
  }

  async getShard(reference: SessionReference, name: string): Promise<LedgerReply<{ driveFileId: string; rev: number; size: number }>> {
    if (!isValidShardName(name)) return fail('bad_request');
    const settings = await this.settings();
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const denied = this.featureDenied(account, 'sync.enabled', settings, now);
    if (denied) return { ok: false, error: denied };
    const shard = this.shards.get(name);
    if (!shard) return fail('not_found');
    return { ok: true, data: { driveFileId: shard.driveFileId, rev: shard.rev, size: shard.size } };
  }

  async leaseShardWrite(
    reference: SessionReference,
    ctx: Ctx,
    name: string,
    expectedRev: number,
    sizeBytes: number,
  ): Promise<LedgerReply<{ leaseId: string; resId: string; driveFileId: string | null; currentRev: number }>> {
    if (!isValidShardName(name) || !Number.isSafeInteger(expectedRev) || expectedRev < 0 || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return fail('bad_request');
    }
    const settings = await this.settings();
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const denied = this.featureDenied(account, 'sync.enabled', settings, now);
    if (denied) return { ok: false, error: denied };
    const maxBytes = this.numericLimit(account.plan, 'sync.shard.maxBytes', now, settings);
    if (sizeBytes > maxBytes) return { ok: false, error: { code: 'too_large', maxBytes } };
    const stored = this.shards.get(name);
    const currentRev = stored?.rev ?? 0;
    if (expectedRev !== currentRev) return { ok: false, error: { code: 'conflict', rev: currentRev } };
    const active = this.shardLeases.get(name);
    if (active && active.expiresAt > now) {
      return { ok: false, error: { code: 'shard_locked', retryAfterSec: Math.max(1, Math.ceil((active.expiresAt - now) / 1000)) } };
    }
    const reserved = await this.reserve(ctx, { kind: 'shard.write', estimate: { driveUnits: 50, bytes: sizeBytes } });
    if (!reserved.ok) return reserved;
    const leaseSec = this.numericLimit(account.plan, 'sync.lease.sec', now, settings);
    const leaseId = crypto.randomUUID();
    this.shardLeases.set(name, { leaseId, resId: reserved.data.resId, currentRev, expiresAt: now + leaseSec * 1000 });
    return {
      ok: true,
      data: { leaseId, resId: reserved.data.resId, driveFileId: stored?.driveFileId ?? null, currentRev },
    };
  }

  commitShardWrite(
    reference: SessionReference,
    ctx: Ctx,
    input: { leaseId: string; resId: string; name: string; driveFileId: string; sizeBytes: number },
  ): LedgerReply<{ rev: number; revision: number }> {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const active = this.shardLeases.get(input.name);
    if (!active || active.leaseId !== input.leaseId) return { ok: false, error: { code: 'conflict', rev: this.shards.get(input.name)?.rev ?? 0 } };
    this.shardLeases.delete(input.name);
    const committed = this.shards.commit(input.name, input.driveFileId, active.currentRev, input.sizeBytes, now);
    this.commit(ctx, input.resId, { driveUnits: 50, bytes: input.sizeBytes });
    return { ok: true, data: committed };
  }

  releaseShardLease(reference: SessionReference, name: string, leaseId: string): LedgerReply<void> {
    if (!this.authorized(reference, Date.now())) return fail('session_revoked');
    const active = this.shardLeases.get(name);
    if (active && active.leaseId === leaseId) this.shardLeases.delete(name);
    return { ok: true, data: undefined };
  }

  getBooksFolder(reference: SessionReference): LedgerReply<string | null> {
    if (!this.authorized(reference, Date.now())) return fail('session_revoked');
    const row = this.sql.exec<{ books_folder_id: string | null }>('SELECT books_folder_id FROM account WHERE id = 1').toArray()[0];
    return { ok: true, data: row?.books_folder_id ?? null };
  }

  setBooksFolder(reference: SessionReference, folderId: string): LedgerReply<void> {
    if (!this.authorized(reference, Date.now())) return fail('session_revoked');
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(folderId)) return fail('bad_request');
    this.sql.exec('UPDATE account SET books_folder_id = ? WHERE id = 1', folderId);
    return { ok: true, data: undefined };
  }

  private recordBudgetHit(account: Account, observation: BudgetObservation, op: string, now: number, settings: ControlSnapshot) {
    const day = utcDay(now);
    this.usage.recordHit(day, observation.key);
    this.protection.hit(account, observation, op, now, this.usage.dailyTotals(day),
      key => this.numericLimit(account.plan, key, now, settings));
  }

  private nominalBudgetLimit(account: Account, key: LimitKey, now: number, settings: ControlSnapshot) {
    const normal = this.numericLimit(account.plan, key, now, settings);
    return account.state === 'throttled' ? Math.floor(normal / 2) : normal;
  }

  private budgetLimit(account: Account, key: LimitKey, now: number, settings: ControlSnapshot) {
    const normal = this.nominalBudgetLimit(account, key, now, settings);
    if (account.state === 'throttled') return normal;
    const overage = ('usage.overage.' + key) as LimitKey;
    if (!Object.hasOwn(limits, overage)) return normal;
    const definition = limits[key];
    if (definition.type !== 'integer') return normal;
    return Math.min(definition.max, Math.floor(normal * (100 + this.numericLimit(account.plan, overage, now, settings)) / 100));
  }

  private featureDenied(account: Account, feature: SwitchKey | undefined, settings: ControlSnapshot, now: number) {
    const state = { state: account.state, until: account.state_until, reason: account.state_reason, plan: account.plan };
    return featureError(state, feature, settings, now, feature && this.override(feature, now));
  }

  private recordFree(day: string, key: 'syncChecks' | 'otherRequests') {
    if (this.maintenance && this.usage.startFreeDay(day, key)) return;
    const row = this.freeRequests.get(day) ?? {};
    row[key] = (row[key] ?? 0) + 1;
    this.freeRequests.set(day, row);
  }

  private usageCommand<T>(operation: () => T): LedgerReply<T> {
    try {
      const data = this.ctx.storage.transactionSync(() => {
        const result = operation();
        this.usage.recordFree(this.freeRequests);
        this.maintenance?.schedule();
        return result;
      });
      this.freeRequests.clear();
      return { ok: true, data };
    } catch (error) {
      if (error instanceof LedgerFailure) return { ok: false, error: error.detail };
      throw error;
    }
  }

  signOut(reference: SessionReference, all: boolean): LedgerReply<void> {
    const now = Date.now();
    if (!this.authorized(reference, now)) return fail('session_revoked');
    this.ctx.storage.transactionSync(() => {
      if (all) {
        this.sql.exec("UPDATE sessions SET revoked_at = ?, revoke_reason = 'signed_out_all' WHERE revoked_at IS NULL", now);
        this.recent.clear();
      } else {
        this.revokeSession(reference.sid, now);
      }
      this.maintenance?.schedule();
    });
    return { ok: true, data: undefined };
  }

  revokeDevice(reference: SessionReference, targetSid: string): LedgerReply<void> {
    const now = Date.now();
    if (!this.authorized(reference, now)) return fail('session_revoked');
    if (!isSessionId(targetSid) || !this.session(targetSid)) return fail('not_found');
    this.ctx.storage.transactionSync(() => {
      this.revokeSession(targetSid, now);
      this.maintenance?.schedule();
    });
    return { ok: true, data: undefined };
  }

  deleteAccount(reference: SessionReference, wipe: boolean): LedgerReply<{ id: string }> {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      const account = this.authorized(reference, now);
      if (!account) return fail('session_revoked');
      if (!this.maintenance || this.deletion.revocationPending()) return fail('busy');
      if (wipe && !this.deletion.grantSupportsWipe()) return fail('bad_request');
      const ticket = this.eventId(now);
      this.sql.exec("UPDATE account SET state='deleting', state_until=NULL, state_reason='reader_requested' WHERE id=1");
      this.sql.exec("UPDATE sessions SET revoked_at=?, revoke_reason='deleted' WHERE revoked_at IS NULL", now);
      this.deletion.start(ticket, wipe, now);
      this.maintenance.schedule();
      this.recent.clear();
      return { ok: true, data: { id: ticket } };
    });
  }

  admin(command: ReaderCommand, delivery: AdminDelivery): LedgerReply<{ accountId: string }> {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const account = this.account();
      if (!account || account.state === 'deleting' || (delivery.signedAt + 1) * 1000 <= account.created_at) return fail('not_found');
      if ((command.kind === 'entitlement' || command.kind === 'access') && command.accountId !== account.account_id) return fail('not_found');
      this.sql.exec('DELETE FROM admin_deliveries WHERE expires_at < ?', delivery.now);
      if (command.kind === 'plan') {
        const managed = this.sql.exec<{ revision: number }>('SELECT revision FROM entitlement_snapshot WHERE account_id=?', account.account_id).toArray()[0];
        // A managed account never acknowledges an unversioned plan change.
        if (managed) return { ok: false, error: { code: 'conflict', rev: managed.revision } };
      }
      if (command.kind !== 'entitlement' && command.kind !== 'access' && this.sql.exec('SELECT 1 FROM admin_deliveries WHERE id=?', delivery.id).toArray().length) {
        return { ok: true, data: { accountId: account.account_id } };
      }
      switch (command.kind) {
        case 'plan':
          this.sql.exec('UPDATE account SET plan=?, plan_until=? WHERE id=1', command.plan, command.until);
          break;
        case 'entitlement': {
          const previous = this.sql.exec<{ revision: number; plan: Plan; plan_until: number | null }>(
            'SELECT revision, plan, plan_until FROM entitlement_snapshot WHERE account_id=?', account.account_id).toArray()[0];
          if (previous && command.revision <= previous.revision) {
            if (command.revision === previous.revision && command.plan === previous.plan && command.until === previous.plan_until) {
              return { ok: true, data: { accountId: account.account_id } };
            }
            return { ok: false, error: { code: 'conflict', rev: previous.revision } };
          }
          this.sql.exec(`
            INSERT INTO entitlement_snapshot(account_id, revision, plan, plan_until) VALUES (?,?,?,?)
            ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision, plan=excluded.plan, plan_until=excluded.plan_until
          `, account.account_id, command.revision, command.plan, command.until);
          this.sql.exec('UPDATE account SET plan=?, plan_until=? WHERE id=1', command.plan, command.until);
          break;
        }
        case 'access': {
          const previous = this.sql.exec<{ revision: number; blocked: number }>(
            'SELECT revision, blocked FROM admin_access_snapshot WHERE account_id=?', account.account_id).toArray()[0];
          if (previous && command.revision <= previous.revision) {
            if (command.revision === previous.revision && Number(command.blocked) === previous.blocked) {
              return { ok: true, data: { accountId: account.account_id } };
            }
            return { ok: false, error: { code: 'conflict', rev: previous.revision } };
          }
          this.sql.exec(
            'INSERT INTO admin_access_snapshot(account_id, revision, blocked) VALUES (?,?,?) ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision, blocked=excluded.blocked',
            account.account_id, command.revision, Number(command.blocked));
          const updated = this.account()!;
          if (updated.state !== account.state) {
            this.protection.enqueue(account, now, { kind: 'account.state', from: account.state, to: updated.state,
              until: updated.state_until, reason: 'admin_access' });
          }
          break;
        }
        case 'limits':
          for (const [key, value] of Object.entries(command.overrides)) {
            this.sql.exec(`INSERT INTO overrides (key,value,reason,set_by,set_at,expires_at) VALUES (?,?,?,'control-plane',?,NULL)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, reason=excluded.reason, set_by=excluded.set_by,
              set_at=excluded.set_at, expires_at=NULL`, key, JSON.stringify(value), command.reason, now);
          }
          break;
        case 'state': {
          const managed = this.sql.exec<{ revision: number }>('SELECT revision FROM admin_access_snapshot WHERE account_id=?', account.account_id).toArray()[0];
          if (managed) return { ok: false, error: { code: 'conflict', rev: managed.revision } };
          if (command.state === 'blocked') {
            if (!this.maintenance && this.sql.exec('SELECT 1 FROM google_grant').toArray().length) return fail('busy');
            this.revokeAdminSessions(now);
            this.deletion.enqueueBlockRevocation(now);
          }
          this.sql.exec(`UPDATE account SET state=?, state_until=?, state_reason=?, ladder_hour=NULL,
            ladder_events=0 WHERE id=1`, command.state, command.until, command.reason);
          if (command.state !== account.state || command.until !== account.state_until) {
            this.protection.enqueue(account, now, { kind: 'account.state', from: account.state, to: command.state,
              until: command.until, reason: command.reason });
          }
          break;
        }
        case 'sessions/revoke':
          this.revokeAdminSessions(now);
          break;
      }
      this.sql.exec('INSERT INTO admin_deliveries VALUES (?,?)', delivery.id, delivery.expiresAt);
      this.maintenance?.schedule();
      return { ok: true, data: { accountId: account.account_id } };
    });
  }

  customerUsage(accountId: string) {
    const account = this.account();
    if (!account || account.account_id !== accountId || account.state === 'deleting') return null;
    const now = Date.now();
    const usage = this.usage.view(now, this.freeRequests);
    return { accountId, asOf: now, today: usage.today, week: usage.week, month: usage.month };
  }

  summary() {
    const account = this.account();
    if (!account) return null;
    const now = Date.now();
    return readSummary(this.sql, account, this.usage.view(now, this.freeRequests), now);
  }

  exportState() {
    const account = this.account();
    if (!account || account.state === 'deleting') return null;
    this.ctx.storage.transactionSync(() => {
      this.usage.recordFree(this.freeRequests);
      this.maintenance?.schedule();
    });
    this.freeRequests.clear();
    return exportLedger(this.sql, account, this.usage, Date.now());
  }

  private revokeAdminSessions(now: number) {
    this.sql.exec("UPDATE sessions SET revoked_at=?, revoke_reason='admin' WHERE revoked_at IS NULL", now);
    this.recent.clear();
  }

  private revokeSession(sid: string, now: number) {
    this.sql.exec("UPDATE sessions SET revoked_at = ?, revoke_reason = 'signed_out' WHERE sid = ? AND revoked_at IS NULL",
      now, sid);
    this.recent.delete(sid);
  }

  private pruneRetries(now: number) {
    for (const [sid, retry] of this.recent) if (retry.deadline <= now) this.recent.delete(sid);
  }

  private account() {
    return this.sql.exec<Account>(
      `SELECT a.account_id, rk, email, name, picture, created_at,
        CASE WHEN plan_until <= ? THEN 'free' ELSE plan END AS plan,
        CASE WHEN hold.blocked=1 AND a.state<>'deleting' THEN 'blocked' ELSE a.state END AS state,
        CASE WHEN hold.blocked=1 AND a.state<>'deleting' THEN NULL ELSE a.state_until END AS state_until,
        CASE WHEN hold.blocked=1 AND a.state<>'deleting' THEN 'admin_access' ELSE a.state_reason END AS state_reason,
        ladder_hour, ladder_events, flagged_at FROM account a
        LEFT JOIN admin_access_snapshot hold ON hold.account_id=a.account_id WHERE a.id=1`,
      Date.now(),
    ).toArray()[0];
  }

  private session(sid: string) {
    return this.sql.exec<Session>(`
      SELECT sid, install_id, platform, refresh_hash, prev_refresh_hash, last_used_at, expires_at, revoked_at
      FROM sessions WHERE sid = ?
    `, sid).toArray()[0];
  }

  private authorized(reference: SessionReference, now: number) {
    const account = this.liveAccount(reference.sid, reference.iid, now);
    return account?.account_id === reference.sub ? account : undefined;
  }

  private liveAccount(sid: string, installId: string, now: number) {
    const account = this.account();
    const row = this.session(sid);
    if (!account || account.rk !== this.ctx.id.name || account.state === 'deleting'
      || !live(row, now) || row.install_id !== installId) return undefined;
    if (protectionExpired(account.state, account.state_until, now)) {
      this.ctx.storage.transactionSync(() => {
        this.protection.expire(account, now);
        this.maintenance?.schedule();
      });
      return { ...account, state: 'active' as const, state_until: null, state_reason: null, ladder_hour: null, ladder_events: 0 };
    }
    return account;
  }

  private override(key: keyof typeof limits, now: number) {
    const row = this.sql.exec<{ value: string }>(
      'SELECT value FROM overrides WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)', key, now,
    ).toArray()[0];
    return row && parseOverride(row.value);
  }

  private numericLimit(plan: Plan, key: LimitKey, now: number, settings: ControlSnapshot): number {
    return Number(resolveLimit(key, plan, settings, this.override(key, now)));
  }

  private result(account: Account, sid: string, token: string, now: number, settings: ControlSnapshot): SessionResult {
    const issuedAt = Math.floor(now / 1000) * 1000;
    return {
      sid, accountId: account.account_id, plan: account.plan, refreshToken: token, issuedAt,
      accessExpiresAt: issuedAt + this.numericLimit(account.plan, 'session.accessTtlSec', now, settings) * 1000,
      idleDays: this.numericLimit(account.plan, 'session.idleDays', now, settings),
    };
  }

  private eventId(now: number) {
    return encode32(this.crypto.randomBytes(10), 26, BigInt(now));
  }
}

function parseOverride(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function fail(error: 'session_revoked' | 'bad_request' | 'consent_required' | 'not_found' | 'busy' | 'reauth_required' | 'google_error'): { ok: false; error: { code: typeof error } } {
  return { ok: false, error: { code: error } };
}

function live(row: Session | undefined, now: number): row is Session {
  return !!row && row.revoked_at === null && row.expires_at > now;
}

function equalHash(stored: ArrayBuffer | null, digest: Uint8Array): boolean {
  if (stored?.byteLength !== digest.byteLength) return false;
  let mismatch = 0;
  const bytes = new Uint8Array(stored);
  for (let i = 0; i < digest.length; i++) mismatch |= bytes[i] ^ digest[i];
  return mismatch === 0;
}

function encode32(bytes: Uint8Array, width: number, high = 0n) {
  let n = high;
  for (const byte of bytes) n = (n << 8n) | BigInt(byte);
  let output = '';
  for (let i = 0; i < width; i++) {
    output = crockford[Number(n & 31n)] + output;
    n >>= 5n;
  }
  return output;
}
