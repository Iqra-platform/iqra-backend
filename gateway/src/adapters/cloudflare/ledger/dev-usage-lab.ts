/**
 * Dev-only usage lab telemetry stored inside ReaderLedger DO SQLite.
 * Strictly disabled in production. Holds integer counters only — never reader content, titles, or tokens.
 */
export const DEV_ACTION_KEYS = [
  'highlights',
  'notes',
  'bookmarks',
  'positions',
  'readMarks',
  'reviews',
  'sessions',
  'booksImported',
  'booksUploaded',
  'booksDownloaded',
  'uploadBytes',
  'downloadBytes',
] as const;

export type DevActionKey = (typeof DEV_ACTION_KEYS)[number];
export type DevActionDeltas = Partial<Record<DevActionKey, number>>;

export type DevRouteKey =
  | 'state200'
  | 'state304'
  | 'shardGet'
  | 'shardPut'
  | 'batch'
  | 'liveTicket'
  | 'wsUpgrade'
  | 'wsBroadcast'
  | 'auth'
  | 'books'
  | 'calendar'
  | 'other'
  | 'errors4xx'
  | 'errors5xx';

export const DEV_DRIVE_OP_KEYS = [
  'stateList',
  'shardRead',
  'shardWrite',
  'bookUpload',
  'bookDownload',
  'bookDelete',
  'calendar',
] as const;

export type DevDriveOpKey = (typeof DEV_DRIVE_OP_KEYS)[number];
export type DevDriveOpDeltas = Partial<Record<DevDriveOpKey, number>>;

export type DevLabRecordInput = {
  installId: string;
  platform: 'web' | 'android' | 'unknown';
  route: DevRouteKey;
  status?: number;
  driveUnits?: number;
  driveRequests?: number;
  driveOps?: DevDriveOpDeltas;
  syncWrites?: number;
  syncChecks?: number;
  downBytes?: number;
  upBytes?: number;
  estSqliteReads?: number;
  estSqliteWrites?: number;
};

export type DevLabDeviceView = {
  installId: string;
  platform: string;
  lastSeenAt: number;
  requests: number;
  state200: number;
  state304: number;
  shardGet: number;
  shardPut: number;
  batch: number;
  liveTicket: number;
  wsUpgrade: number;
  wsBroadcast: number;
  driveUnits: number;
  downBytes: number;
  upBytes: number;
  errors4xx: number;
  errors5xx: number;
};

export type DevLabSnapshot = {
  enabled: true;
  accountId: string;
  startedAt: number;
  resetAt: number | null;
  asOf: number;
  totals: {
    gatewayRequests: number;
    state200: number;
    state304: number;
    shardGet: number;
    shardPut: number;
    batch: number;
    liveTicket: number;
    wsUpgrade: number;
    wsBroadcast: number;
    auth: number;
    books: number;
    calendar: number;
    other: number;
    errors4xx: number;
    errors5xx: number;
    driveUnits: number;
    driveRequests: number;
    wastedDriveUnits: number;
    wastedBytes: number;
    syncWrites: number;
    syncChecks: number;
    downBytes: number;
    upBytes: number;
    estSqliteReads: number;
    estSqliteWrites: number;
  };
  driveOps: Record<DevDriveOpKey, number>;
  errorsByRoute: Record<string, number>;
  errorsByStatus: Record<string, number>;
  devices: DevLabDeviceView[];
  readerActions: Record<DevActionKey, number>;
};

const maxCountDelta = 100_000;
const maxByteDelta = 50_000_000_000;

export function parseDevActions(value: unknown): DevActionDeltas | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const out: DevActionDeltas = {};
  let hasAny = false;
  for (const [key, raw] of Object.entries(input)) {
    if (!(DEV_ACTION_KEYS as readonly string[]).includes(key)) return null;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return null;
    const max = key.endsWith('Bytes') ? maxByteDelta : maxCountDelta;
    if (raw > max) return null;
    if (raw > 0) {
      out[key as DevActionKey] = raw;
      hasAny = true;
    }
  }
  return hasAny ? out : {};
}

export class SqliteDevUsageLab {
  private ready = false;

  constructor(private readonly sql: SqlStorage) {}

  private ensure(now: number): void {
    if (this.ready) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS dev_lab_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        started_at INTEGER NOT NULL,
        reset_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS dev_lab_counters (
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket, key)
      );
      CREATE TABLE IF NOT EXISTS dev_lab_devices (
        install_id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
    `);
    this.sql.exec(
      'INSERT OR IGNORE INTO dev_lab_meta (id, started_at, reset_at) VALUES (1, ?, NULL)',
      now,
    );
    this.ready = true;
  }

  private bump(bucket: string, key: string, delta: number): void {
    if (!delta || delta <= 0) return;
    this.sql.exec(
      `INSERT INTO dev_lab_counters (bucket, key, value) VALUES (?, ?, ?)
       ON CONFLICT(bucket, key) DO UPDATE SET value = value + excluded.value`,
      bucket,
      key,
      Math.trunc(delta),
    );
  }

  private touchDevice(installId: string, platform: string, now: number): void {
    this.sql.exec(
      `INSERT INTO dev_lab_devices (install_id, platform, last_seen_at) VALUES (?, ?, ?)
       ON CONFLICT(install_id) DO UPDATE SET
         platform = CASE WHEN excluded.platform = 'unknown' THEN dev_lab_devices.platform ELSE excluded.platform END,
         last_seen_at = excluded.last_seen_at`,
      installId.slice(0, 64),
      platform,
      now,
    );
  }

  recordRequest(input: DevLabRecordInput, now = Date.now()): void {
    this.ensure(now);
    const id = input.installId.slice(0, 64);
    const devBucket = 'dev:' + id;
    this.touchDevice(id, input.platform, now);

    const isHttpRequest = input.route !== 'wsBroadcast';
    if (isHttpRequest) {
      this.bump('total', 'gatewayRequests', 1);
      this.bump(devBucket, 'requests', 1);
    }
    this.bump('total', input.route, 1);
    this.bump(devBucket, input.route, 1);

    if (input.status !== undefined) {
      if (input.status >= 500) {
        this.bump('total', 'errors5xx', 1);
        this.bump(devBucket, 'errors5xx', 1);
      } else if (input.status >= 400) {
        this.bump('total', 'errors4xx', 1);
        this.bump(devBucket, 'errors4xx', 1);
      }
      if (input.status >= 400) {
        this.bump('errRoute', input.route, 1);
        this.bump('status', String(input.status), 1);
        const wastedBytes = (input.upBytes ?? 0) + (input.downBytes ?? 0);
        if (wastedBytes > 0) this.bump('total', 'wastedBytes', wastedBytes);
        const wastedUnits = input.driveUnits ?? 0;
        if (wastedUnits > 0) this.bump('total', 'wastedDriveUnits', wastedUnits);
      }
    }

    for (const [key, val] of [
      ['driveUnits', input.driveUnits ?? 0],
      ['driveRequests', input.driveRequests ?? 0],
      ['syncWrites', input.syncWrites ?? 0],
      ['syncChecks', input.syncChecks ?? 0],
      ['downBytes', input.downBytes ?? 0],
      ['upBytes', input.upBytes ?? 0],
      ['estSqliteReads', input.estSqliteReads ?? 1],
      ['estSqliteWrites', input.estSqliteWrites ?? 0],
    ] as const) {
      if (val > 0) {
        this.bump('total', key, val);
        if (key === 'driveUnits' || key === 'downBytes' || key === 'upBytes') {
          this.bump(devBucket, key, val);
        }
      }
    }
    if (input.driveOps) {
      for (const key of DEV_DRIVE_OP_KEYS) {
        const val = input.driveOps[key] ?? 0;
        if (val > 0) this.bump('drive', key, val);
      }
    }
  }

  recordActions(installId: string, platform: 'web' | 'android' | 'unknown', deltas: DevActionDeltas, now = Date.now()): void {
    this.ensure(now);
    this.touchDevice(installId.slice(0, 64), platform, now);
    for (const key of DEV_ACTION_KEYS) {
      const val = deltas[key] ?? 0;
      if (val > 0) this.bump('actions', key, val);
    }
  }

  read(accountId: string, now = Date.now()): DevLabSnapshot {
    this.ensure(now);
    const meta = this.sql.exec<{ started_at: number; reset_at: number | null }>(
      'SELECT started_at, reset_at FROM dev_lab_meta WHERE id = 1',
    ).toArray()[0] ?? { started_at: now, reset_at: null };
    const rows = this.sql.exec<{ bucket: string; key: string; value: number }>(
      'SELECT bucket, key, value FROM dev_lab_counters',
    ).toArray();
    const maps = new Map<string, Map<string, number>>();
    for (const row of rows) {
      let bucket = maps.get(row.bucket);
      if (!bucket) { bucket = new Map(); maps.set(row.bucket, bucket); }
      bucket.set(row.key, row.value);
    }
    const get = (bucket: string, key: string) => maps.get(bucket)?.get(key) ?? 0;

    const deviceRows = this.sql.exec<{ install_id: string; platform: string; last_seen_at: number }>(
      'SELECT install_id, platform, last_seen_at FROM dev_lab_devices ORDER BY last_seen_at DESC LIMIT 50',
    ).toArray();
    const devices: DevLabDeviceView[] = deviceRows.map(d => {
      const b = 'dev:' + d.install_id;
      return {
        installId: d.install_id,
        platform: d.platform,
        lastSeenAt: d.last_seen_at,
        requests: get(b, 'requests'),
        state200: get(b, 'state200'),
        state304: get(b, 'state304'),
        shardGet: get(b, 'shardGet'),
        shardPut: get(b, 'shardPut'),
        batch: get(b, 'batch'),
        liveTicket: get(b, 'liveTicket'),
        wsUpgrade: get(b, 'wsUpgrade'),
        wsBroadcast: get(b, 'wsBroadcast'),
        driveUnits: get(b, 'driveUnits'),
        downBytes: get(b, 'downBytes'),
        upBytes: get(b, 'upBytes'),
        errors4xx: get(b, 'errors4xx'),
        errors5xx: get(b, 'errors5xx'),
      };
    });

    const readerActions = Object.fromEntries(
      DEV_ACTION_KEYS.map(key => [key, get('actions', key)]),
    ) as Record<DevActionKey, number>;

    const driveOps = Object.fromEntries(
      DEV_DRIVE_OP_KEYS.map(key => [key, get('drive', key)]),
    ) as Record<DevDriveOpKey, number>;

    const errorsByRoute = Object.fromEntries(maps.get('errRoute')?.entries() ?? []);
    const errorsByStatus = Object.fromEntries(maps.get('status')?.entries() ?? []);

    return {
      enabled: true,
      accountId,
      startedAt: meta.started_at,
      resetAt: meta.reset_at,
      asOf: now,
      totals: {
        gatewayRequests: get('total', 'gatewayRequests'),
        state200: get('total', 'state200'),
        state304: get('total', 'state304'),
        shardGet: get('total', 'shardGet'),
        shardPut: get('total', 'shardPut'),
        batch: get('total', 'batch'),
        liveTicket: get('total', 'liveTicket'),
        wsUpgrade: get('total', 'wsUpgrade'),
        wsBroadcast: get('total', 'wsBroadcast'),
        auth: get('total', 'auth'),
        books: get('total', 'books'),
        calendar: get('total', 'calendar'),
        other: get('total', 'other'),
        errors4xx: get('total', 'errors4xx'),
        errors5xx: get('total', 'errors5xx'),
        driveUnits: get('total', 'driveUnits'),
        driveRequests: get('total', 'driveRequests'),
        wastedDriveUnits: get('total', 'wastedDriveUnits'),
        wastedBytes: get('total', 'wastedBytes'),
        syncWrites: get('total', 'syncWrites'),
        syncChecks: get('total', 'syncChecks'),
        downBytes: get('total', 'downBytes'),
        upBytes: get('total', 'upBytes'),
        estSqliteReads: get('total', 'estSqliteReads'),
        estSqliteWrites: get('total', 'estSqliteWrites'),
      },
      driveOps,
      errorsByRoute,
      errorsByStatus,
      devices,
      readerActions,
    };
  }

  reset(now = Date.now()): { startedAt: number; resetAt: number } {
    this.ensure(now);
    this.sql.exec('DELETE FROM dev_lab_counters');
    this.sql.exec('DELETE FROM dev_lab_devices');
    this.sql.exec('UPDATE dev_lab_meta SET started_at = ?, reset_at = ? WHERE id = 1', now, now);
    return { startedAt: now, resetAt: now };
  }
}
