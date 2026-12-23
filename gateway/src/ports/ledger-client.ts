import type {
  Actual, AdminCommand, AdminResult,
  CostedOp, Ctx, DeletionTicket, DeviceInfo, GoogleToken,
  Lease, LedgerExportV1, MeView, RefreshResult, Reservation, Rk, ShardCommit,
  ShardCommitted, ShardRead, SignInInput, SignInResult, SyncState,
} from '../core/types';

export interface LedgerClient {
  signIn(rk: Rk, input: SignInInput): Promise<SignInResult>;
  refresh(rk: Rk, token: string, device: DeviceInfo): Promise<RefreshResult>;
  signOut(rk: Rk, ctx: Ctx, scope: 'this' | 'all'): Promise<void>;
  me(rk: Rk, ctx: Ctx): Promise<MeView>;
  syncState(rk: Rk, ctx: Ctx, ifNoneMatch?: number): Promise<SyncState | 'not-modified'>;
  shardRead(rk: Rk, ctx: Ctx, name: string): Promise<ShardRead>;
  shardLease(rk: Rk, ctx: Ctx, name: string, baseRev: number): Promise<Lease>;
  shardCommit(rk: Rk, ctx: Ctx, change: ShardCommit): Promise<ShardCommitted>;
  reserve(rk: Rk, ctx: Ctx, op: CostedOp): Promise<Reservation>;
  commit(rk: Rk, ctx: Ctx, resId: string, actual: Actual): Promise<void>;
  googleAccessToken(rk: Rk, ctx: Ctx): Promise<GoogleToken>;
  admin(rk: Rk, command: AdminCommand): Promise<AdminResult>;
  exportState(rk: Rk): Promise<LedgerExportV1>;
  deleteAccount(rk: Rk, ctx: Ctx, opts: { wipeAppData: boolean }): Promise<DeletionTicket>;

}

/** Internal alarm/maintenance commands. HTTP adapters only receive LedgerClient. */
export interface LedgerMaintenance {
  runOutbox(rk: Rk): Promise<void>;
}
