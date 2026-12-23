import type { operations as Gateway } from '@iqra/contracts/gateway-public';
import type { operations as Internal } from '@iqra/contracts/gateway-internal';
import type { operations as ControlPlane } from '@iqra/contracts/control-plane-internal';
import type { components } from '@iqra/contracts/gateway-public';
import type { LimitKey } from '@iqra/contracts/limits';

type Schemas = components['schemas'];
export type Rk = string;
export type Plan = 'free' | 'subscriber';
export type AccountState = 'active' | 'throttled' | 'suspended' | 'blocked' | 'deleting';

export type Ctx = {
  sid: string;
  installId: string;
  requestId: string;
  limitsVersion: number;
  now: number;
};

export type LedgerError =
  | { code: 'session_revoked' | 'token_expired' | 'reauth_required' | 'consent_required' | 'bad_request' }
  | { code: 'account_suspended'; until: number | null; reasonCode: string }
  | { code: 'feature_disabled'; retryAfterSec: number }
  | { code: 'rate_limited'; limit: LimitKey; retryAfterSec: number }
  | { code: 'conflict'; rev: number }
  | { code: 'shard_locked'; retryAfterSec: number }
  | { code: 'reset_required' | 'not_found' | 'busy' | 'google_error' }
  | { code: 'too_large'; maxBytes: number };

export class LedgerFailure extends Error {
  constructor(readonly detail: LedgerError) {
    super(detail.code);
    this.name = 'LedgerFailure';
  }
}

export type DeviceInfo = { installId: string; platform: 'web' | 'android'; appVersion?: string };
export type Profile = Schemas['Account'];
export type GoogleToken = { accessToken: string; expiresAt: number };
export type GoogleGrant = {
  refreshEnc: string;
  keyVersion: number;
  scopes: string;
  status: 'ok' | 'invalid';
  cached?: GoogleToken;
};
export type SignInInput = {
  profile: Profile;
  device: DeviceInfo;
  grant?: GoogleGrant;
  installHash: string;
  netHash: string | null;
};
export type RefreshResult = { sid: string; refreshToken: string; accessExpiresAt: number };
export type SignInResult = RefreshResult & { accountId: string; plan: Plan };
export type MeView = Gateway['getMe']['responses'][200]['content']['application/json'];
export type SyncState = Gateway['getSyncState']['responses'][200]['content']['application/json'];
export type LedgerExportV1 = Internal['exportLedger']['responses'][200]['content']['application/json'];
export type GatewayEvent = ControlPlane['ingestEvents']['requestBody']['content']['application/json']['messages'][number];
export type ReadingOperation = Schemas['ReadingOperation'];
export type ReadingRecord = Schemas['ReadingRecord'];
export type ReadingChange = Schemas['Change'];
export type ChangePage = Schemas['ChangePage'];
export type BootstrapPage = Schemas['BootstrapPage'];
export type AppendResult = Gateway['appendReadingChanges']['responses'][200]['content']['application/json'];
export type Cursor = string;

export type Actual = { driveUnits: number; bytes: number };
export type CostedOp = {
  kind: 'shard.read' | 'shard.write' | 'reading.checkpoint' | 'book.download' | 'book.restore' | 'book.upload' | 'calendar';
  estimate: Actual;
};
export type Reservation = { resId: string; estimate: Actual };
export type Lease = { leaseId: string; expiresAt: number; reservation: Reservation };
export type ShardRead = { fileId: string; rev: number; size: number; reservation: Reservation };
export type ShardCommit = { name: string; leaseId: string; baseRev: number; newFileId: string; size: number };
export type ShardCommitted = { rev: number; revision: number; oldFileId?: string };
export type DeletionTicket = { id: string };

export type AdminCommand =
  | { kind: 'plan'; plan: Plan; until: number | null }
  | { kind: 'state'; state: 'active' | 'suspended' | 'blocked'; until: number | null; reason: string }
  | { kind: 'overrides'; values: Partial<Record<LimitKey, number>>; reason: string }
  | { kind: 'revoke' }
  | { kind: 'usage-seed'; days: { day: string; driveUnits: number; downBytes: number }[] };
export type AdminResult = { accountId: string };

export type Checkpoint = { jobId: string; targetRev: number; previousManifest: string | null };
export type CheckpointResult = { jobId: string; targetRev: number; manifestId: string };
