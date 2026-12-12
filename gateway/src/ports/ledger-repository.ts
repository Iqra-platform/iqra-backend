import type {
  AccountState, Actual, CostedOp, DeviceInfo, GatewayEvent, GoogleGrant, Plan, Profile,
  ReadingChange, ReadingRecord,
} from '../core/types';
import type { LimitKey } from '@iqra/contracts/limits';

export type AccountRow = {
  profile: Profile;
  plan: Plan;
  state: AccountState;
  until: number | null;
  reasonCode: string;
  createdAt: number;
};

export type SessionRow = DeviceInfo & {
  sid: string;
  refreshHash: string;
  priorRefreshHashes: string[];
  accessExpiresAt: number;
  expiresAt: number;
  usedAt: number;
  revoked: boolean;
};

export type ShardRow = { name: string; driveFileId: string; rev: number; size: number };
export type RestoreGrantRow = { installId: string; startsAt: number; bytes: number };
export type Mark = { pct: number; at: number };
export type UsageDelta = Partial<Record<UsageCounter, number>>;
export type UsageCounter =
  | 'driveUnits' | 'downBytes' | 'restoreBytes' | 'upBytes' | 'calendarCalls'
  | 'syncWrites' | 'syncReads';
export type UsageRow = { day: string; counters: UsageDelta; marks: Partial<Record<LimitKey, Mark>>; hits: Partial<Record<LimitKey, number>> };
export type OutboxRow = { message: GatewayEvent; attempts: number; nextAt: number };
export type ReservationRow = { day: string; minute: number; op: CostedOp; installId: string; adjusted?: Actual };
export type JournalEntry = { operationId: string; fingerprint: string; change: ReadingChange; receivedAt: number };
export type ReadingState = { head: number; floor: number; checkpointRev: number; manifestId: string | null; generation: string };
export type RecordEntry = { record: ReadingRecord; winnerRev: number };

type RowResult<T> = T | Promise<T>;

/** Row operations scoped to one reader and one transaction by the adapter. */
export interface LedgerRepository {
  getAccount(): RowResult<AccountRow | undefined>;
  putAccount(account: AccountRow): RowResult<void>;
  getGrant(): RowResult<GoogleGrant | undefined>;
  putGrant(grant: GoogleGrant): RowResult<void>;
  getSession(sid: string): RowResult<SessionRow | undefined>;
  listSessions(): RowResult<SessionRow[]>;
  putSession(session: SessionRow): RowResult<void>;
  getShard(name: string): RowResult<ShardRow | undefined>;
  listShards(): RowResult<ShardRow[]>;
  casShard(name: string, baseRev: number, next: ShardRow): RowResult<boolean>;
  getUsageDays(from: string, to: string): RowResult<UsageRow[]>;
  applyUsage(day: string, delta: UsageDelta, marks?: UsageRow['marks'], hits?: UsageRow['hits']): RowResult<void>;
  getRestoreGrant(installId: string): RowResult<RestoreGrantRow | undefined>;
  putRestoreGrant(grant: RestoreGrantRow): RowResult<void>;
  getOverrides(): RowResult<Partial<Record<LimitKey, number>>>;
  putOverride(key: LimitKey, value: number): RowResult<void>;
  enqueue(message: GatewayEvent, at: number): RowResult<void>;
  dueOutbox(now: number): RowResult<OutboxRow[]>;
  ackOutbox(ids: readonly string[]): RowResult<void>;
  scheduleWake(at: number | null): RowResult<void>;

  getReservation(id: string): RowResult<ReservationRow | undefined>;
  putReservation(id: string, reservation: ReservationRow): RowResult<void>;
  getReadingState(): RowResult<ReadingState>;
  putReadingState(state: ReadingState): RowResult<void>;
  getOperation(id: string): RowResult<JournalEntry | undefined>;
  appendOperation(entry: JournalEntry): RowResult<void>;
  listChanges(after: number, through: number, limit: number): RowResult<JournalEntry[]>;
  getReadingRecord(key: string): RowResult<RecordEntry | undefined>;
  putReadingRecord(key: string, entry: RecordEntry): RowResult<void>;
  listReadingRecords(): RowResult<RecordEntry[]>;
}
