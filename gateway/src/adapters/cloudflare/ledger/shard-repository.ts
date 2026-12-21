import { isValidShardName } from '../../../core/shards';
import type { ListedShard } from '../../google/sync-drive';

export type ShardStateView = {
  revision: number;
  adopted: boolean;
  shards: Record<string, { rev: number; size: number }>;
};

export type StoredShard = { name: string; driveFileId: string; rev: number; size: number };

const revisionKey = 'shard_revision';

/** SQLite persistence for legacy Drive sync shard revisions. */
export class SqliteShards {
  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql() {
    return this.storage.sql;
  }

  revision(): number {
    return this.storage.kv.get<number>(revisionKey) ?? 0;
  }

  private setRevision(value: number) {
    this.storage.kv.put(revisionKey, value);
  }

  state(): ShardStateView {
    const adopted = this.sql.exec<{ adopted_at: number | null }>('SELECT adopted_at FROM account WHERE id = 1')
      .toArray()[0]?.adopted_at !== null;
    const rows = this.sql.exec<{ name: string; rev: number; size: number }>('SELECT name, rev, size FROM shards')
      .toArray();
    const shards: Record<string, { rev: number; size: number }> = {};
    for (const row of rows) shards[row.name] = { rev: row.rev, size: row.size };
    return { revision: this.revision(), adopted, shards };
  }

  adopt(listed: readonly ListedShard[], now: number): ShardStateView {
    return this.storage.transactionSync(() => {
      const account = this.sql.exec<{ adopted_at: number | null }>('SELECT adopted_at FROM account WHERE id = 1').toArray()[0];
      if (!account) return { revision: 0, adopted: false, shards: {} };
      if (account.adopted_at === null) {
        let adoptedAny = false;
        for (const entry of listed) {
          if (!isValidShardName(entry.name)) continue;
          const exists = this.sql.exec('SELECT 1 FROM shards WHERE name = ?', entry.name).toArray().length > 0;
          if (!exists) {
            this.sql.exec(
              'INSERT INTO shards (name, drive_file_id, rev, size, updated_at, orphan_check) VALUES (?, ?, 1, ?, ?, 0)',
              entry.name, entry.driveFileId, entry.size, now,
            );
            adoptedAny = true;
          }
        }
        this.sql.exec('UPDATE account SET adopted_at = ? WHERE id = 1', now);
        if (adoptedAny && this.revision() < 1) this.setRevision(1);
      }
      return this.state();
    });
  }

  get(name: string): StoredShard | null {
    const row = this.sql.exec<{ name: string; drive_file_id: string; rev: number; size: number }>(
      'SELECT name, drive_file_id, rev, size FROM shards WHERE name = ?',
      name,
    ).toArray()[0];
    return row ? { name: row.name, driveFileId: row.drive_file_id, rev: row.rev, size: row.size } : null;
  }

  commit(name: string, driveFileId: string, expectedRev: number, size: number, now: number): { rev: number; revision: number } {
    return this.storage.transactionSync(() => {
      const nextRev = expectedRev + 1;
      this.sql.exec(`
        INSERT INTO shards (name, drive_file_id, rev, size, updated_at, orphan_check)
        VALUES (?, ?, ?, ?, ?, 0)
        ON CONFLICT(name) DO UPDATE SET
          drive_file_id = excluded.drive_file_id,
          rev = excluded.rev,
          size = excluded.size,
          updated_at = excluded.updated_at,
          orphan_check = 0
      `, name, driveFileId, nextRev, size, now);
      const nextRevision = this.revision() + 1;
      this.setRevision(nextRevision);
      return { rev: nextRev, revision: nextRevision };
    });
  }
}
