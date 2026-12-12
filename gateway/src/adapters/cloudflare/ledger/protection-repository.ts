import type { LimitKey } from '@iqra/contracts/limits';
import { nextLadder, type BudgetObservation } from '../../../core/protection';
import type { AccountState, GatewayEvent } from '../../../core/types';

type Account = {
  rk: string; account_id: string; state: AccountState; state_until: number | null; state_reason: string | null;
  ladder_hour: number | null; ladder_events: number; flagged_at: number | null;
};
type ProtectionEvent = Extract<GatewayEvent, { kind: 'limit.hit' | 'account.state' | 'abuse.flag' }>;
type EventBody = {
  [K in ProtectionEvent['kind']]: Omit<Extract<ProtectionEvent, { kind: K }>, 'id' | 'at' | 'v' | 'rk' | 'accountId'>;
}[ProtectionEvent['kind']];

/** Mutations are called within the reader's SQLite transaction. */
export class SqliteProtection {
  constructor(private readonly sql: SqlStorage, private readonly eventId: (now: number) => string) {}

  hit(
    account: Account, observation: BudgetObservation, op: string, now: number,
    usage: { driveUnits: number; downBytes: number }, limit: (key: LimitKey) => number,
  ) {
    this.enqueue(account, now, {
      kind: 'limit.hit', limit: observation.key, window: observation.window,
      value: observation.value, limitValue: observation.limitValue, op,
    });
    const decision = nextLadder(account, now, usage, {
      events: limit('ladder.throttleEvents'), throttleX: limit('ladder.throttleMedianX'),
      suspendX: limit('ladder.suspendMedianX'), suspendHours: limit('ladder.suspendHours'),
      medianUnits: limit('ladder.medianDriveUnits'), medianBytes: limit('ladder.medianDownBytes'),
    });
    if (!decision.step) {
      this.sql.exec('UPDATE account SET ladder_hour = ?, ladder_events = ? WHERE id = 1', decision.hour, decision.hits);
      return;
    }
    const reason = decision.step === 2 ? 'ladder_step_2' : 'ladder_step_3';
    this.sql.exec(`
      UPDATE account SET
        state = ?, state_until = ?, state_reason = ?, ladder_hour = ?, ladder_events = 0, flagged_at = ?
      WHERE id = 1
    `, decision.state, decision.until, reason, decision.hour, decision.step === 2 ? now : account.flagged_at);
    this.enqueue(account, now, {
      kind: 'account.state', from: account.state, to: decision.state, until: decision.until, reason,
    });
    this.enqueue(account, now, {
      kind: 'abuse.flag', step: decision.step, rule: decision.rule,
      evidence: { limitHits: decision.hits, driveUnits: usage.driveUnits, downBytes: usage.downBytes },
    });
  }

  expire(account: Account, now: number) {
    this.sql.exec(`
      UPDATE account SET state = 'active', state_until = NULL, state_reason = NULL, ladder_hour = NULL, ladder_events = 0
      WHERE id = 1
    `);
    this.enqueue(account, now, {
      kind: 'account.state', from: account.state, to: 'active', until: null, reason: 'protection_expired',
    });
  }

  private enqueue(account: Account, now: number, body: EventBody) {
    const id = this.eventId(now);
    const event = { ...body, id, v: 1, at: now, rk: account.rk, accountId: account.account_id };
    this.sql.exec('INSERT INTO outbox (id, kind, payload, created_at, next_at) VALUES (?, ?, ?, ?, ?)',
      id, event.kind, JSON.stringify(event), now, now);
  }
}
