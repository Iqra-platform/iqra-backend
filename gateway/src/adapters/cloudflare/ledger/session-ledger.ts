import type { Ctx, DeletionTicket, DeviceInfo, LedgerError, MeView, SignInInput, SignInResult } from '../../../core/types';
import { LedgerFailure } from '../../../core/types';
import type { LedgerClient } from '../../../ports/ledger-client';

export type SessionResult = SignInResult & { issuedAt: number; idleDays: number };
export type LedgerReply<T> = { ok: true; data: T } | { ok: false; error: LedgerError };
export type SessionReference = { sid: string; iid: string; sub: string };

export interface SessionLedger {
  signIn(rk: string, input: SignInInput): Promise<SessionResult>;
  refresh(rk: string, token: string, device: DeviceInfo): Promise<SessionResult>;
  recordForeground?(rk: string, session: SessionReference, country: string | null): Promise<void>;
  authorizeSupport?(rk: string, session: SessionReference, mutation: false | 'ticket' | 'inbox' | 'coupon'): Promise<number | null>;
  me(rk: string, session: SessionReference): Promise<MeView>;
  signOut(rk: string, session: SessionReference, all: boolean): Promise<void>;
  revokeDevice(rk: string, session: SessionReference, targetSid: string): Promise<void>;
  deleteAccount(rk: string, session: SessionReference, wipe: boolean): Promise<DeletionTicket>;
}

export type BudgetLedger = Pick<LedgerClient, 'reserve' | 'commit'> & {
  countSyncCheck(rk: string, ctx: Ctx): Promise<void>;
};

export function fromNamespace(namespace: DurableObjectNamespace<import('./reader-ledger').ReaderLedger>): SessionLedger & BudgetLedger {
  return {
    signIn: async (rk, input) => unwrap(await namespace.getByName(rk).signIn(rk, input)),
    refresh: async (rk, token, device) => unwrap(await namespace.getByName(rk).refresh(rk, token, device)),
    recordForeground: async (rk, session, country) => unwrap(await namespace.getByName(rk).recordForeground(session, country)),
    authorizeSupport: async (rk, session, mutation) => unwrap(await namespace.getByName(rk).authorizeSupport(session, mutation)),
    me: async (rk, session) => unwrap(await namespace.getByName(rk).me(session)),
    signOut: async (rk, session, all) => unwrap(await namespace.getByName(rk).signOut(session, all)),
    revokeDevice: async (rk, session, targetSid) => unwrap(await namespace.getByName(rk).revokeDevice(session, targetSid)),
    deleteAccount: async (rk, session, wipe) => unwrap(await namespace.getByName(rk).deleteAccount(session, wipe)),
    reserve: async (rk, ctx, op) => unwrap(await namespace.getByName(rk).reserve(ctx, op)),
    commit: async (rk, ctx, resId, actual) => unwrap(await namespace.getByName(rk).commit(ctx, resId, actual)),
    countSyncCheck: async (rk, ctx) => unwrap(await namespace.getByName(rk).countSyncCheck(ctx)),
  };
}

function unwrap<T>(reply: LedgerReply<T>): T {
  if (!reply.ok) throw new LedgerFailure(reply.error);
  return reply.data;
}
