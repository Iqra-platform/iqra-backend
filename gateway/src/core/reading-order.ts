import type { ReadingRecord } from './types';

export function readingKey(record: Pick<ReadingRecord, 'kind' | 'bookId' | 'recordId'>): string {
  return JSON.stringify([record.kind, record.bookId, record.recordId]);
}

export function isNewerReadingRecord(candidate: ReadingRecord, current: ReadingRecord): boolean {
  if (candidate.modifiedAt !== current.modifiedAt) return candidate.modifiedAt > current.modifiedAt;
  if (candidate.writerId !== current.writerId) return candidate.writerId > current.writerId;
  if (candidate.deleted !== current.deleted) return candidate.deleted;
  return canonicalJson(candidate) > canonicalJson(current);
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return '{' + entries.map(([key, field]) => JSON.stringify(key) + ':' + canonicalJson(field)).join(',') + '}';
  }
  return JSON.stringify(value);
}
