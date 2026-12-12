import { dayMs, minuteMs } from './usage';

export const deliveryBatchSize = 100;
export const deliveryBatchBytes = 240_000;

export function reportTime(day: string, reader: string) {
  let hash = 2166136261;
  for (let i = 0; i < reader.length; i++) hash = Math.imul(hash ^ reader.charCodeAt(i), 16777619);
  return Date.parse(day) + dayMs + (5 + (hash >>> 0) % 181) * minuteMs;
}

export function retryDelay(attempts: number) {
  return Math.min(60, 2 ** Math.min(6, attempts)) * minuteMs;
}
