import { deliveryBatchBytes, deliveryBatchSize, reportTime, retryDelay } from '../../../core/reporting';
import type { GatewayEvent, Plan } from '../../../core/types';
import { dayMs, minuteMs, utcDay } from '../../../core/usage';
import type { EventSink } from '../../../ports/services';
import type { SqliteUsage } from './usage-repository';
import type { AccountDeletion } from './deletion';
import type { CheckpointAlarm } from './checkpoint-alarm';

type ReportAccount = { rk: string; account_id: string; plan: Plan };
type Due = { id: string; payload: string; attempts: number };
type Options = {
  storage: DurableObjectStorage;
  usage: SqliteUsage;
  sink?: EventSink;
  account: () => ReportAccount | undefined;
  eventId: (at: number) => string;
  flushFree: () => void;
  freeFlushed: () => void;
  expireAccount: (at: number) => void;
  waitUntil: (write: Promise<void>) => void;
  now?: () => number;
  deletion?: AccountDeletion;
  checkpoint?: Pick<CheckpointAlarm, 'nextWake' | 'run'>;
  afterErase?: () => void;
};
const encoder = new TextEncoder();
const idleMs = 180 * dayMs;
const staleSessionMs = 7 * dayMs;

export class LedgerAlarm {
  private running = false;
  private readonly now: () => number;
  private readonly sql: SqlStorage;

  constructor(private readonly options: Options) {
    this.sql = options.storage.sql;
    this.now = options.now ?? Date.now;
  }

  // Call within the same synchronous storage transaction as the new work.
  schedule() {
    this.setWake(this.nextWake());
  }

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { storage, flushFree, freeFlushed, expireAccount } = this.options;
    try {
      const now = this.now();
      const deletion = this.options.deletion;
      storage.transactionSync(() => {
        this.setWake(now + minuteMs, true);
        if (this.options.sink && !deletion?.deleteInProgress()) {
          flushFree();
          this.stageReports(now);
        }
      });
      if (this.options.sink && !deletion?.deleteInProgress()) freeFlushed();
      await deletion?.run();
      await this.deliver(this.now());
      if (deletion?.readyToErase()) {
        await storage.deleteAll();
        this.options.afterErase?.();
        return;
      }
      if (!deletion?.deleteInProgress()) await this.options.checkpoint?.run();
      storage.transactionSync(() => {
        const now = this.now();
        if (this.options.sink && !deletion?.deleteInProgress()) {
          expireAccount(now);
          this.clean(now);
        }
        deletion?.deferEvent();
        this.setWake(this.nextWake(), true);
      });
    } catch {
      console.warn({ event: 'reader_ledger_alarm_retry' });
      storage.transactionSync(() => this.setWake(this.now() + minuteMs, true));
    } finally {
      this.running = false;
    }
  }

  private stageReports(now: number) {
    const { account, usage, eventId } = this.options;
    const reader = account();
    if (!reader) return;
    const yesterday = utcDay(now - dayMs);
    const cutoff = reportTime(yesterday, reader.rk) <= now ? yesterday : utcDay(now - 2 * dayMs);
    for (const day of usage.pendingDays(cutoff, deliveryBatchSize)) {
      const event: GatewayEvent = {
        id: eventId(now), kind: 'usage.daily', v: 1, at: now, rk: reader.rk, accountId: reader.account_id,
        plan: reader.plan, schemaVersion: 1, ...usage.report(day),
      };
      this.sql.exec('INSERT INTO outbox (id, kind, payload, created_at, next_at) VALUES (?, ?, ?, ?, ?)',
        event.id, event.kind, JSON.stringify(event), now, now);
      this.sql.exec('INSERT INTO daily_outbox (day, event_id) VALUES (?, ?)', day, event.id);
    }
  }

  private async deliver(now: number) {
    const { storage, sink } = this.options;
    if (!sink) return;
    const rows = this.sql.exec<Due>(`
      SELECT id, payload, attempts FROM outbox
      WHERE next_at <= ? ORDER BY next_at, created_at, id LIMIT ?
    `, now, deliveryBatchSize).toArray();
    const batch: Due[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (this.options.deletion?.canDeliver(row.id) === false) continue;
      const size = encoder.encode(row.payload).byteLength;
      if (batch.length && bytes + size > deliveryBatchBytes) break;
      batch.push(row);
      bytes += size;
    }
    if (!batch.length) return;
    try {
      await sink.sendBatch(batch.map(row => JSON.parse(row.payload) as GatewayEvent));
    } catch {
      const failedAt = this.now();
      storage.transactionSync(() => {
        for (const row of batch) {
          this.sql.exec('UPDATE outbox SET attempts = attempts + 1, next_at = ? WHERE id = ?',
            failedAt + retryDelay(row.attempts), row.id);
        }
      });
      return;
    }
    const acceptedAt = this.now();
    storage.transactionSync(() => {
      for (const row of batch) {
        this.sql.exec('UPDATE usage_day SET reported_at = ? WHERE day = (SELECT day FROM daily_outbox WHERE event_id = ?)',
          acceptedAt, row.id);
        this.sql.exec('DELETE FROM outbox WHERE id = ?', row.id);
        this.options.deletion?.acknowledge(row.id, acceptedAt);
      }
    });
  }

  private nextWake(): number | null {
    if (!this.options.sink) return this.options.checkpoint?.nextWake() ?? null;
    const { usage, account } = this.options;
    const reader = account();
    const deleting = this.options.deletion?.deleteInProgress();
    const day = !deleting && reader ? usage.pendingDays(undefined, 1)[0] : undefined;
    const row = this.sql.exec<{ outbox: number | null; state: number | null; overrides: number | null;
      reported: string | null; sessions: number | null }>(`
      SELECT (SELECT MIN(next_at) FROM outbox) AS outbox,
        (SELECT state_until FROM account WHERE id = 1 AND state IN ('throttled','suspended')) AS state,
        (SELECT MIN(expires_at) FROM overrides) AS overrides,
        (SELECT MIN(day) FROM usage_day WHERE reported_at IS NOT NULL) AS reported,
        (SELECT MIN(MIN(expires_at, COALESCE(revoked_at, expires_at))) FROM sessions) AS sessions
    `).one();
    const deletionWake = this.options.deletion?.nextWake() ?? null;
    if (deleting) {
      if (row.outbox === null) return deletionWake;
      return deletionWake === null ? row.outbox : Math.min(row.outbox, deletionWake);
    }
    const grant = this.options.deletion?.revocationPending() ? undefined : this.lastGrantUse();
    const times = [
      row.outbox, row.state, row.overrides, deletionWake, this.options.checkpoint?.nextWake() ?? null,
      day && reader ? reportTime(day, reader.rk) : null,
      grant === undefined ? null : grant + idleMs,
      row.reported === null ? null : Date.parse(row.reported) + 41 * dayMs,
      row.sessions === null ? null : row.sessions + staleSessionMs,
    ].filter((value): value is number => value !== null);
    return times.length ? Math.min(...times) : null;
  }

  private clean(now: number) {
    const cutoff = now - staleSessionMs;
    const staleSession = 'expires_at <= ? OR revoked_at <= ?';
    const { latest } = this.sql.exec<{ latest: number | null }>(
      `SELECT MAX(last_used_at) AS latest FROM sessions WHERE ${staleSession}`, cutoff, cutoff,
    ).one();
    if (latest !== null) {
      this.sql.exec(`
        INSERT INTO maintenance_state (id, last_pruned_use) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET last_pruned_use = MAX(COALESCE(last_pruned_use, 0), excluded.last_pruned_use)
      `, latest);
      this.sql.exec(`DELETE FROM sessions WHERE ${staleSession}`, cutoff, cutoff);
    }
    this.sql.exec('DELETE FROM usage_day WHERE reported_at IS NOT NULL AND day < ?', utcDay(now - 40 * dayMs));
    this.sql.exec('DELETE FROM overrides WHERE expires_at IS NOT NULL AND expires_at <= ?', now);
    const grant = this.lastGrantUse();
    if (!this.options.deletion?.revocationPending() && grant !== undefined && grant + idleMs <= now) {
      this.sql.exec('DELETE FROM google_grant WHERE id = 1');
    }
  }

  private lastGrantUse() {
    return this.sql.exec<{ latest: number }>(`
      SELECT MAX(granted_at, COALESCE((SELECT MAX(last_used_at) FROM sessions), 0),
        COALESCE((SELECT last_pruned_use FROM maintenance_state WHERE id = 1), 0)) AS latest
      FROM google_grant WHERE id = 1
    `).toArray()[0]?.latest;
  }

  private setWake(time: number | null, force = false) {
    const { storage, waitUntil } = this.options;
    const at = time === null ? null : Math.max(1, time);
    const current = this.sql.exec<{ alarm_at: number | null }>(
      'SELECT alarm_at FROM maintenance_state WHERE id = 1',
    ).toArray()[0]?.alarm_at ?? null;
    if (!force && at === current) return;
    this.sql.exec(`
      INSERT INTO maintenance_state (id, alarm_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET alarm_at = excluded.alarm_at
    `, at);
    waitUntil(at === null ? storage.deleteAlarm() : storage.setAlarm(at));
  }
}
