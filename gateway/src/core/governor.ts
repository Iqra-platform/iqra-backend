import type { GovernorLevel } from '../ports/services';

export const governorShards = 16;
export const reportIntervalMs = 10_000;
export const reportRequestCount = 100;
export const quotaLatchMs = 60_000;

export type GovernorUsage = { driveUnits: number; egressBytes: number };
export type GovernorOperation = 'open_current_book' | 'save_edits' | 'restore' | 'prefetch' | 'upload' | 'other';

export function governorShard(reader: string) {
  let hash = 2166136261;
  for (let i = 0; i < reader.length; i++) hash = Math.imul(hash ^ reader.charCodeAt(i), 16777619);
  return (hash >>> 0) % governorShards;
}

export function governorLevel(fraction: number, deferAt: number, essentialAt: number): GovernorLevel {
  if (fraction >= essentialAt) return 'essential';
  return fraction >= deferAt ? 'defer' : 'normal';
}

export function admit(level: GovernorLevel, operation: GovernorOperation, uploadBytes = 0): boolean {
  if (level === 'normal') return true;
  if (level === 'essential') return operation === 'open_current_book' || operation === 'save_edits';
  return operation !== 'restore' && operation !== 'prefetch' && (operation !== 'upload' || uploadBytes <= 50_000_000);
}

export function googleQuotaExceeded(status: number, reason?: string) {
  return status === 429 || reason === 'rateLimitExceeded';
}

