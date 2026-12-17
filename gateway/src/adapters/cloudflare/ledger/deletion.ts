import { base64url } from 'jose';
import { retryDelay } from '../../../core/reporting';
import type { GatewayEvent } from '../../../core/types';
import type { OAuthClient } from '../../../ports/services';
import { WebCrypto } from '../../crypto/web-crypto';
import { GoogleAppDataDeletion } from '../../google/app-data-deletion';
import { GoogleOAuth } from '../../google/oauth';

type Task = {
  ticket: string; wipe: number; stage: 'wipe' | 'revoke' | 'event' | 'erase';
  attempts: number; next_at: number; requested_at: number;
};

type Grant = { refresh_enc: ArrayBuffer; key_version: number; scopes: string; status: string };
type Reader = { rk: string; account_id: string };
type Options = {
  storage: DurableObjectStorage;
  provider: () => Promise<{ oauth: Pick<OAuthClient, 'refresh' | 'revoke'>; crypto: Pick<WebCrypto, 'open'>; drive: Pick<GoogleAppDataDeletion, 'wipe'> }>;
  account: () => Reader | undefined;
  now?: () => number;
};

export type ProviderEnv = { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string; TOKEN_KEY_v1?: string };
const appDataScopes = new Set(['https://www.googleapis.com/auth/drive.appdata', 'https://www.googleapis.com/auth/drive.appfolder']);

export class AccountDeletion {
  private readonly sql: SqlStorage;
  private readonly now: () => number;

  constructor(private readonly options: Options) {
    this.sql = options.storage.sql;
    this.now = options.now ?? Date.now;
  }

  grantSupportsWipe() {
    const grant = this.grant();
    return grant?.status === 'ok' && grant.scopes.split(/\s+/).some(scope => appDataScopes.has(scope));
  }

  // Called in the transaction that marks the account deleting.
  start(ticket: string, wipe: boolean, now: number) {
    this.sql.exec('INSERT INTO deletion_job VALUES (1, ?, ?, ?, 0, ?, ?)',
      ticket, Number(wipe), wipe ? 'wipe' : 'revoke', now, now);
  }

  enqueueBlockRevocation(now: number) {
    if (this.grant()) this.sql.exec('INSERT OR IGNORE INTO blocked_grant_revocation VALUES (1, 0, ?)', now);
  }

  revocationPending() {
    return !!this.sql.exec('SELECT 1 FROM blocked_grant_revocation').toArray().length;
  }

  deleteInProgress() {
    return !!this.job();
  }

  nextWake() {
    const job = this.job();
    // Event delivery is scheduled by the shared outbox.
    return job ? (job.stage === 'event' ? null : job.next_at)
      : this.sql.exec<{ next_at: number }>('SELECT next_at FROM blocked_grant_revocation').toArray()[0]?.next_at ?? null;
  }

  private job() {
    return this.sql.exec<Task>('SELECT * FROM deletion_job').toArray()[0];
  }

  private grant() {
    return this.sql.exec<Grant>('SELECT refresh_enc, key_version, scopes, status FROM google_grant WHERE id=1').toArray()[0];
  }

  async run() {
    const now = this.now();
    const job = this.job();
    const grant = this.grant();
    if (!job) {
      const block = this.sql.exec<{ attempts: number; next_at: number }>('SELECT * FROM blocked_grant_revocation').toArray()[0];
      if (!block || block.next_at > now) return;
      try {
        if (grant) await this.revoke(grant);
        this.options.storage.transactionSync(() => {
          this.sql.exec('DELETE FROM google_grant');
          this.sql.exec('DELETE FROM blocked_grant_revocation');
        });
      } catch {
        this.sql.exec('UPDATE blocked_grant_revocation SET attempts=attempts+1, next_at=?', this.now() + retryDelay(block.attempts));
      }
      return;
    }
    if (job.next_at > now || job.stage === 'event' || job.stage === 'erase') return;
    try {
      if (job.stage === 'wipe') {
        if (!grant) throw new Error('Missing Drive grant for requested wipe');
        const provider = await this.options.provider();
        const token = await provider.oauth.refresh(await unwrapGrant(provider.crypto, grant));
        if (!await provider.drive.wipe(token)) {
          this.sql.exec('UPDATE deletion_job SET attempts=0, next_at=?', this.now() + 1000);
          return;
        }
        this.sql.exec("UPDATE deletion_job SET stage='revoke', attempts=0, next_at=?", this.now());
      }
      if (grant) await this.revoke(grant);
      this.options.storage.transactionSync(() => {
        const reader = this.options.account();
        if (!reader) throw new Error('Missing account for deletion');
        const at = this.now();
        const event: GatewayEvent = {
          id: job.ticket, v: 1, kind: 'account.deleted', at, rk: reader.rk, accountId: reader.account_id,
          deletedAt: at, wipeAppData: !!job.wipe,
        };
        this.sql.exec('DELETE FROM google_grant');
        this.sql.exec('DELETE FROM blocked_grant_revocation');
        this.sql.exec("UPDATE deletion_job SET stage='event', attempts=0, next_at=?", at);
        this.sql.exec('INSERT INTO outbox (id, kind, payload, created_at, next_at) VALUES (?, ?, ?, ?, ?)',
          event.id, event.kind, JSON.stringify(event), at, at);
      });
    } catch {
      const current = this.job();
      this.sql.exec('UPDATE deletion_job SET attempts=attempts+1, next_at=?', this.now() + retryDelay(current?.attempts ?? 0));
    }
  }

  canDeliver(id: string) {
    const job = this.job();
    if (job?.ticket !== id) return true;
    return !this.sql.exec('SELECT 1 FROM outbox WHERE id <> ? LIMIT 1', id).toArray().length;
  }

  deferEvent() {
    const job = this.job();
    if (job?.stage !== 'event') return;
    this.sql.exec('UPDATE outbox SET next_at = max(next_at, (SELECT min(next_at) FROM outbox WHERE id <> ?)) WHERE id = ? AND EXISTS (SELECT 1 FROM outbox WHERE id <> ?)',
      job.ticket, job.ticket, job.ticket);
  }

  acknowledge(id: string, now: number) {
    this.sql.exec("UPDATE deletion_job SET stage='erase', next_at=? WHERE ticket=? AND stage='event'", now, id);
  }

  readyToErase() {
    return this.job()?.stage === 'erase';
  }

  private async revoke(grant: Grant) {
    const provider = await this.options.provider();
    await provider.oauth.revoke(await unwrapGrant(provider.crypto, grant));
  }
}

export async function deletionProvider(env: ProviderEnv) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.TOKEN_KEY_v1) {
    throw new Error('Missing account deletion provider settings');
  }
  const bytes = Uint8Array.from(base64url.decode(env.TOKEN_KEY_v1));
  if (bytes.byteLength !== 32) throw new Error('Invalid account deletion encryption key');
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']);
  return {
    oauth: new GoogleOAuth({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }),
    crypto: new WebCrypto(new Map([[1, key]])),
    drive: new GoogleAppDataDeletion(),
  };
}

async function unwrapGrant(crypto: Pick<WebCrypto, 'open'>, grant: Grant) {
  return new TextDecoder('utf-8', { fatal: true }).decode(await crypto.open(new Uint8Array(grant.refresh_enc), grant.key_version));
}

export async function refreshAppDataGrant(sql: SqlStorage, env: ProviderEnv) {
  const grant = sql.exec<Grant>('SELECT refresh_enc,key_version,scopes,status FROM google_grant WHERE id=1').toArray()[0];
  if (!grant || grant.status !== 'ok' || !grant.scopes.split(/\s+/).some(scope => appDataScopes.has(scope))) {
    throw new Error('Missing Drive app data grant');
  }
  const { oauth, crypto } = await deletionProvider(env);
  return oauth.refresh(await unwrapGrant(crypto, grant));
}
