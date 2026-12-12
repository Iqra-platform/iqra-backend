import type { LimitKey } from '@iqra/contracts/limits';
import { dayMs } from './usage';
import type { AccountState } from './types';

const hourMs = 3_600_000;
export const driveMedianFloor = 5_000;
export const bytesMedianFloor = 100_000_000;
export type Window = 'minute' | 'day' | '7d' | '30d';
export type BudgetObservation = { key: LimitKey; window: Window; retryAt: number; value: number; limitValue: number };
type Ladder = { state: AccountState; ladder_hour: number | null; ladder_events: number; flagged_at: number | null };
const budgetKeys = new Set<LimitKey>([
  'drive.unitsPerDay', 'sync.writes.perMinute', 'sync.writes.perDay', 'sync.checks.perMinute',
  'books.down.bytesPerDay', 'books.down.bytesPer7Days', 'books.restore.bytesPer30Days',
  'books.up.bytesPerDay', 'calendar.callsPerDay',
]);

export function isBudgetKey(key: LimitKey) { return budgetKeys.has(key); }

export function protectionExpired(state: AccountState, until: number | null, now: number) {
  return (state === 'throttled' || state === 'suspended') && until !== null && until <= now;
}

export function nextLadder(
  previous: Ladder,
  now: number,
  usage: { driveUnits: number; downBytes: number },
  config: { events: number; throttleX: number; suspendX: number; suspendHours: number; medianUnits: number; medianBytes: number },
) {
  const hour = Math.floor(now / hourMs);
  const hits = (previous.ladder_hour === hour ? previous.ladder_events : 0) + 1;
  const ratio = Math.max(
    usage.driveUnits / Math.max(driveMedianFloor, config.medianUnits),
    usage.downBytes / Math.max(bytesMedianFloor, config.medianBytes),
  );
  const trigger = hits >= config.events || (previous.state !== 'throttled' && ratio > config.throttleX);
  const repeated = previous.flagged_at !== null && previous.flagged_at <= now && now - previous.flagged_at < 7 * dayMs;
  const suspend = ratio > config.suspendX || (trigger && repeated);
  if (suspend) return {
    hour, hits, step: 3 as const, state: 'suspended' as const, until: now + config.suspendHours * hourMs,
    rule: ratio > config.suspendX ? 'daily_usage_high' : 'repeated_flag',
  };
  if (trigger) return {
    hour, hits, step: 2 as const, state: 'throttled' as const, until: now + dayMs,
    rule: hits >= config.events ? 'limit_hits_hour' : 'daily_usage',
  };
  return { hour, hits, step: 0 as const };
}

export function crossedThresholds(observation: BudgetObservation, thresholds: readonly number[], previous: Readonly<Record<string, number>>, now: number) {
  if (observation.limitValue <= 0) return {};
  return Object.fromEntries(thresholds
    .filter(pct => !Object.hasOwn(previous, pct) && observation.value >= observation.limitValue * pct / 100)
    .map(pct => [pct, now]));
}
