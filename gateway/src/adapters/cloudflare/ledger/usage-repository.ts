import type { LimitKey } from '@iqra/contracts/limits';
import { LedgerFailure, type Actual, type CostedOp, type GatewayEvent, type Plan, type Reservation } from '../../../core/types';
import { crossedThresholds, type BudgetObservation, type Window } from '../../../core/protection';
import {
  dayMs, minuteMs, utcDay, utcMonth, usageDelta,
  type UsageDeltas, type UsageMetric, type UsageSeed,
} from '../../../core/usage';

const columns = {
  driveUnits: 'drive_units',
  syncReads: 'sync_reads',
  syncWrites: 'sync_writes',
  syncChecks: 'sync_checks',
  syncConflicts: 'sync_conflicts',
  otherRequests: 'other_requests',
  downCount: 'down_count',
  downBytes: 'down_bytes',
  restoreBytes: 'restore_bytes',
  upCount: 'up_count',
  upBytes: 'up_bytes',
  calendarCalls: 'calendar_calls',
  shardBytesUp: 'shard_bytes_up',
} satisfies Record<UsageMetric, string>;
const keys = Object.keys(columns) as UsageMetric[];
type UsageRow = { day: string; minute: number; minute_writes: number; marks: string } & Record<UsageMetric, number>;
type RestoreRow = { window_start: number; bytes_used: number };
type Held = {
  day: string; minute: number; kind: CostedOp['kind']; install_id: string;
  est_units: number; est_bytes: number; restore_start: number | null; settled: number;
};
type LimitValue = (key: LimitKey) => number;
const selectUsage = keys.map(key => `${columns[key]} AS ${key}`).join(', ');

type Crossings = Record<string, number>;
type Mark = { pct: number; at: number; crossed?: Crossings; window?: { id: number; crossed: Crossings } };
type Marks = Partial<Record<LimitKey, Mark>>;
type DailyEvent = Extract<GatewayEvent, { kind: 'usage.daily' }>;
type DailyUsage = Pick<DailyEvent, 'day' | 'marks' | 'limitHits' | 'measurements' | 'activity' | 'syncActivity' | UsageMetric>;
type MeasurementPolicy = { plan: Plan; thresholds: number[]; observations: { key: LimitKey; limitValue: number; window: Window }[] };

export class BudgetLimitFailure extends LedgerFailure {
  constructor(readonly observation: BudgetObservation, now: number) {
    super({
      code: 'rate_limited', limit: observation.key,
      retryAfterSec: Math.max(1, Math.ceil((observation.retryAt - now) / 1000)),
    });
  }
}

/** All mutation methods run within the caller's SQLite transaction. */
export class SqliteUsage {
  constructor(private readonly sql: SqlStorage) {}

  reserve(op: CostedOp, installId: string, now: number, limit: LimitValue, thresholds: readonly number[] = [], plan?: Plan, measurementLimit: LimitValue = limit): Reservation {
    const date = utcDay(now);
    const minute = Math.floor(now / minuteMs);
    const nextDay = Date.parse(date) + dayMs;
    const today = this.day(date);
    const estimate = op.estimate;
    let restore: RestoreRow | undefined;
    const observations: BudgetObservation[] = [];
    const check = (key: LimitKey, used: number, added: number, retryAt = nextDay, window: Window = 'day') => {
      if (added <= 0) return;
      const observation = { key, value: Math.min(Number.MAX_SAFE_INTEGER, used + added), limitValue: limit(key), window, retryAt };
      if (added > observation.limitValue - used) throw new BudgetLimitFailure(observation, now);
      observations.push(observation);
    };
    check('drive.unitsPerDay', today?.driveUnits ?? 0, estimate.driveUnits);
    switch (op.kind) {
      case 'shard.write':
        check('sync.writes.perDay', today?.syncWrites ?? 0, 1);
        check('sync.writes.perMinute', today?.minute === minute ? today.minute_writes : 0, 1, (minute + 1) * minuteMs, 'minute');
        break;
      case 'book.download':
        check('books.down.bytesPerDay', today?.downBytes ?? 0, estimate.bytes);
        const rolling = this.downloadWindow(date, now, estimate.bytes, limit('books.down.bytesPer7Days'), nextDay);
        check('books.down.bytesPer7Days', rolling.used, estimate.bytes, rolling.retryAt, '7d');
        break;
      case 'book.restore': {
        const current = this.restore(installId);
        restore = current && now < current.window_start + 30 * dayMs ? current : { window_start: now, bytes_used: 0 };
        check('books.restore.bytesPer30Days', restore.bytes_used, estimate.bytes, restore.window_start + 30 * dayMs, '30d');
        break;
      }
      case 'book.upload':
        check('books.up.bytesPerDay', today?.upBytes ?? 0, estimate.bytes);
        break;
      case 'calendar':
        check('calendar.callsPerDay', today?.calendarCalls ?? 0, 1);
        break;
    }

    const marks = this.thresholdMarks(today, observations, thresholds, installId, restore, now);
    this.add(date, usageDelta(op.kind, estimate), marks.daily);
    const writes = Number(op.kind === 'shard.write');
    this.sql.exec(`
      UPDATE usage_day SET
        minute_writes = CASE WHEN minute = ? THEN minute_writes + ? ELSE ? END,
        minute_units = CASE WHEN minute = ? THEN minute_units + ? ELSE ? END,
        minute = ?
      WHERE day = ?
    `, minute, writes, writes, minute, estimate.driveUnits, estimate.driveUnits, minute, date);
    if (restore) {
      this.sql.exec(`
        INSERT INTO restore_grants (install_id, window_start, bytes_used) VALUES (?, ?, ?)
        ON CONFLICT(install_id) DO UPDATE SET window_start = excluded.window_start, bytes_used = excluded.bytes_used
      `, installId, restore.window_start, restore.bytes_used + estimate.bytes);
      if (marks.restore) {
        this.sql.exec(`
          INSERT INTO restore_usage_marks (install_id, window_start, crossed) VALUES (?, ?, ?)
          ON CONFLICT(install_id) DO UPDATE SET window_start = excluded.window_start, crossed = excluded.crossed
        `, installId, restore.window_start, JSON.stringify(marks.restore));
      }
    }
    const resId = [date, op.kind, estimate.driveUnits, estimate.bytes, crypto.randomUUID()].join(':');
    this.sql.exec(`
      INSERT INTO usage_reservations (id, day, minute, install_id, kind, est_units, est_bytes, restore_start)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, resId, date, minute, installId, op.kind, estimate.driveUnits, estimate.bytes, restore?.window_start ?? null);
    if (plan && observations.length) {
      const policy: MeasurementPolicy = { plan, thresholds: [...thresholds], observations: observations.map(({ key, window }) => ({ key, limitValue: measurementLimit(key), window })) };
      this.sql.exec('INSERT INTO usage_measurement_reservations (id, policy) VALUES (?, ?)', resId, JSON.stringify(policy));
    }
    return { resId, estimate: { ...estimate } };
  }

  recordReadingJournal(day: string, count: number) {
    this.ensureDay(day);
    this.sql.exec('INSERT INTO reading_sync_usage(day,journal_ops) VALUES (?,?) ON CONFLICT(day) DO UPDATE SET journal_ops=MAX(journal_ops, excluded.journal_ops)', day, count);
  }

  recordForeground(day: string, plan: Plan, country: string | null) {
    this.ensureDay(day);
    this.sql.exec('INSERT INTO foreground_activity(day, country, plan) VALUES (?,?,?) ON CONFLICT(day) DO NOTHING', day, country, plan);
  }

  recordHit(day: string, key: LimitKey) {
    this.ensureDay(day);
    const { limit_hits: json } = this.sql.exec<{ limit_hits: string }>(
      'SELECT limit_hits FROM usage_day WHERE day = ?', day,
    ).one();
    const hits = JSON.parse(json) as Partial<Record<LimitKey, number>>;
    hits[key] = (hits[key] ?? 0) + 1;
    this.sql.exec('UPDATE usage_day SET limit_hits = ? WHERE day = ?', JSON.stringify(hits), day);
  }

  dailyTotals(day: string) {
    const row = this.day(day);
    return { driveUnits: row?.driveUnits ?? 0, downBytes: row?.downBytes ?? 0 };
  }

  commit(resId: string, installId: string, actual: Actual): boolean {
    const held = this.sql.exec<Held>('SELECT * FROM usage_reservations WHERE id = ?', resId).toArray()[0];
    if (!held) return false;
    if (held.install_id !== installId) throw new LedgerFailure({ code: 'not_found' });
    if (held.settled || !this.day(held.day)) return false;
    const estimate = { driveUnits: held.est_units, bytes: held.est_bytes };
    const billed = {
      driveUnits: Math.min(actual.driveUnits, estimate.driveUnits),
      bytes: Math.min(actual.bytes, estimate.bytes),
    };
    const before = usageDelta(held.kind, estimate);
    const after = usageDelta(held.kind, billed);
    const delta: UsageDeltas = {};
    for (const key of keys) {
      const change = (after[key] ?? 0) - (before[key] ?? 0);
      if (change) delta[key] = change;
    }
    this.add(held.day, delta);
    if (delta.driveUnits) {
      this.sql.exec('UPDATE usage_day SET minute_units = MAX(0, minute_units + ?) WHERE day = ? AND minute = ?',
        delta.driveUnits, held.day, held.minute);
    }
    if (held.restore_start !== null && delta.restoreBytes) {
      this.sql.exec('UPDATE restore_grants SET bytes_used = MAX(0, bytes_used + ?) WHERE install_id = ? AND window_start = ?',
        delta.restoreBytes, installId, held.restore_start);
    }
    this.recordMeasurement(resId, held, after);
    if (held.kind === 'reading.checkpoint') this.sql.exec(
      'INSERT INTO reading_sync_usage(day,checkpoint_requests,checkpoint_units) VALUES (?,1,?) ON CONFLICT(day) DO UPDATE SET checkpoint_requests=checkpoint_requests+1, checkpoint_units=checkpoint_units+excluded.checkpoint_units',
      held.day, billed.driveUnits);

    this.sql.exec('UPDATE usage_reservations SET settled = 1 WHERE id = ?', resId);
    return billed.driveUnits !== actual.driveUnits || billed.bytes !== actual.bytes;
  }

  private recordMeasurement(id: string, held: Held, actual: UsageDeltas) {
    const row = this.sql.exec<{ policy: string }>('SELECT policy FROM usage_measurement_reservations WHERE id = ?', id).toArray()[0];
    if (!row) return;
    const { plan, thresholds, observations } = JSON.parse(row.policy) as MeasurementPolicy;
    const metrics: Partial<Record<LimitKey, UsageMetric>> = {
      'drive.unitsPerDay': 'driveUnits', 'sync.writes.perDay': 'syncWrites',
      'sync.writes.perMinute': 'syncWrites', 'books.down.bytesPerDay': 'downBytes',
      'books.down.bytesPer7Days': 'downBytes', 'books.restore.bytesPer30Days': 'restoreBytes',
      'books.up.bytesPerDay': 'upBytes', 'calendar.callsPerDay': 'calendarCalls',
    };
    for (const { key, limitValue, window } of observations) {
      const metric = metrics[key];
      if (!metric || limitValue <= 0) continue;
      const windowId = window === 'minute' ? String(held.minute) : window === '30d' ? held.install_id + ':' + held.restore_start : '';
      this.sql.exec(
        'INSERT INTO usage_measurement_totals (day, limit_key, window_id, value) VALUES (?, ?, ?, ?) ON CONFLICT(day, limit_key, window_id) DO UPDATE SET value = value + excluded.value',
        held.day, key, windowId, actual[metric] ?? 0);
      const from = window === '7d' ? utcDay(Date.parse(held.day) - 6 * dayMs) : window === '30d' ? utcDay(held.restore_start!) : held.day;
      const { value } = this.sql.exec<{ value: number }>(
        'SELECT COALESCE(SUM(value), 0) AS value FROM usage_measurement_totals WHERE day BETWEEN ? AND ? AND limit_key = ? AND window_id = ?',
        from, held.day, key, windowId).one();
      this.recordThresholdSample(held.day, key, plan, thresholds, value, limitValue);
    }
  }

  recordThresholdSample(day: string, key: LimitKey, plan: Plan, thresholds: readonly number[], value: number, limitValue: number) {
    if (limitValue <= 0) return;
    const previous = this.sql.exec<{ configured: string; reached: string }>(
      'SELECT configured, reached FROM usage_measurement_samples WHERE day = ? AND limit_key = ? AND plan = ?', day, key, plan).toArray()[0];
    const configured = new Set<number>(previous ? JSON.parse(previous.configured) : []);
    const reached = new Set<number>(previous ? JSON.parse(previous.reached) : []);
    for (const pct of thresholds) {
      if (!Number.isInteger(pct) || pct < 1 || pct > 100) continue;
      configured.add(pct);
      if (BigInt(value) * 100n >= BigInt(limitValue) * BigInt(pct)) reached.add(pct);
    }
    const seen = JSON.stringify([...configured]);
    const crossed = JSON.stringify([...reached]);
    if (previous?.configured === seen && previous.reached === crossed) return;
    this.ensureDay(day);
    this.sql.exec(
      'INSERT INTO usage_measurement_samples (day, limit_key, plan, configured, reached) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day, limit_key, plan) DO UPDATE SET configured=excluded.configured, reached=excluded.reached',
      day, key, plan, seen, crossed);
  }

  seed(days: readonly UsageSeed[], recoveredAt?: number) {
    for (const day of days) {
      if (recoveredAt !== undefined && day.day < utcDay(recoveredAt)) {
        this.sql.exec('INSERT INTO usage_day (day, reported_at) VALUES (?, ?) ON CONFLICT(day) DO NOTHING', day.day, recoveredAt);
      } else {
        this.ensureDay(day.day);
      }
      const floors = this.seedFloors(day.day);
      for (const key of keys) {
        const value = day[key];
        if (value === undefined) continue;
        floors[key] = Math.max(floors[key] ?? 0, value);
        this.sql.exec(`UPDATE usage_day SET ${columns[key]} = MAX(${columns[key]}, ?) WHERE day = ?`, floors[key], day.day);
      }
      this.sql.exec(`
        INSERT INTO usage_seed_floors (day, counters) VALUES (?, ?)
        ON CONFLICT(day) DO UPDATE SET counters = excluded.counters
      `, day.day, JSON.stringify(floors));
    }
  }

  recordFree(days: Iterable<[string, UsageDeltas]>) {
    for (const [day, delta] of days) this.add(day, delta);
  }

  startFreeDay(day: string, key: 'syncChecks' | 'otherRequests'): boolean {
    return this.sql.exec(
      `INSERT INTO usage_day (day, ${columns[key]}) VALUES (?, 1) ON CONFLICT(day) DO NOTHING RETURNING day`, day,
    ).toArray().length > 0;
  }

  pendingDays(cutoff?: string, max = 100): string[] {
    return this.sql.exec<{ day: string }>(`
      SELECT day FROM usage_day
      WHERE reported_at IS NULL AND (? IS NULL OR day <= ?)
        AND NOT EXISTS (SELECT 1 FROM daily_outbox WHERE daily_outbox.day = usage_day.day)
      ORDER BY day LIMIT ?
    `, cutoff ?? null, cutoff ?? null, max).toArray().map(row => row.day);
  }

  report(day: string): DailyUsage {
    const { marks, limit_hits, ...usage } = this.sql.exec<
      { day: string; marks: string; limit_hits: string } & Record<UsageMetric, number>
    >(`SELECT day, marks, limit_hits, ${selectUsage} FROM usage_day WHERE day = ?`, day).one();
    const summary = Object.entries(JSON.parse(marks) as Record<string, Mark>)
      .map(([key, { pct, at }]) => [key, { pct, at }]);
    const measurements = this.sql.exec<{ limit_key: NonNullable<DailyEvent['measurements']>[number]['limitKey']; plan: Plan; configured: string; reached: string }>(
      'SELECT limit_key, plan, configured, reached FROM usage_measurement_samples WHERE day = ? ORDER BY limit_key, plan', day
    ).toArray().map(row => ({ limitKey: row.limit_key, plan: row.plan, configured: JSON.parse(row.configured) as number[], reached: JSON.parse(row.reached) as number[] }));
    const activity = this.sql.exec<{ country: string | null; plan: Plan }>(
      'SELECT country, plan FROM foreground_activity WHERE day=?', day).toArray()[0];
    const syncActivity = this.sql.exec<{ journalOps: number; checkpointRequests: number; checkpointUnits: number }>(
      'SELECT journal_ops AS journalOps, checkpoint_requests AS checkpointRequests, checkpoint_units AS checkpointUnits FROM reading_sync_usage WHERE day=?', day).toArray()[0];
    return { ...usage, marks: Object.fromEntries(summary), limitHits: JSON.parse(limit_hits) as DailyEvent['limitHits'], ...(measurements.length ? { measurements } : {}), ...(activity ? { activity } : {}), ...(syncActivity ? { syncActivity } : {}) };
  }

  view(now: number, pending: ReadonlyMap<string, UsageDeltas>) {
    const day = utcDay(now);
    const month = utcMonth(day);
    const totals = (from: string) => {
      const fields = keys.map(key => `COALESCE(SUM(${columns[key]}), 0) AS ${key}`).join(', ');
      const total = this.sql.exec<Record<UsageMetric, number>>(
        `SELECT ${fields} FROM usage_day WHERE day BETWEEN ? AND ?`, from, day,
      ).one();
      for (const [date, delta] of pending) {
        if (date < from || date > day) continue;
        for (const key of keys) total[key] += delta[key] ?? 0;
      }
      return Object.fromEntries(keys.map(key => [key, Math.min(total[key], Number.MAX_SAFE_INTEGER)]));
    };
    return { today: totals(day), week: totals(utcDay(now - 6 * dayMs)), month: totals(month) };
  }

  history() {
    return this.sql.exec<{ day: string } & Record<UsageMetric, number>>(
      `SELECT day, ${selectUsage} FROM usage_day ORDER BY day`,
    ).toArray();
  }

  private downloadWindow(day: string, now: number, bytes: number, limit: number, nextDay: number) {
    const rows = this.sql.exec<{ day: string; down_bytes: number }>(
      'SELECT day, down_bytes FROM usage_day WHERE day BETWEEN ? AND ? AND down_bytes > 0 ORDER BY day',
      utcDay(now - 6 * dayMs), day,
    ).toArray();
    const used = rows.reduce((sum, row) => sum + row.down_bytes, 0);
    if (bytes <= 0 || bytes <= limit - used) return { used, retryAt: nextDay };
    let remaining = used;
    let retryAt = nextDay;
    for (const row of rows) {
      remaining -= row.down_bytes;
      retryAt = Date.parse(row.day) + 7 * dayMs;
      if (bytes <= limit - remaining) break;
    }
    return { used, retryAt };
  }

  private thresholdMarks(
    today: UsageRow | undefined, observations: BudgetObservation[], thresholds: readonly number[],
    installId: string, restore: RestoreRow | undefined, now: number,
  ) {
    let daily: Marks | undefined;
    let restoreMarks: Crossings | undefined;
    const existing = JSON.parse(today?.marks ?? '{}') as Marks;
    for (const observation of observations) {
      const key = observation.key;
      const current = existing[key];
      const windowId = observation.window === 'minute' ? Math.floor(now / minuteMs) : Date.parse(utcDay(now));
      const isRestore = observation.window === '30d' && restore !== undefined;
      let previous: Crossings = current?.window?.id === windowId ? current.window.crossed : {};
      if (isRestore) {
        const row = this.sql.exec<{ crossed: string }>(
          'SELECT crossed FROM restore_usage_marks WHERE install_id = ? AND window_start = ?', installId, restore.window_start,
        ).toArray()[0];
        previous = row ? JSON.parse(row.crossed) as Crossings : {};
      }
      const crossed = crossedThresholds(observation, thresholds, previous, now);
      const points = Object.keys(crossed).map(Number);
      if (!points.length) continue;
      const pct = Math.max(current?.pct ?? 0, ...points);
      const crossedToday = { ...crossed, ...current?.crossed };
      const windowCrossed = { ...previous, ...crossed };
      if (isRestore) restoreMarks = windowCrossed;
      daily ??= { ...existing };
      daily[key] = {
        pct, at: current?.pct === pct ? current.at : now,
        crossed: crossedToday,
        ...(isRestore ? {} : { window: { id: windowId, crossed: windowCrossed } }),
      };
    }
    return { daily, restore: restoreMarks };
  }

  private day(day: string) {
    return this.sql.exec<UsageRow>(`SELECT day, minute, minute_writes, marks, ${selectUsage} FROM usage_day WHERE day = ?`, day).toArray()[0];
  }

  private restore(installId: string) {
    return this.sql.exec<RestoreRow>(
      'SELECT window_start, bytes_used FROM restore_grants WHERE install_id = ?', installId,
    ).toArray()[0];
  }

  private ensureDay(day: string) {
    this.sql.exec('INSERT INTO usage_day (day) VALUES (?) ON CONFLICT(day) DO NOTHING', day);
  }

  private seedFloors(day: string): UsageDeltas {
    const row = this.sql.exec<{ counters: string }>('SELECT counters FROM usage_seed_floors WHERE day = ?', day).toArray()[0];
    return row ? JSON.parse(row.counters) as UsageDeltas : {};
  }

  private add(day: string, delta: UsageDeltas, marks?: Marks) {
    this.ensureDay(day);
    const entries = keys.filter(key => delta[key] !== undefined);
    if (!entries.length && !marks) return;
    const floors = entries.some(key => delta[key]! < 0) ? this.seedFloors(day) : {};
    const set = entries.map(key => `${columns[key]} = MIN(${Number.MAX_SAFE_INTEGER}, MAX(?, ${columns[key]} + ?))`);
    const params: (number | string)[] = entries.flatMap(key => [floors[key] ?? 0, delta[key]!]);
    if (marks) {
      set.push('marks = ?');
      params.push(JSON.stringify(marks));
    }
    this.sql.exec(`UPDATE usage_day SET ${set.join(', ')} WHERE day = ?`, ...params, day);
  }
}
