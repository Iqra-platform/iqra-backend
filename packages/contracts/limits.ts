const integer = (unit: string, min: number, max: number, free: number, subscriber = free) => ({
  type: 'integer', unit, min, max, defaults: { free, subscriber },
} as const);

const ratio = (min: number, max: number, value: number) => ({
  type: 'number', unit: 'ratio', min, max, defaults: { free: value, subscriber: value },
} as const);

const enabled = { type: 'boolean', defaults: { free: true, subscriber: true } } as const;

// Bounds absent from the design are proposed for review at M0.
export const limits = {
  'sync.enabled': enabled,
  'sync.live.switch': enabled,
  'sync.live.maxSocketsPerReader': integer('sockets', 0, 20, 0, 10),
  'sync.live.peerTtlSec': integer('seconds', 60, 3600, 600),
  'transfer.uploads.enabled': enabled,
  'transfer.downloads.enabled': enabled,
  'sync.writes.perMinute': integer('writes', 1, 120, 10),
  'sync.writes.perDay': integer('writes', 1, 5000, 120),
  'sync.checks.perMinute': integer('checks', 1, 300, 30),
  'drive.unitsPerDay': integer('Drive quota units', 1, 325_000, 25_000, 60_000),
  'sync.shard.maxBytes': integer('bytes', 1024, 8_000_000, 8_000_000),
  'sync.lease.sec': integer('seconds', 1, 300, 30),
  'sync.drive.timeoutSec': integer('seconds', 1, 120, 20),
  'books.down.bytesPerDay': integer('bytes', 1, 10_000_000_000, 300_000_000, 1_500_000_000),
  'books.down.bytesPer7Days': integer('bytes', 1, 50_000_000_000, 1_000_000_000, 6_000_000_000),
  'books.restore.bytesPer30Days': integer('bytes', 1, 20_000_000_000, 2_000_000_000, 5_000_000_000),
  'books.up.bytesPerDay': integer('bytes', 1, 10_000_000_000, 750_000_000),
  'picker.tokensPerDay': integer('tokens', 0, 30, 5),
  'calendar.callsPerDay': integer('calls', 1, 2000, 200),
  'session.maxDevices': integer('installs', 1, 20, 5, 10),
  'session.accessTtlSec': integer('seconds', 60, 86_400, 3600),
  'session.idleDays': integer('days', 1, 180, 60),
  'signup.softLimit': integer('accounts per 30 days', 1, 100, 3),
  'governor.deferAt': ratio(0.01, 1, 0.7),
  'governor.essentialAt': ratio(0.01, 1, 0.9),
  'governor.persistSec': integer('seconds', 1, 60, 5),
  'ladder.throttleEvents': integer('events', 1, 100, 3),
  'ladder.throttleMedianX': ratio(1, 100, 3),
  'ladder.suspendMedianX': ratio(1, 100, 10),
  'ladder.suspendHours': integer('hours', 1, 2160, 72),
  'ladder.medianDriveUnits': integer('Drive quota units', 0, 325_000, 5_000),
  'ladder.medianDownBytes': integer('bytes', 0, 10_000_000_000, 100_000_000),
  // Extra allowance above the nominal plan limit. Per-minute and restore safety windows stay strict.
  'usage.overage.drive.unitsPerDay': integer('percent', 0, 100, 0),
  'usage.overage.sync.writes.perDay': integer('percent', 0, 100, 0),
  'usage.overage.books.down.bytesPerDay': integer('percent', 0, 100, 0),
  'usage.overage.books.down.bytesPer7Days': integer('percent', 0, 100, 0),
  'usage.overage.books.up.bytesPerDay': integer('percent', 0, 100, 0),
  'usage.overage.calendar.callsPerDay': integer('percent', 0, 100, 0),
  'usage.thresholds': {
    type: 'integer[]', unit: 'percent', min: 1, max: 100,
    defaults: { free: [25, 50, 75, 90, 100], subscriber: [25, 50, 75, 90, 100] },
  },
  'analytics.outlierX': ratio(1, 100, 10),
  'analytics.limitPainPct': integer('percent', 1, 100, 2),
  'analytics.dailyRetentionDays': integer('days', 1, 366, 90),
  'analytics.monthlyRetentionMonths': integer('months', 1, 60, 25),
} as const;

export type LimitKey = keyof typeof limits;
