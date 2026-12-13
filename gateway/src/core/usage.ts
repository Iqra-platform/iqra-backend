import type { operations } from '@iqra/contracts/gateway-internal';
import type { Actual, CostedOp } from './types';

export const dayMs = 86_400_000;
export const minuteMs = 60_000;
export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
export const utcMonth = (day: string): string => day.slice(0, 7) + '-01';
export const validCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export type UsageSeed = operations['seedUsage']['requestBody']['content']['application/json']['days'][number];
export type UsageMetric = Exclude<keyof UsageSeed, 'day'>;
export type UsageDeltas = Partial<Record<UsageMetric, number>>;
const metrics = new Set<string>([
  'driveUnits', 'syncReads', 'syncWrites', 'syncChecks', 'syncConflicts', 'otherRequests', 'downCount',
  'downBytes', 'restoreBytes', 'upCount', 'upBytes', 'calendarCalls', 'shardBytesUp',
] satisfies UsageMetric[]);

const operationsByKind = {
  'shard.read': { feature: 'sync.enabled', count: 'syncReads' },
  'shard.write': { feature: 'sync.enabled', count: 'syncWrites', bytes: 'shardBytesUp' },
  'book.metadata': { feature: 'transfer.downloads.enabled' },
  'book.download': { feature: 'transfer.downloads.enabled', count: 'downCount', bytes: 'downBytes' },
  'book.restore': { feature: 'transfer.downloads.enabled', bytes: 'restoreBytes' },
  'book.upload': { feature: 'transfer.uploads.enabled', count: 'upCount', bytes: 'upBytes' },
  calendar: { count: 'calendarCalls' },
} as const;

export function isCostedKind(kind: string): kind is CostedOp['kind'] {
  return Object.hasOwn(operationsByKind, kind);
}

export function operationPolicy(kind: CostedOp['kind']): {
  feature?: 'sync.enabled' | 'transfer.downloads.enabled' | 'transfer.uploads.enabled';
  count?: UsageMetric;
  bytes?: UsageMetric;
} {
  return operationsByKind[kind];
}

export function validActual(actual: Actual): boolean {
  return !!actual && validCounter(actual.driveUnits) && validCounter(actual.bytes);
}

export function usageDelta(kind: CostedOp['kind'], actual: Actual): UsageDeltas {
  const { count, bytes } = operationPolicy(kind);
  return {
    driveUnits: actual.driveUnits,
    ...(count ? { [count]: 1 } : {}),
    ...(bytes ? { [bytes]: actual.bytes } : {}),
  };
}

export function parseUsageSeed(value: unknown): UsageSeed[] | null {
  if (!isObject(value) || Object.keys(value).length !== 1 || !Array.isArray(value.days) || value.days.length > 40) return null;
  const days: UsageSeed[] = [];
  for (const row of value.days) {
    if (!isObject(row) || typeof row.day !== 'string' || !isUtcDay(row.day)
      || !validCounter(row.driveUnits) || !validCounter(row.downBytes)) return null;
    const { day, driveUnits, downBytes, ...optional } = row;
    if (Object.entries(optional).some(([key, value]) => !metrics.has(key) || !validCounter(value))) return null;
    days.push({ ...optional, day, driveUnits, downBytes });
  }
  return days;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isUtcDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && utcDay(time) === day;
}
