import { DurableObject } from 'cloudflare:workers';
import { base64url } from 'jose';
import { limits } from '@iqra/contracts/limits';
import type { AccountState, DeviceInfo, GatewayEvent, MeView, Plan, SignInInput } from '../../../core/types';
import { isReaderKey, isSessionId, parseRefreshToken, RefreshTokens } from '../../../core/sessions/refresh-token';
import { WebCrypto } from '../../crypto/web-crypto';
import { migrate } from './migrations';
import type { LedgerReply, SessionReference, SessionResult } from './session-ledger';

const dayMs = 86_400_000;
const retryWindowMs = 10_000;
const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

type Account = {
  account_id: string; rk: string; email: string; name: string | null; picture: string | null;
  plan: Plan; state: AccountState; state_until: number | null;
};

type Session = {
  sid: string; install_id: string; platform: DeviceInfo['platform']; refresh_hash: ArrayBuffer;
  prev_refresh_hash: ArrayBuffer | null; last_used_at: number; expires_at: number; revoked_at: number | null;
};

type Retry = { priorHash: ArrayBuffer; deadline: number; session: SessionResult };
type Limit = 'session.maxDevices' | 'session.idleDays' | 'session.accessTtlSec';

export class ReaderLedger extends DurableObject<unknown> {
  private readonly sql = this.ctx.storage.sql;
  private readonly crypto = new WebCrypto(new Map());
  private readonly tokens = new RefreshTokens(this.crypto);
  private readonly recent = new Map<string, Retry>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    migrate(ctx.storage);
  }

  async signIn(rk: string, input: SignInInput): Promise<LedgerReply<SessionResult>> {
    if (!isReaderKey(rk) || this.ctx.id.name !== rk) return fail('bad_request');
    const sid = 's_' + encode32(this.crypto.randomBytes(5), 8);
    const credential = await this.tokens.issue(rk, sid);
    const hash = Uint8Array.from(credential.hash).buffer;
    const grant = input.grant;
    const sealed = grant && Uint8Array.from(base64url.decode(grant.refreshEnc)).buffer;
    const now = Date.now();
    this.pruneRetries(now);
    return this.ctx.storage.transactionSync(() => {
      const current = this.account();
      if (current?.state === 'deleting') return fail('session_revoked');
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
        const id = encode32(this.crypto.randomBytes(10), 26, BigInt(now));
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
      const max = this.limit(account.plan, 'session.maxDevices', now);
      this.sql.exec(`
        UPDATE sessions SET revoked_at = ?, revoke_reason = 'device_limit' WHERE sid IN (
          SELECT sid FROM sessions WHERE revoked_at IS NULL AND expires_at > ?
          ORDER BY last_used_at DESC, created_at DESC, sid LIMIT -1 OFFSET ?
        )
      `, now, now, max - 1);

      const session = this.result(account, sid, credential.token, now);
      this.sql.exec(`
        INSERT INTO sessions (sid, install_id, platform, app_version, refresh_hash, created_at, last_used_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, sid, input.device.installId, input.device.platform, input.device.appVersion ?? '', hash, now, now,
      now + session.idleDays * dayMs);
      return { ok: true, data: session };
    });
  }

  async refresh(rk: string, token: string, device: DeviceInfo): Promise<LedgerReply<SessionResult>> {
    const parts = parseRefreshToken(token);
    if (!parts || parts.rk !== rk || this.ctx.id.name !== rk) return fail('session_revoked');
    const [hash, next] = await Promise.all([this.tokens.hash(token), this.tokens.issue(rk, parts.sid)]);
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
        revoked = true;
        return fail('session_revoked');
      }
      if (!sameDevice || !equalHash(row.refresh_hash, hash)) return fail('session_revoked');

      const session = this.result(account, row.sid, next.token, now);
      this.sql.exec(`
        UPDATE sessions SET prev_refresh_hash = refresh_hash, refresh_hash = ?, app_version = ?,
          last_used_at = ?, expires_at = ? WHERE sid = ?
      `, Uint8Array.from(next.hash).buffer, device.appVersion ?? '', now, now + session.idleDays * dayMs, row.sid);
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

  me(reference: SessionReference): LedgerReply<MeView> {
    const now = Date.now();
    const account = this.authorized(reference, now);
    if (!account) return fail('session_revoked');
    const idle = this.limit(account.plan, 'session.idleDays', now);
    this.sql.exec('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE sid = ?',
      now, now + idle * dayMs, reference.sid);
    const devices = this.sql.exec<Pick<Session, 'sid' | 'platform' | 'last_used_at'>>(`
      SELECT sid, platform, last_used_at FROM sessions WHERE revoked_at IS NULL AND expires_at > ?
      ORDER BY last_used_at DESC, sid
    `, now).toArray().map(({ sid, platform, last_used_at }) => ({
      sid, platform, lastUsedAt: last_used_at, current: sid === reference.sid,
    }));
    return { ok: true, data: {
      account: { id: account.account_id, email: account.email, name: account.name, picture: account.picture },
      plan: account.plan, state: account.state, until: account.state_until, devices, usageToday: {}, usageMonth: {},
      limits: {
        ...Object.fromEntries(Object.entries(limits).map(([key, definition]) => {
          const value = definition.defaults[account.plan];
          return [key, typeof value === 'object' ? [...value] : value];
        })),
        'session.maxDevices': this.limit(account.plan, 'session.maxDevices', now),
        'session.idleDays': idle,
        'session.accessTtlSec': this.limit(account.plan, 'session.accessTtlSec', now),
      },
    } };
  }

  signOut(reference: SessionReference, all: boolean): LedgerReply<void> {
    const now = Date.now();
    if (!this.authorized(reference, now)) return fail('session_revoked');
    if (all) {
      this.sql.exec("UPDATE sessions SET revoked_at = ?, revoke_reason = 'signed_out_all' WHERE revoked_at IS NULL", now);
      this.recent.clear();
    } else {
      this.revokeSession(reference.sid, now);
    }
    return { ok: true, data: undefined };
  }

  revokeDevice(reference: SessionReference, targetSid: string): LedgerReply<void> {
    const now = Date.now();
    if (!this.authorized(reference, now)) return fail('session_revoked');
    if (!isSessionId(targetSid) || !this.session(targetSid)) return fail('not_found');
    this.revokeSession(targetSid, now);
    return { ok: true, data: undefined };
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
    return this.sql.exec<Account>('SELECT account_id, rk, email, name, picture, plan, state, state_until FROM account WHERE id = 1').toArray()[0];
  }

  private session(sid: string) {
    return this.sql.exec<Session>(`
      SELECT sid, install_id, platform, refresh_hash, prev_refresh_hash, last_used_at, expires_at, revoked_at
      FROM sessions WHERE sid = ?
    `, sid).toArray()[0];
  }

  private authorized(reference: SessionReference, now: number) {
    const account = this.account();
    const row = this.session(reference.sid);
    return account?.account_id === reference.sub && account.state !== 'deleting'
      && live(row, now) && row.install_id === reference.iid ? account : undefined;
  }

  private limit(plan: Plan, key: Limit, now: number) {
    const spec = limits[key];
    const row = this.sql.exec<{ value: string }>(
      'SELECT value FROM overrides WHERE key = ? AND (expires_at IS NULL OR expires_at > ?)', key, now,
    ).toArray()[0];
    const value = row && Number(row.value);
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= spec.min && value <= spec.max
      ? value : spec.defaults[plan];
  }

  private result(account: Account, sid: string, token: string, now: number): SessionResult {
    const issuedAt = Math.floor(now / 1000) * 1000;
    return {
      sid, accountId: account.account_id, plan: account.plan, refreshToken: token, issuedAt,
      accessExpiresAt: issuedAt + this.limit(account.plan, 'session.accessTtlSec', now) * 1000,
      idleDays: this.limit(account.plan, 'session.idleDays', now),
    };
  }
}

function fail(error: 'session_revoked' | 'bad_request' | 'consent_required' | 'not_found'): { ok: false; error: { code: typeof error } } {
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
