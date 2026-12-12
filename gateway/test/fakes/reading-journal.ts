import { limits } from '@iqra/contracts/limits';
import { canonicalJson, isNewerReadingRecord, readingKey } from '../../src/core/reading-order';
import {
  LedgerFailure, type BootstrapPage, type ChangePage, type Checkpoint, type CheckpointResult,
  type Ctx, type ReadingChange, type ReadingOperation, type ReadingRecord,
} from '../../src/core/types';
import type { Ids } from '../../src/ports/services';
import type { MemoryLedgerRepository } from './memory-ledger-repository';
import { utcDay } from './budgets';

type PullCursor = { kind: 'pull'; generation: string; after: number; through?: number };
type SnapshotCursor = { kind: 'snapshot'; generation: string; revision: number; index: number; records: ReadingRecord[] };
type CursorState = PullCursor | SnapshotCursor;

export class FakeReadingJournal {
  private readonly cursors = new Map<string, CursorState>();
  private readonly admissionDays = new Map<string, number>();
  private readonly admissionMinutes = new Map<number, number>();
  private checkpoint?: Checkpoint;
  private checkpointDay?: string;
  private lastCompleted?: CheckpointResult;
  nextCheckpointAt: number | null = null;

  constructor(private readonly repo: MemoryLedgerRepository, private readonly ids: Ids) {}

  append(ctx: Ctx, operations: readonly ReadingOperation[]) {
    const bytes = new TextEncoder().encode(JSON.stringify({ operations })).byteLength;
    const maxBytes = this.number('readingSync.maxBatchBytes');
    if (bytes > maxBytes || operations.length > this.number('readingSync.maxBatchOps')) {
      throw new LedgerFailure({ code: 'too_large', maxBytes });
    }
    if (!operations.length) throw new LedgerFailure({ code: 'bad_request' });
    const state = this.repo.getReadingState();
    const pending = new Map<string, { operation: ReadingOperation; fingerprint: string }>();
    const accepted = new Set<string>();
    for (const operation of operations) {
      const fingerprint = canonicalJson([ctx.installId, operation]);
      const previous = this.repo.getOperation(operation.opId)?.fingerprint ?? pending.get(operation.opId)?.fingerprint;
      if (previous !== undefined && previous !== fingerprint) throw new LedgerFailure({ code: 'conflict', rev: state.head });
      accepted.add(operation.opId);
      if (previous === undefined) pending.set(operation.opId, { operation, fingerprint });
    }
    if (!pending.size) return { accepted: [...accepted], revision: state.head };

    const minute = Math.floor(ctx.now / 60_000);
    const day = utcDay(ctx.now);
    const usedMinute = (this.admissionMinutes.get(minute) ?? 0) + pending.size;
    const usedDay = (this.admissionDays.get(day) ?? 0) + pending.size;
    if (usedMinute > this.number('readingSync.appendOpsPerMinute')) {
      throw new LedgerFailure({ code: 'rate_limited', limit: 'readingSync.appendOpsPerMinute', retryAfterSec: Math.ceil(((minute + 1) * 60_000 - ctx.now) / 1000) });
    }
    if (usedDay > this.number('readingSync.appendOpsPerDay')) {
      throw new LedgerFailure({ code: 'rate_limited', limit: 'readingSync.appendOpsPerDay', retryAfterSec: Math.ceil((Date.parse(day) + 86_400_000 - ctx.now) / 1000) });
    }

    for (const { operation, fingerprint } of pending.values()) {
      const { opId, ...fields } = operation;
      const record: ReadingRecord = { ...fields, writerId: ctx.installId };
      const change: ReadingChange = { ...record, rev: ++state.head };
      this.repo.appendOperation({ operationId: opId, fingerprint, change, receivedAt: ctx.now });
      const key = readingKey(record);
      const current = this.repo.getReadingRecord(key);
      if (!current || isNewerReadingRecord(record, current.record)) {
        this.repo.putReadingRecord(key, { record, winnerRev: change.rev });
      }
    }
    this.admissionMinutes.set(minute, usedMinute);
    this.admissionDays.set(day, usedDay);
    this.repo.putReadingState(state);
    this.nextCheckpointAt ??= this.nextDailyTime(ctx.now);
    this.repo.scheduleWake(Math.min(this.nextCheckpointAt, this.repo.wakeAt ?? this.nextCheckpointAt));
    return { accepted: [...accepted], revision: state.head };
  }

  changesAfter(after: string, limit: number): ChangePage {
    const state = this.repo.getReadingState();
    const cursor = this.cursors.get(after);
    if (!cursor || cursor.kind !== 'pull' || cursor.generation !== state.generation || cursor.after < state.floor) {
      throw new LedgerFailure({ code: 'reset_required' });
    }
    const through = cursor.through ?? state.head;
    const rows = this.repo.listChanges(cursor.after, through, limit + 1);
    const hasMore = rows.length > limit;
    const changes = rows.slice(0, limit).map(({ change }) => change);
    const next = hasMore ? changes[changes.length - 1].rev : through;
    const nextCursor = this.encode({ kind: 'pull', generation: state.generation, after: next, through: hasMore ? through : undefined });
    return { nextCursor, hasMore, changes };
  }

  snapshot(cursor: string | undefined, limit: number): BootstrapPage {
    const state = this.repo.getReadingState();
    const candidate: CursorState | undefined = cursor ? this.cursors.get(cursor) : {
      kind: 'snapshot', generation: state.generation, revision: state.head, index: 0,
      records: this.repo.listReadingRecords().map(({ record }) => record),
    };
    if (!candidate || candidate.kind !== 'snapshot' || candidate.generation !== state.generation || candidate.revision < state.floor) {
      throw new LedgerFailure({ code: 'reset_required' });
    }
    const { index, records, generation, revision } = candidate;
    const next = index + limit;
    const hasMore = next < records.length;
    const nextCursor = this.encode(hasMore
      ? { ...candidate, index: next }
      : { kind: 'pull', generation, after: revision });
    return { revision, nextCursor, hasMore, records: structuredClone(records.slice(index, next)) };
  }

  beginCheckpoint(now: number): Checkpoint | null {
    if (this.checkpoint) return { ...this.checkpoint };
    const state = this.repo.getReadingState();
    if (this.nextCheckpointAt === null || now < this.nextCheckpointAt || state.head === state.checkpointRev || this.checkpointDay === utcDay(now)) return null;
    this.checkpoint = { jobId: this.ids.next(), targetRev: state.head, previousManifest: state.manifestId };
    return { ...this.checkpoint };
  }

  completeCheckpoint(result: CheckpointResult, now: number) {
    const state = this.repo.getReadingState();
    if (this.lastCompleted?.jobId === result.jobId && this.lastCompleted.targetRev === result.targetRev
      && this.lastCompleted.manifestId === result.manifestId) return;
    if (!this.checkpoint || this.checkpoint.jobId !== result.jobId || this.checkpoint.targetRev !== result.targetRev) {
      throw new LedgerFailure({ code: 'conflict', rev: state.checkpointRev });
    }
    this.repo.putReadingState({ ...state, checkpointRev: result.targetRev, manifestId: result.manifestId });
    this.checkpointDay = utcDay(now);
    this.lastCompleted = { ...result };
    this.checkpoint = undefined;
    this.nextCheckpointAt = result.targetRev < state.head ? this.nextDailyTime(now) : null;
  }

  private encode(cursor: CursorState): string {
    const token = this.ids.next();
    this.cursors.set(token, cursor);
    return token;
  }

  private number(key: 'readingSync.maxBatchBytes' | 'readingSync.maxBatchOps' | 'readingSync.appendOpsPerMinute' | 'readingSync.appendOpsPerDay' | 'readingSync.checkpointHourUtc') {
    const plan = this.repo.getAccount()?.plan ?? 'free';
    return this.repo.getOverrides()[key] ?? limits[key].defaults[plan];
  }

  private nextDailyTime(now: number) {
    const cutoff = Date.parse(utcDay(now)) + this.number('readingSync.checkpointHourUtc') * 3_600_000;
    return now < cutoff ? cutoff : cutoff + 86_400_000;
  }
}
