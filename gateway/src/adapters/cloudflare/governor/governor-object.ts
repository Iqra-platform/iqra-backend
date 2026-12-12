import { DurableObject } from 'cloudflare:workers';
import { resolveLimit } from '../../../core/control';
import { governorLevel, governorShards, type GovernorUsage } from '../../../core/governor';
import type { GatewayEvent } from '../../../core/types';
import { dayMs, minuteMs, utcDay } from '../../../core/usage';
import type { GovernorLevel, GovernorPort } from '../../../ports/services';
import { cachedControl } from '../control/cached-control';
import type { Control } from '../control/control-object';
import { QueueEventSink } from '../queue/producer';
import { eventId } from '../../../core/event-id';

export type GovernorEnv = {
  GOVERNOR?: DurableObjectNamespace<Governor>;
  CONTROL?: DurableObjectNamespace<Control>;
  CP_INBOX?: Queue<GatewayEvent>;
  GOVERNOR_DRIVE_UNITS_PER_MINUTE?: string;
  GOVERNOR_EGRESS_BYTES_PER_DAY?: string;
};

type DailyEvent = Extract<GatewayEvent, { kind: 'governor.daily' }>;
type Day = {
  day: string; drive_units: number; egress_bytes: number; peak: number;
  defer_minutes: number; essential_minutes: number; minute: number; minute_units: number;
  minute_level: GovernorLevel;
};

export class Governor extends DurableObject<GovernorEnv> {
  private readonly sql = this.ctx.storage.sql;
  private readonly readControl = cachedControl(this.env.CONTROL);
  private readonly holdMinute = Math.floor(Date.now() / minuteMs);
  private readonly driveCap = positive(this.env.GOVERNOR_DRIVE_UNITS_PER_MINUTE, 1_000_000);
  private readonly egressCap = positive(this.env.GOVERNOR_EGRESS_BYTES_PER_DAY, 2 ** 40);
  private totals?: Day;
  private dirty = false;
  private flushAt = 0;
  private reporting = false;

  constructor(ctx: DurableObjectState, env: GovernorEnv) {
    super(ctx, env);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS governor_days (
      day TEXT PRIMARY KEY, drive_units INTEGER NOT NULL, egress_bytes INTEGER NOT NULL,
      peak INTEGER NOT NULL, defer_minutes INTEGER NOT NULL, essential_minutes INTEGER NOT NULL,
      minute INTEGER NOT NULL, minute_units INTEGER NOT NULL, minute_level TEXT NOT NULL,
      pending TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS governor_reported (id INTEGER PRIMARY KEY CHECK(id=1), through_day TEXT NOT NULL);`);
  }

  async report(usage: GovernorUsage): Promise<GovernorLevel> {
    if (!Number.isSafeInteger(usage.driveUnits) || usage.driveUnits < 0
      || !Number.isSafeInteger(usage.egressBytes) || usage.egressBytes < 0) throw new TypeError('Invalid Governor usage');
    return this.update(usage);
  }

  async level(): Promise<GovernorLevel> {
    return this.update();
  }

  private async update(usage?: GovernorUsage): Promise<GovernorLevel> {
    const control = await this.readControl();
    const now = Date.now();
    const minute = Math.floor(now / minuteMs);
    const day = utcDay(now);
    if (this.totals?.day !== day) {
      this.persist();
      this.totals = this.sql.exec<Day>('SELECT * FROM governor_days WHERE day = ?', day).toArray()[0]
        ?? { day, drive_units: 0, egress_bytes: 0, peak: 0, defer_minutes: 0, essential_minutes: 0,
          minute, minute_units: 0, minute_level: 'normal' };
    }
    const totals = this.totals;
    if (totals.minute !== minute) {
      totals.minute = minute;
      totals.minute_units = 0;
      totals.minute_level = 'normal';
    }
    if (usage) {
      totals.drive_units += usage.driveUnits;
      totals.egress_bytes += usage.egressBytes;
      totals.minute_units += usage.driveUnits;
      totals.peak = Math.max(totals.peak, totals.minute_units);
    }
    const fraction = Math.max(totals.minute_units * governorShards / this.driveCap, totals.egress_bytes * governorShards / this.egressCap);
    const measured = governorLevel(fraction, Number(resolveLimit('governor.deferAt', 'free', control)),
      Number(resolveLimit('governor.essentialAt', 'free', control)));
    const level = minute === this.holdMinute && measured === 'normal' ? 'defer' : measured;
    if (usage && (usage.driveUnits || usage.egressBytes)) {
      if (level === 'essential' && totals.minute_level !== 'essential') {
        if (totals.minute_level === 'defer') totals.defer_minutes--;
        totals.essential_minutes++;
        totals.minute_level = 'essential';
      } else if (level === 'defer' && totals.minute_level === 'normal') {
        totals.defer_minutes++;
        totals.minute_level = 'defer';
      }
      if (!this.dirty) {
        this.flushAt = now + Number(resolveLimit('governor.persistSec', 'free', control)) * 1000;
        // Register before returning the first buffered update, so an idle shard also flushes.
        const alarm = this.ctx.storage.setAlarm(this.flushAt);
        this.dirty = true;
        await alarm;
      }
    }
    return level;
  }

  async alarm() {
    if (Date.now() >= this.flushAt) this.persist();
    else await this.ctx.storage.setAlarm(this.flushAt);
  }

  private persist() {
    if (!this.dirty || !this.totals) return;
    const d = this.totals;
    this.sql.exec(`INSERT INTO governor_days VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(day) DO UPDATE SET drive_units=excluded.drive_units, egress_bytes=excluded.egress_bytes,
        peak=excluded.peak, defer_minutes=excluded.defer_minutes, essential_minutes=excluded.essential_minutes,
        minute=excluded.minute, minute_units=excluded.minute_units, minute_level=excluded.minute_level`,
      d.day, d.drive_units, d.egress_bytes, d.peak, d.defer_minutes, d.essential_minutes, d.minute, d.minute_units, d.minute_level);
    this.dirty = false;
  }

  async sendDaily(shard: number, scheduledTime: number) {
    if (!this.env.CP_INBOX || this.reporting) return;
    if (!Number.isInteger(shard) || shard < 0 || shard >= governorShards) throw new TypeError('Invalid Governor shard');
    const until = utcDay(Math.min(scheduledTime, Date.now()));
    if (this.totals && this.totals.day < until) this.persist();
    const start = utcDay(Date.parse(until) - dayMs);
    const last = this.sql.exec<{ through_day: string }>('SELECT through_day FROM governor_reported WHERE id=1').toArray()[0]?.through_day;
    if (!last || last < start) {
      this.sql.exec("INSERT OR IGNORE INTO governor_days VALUES (?,0,0,0,0,0,0,0,'normal',NULL)", start);
    }
    this.reporting = true;
    try {
      const sink = new QueueEventSink(this.env.CP_INBOX);
      const rows = this.sql.exec<Day & { pending: string | null }>('SELECT * FROM governor_days WHERE day < ? ORDER BY day LIMIT 100', until).toArray();
      for (const row of rows) {
        const at = Date.parse(row.day) + dayMs;
        const event: DailyEvent = row.pending ? JSON.parse(row.pending) : {
          id: eventId(at), kind: 'governor.daily', v: 1, at, day: row.day, shard,
          driveUnits: row.drive_units, egressBytes: row.egress_bytes, peakUnitsPerMin: row.peak,
          deferMinutes: row.defer_minutes, essentialMinutes: row.essential_minutes,
        };
        if (!row.pending) this.sql.exec('UPDATE governor_days SET pending=? WHERE day=?', JSON.stringify(event), row.day);
        await sink.sendBatch([event]);
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('DELETE FROM governor_days WHERE day=?', row.day);
          this.sql.exec(`INSERT INTO governor_reported VALUES (1, ?) ON CONFLICT(id) DO UPDATE
            SET through_day=max(governor_reported.through_day, excluded.through_day)`, row.day);
        });
      }
    } finally {
      this.reporting = false;
    }
  }
}

export function governorPort(namespace: DurableObjectNamespace<Governor>): GovernorPort {
  return {
    report: (shard, usage) => namespace.getByName(String(shard)).report(usage),
    level: shard => namespace.getByName(String(shard)).level(),
  };
}

function positive(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid Governor quota configuration');
  return number;
}

