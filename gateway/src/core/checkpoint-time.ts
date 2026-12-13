import { dayMs, minuteMs } from './usage';
import { resolveLimit, type ControlSnapshot } from './control';
import type { Plan } from './types';

export type CheckpointTiming = { hourUtc: number; intervalDays: number; jitterMinutes: number; retryMaxSec: number };

export function checkpointSettings(plan: Plan, control: ControlSnapshot): CheckpointTiming & { maxBytes: number } {
  return {
    hourUtc: Number(resolveLimit('readingSync.checkpointHourUtc', plan, control)),
    intervalDays: Number(resolveLimit('readingSync.checkpointIntervalDays', plan, control)),
    maxBytes: Number(resolveLimit('readingSync.checkpointMaxBytes', plan, control)),
    jitterMinutes: Number(resolveLimit('readingSync.jitterMinutes', plan, control)),
    retryMaxSec: Number(resolveLimit('readingSync.retryMaxSec', plan, control)),
  };
}

export function nextCheckpointAfterSuccess(now: number, completedDay: number, reader: string, settings: CheckpointTiming) {
  const earliest = (completedDay + settings.intervalDays) * dayMs;
  return nextCheckpointTime(Math.max(now, earliest), reader, settings);
}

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
