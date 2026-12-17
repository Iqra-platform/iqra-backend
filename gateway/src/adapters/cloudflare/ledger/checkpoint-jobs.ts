import { checkpointRetryAt, nextCheckpointAfterSuccess, nextCheckpointTime, type CheckpointTiming } from '../../../core/checkpoint-time';
import { LedgerFailure, type Checkpoint, type CheckpointResult } from '../../../core/types';
import { dayMs } from '../../../core/usage';

type Head = { generation: string; revision: number };
type JobRow = {
  generation: string; checkpoint_rev: number; manifest_id: string | null; wake_at: number | null;
  job_id: string | null; target_rev: number | null; failures: number; completed_job: string | null; completed_day: number | null;
};

export function migrateCheckpointJobs(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS checkpoint_job (
    id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL,
    checkpoint_rev INTEGER NOT NULL DEFAULT 0, manifest_id TEXT, wake_at INTEGER,
    job_id TEXT, target_rev INTEGER, failures INTEGER NOT NULL DEFAULT 0, completed_job TEXT, completed_day INTEGER,
    CHECK ((job_id IS NULL) = (target_rev IS NULL))
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS checkpoint_requests (
    request_id TEXT PRIMARY KEY, reason TEXT NOT NULL, requested_at INTEGER NOT NULL, revision INTEGER NOT NULL
  )`);
}

export class SqliteCheckpointJobs {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage, private readonly readHead: () => Head | undefined) {
    this.sql = storage.sql;
  }

  // The Reader Ledger's existing alarm should use this wake time alongside its other causes.
  nextWake() {
    const head = this.readHead();
    return head ? this.row(head.generation)?.wake_at ?? null : null;
  }

  status() {
    const head = this.readHead();
    const row = head && this.row(head.generation);
    return { revision: head?.revision ?? 0, backedUpRevision: row?.checkpoint_rev ?? 0,
      nextRunAt: row?.wake_at ?? null, failures: row?.failures ?? 0 };
  }

  requestNow(id: string, reason: string, now: number) {
    const prior = this.sql.exec<{ reason: string }>('SELECT reason FROM checkpoint_requests WHERE request_id=?', id).toArray()[0];
    if (prior) {
      if (prior.reason !== reason) throw new LedgerFailure({ code: 'conflict', rev: this.status().backedUpRevision });
      return 'accepted' as const;
    }
    const head = this.readHead();
    const row = head && this.row(head.generation);
    if (!head || head.revision <= (row?.checkpoint_rev ?? 0)) return 'up_to_date' as const;
    if (row?.job_id || (row?.wake_at != null && row.wake_at <= now)) return 'pending' as const;
    this.sql.exec('INSERT OR IGNORE INTO checkpoint_job (id,generation) VALUES (1,?)', head.generation);
    this.sql.exec('UPDATE checkpoint_job SET wake_at=? WHERE id=1 AND generation=?', now, head.generation);
    this.sql.exec('INSERT INTO checkpoint_requests VALUES (?,?,?,?)', id, reason, now, head.revision);
    return 'accepted' as const;
  }

  // Call after storing a new head. On activation, use the journal's transaction to persist both.
  markDirty(reader: string, now: number, settings: CheckpointTiming) {
    const head = this.readHead();
    if (!head || head.revision === 0) return null;
    this.sql.exec('INSERT OR IGNORE INTO checkpoint_job (id,generation) VALUES (1,?)', head.generation);
    const row = this.row(head.generation);
    if (!row) throw new LedgerFailure({ code: 'reset_required' });
    if (row.wake_at !== null || head.revision <= row.checkpoint_rev) return row.wake_at;
    const wake = row.completed_day === null ? nextCheckpointTime(now, reader, settings)
      : nextCheckpointAfterSuccess(now, row.completed_day, reader, settings);
    this.sql.exec('UPDATE checkpoint_job SET wake_at=? WHERE id=1', wake);
    return wake;
  }

  begin(now: number): (Checkpoint & { generation: string }) | null {
    return this.storage.transactionSync(() => {
      const head = this.readHead();
      const row = head && this.row(head.generation);
      if (!head || !row || row.wake_at === null || row.wake_at > now) return null;
      if (row.job_id !== null && row.target_rev !== null) {
        return { generation: head.generation, jobId: row.job_id, targetRev: row.target_rev, previousManifest: row.manifest_id };
      }
      if (head.revision <= row.checkpoint_rev) return null;
      const jobId = crypto.randomUUID();
      this.sql.exec('UPDATE checkpoint_job SET job_id=?, target_rev=? WHERE id=1', jobId, head.revision);
      return { generation: head.generation, jobId, targetRev: head.revision, previousManifest: row.manifest_id };
    });
  }

  retry(generation: string, jobId: string, now: number, settings: CheckpointTiming) {
    return this.storage.transactionSync(() => {
      const { row } = this.current(generation);
      if (row.job_id !== jobId) throw new LedgerFailure({ code: 'conflict', rev: row.checkpoint_rev });
      const wake = checkpointRetryAt(now, row.failures, settings);
      this.sql.exec('UPDATE checkpoint_job SET wake_at=?, failures=failures+1 WHERE id=1', wake);
      return wake;
    });
  }

  complete(generation: string, result: CheckpointResult, reader: string, now: number, settings: CheckpointTiming) {
    return this.storage.transactionSync(() => {
      const { head, row } = this.current(generation);
      if (row.completed_job === result.jobId && row.checkpoint_rev === result.targetRev && row.manifest_id === result.manifestId) {
        return row.wake_at;
      }
      if (row.job_id !== result.jobId || row.target_rev !== result.targetRev || result.targetRev > head.revision || !result.manifestId) {
        throw new LedgerFailure({ code: 'conflict', rev: row.checkpoint_rev });
      }
      const completedDay = Math.floor(now / dayMs);
      const wake = head.revision > result.targetRev
        ? nextCheckpointAfterSuccess(now, completedDay, reader, settings) : null;
      this.sql.exec(`UPDATE checkpoint_job SET checkpoint_rev=?,manifest_id=?,completed_job=?,completed_day=?,wake_at=?,
        job_id=NULL,target_rev=NULL,failures=0 WHERE id=1`, result.targetRev, result.manifestId, result.jobId, completedDay, wake);
      return wake;
    });
  }

  private row(generation: string) {
    return this.sql.exec<JobRow>('SELECT * FROM checkpoint_job WHERE id=1 AND generation=?', generation).toArray()[0];
  }

  private current(generation: string) {
    const head = this.readHead();
    if (!head || head.generation !== generation) throw new LedgerFailure({ code: 'reset_required' });
    const row = this.row(generation);
    if (!row) throw new LedgerFailure({ code: 'reset_required' });
    return { head, row };
  }
}
