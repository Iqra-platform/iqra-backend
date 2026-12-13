import { base64url } from 'jose';
import type { operations } from '@iqra/contracts/gateway-internal';
import type { LedgerExportV1 } from '../../../core/types';
import type { SqliteUsage } from './usage-repository';

type Summary = operations['readLedger']['responses'][200]['content']['application/json'];
type Account = { account_id: string; rk: string; created_at: number; plan: Summary['plan']; state: Summary['state'] };
type ExportGrant = NonNullable<LedgerExportV1['googleGrant']>;
type ExportSession = LedgerExportV1['sessions'][number];

export function readSummary(sql: SqlStorage, account: Account, usage: ReturnType<SqliteUsage['view']>, now: number): Summary {
  const devices = sql.exec<Summary['devices'][number]>(`
    SELECT sid, platform, last_used_at AS lastUsedAt FROM sessions
    WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_used_at DESC, sid
  `, now).toArray();
  const recentEvents = sql.exec<{ kind: string; created_at: number; payload: string }>(`
    SELECT kind, created_at, payload FROM outbox ORDER BY created_at DESC, id DESC LIMIT 20
  `).toArray().map(row => {
    const { reason } = JSON.parse(row.payload) as { reason?: string };
    return { at: row.created_at, kind: row.kind, ...(reason ? { reason } : {}) };
  });
  return { state: account.state, plan: account.plan, devices, usageToday: usage.today, usage7Days: usage.week,
    usageMonth: usage.month, recentEvents };
}

export function exportLedger(sql: SqlStorage, account: Account, usage: SqliteUsage, now: number): LedgerExportV1 {
  const grant = sql.exec<Omit<ExportGrant, 'refreshEnc'> & { refresh_enc: ArrayBuffer }>(`
    SELECT refresh_enc, key_version AS keyVersion, scopes, status FROM google_grant WHERE id=1
  `).toArray()[0];
  const sessions = sql.exec<Omit<ExportSession, 'refreshHash'> & { refresh_hash: ArrayBuffer }>(`
    SELECT sid, install_id AS installId, platform, refresh_hash, expires_at AS expiresAt FROM sessions ORDER BY sid
  `).toArray().map(({ refresh_hash, ...session }) => ({
    ...session, refreshHash: Array.from(new Uint8Array(refresh_hash), byte => byte.toString(16).padStart(2, '0')).join(''),
  }));
  return {
    format: 'iqra.ledger-export', v: 1, exportedAt: now,
    account: { accountId: account.account_id, rk: account.rk, plan: account.plan, state: account.state, createdAt: account.created_at },
    googleGrant: grant ? { refreshEnc: base64url.encode(new Uint8Array(grant.refresh_enc)), keyVersion: grant.keyVersion,
      scopes: grant.scopes, status: grant.status } : null,
    sessions,
    shards: sql.exec<LedgerExportV1['shards'][number]>(`
      SELECT name, drive_file_id AS driveFileId, rev, size FROM shards ORDER BY name
    `).toArray(),
    usageDays: usage.history(),
    restoreGrants: sql.exec('SELECT install_id AS installId, window_start AS windowStart, bytes_used AS bytesUsed FROM restore_grants ORDER BY install_id').toArray(),
    overrides: sql.exec<{ key: string; value: string; reason: string; expiresAt: number | null }>(
      'SELECT key, value, reason, expires_at AS expiresAt FROM overrides ORDER BY key').toArray()
      .map(row => ({ ...row, value: JSON.parse(row.value) })),
    outbox: sql.exec<{ payload: string }>('SELECT payload FROM outbox ORDER BY created_at, id').toArray()
      .map(({ payload }) => JSON.parse(payload)),
  };
}

