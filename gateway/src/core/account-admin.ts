import type { LimitKey } from '@iqra/contracts/limits';
import { isLimitKey, isLimitValue, type LimitValue } from './control';
import type { AccountState, Plan } from './types';

export type ReaderCommand =
  | { kind: 'plan'; plan: Plan; until: number | null }
  | { kind: 'entitlement'; accountId: string; revision: number; plan: Plan; until: number | null }
  | { kind: 'access'; accountId: string; revision: number; blocked: boolean }
  | { kind: 'state'; state: Extract<AccountState, 'active' | 'suspended' | 'blocked'>; until: number | null; reason: string }
  | { kind: 'limits'; overrides: Partial<Record<LimitKey, LimitValue>>; reason: string }
  | { kind: 'sessions/revoke' };

export type AdminDelivery = { id: string; now: number; signedAt: number; expiresAt: number };

export function parseReaderCommand(action: string, body: unknown, now: number): ReaderCommand | null {
  if (action === 'sessions/revoke') return body === undefined ? { kind: action } : null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  switch (action) {
    case 'plan':
      if (Object.keys(value).length !== 2 || (value.plan !== 'free' && value.plan !== 'subscriber')
        || !expiry(value.until, now)) return null;
      return { kind: action, plan: value.plan, until: value.until };
    case 'entitlement': {
      if (Object.keys(value).length !== 4 || typeof value.accountId !== 'string'
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.accountId)
        || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision <= 0
        || (value.plan !== 'free' && value.plan !== 'subscriber')
        || (value.until !== null && (typeof value.until !== 'number' || !Number.isSafeInteger(value.until)
          || value.until <= 0 || value.until > 253402300799999))
        || (value.plan === 'free' && value.until !== null)) return null;
      return { kind: action, accountId: value.accountId, revision: value.revision, plan: value.plan, until: value.until };
    }
    case 'access':
      if (Object.keys(value).length !== 3 || typeof value.accountId !== 'string'
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.accountId)
        || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision <= 0
        || typeof value.blocked !== 'boolean') return null;
      return { kind: action, accountId: value.accountId, revision: value.revision, blocked: value.blocked };
    case 'state':
      if (Object.keys(value).some(key => key !== 'state' && key !== 'until' && key !== 'reason')
        || (value.state !== 'active' && value.state !== 'suspended' && value.state !== 'blocked')
        || !reason(value.reason) || !expiry(value.until ?? null, now)
        || (value.state !== 'suspended' && value.until != null)) return null;
      return { kind: action, state: value.state, until: (value.until ?? null) as number | null, reason: value.reason.trim() };
    case 'limits': {
      if (Object.keys(value).length !== 2 || !reason(value.reason) || !value.overrides
        || typeof value.overrides !== 'object' || Array.isArray(value.overrides)) return null;
      const overrides: Partial<Record<LimitKey, LimitValue>> = {};
      for (const [key, setting] of Object.entries(value.overrides)) {
        if (!isLimitKey(key) || !isLimitValue(key, setting)) return null;
        overrides[key] = setting;
      }
      return { kind: action, overrides, reason: value.reason.trim() };
    }
    default: return null;
  }
}

function expiry(value: unknown, now: number): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > now);
}

function reason(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 2000;
}
