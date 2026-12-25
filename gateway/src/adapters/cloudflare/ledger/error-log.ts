/**
 * Bounded per-reader operational error ring buffer (max 50 entries, 14-day retention).
 * Stores strictly operational metadata — never book titles, notes, file names, or request bodies.
 */
export type ReaderErrorEntry = {
  at: string;
  route: string;
  status: number;
  code: string;
};

const MAX_ENTRIES = 50;
const RETENTION_MS = 14 * 86_400_000;

export class SqliteReaderErrors {
  constructor(private readonly sql: SqlStorage) {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS reader_errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at_ms INTEGER NOT NULL,
        route TEXT NOT NULL,
        status INTEGER NOT NULL,
        code TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS reader_errors_by_time ON reader_errors(at_ms DESC, id DESC);
    `);
  }

  record(route: string, status: number, code: string, now = Date.now()): void {
    const cleanRoute = String(route).slice(0, 64);
    const cleanCode = String(code).slice(0, 64);
    const cleanStatus = Math.max(100, Math.min(599, Math.trunc(status)));
    this.sql.exec(
      'INSERT INTO reader_errors (at_ms, route, status, code) VALUES (?, ?, ?, ?)',
      now, cleanRoute, cleanStatus, cleanCode,
    );
    const cutoff = now - RETENTION_MS;
    this.sql.exec('DELETE FROM reader_errors WHERE at_ms < ?', cutoff);
    this.sql.exec(`
      DELETE FROM reader_errors WHERE id NOT IN (
        SELECT id FROM reader_errors ORDER BY at_ms DESC, id DESC LIMIT ?
      )
    `, MAX_ENTRIES);
  }

  list(now = Date.now()): ReaderErrorEntry[] {
    const cutoff = now - RETENTION_MS;
    return this.sql.exec<{ at_ms: number; route: string; status: number; code: string }>(
      'SELECT at_ms, route, status, code FROM reader_errors WHERE at_ms >= ? ORDER BY at_ms DESC, id DESC LIMIT ?',
      cutoff, MAX_ENTRIES,
    ).toArray().map(row => ({
      at: new Date(row.at_ms).toISOString(),
      route: row.route,
      status: row.status,
      code: row.code,
    }));
  }
}
