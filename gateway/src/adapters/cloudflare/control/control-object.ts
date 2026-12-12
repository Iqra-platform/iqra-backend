import { DurableObject } from 'cloudflare:workers';
import { defaultControl, type ControlPatch, type ControlSnapshot } from '../../../core/control';

export const controlObjectName = 'global';

type Delivery = { id: string; now: number; expiresAt: number };

export class Control extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS applied_control_update (
        id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
  }

  read(): ControlSnapshot {
    return this.ctx.storage.kv.get<ControlSnapshot>('settings') ?? defaultControl;
  }

  update(patch: ControlPatch, delivery: Delivery): void {
    const { sql, kv } = this.ctx.storage;
    this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM applied_control_update WHERE expires_at < ?', delivery.now);
      const duplicate = sql.exec('SELECT id FROM applied_control_update WHERE id = ?', delivery.id).toArray()[0];
      if (duplicate) return;
      const current = this.read();
      kv.put('settings', {
        switches: { ...current.switches, ...patch.switches },
        limits: {
          free: { ...current.limits.free, ...patch.limits?.free },
          subscriber: { ...current.limits.subscriber, ...patch.limits?.subscriber },
        },
      } satisfies ControlSnapshot);
      sql.exec('INSERT INTO applied_control_update (id, expires_at) VALUES (?, ?)', delivery.id, delivery.expiresAt);
    });
  }
}
