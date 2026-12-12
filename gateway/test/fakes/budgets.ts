import { limits, type LimitKey } from '@iqra/contracts/limits';
import { LedgerFailure, type Actual, type CostedOp, type Plan, type Reservation } from '../../src/core/types';
import type { Ids } from '../../src/ports/services';
import type { UsageCounter, UsageDelta, UsageRow } from '../../src/ports/ledger-repository';
import type { MemoryLedgerRepository } from './memory-ledger-repository';

const dayMs = 86_400_000;
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const minuteMs = 60_000;
type Check = { limit: LimitKey; used: number; added: number; retryAt: number };

function usageDelta(op: CostedOp, estimate: Actual): UsageDelta {
  const { driveUnits, bytes } = estimate;
  switch (op.kind) {
    case 'shard.read': return { driveUnits, syncReads: 1 };
    case 'shard.write': return { driveUnits, syncWrites: 1 };
    case 'book.download': return { driveUnits, downBytes: bytes };
    case 'book.restore': return { driveUnits, restoreBytes: bytes };
    case 'book.upload': return { driveUnits, upBytes: bytes };
    case 'calendar': return { driveUnits, calendarCalls: 1 };
  }
}

const validActual = ({ driveUnits, bytes }: Actual) => [driveUnits, bytes].every((n) => Number.isSafeInteger(n) && n >= 0);

export class FakeBudgets {
  private minute = -1;
  private shardWritesThisMinute = 0;

  constructor(private readonly repo: MemoryLedgerRepository, private readonly ids: Ids, private readonly rk: string) {}

  private value(key: LimitKey, plan: Plan): number {
    const value = this.repo.getOverrides()[key] ?? limits[key].defaults[plan];
    if (typeof value !== 'number') throw new TypeError(`Non-numeric limit ${key}`);
    return value;
  }

  reserve(op: CostedOp, now: number, installId: string, plan: Plan): Reservation {
    if (!validActual(op.estimate)) throw new LedgerFailure({ code: 'bad_request' });
    const date = utcDay(now);
    const minute = Math.floor(now / minuteMs);
    const dayEnds = Date.parse(date) + dayMs;
    const delta = usageDelta(op, op.estimate);
    const today = this.repo.getUsageDays(date, date)[0];
    const checks: Check[] = [];
    const daily = (limit: LimitKey, key: UsageCounter) => checks.push({
      limit, used: today?.counters[key] ?? 0, added: delta[key] ?? 0, retryAt: dayEnds,
    });
    daily('drive.unitsPerDay', 'driveUnits');
    const minuteWrites = this.minute === minute ? this.shardWritesThisMinute : 0;
    const existingRestore = this.repo.getRestoreGrant(installId);
    const restore = existingRestore && now < existingRestore.startsAt + 30 * dayMs
      ? existingRestore : { installId, startsAt: now, bytes: 0 };

    if (op.kind === 'shard.write') {
      daily('sync.writes.perDay', 'syncWrites');
      checks.push({ limit: 'sync.writes.perMinute', used: minuteWrites, added: 1, retryAt: (minute + 1) * minuteMs });
    } else if (op.kind === 'book.download') {
      daily('books.down.bytesPerDay', 'downBytes');
      const rows = this.repo.getUsageDays(utcDay(now - 6 * dayMs), date).sort((a, b) => a.day < b.day ? -1 : 1);
      const retryAt = rows.length ? Date.parse(rows[0].day) + 7 * dayMs : dayEnds;
      checks.push({ limit: 'books.down.bytesPer7Days', used: rows.reduce((sum, row) => sum + (row.counters.downBytes ?? 0), 0), added: op.estimate.bytes, retryAt });
    } else if (op.kind === 'book.restore') {
      checks.push({ limit: 'books.restore.bytesPer30Days', used: restore.bytes, added: op.estimate.bytes, retryAt: restore.startsAt + 30 * dayMs });
    } else if (op.kind === 'book.upload') daily('books.up.bytesPerDay', 'upBytes');
    else if (op.kind === 'calendar') daily('calendar.callsPerDay', 'calendarCalls');

    const account = this.repo.getAccount();
    const marks: UsageRow['marks'] = {};
    for (const check of checks) {
      const limitValue = this.value(check.limit, plan);
      const value = check.used + check.added;
      if (value > limitValue && check.added > 0) {
        this.repo.applyUsage(date, {}, {}, { [check.limit]: 1 });
        if (account) this.repo.enqueue({
          id: this.ids.event(), v: 1, kind: 'limit.hit', at: now, rk: this.rk, accountId: account.profile.id,
          limit: check.limit, window: this.window(check.limit), value, limitValue, op: op.kind,
        }, now);
        throw new LedgerFailure({ code: 'rate_limited', limit: check.limit, retryAfterSec: Math.max(1, Math.ceil((check.retryAt - now) / 1000)) });
      }
      if (limitValue > 0 && check.added > 0) {
        const pct = [...limits['usage.thresholds'].defaults[plan]].reverse().find((mark) => value * 100 >= mark * limitValue);
        if (pct && pct > (today?.marks[check.limit]?.pct ?? 0)) marks[check.limit] = { at: now, pct };
      }
    }

    const resId = this.ids.next();
    this.repo.applyUsage(date, delta, marks);
    this.repo.putReservation(resId, { day: date, minute, op, installId });
    if (op.kind === 'shard.write') {
      this.minute = minute;
      this.shardWritesThisMinute = minuteWrites + 1;
    } else if (op.kind === 'book.restore') {
      this.repo.putRestoreGrant({ ...restore, bytes: restore.bytes + op.estimate.bytes });
    }
    return { resId, estimate: { ...op.estimate } };
  }

  commit(resId: string, installId: string, actual: Actual) {
    const reservation = this.repo.getReservation(resId);
    if (!reservation || reservation.installId !== installId) throw new LedgerFailure({ code: 'not_found' });
    const { op } = reservation;
    const { estimate } = op;
    if (!validActual(actual) || actual.driveUnits > estimate.driveUnits || actual.bytes > estimate.bytes) {
      throw new LedgerFailure({ code: 'bad_request' });
    }
    if (reservation.adjusted) return;
    const before = usageDelta(op, estimate);
    const after = usageDelta(op, actual);
    const delta: UsageDelta = {};
    for (const key of Object.keys(before) as UsageCounter[]) delta[key] = (after[key] ?? 0) - (before[key] ?? 0);
    this.repo.applyUsage(reservation.day, delta);
    if (op.kind === 'book.restore') {
      const restore = this.repo.getRestoreGrant(installId);
      if (restore && reservation.day >= utcDay(restore.startsAt)) {
        this.repo.putRestoreGrant({ ...restore, bytes: Math.max(0, restore.bytes + (delta.restoreBytes ?? 0)) });
      }
    }
    this.repo.putReservation(resId, { ...reservation, adjusted: { ...actual } });
  }

  private window(limit: LimitKey) {
    if (limit.endsWith('Minute')) return 'minute';
    if (limit.endsWith('7Days')) return '7d';
    if (limit.endsWith('30Days')) return '30d';
    return 'day';
  }
}
