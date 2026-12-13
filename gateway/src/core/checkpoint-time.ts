import { dayMs, minuteMs } from './usage';

export type CheckpointTiming = { hourUtc: number; jitterMinutes: number; retryMaxSec: number };

export function nextCheckpointTime(now: number, reader: string, settings: CheckpointTiming) {
  let hash = 2166136261;
  for (let i = 0; i < reader.length; i++) hash = Math.imul(hash ^ reader.charCodeAt(i), 16777619);
  const jitter = (hash >>> 0) % (settings.jitterMinutes + 1);
  const midnight = Math.floor(now / dayMs) * dayMs;
  const today = midnight + (settings.hourUtc * 60 + jitter) * minuteMs;
  return today >= now ? today : today + dayMs;
}

export function checkpointRetryAt(now: number, failures: number, settings: CheckpointTiming) {
  const seconds = Math.min(settings.retryMaxSec, 60 * 2 ** Math.min(24, failures));
  return now + 1000 * seconds;
}
