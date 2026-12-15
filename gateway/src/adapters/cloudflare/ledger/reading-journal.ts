import { canonicalJson, isNewerReadingRecord, readingKey } from '../../../core/reading-order';
import { validateReadingBatch } from '../../../core/reading-validation';
import { LedgerFailure, type ReadingChange, type ReadingOperation, type ReadingRecord } from '../../../core/types';
import { dayMs, minuteMs, utcDay, validCounter } from '../../../core/usage';

type SealedRecord = { payload: ArrayBuffer; keyVersion: number };
type RecordContext = { generation: string; operationId: string };
// A caller supplies the content-key policy. The journal has no plaintext storage fallback.
export interface ReadingRecordCodec {
  fingerprint(generation: string, canonical: string): Promise<string>;
  seal(context: RecordContext, record: ReadingRecord): Promise<SealedRecord>;
  open(context: RecordContext, sealed: SealedRecord): Promise<ReadingRecord>;
}

type Window = { day: string; minute: number; minute_count: number; day_count: number };
type Stored = { rev: number; operation_id: string; record_key: string; payload_enc: ArrayBuffer; key_version: number };
type State = { generation: string; head: number; floor: number };
type Prepared = { operation: ReadingOperation; fingerprint: string };
type Mutation = Prepared & SealedRecord & { key: string; winner: boolean; rev: number };
type AppendLimits = {
  maxBatchOps: number; maxBatchBytes: number; latestModifiedAt: number; opsPerMinute: number; opsPerDay: number;
};
type CursorBase = { generation: string };
export type ReadingPullCursor = CursorBase & { kind: 'pull'; after: number; through?: number };
export type ReadingSnapshotCursor = CursorBase & { kind: 'snapshot'; revision: number; afterKey: string; expiresAt: number };
type PageLimits = { count: number; bytes: number };
const encoder = new TextEncoder();

export class SqliteReadingJournal {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage, private readonly codec: ReadingRecordCodec) {
    this.sql = storage.sql;
  }

  initialize(generation: string) {
    this.sql.exec('INSERT OR IGNORE INTO sync_state (id, generation) VALUES (1, ?)', generation);
    if (this.state().generation !== generation) throw new LedgerFailure({ code: 'reset_required' });
  }

  async append(generation: string, installId: string, body: unknown, now: number, limits: AppendLimits,
    hooks?: { assertAuthorized: () => void; afterWrite: () => void }) {
    const operations = validateReadingBatch(body, limits);
    const prepared = await Promise.all(operations.map(async operation => ({
      operation,
      fingerprint: await this.codec.fingerprint(generation, canonicalJson([installId, operation])),
    })));
    for (let attempt = 0; attempt < 3; attempt++) {
      hooks?.assertAuthorized();
      const state = this.forGeneration(generation);
      const pending = this.pending(prepared, state.head);
      if (!pending.length) return { accepted: acceptedIds(operations), revision: state.head };
      const window = this.window(now, pending.length, limits);
      const changes = await this.prepareWinners(generation, installId, state.head, pending);
      const revision = this.storage.transactionSync(() => {
        hooks?.assertAuthorized();
        if (this.forGeneration(generation).head !== state.head) return null;
        this.sql.exec(`INSERT INTO sync_admission VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET
          minute=excluded.minute, minute_count=excluded.minute_count, day_count=excluded.day_count`,
          window.day, window.minute, window.minute_count, window.day_count);
        for (const change of changes) {
          this.sql.exec('INSERT INTO change_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            change.rev, change.operation.opId, change.fingerprint, change.key, now,
            change.payload, change.keyVersion, Number(change.winner));
          if (change.winner) this.sql.exec(`INSERT INTO sync_records VALUES (?, ?)
            ON CONFLICT(record_key) DO UPDATE SET winner_rev=excluded.winner_rev`, change.key, change.rev);
        }
        const head = state.head + pending.length;
        this.sql.exec('UPDATE sync_state SET head=? WHERE id=1', head);
        hooks?.afterWrite();
        return head;
      });
      if (revision !== null) return { accepted: acceptedIds(operations), revision };
    }
    throw new LedgerFailure({ code: 'busy' });
  }

  async pull(generation: string, cursor: ReadingPullCursor, limits: PageLimits) {
    const state = this.forGeneration(generation);
    this.checkPageLimits(limits);
    const through = cursor.through ?? state.head;
    if (cursor.kind !== 'pull' || cursor.generation !== generation || !validCounter(cursor.after) || !validCounter(through)
      || cursor.after < state.floor || through < cursor.after || through > state.head) throw new LedgerFailure({ code: 'reset_required' });
    const rows = this.sql.exec<Stored>('SELECT * FROM change_log WHERE rev > ? AND rev <= ? ORDER BY rev LIMIT ?',
      cursor.after, through, limits.count + 1).toArray();
    const { values: changes } = await this.page(generation, rows, limits,
      (row, record): ReadingChange => ({ ...record, rev: row.rev }));
    if (cursor.after < this.forGeneration(generation).floor) throw new LedgerFailure({ code: 'reset_required' });
    const hasMore = changes.length < rows.length;
    const next: ReadingPullCursor = hasMore
      ? { kind: 'pull', generation, after: changes.at(-1)!.rev, through }
      : { kind: 'pull', generation, after: through };
    return { changes, hasMore, next };
  }

  async snapshot(generation: string, cursor: ReadingSnapshotCursor | undefined, limits: PageLimits, now: number, ttlMs: number) {
    const state = this.forGeneration(generation);
    this.checkPageLimits(limits);
    const revision = cursor?.revision ?? state.head;
    if (cursor && (cursor.kind !== 'snapshot' || cursor.generation !== generation || !validCounter(revision)
      || revision < state.floor || revision > state.head || cursor.expiresAt <= now)) throw new LedgerFailure({ code: 'reset_required' });
    const page = await this.snapshotPage(generation, revision, cursor?.afterKey ?? '', cursor?.expiresAt ?? now + ttlMs, limits);
    return { records: page.records, revision, hasMore: page.hasMore, next: page.next };
  }

  async readCheckpoint(generation: string, revision: number, maxBytes: number): Promise<ReadingRecord[]> {
    const state = this.forGeneration(generation);
    if (!validCounter(revision) || revision < state.floor || revision > state.head) throw new LedgerFailure({ code: 'reset_required' });
    if (!validCounter(maxBytes) || maxBytes < 2) throw new LedgerFailure({ code: 'bad_request' });
    let checkpointBytes = 2;
    let afterKey = '';
    const records: ReadingRecord[] = [];
    for (;;) {
      const brackets = records.length ? 1 : 2;
      const available = maxBytes - checkpointBytes + brackets;
      if (available < 2) throw new LedgerFailure({ code: 'too_large', maxBytes });
      const page = await this.snapshotPage(generation, revision, afterKey, 0,
        { count: 20, bytes: available });
      // Both pages and the whole checkpoint contain a JSON array. Account for brackets once.
      if (page.records.length) {
        checkpointBytes += page.bytes - brackets;
        records.push(...page.records);
      }
      if (page.next.kind === 'pull') return records;
      afterKey = page.next.afterKey;
    }
  }

  private async snapshotPage(generation: string, revision: number, afterKey: string, expiresAt: number, limits: PageLimits) {
    const rows = this.sql.exec<Stored>(`
      SELECT change_log.* FROM sync_records JOIN change_log ON change_log.rev = (
        SELECT old.rev FROM change_log old WHERE old.record_key=sync_records.record_key AND old.winner=1 AND old.rev<=?
        ORDER BY old.rev DESC LIMIT 1
      )
      WHERE sync_records.record_key > ? ORDER BY sync_records.record_key LIMIT ?
    `, revision, afterKey, limits.count + 1).toArray();
    const { values: records, bytes } = await this.page(generation, rows, limits, (_row, record) => record);
    if (revision < this.forGeneration(generation).floor) throw new LedgerFailure({ code: 'reset_required' });
    const hasMore = records.length < rows.length;
    const next: ReadingSnapshotCursor | ReadingPullCursor = hasMore
      ? { kind: 'snapshot', generation, revision, afterKey: rows[records.length - 1].record_key, expiresAt }
      : { kind: 'pull', generation, after: revision };
    return { records, revision, hasMore, next, bytes };
  }

  private pending(prepared: Prepared[], head: number): Prepared[] {
    const pending = new Map<string, Prepared>();
    for (const item of prepared) {
      const id = item.operation.opId;
      const old = this.sql.exec<{ fingerprint: string }>('SELECT fingerprint FROM change_log WHERE operation_id=?', id).toArray()[0];
      const known = pending.get(id)?.fingerprint ?? old?.fingerprint;
      if (known === undefined) pending.set(id, item);
      else if (known !== item.fingerprint) throw new LedgerFailure({ code: 'conflict', rev: head });
    }
    return [...pending.values()];
  }

  private async prepareWinners(generation: string, installId: string, head: number, candidates: Prepared[]) {
    const winners = new Map<string, ReadingRecord>();
    const changes: Mutation[] = [];
    for (const item of candidates) {
      const { opId, ...fields } = item.operation;
      const record: ReadingRecord = { ...fields, writerId: installId };
      const key = readingKey(record);
      let previous = winners.get(key);
      if (!previous) {
        const current = this.sql.exec<Stored>(`SELECT change_log.* FROM sync_records JOIN change_log
          ON change_log.rev=sync_records.winner_rev WHERE sync_records.record_key=?`, key).toArray()[0];
        if (current) previous = await this.open(generation, current);
      }
      const winner = !previous || isNewerReadingRecord(record, previous);
      if (winner) winners.set(key, record);
      const sealed = await this.codec.seal({ generation, operationId: opId }, record);
      changes.push({ ...item, ...sealed, key, winner, rev: head + changes.length + 1 });
    }
    return changes;
  }

  private window(now: number, count: number, limits: AppendLimits): Window {
    const day = utcDay(now);
    const old = this.sql.exec<Window>('SELECT * FROM sync_admission WHERE day=?', day).toArray()[0];
    const minute = Math.max(old?.minute ?? 0, Math.floor(now / minuteMs));
    const minute_count = count + (old?.minute === minute ? old.minute_count : 0);
    const day_count = count + (old?.day_count ?? 0);
    if (minute_count > limits.opsPerMinute) throw new LedgerFailure({ code: 'rate_limited',
      limit: 'readingSync.appendOpsPerMinute', retryAfterSec: Math.ceil(((minute + 1) * minuteMs - now) / 1000) });
    if (day_count > limits.opsPerDay) throw new LedgerFailure({ code: 'rate_limited',
      limit: 'readingSync.appendOpsPerDay', retryAfterSec: Math.ceil((Date.parse(day) + dayMs - now) / 1000) });
    return { day, minute, minute_count, day_count };
  }

  private async page<T>(generation: string, rows: Stored[], limits: PageLimits, map: (row: Stored, record: ReadingRecord) => T) {
    const page: T[] = [];
    let bytes = 2; // JSON array brackets
    for (const row of rows.slice(0, limits.count)) {
      const result = map(row, await this.open(generation, row));
      const size = encoder.encode(JSON.stringify(result)).byteLength + Number(page.length > 0);
      if (bytes + size > limits.bytes) {
        if (!page.length) throw new LedgerFailure({ code: 'too_large', maxBytes: limits.bytes });
        break;
      }
      page.push(result);
      bytes += size;
    }
    return { values: page, bytes };
  }

  private open(generation: string, row: Stored) {
    return this.codec.open({ generation, operationId: row.operation_id }, {
      payload: row.payload_enc, keyVersion: row.key_version,
    });
  }

  private checkPageLimits(limits: PageLimits) {
    if (!validCounter(limits.count) || limits.count < 1 || limits.count > 200 || !validCounter(limits.bytes) || limits.bytes < 2) {
      throw new LedgerFailure({ code: 'bad_request' });
    }
  }

  private state() {
    const state = this.sql.exec<State>('SELECT generation, head, floor FROM sync_state WHERE id=1').toArray()[0];
    if (!state) throw new LedgerFailure({ code: 'reset_required' });
    return state;
  }

  private forGeneration(generation: string) {
    const state = this.state();
    if (state.generation !== generation) throw new LedgerFailure({ code: 'reset_required' });
    return state;
  }
}

function acceptedIds(operations: readonly ReadingOperation[]) {
  return [...new Set(operations.map(({ opId }) => opId))];
}
