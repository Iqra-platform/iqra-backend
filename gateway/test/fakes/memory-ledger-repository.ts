import type { LimitKey } from '@iqra/contracts/limits';
import type { GatewayEvent, GoogleGrant } from '../../src/core/types';
import type {
  AccountRow, JournalEntry, LedgerRepository, OutboxRow, ReadingState, RecordEntry, ReservationRow,
  RestoreGrantRow, SessionRow, ShardRow, UsageCounter, UsageDelta, UsageRow,
} from '../../src/ports/ledger-repository';

const clone = <T>(value: T): T => structuredClone(value);

export class MemoryLedgerRepository implements LedgerRepository {
  private account?: AccountRow;
  private grant?: GoogleGrant;
  private readonly sessions = new Map<string, SessionRow>();
  private readonly shards = new Map<string, ShardRow>();
  private readonly usage = new Map<string, UsageRow>();
  private readonly restores = new Map<string, RestoreGrantRow>();
  private readonly overrides: Partial<Record<LimitKey, number>> = {};
  private readonly outbox = new Map<string, OutboxRow>();
  private readonly reservations = new Map<string, ReservationRow>();
  private readonly journal = new Map<string, JournalEntry>();
  private readonly records = new Map<string, RecordEntry>();
  private reading: ReadingState;
  wakeAt: number | null = null;

  constructor(generation: string) {
    this.reading = { generation, head: 0, floor: 0, checkpointRev: 0, manifestId: null };
  }

  getAccount() { return clone(this.account); }
  putAccount(row: AccountRow) { this.account = clone(row); }
  getGrant() { return clone(this.grant); }
  putGrant(grant: GoogleGrant) { this.grant = clone(grant); }
  getSession(sid: string) { return clone(this.sessions.get(sid)); }
  listSessions() { return clone([...this.sessions.values()]); }
  putSession(row: SessionRow) { this.sessions.set(row.sid, clone(row)); }
  getShard(name: string) { return clone(this.shards.get(name)); }
  listShards() { return clone([...this.shards.values()]); }

  casShard(name: string, baseRev: number, next: ShardRow) {
    if ((this.shards.get(name)?.rev ?? 0) !== baseRev) return false;
    this.shards.set(name, clone(next));
    return true;
  }

  getUsageDays(from: string, to: string) {
    return clone([...this.usage.values()].filter((row) => row.day >= from && row.day <= to));
  }

  applyUsage(day: string, delta: UsageDelta, marks: UsageRow['marks'] = {}, hits: UsageRow['hits'] = {}) {
    const row = this.usage.get(day) ?? { day, counters: {}, marks: {}, hits: {} };
    for (const key of Object.keys(delta) as UsageCounter[]) {
      const total = (row.counters[key] ?? 0) + (delta[key] ?? 0);
      if (total < 0) throw new RangeError(`Negative usage for ${key}`);
      row.counters[key] = total;
    }
    for (const key of Object.keys(hits) as LimitKey[]) {
      row.hits[key] = (row.hits[key] ?? 0) + (hits[key] ?? 0);
    }
    Object.assign(row.marks, clone(marks));
    this.usage.set(day, row);
  }

  getRestoreGrant(installId: string) { return clone(this.restores.get(installId)); }
  putRestoreGrant(grant: RestoreGrantRow) { this.restores.set(grant.installId, clone(grant)); }
  getOverrides() { return { ...this.overrides }; }
  putOverride(key: LimitKey, value: number) { this.overrides[key] = value; }

  enqueue(message: GatewayEvent, at: number) {
    if (!this.outbox.has(message.id)) this.outbox.set(message.id, { message: clone(message), attempts: 0, nextAt: at });
    this.scheduleWake(Math.min(at, this.wakeAt ?? at));
  }

  dueOutbox(now: number) {
    return clone([...this.outbox.values()].filter((row) => row.nextAt <= now));
  }

  ackOutbox(ids: readonly string[]) {
    for (const id of ids) this.outbox.delete(id);
  }

  deferOutbox(rows: readonly OutboxRow[], now: number) {
    for (const row of rows) {
      const current = this.outbox.get(row.message.id);
      if (!current) continue;
      current.nextAt = now + Math.min(2 ** current.attempts, 60) * 60_000;
      current.attempts++;
    }
  }

  nextOutboxAt(): number | null {
    let earliest: number | null = null;
    for (const { nextAt } of this.outbox.values()) earliest = Math.min(earliest ?? nextAt, nextAt);
    return earliest;
  }

  scheduleWake(at: number | null) { this.wakeAt = at; }
  getReservation(id: string) { return clone(this.reservations.get(id)); }
  putReservation(id: string, row: ReservationRow) { this.reservations.set(id, clone(row)); }
  getReadingState() { return clone(this.reading); }
  putReadingState(state: ReadingState) { this.reading = clone(state); }
  getOperation(id: string) { return clone(this.journal.get(id)); }
  appendOperation(entry: JournalEntry) { this.journal.set(entry.operationId, clone(entry)); }

  listChanges(after: number, through: number, limit: number) {
    return clone([...this.journal.values()]
      .filter(({ change }) => after < change.rev && change.rev <= through)
      .sort((a, b) => a.change.rev - b.change.rev).slice(0, limit));
  }

  getReadingRecord(key: string) { return clone(this.records.get(key)); }
  putReadingRecord(key: string, row: RecordEntry) { this.records.set(key, clone(row)); }
  listReadingRecords() { return clone([...this.records.values()]); }
}
