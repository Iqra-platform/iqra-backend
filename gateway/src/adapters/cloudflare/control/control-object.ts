import { DurableObject } from 'cloudflare:workers';
import { canonicalJson } from '../../../core/canonical-json';
import { defaultControl, withoutRetiredReadingLimits, type ControlPatch, type ControlSnapshot } from '../../../core/control';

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
    const stored = this.ctx.storage.kv.get<ControlSnapshot>('settings') ?? defaultControl;
    return { ...stored, limits: withoutRetiredReadingLimits(stored.limits) };
  }

  update(patch: ControlPatch, delivery: Delivery): boolean {
    const { sql, kv } = this.ctx.storage;
    return this.ctx.storage.transactionSync(() => {
      const revision = patch.controlRevision;
      const managed = kv.get<{ revision: number; payload: string }>('managedSettings');
      if (managed && revision === undefined) return false;
      const payload = revision === undefined ? undefined : canonicalJson(patch);
      if (managed && revision !== undefined && revision <= managed.revision) {
        return revision === managed.revision && payload === managed.payload;
      }
      sql.exec('DELETE FROM applied_control_update WHERE expires_at < ?', delivery.now);
      const duplicate = sql.exec('SELECT id FROM applied_control_update WHERE id = ?', delivery.id).toArray()[0];
      if (duplicate) return true;
      const current = this.read();
      if (current.planCatalog && !patch.planCatalog) return false;
      // The signed replay digest above includes legacy keys. Only the effective snapshot filters them out.
      const updated = withoutRetiredReadingLimits(patch.limits ?? {});
      const planLimits = patch.planCatalog ? updated : current.limits;
      kv.put('settings', {
        ...(patch.planCatalog && { planCatalog: true }),
        switches: { ...current.switches, ...patch.switches },
        limits: {
          ...planLimits,
          free: { ...current.limits.free, ...updated.free },
          subscriber: { ...current.limits.subscriber, ...updated.subscriber },
        },
      } satisfies ControlSnapshot);
      sql.exec('INSERT INTO applied_control_update (id, expires_at) VALUES (?, ?)', delivery.id, delivery.expiresAt);
      if (revision !== undefined) kv.put('managedSettings', { revision, payload });
      return true;
    });
  }
}
