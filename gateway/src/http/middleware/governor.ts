import {
  admit, googleQuotaExceeded, governorShard, quotaLatchMs, reportIntervalMs, reportRequestCount,
  type GovernorOperation, type GovernorUsage,
} from '../../core/governor';
import type { GovernorLevel, GovernorPort } from '../../ports/services';

type Accumulator = GovernorUsage & { requests: number; since: number; sequence: number; level?: GovernorLevel };

export class GovernorMiddleware {
  private readonly shards = new Map<number, Accumulator>();
  private essentialUntil = 0;

  constructor(private readonly port: GovernorPort, private readonly now = Date.now) {}

  async admit(reader: string, operation: GovernorOperation, uploadBytes = 0): Promise<Response | undefined> {
    if (this.now() < this.essentialUntil) return this.rejection('essential', operation, uploadBytes);
    const shard = governorShard(reader);
    const state = this.state(shard);
    try {
      if (this.now() - state.since >= reportIntervalMs) await this.flush(shard, state);
      const level = state.level ?? await this.port.level(shard);
      // Check again because a parallel Drive request may have tripped the latch.
      return this.rejection(this.now() < this.essentialUntil ? 'essential' : level, operation, uploadBytes);
    } catch {
      return this.rejection('defer', operation, uploadBytes);
    }
  }

  async record(reader: string, usage: GovernorUsage, provider?: { status: number; reason?: string }) {
    if (provider && googleQuotaExceeded(provider.status, provider.reason)) {
      this.essentialUntil = this.now() + quotaLatchMs;
    }
    const shard = governorShard(reader);
    const state = this.state(shard);
    state.requests++;
    state.driveUnits += usage.driveUnits;
    state.egressBytes += usage.egressBytes;
    if (state.requests >= reportRequestCount || this.now() - state.since >= reportIntervalMs) {
      await this.flush(shard, state);
    }
  }

  // Drive handlers hold the accounting request open through this method for low-volume traffic.
  async flushAfterInterval(reader: string, wait: (ms: number) => Promise<unknown>) {
    const shard = governorShard(reader);
    const state = this.state(shard);
    await wait(Math.max(0, state.since + reportIntervalMs - this.now()));
    if (state.requests && this.now() - state.since >= reportIntervalMs) await this.flush(shard, state);
  }

  private state(shard: number) {
    const existing = this.shards.get(shard);
    if (existing) return existing;
    const state: Accumulator = { driveUnits: 0, egressBytes: 0, requests: 0, since: this.now(), sequence: 0 };
    this.shards.set(shard, state);
    return state;
  }

  private async flush(shard: number, state: Accumulator) {
    const { driveUnits, egressBytes, requests } = state;
    state.driveUnits = state.egressBytes = state.requests = 0;
    state.since = this.now();
    const sequence = ++state.sequence;
    try {
      const level = requests ? await this.port.report(shard, { driveUnits, egressBytes }) : await this.port.level(shard);
      if (state.sequence === sequence) state.level = level;
    } catch {
      // An ambiguous RPC failure may already have applied the usage. Avoid reporting it twice.
      if (state.sequence === sequence) state.level = 'defer';
    }
  }

  private rejection(level: GovernorLevel, operation: GovernorOperation, uploadBytes: number) {
    if (admit(level, operation, uploadBytes)) return undefined;
    const retry = level === 'essential' && this.now() < this.essentialUntil
      ? Math.ceil((this.essentialUntil - this.now()) / 1000) : 10;
    return Response.json({ error: 'busy', retryAfterSec: retry },
      { status: 503, headers: { 'Retry-After': String(retry), 'Cache-Control': 'no-store' } });
  }
}

