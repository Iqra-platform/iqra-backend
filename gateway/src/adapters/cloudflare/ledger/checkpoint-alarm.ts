import { checkpointSettings } from '../../../core/checkpoint-time';
import type { ControlSnapshot } from '../../../core/control';
import type { GoogleToken, Plan, ReadingRecord } from '../../../core/types';
import type { EncryptedCheckpointFile } from './checkpoint-file';
import type { SqliteCheckpointJobs } from './checkpoint-jobs';

type Dependencies = {
  jobs: Pick<SqliteCheckpointJobs, 'begin' | 'nextWake' | 'retry' | 'complete'>;
  settings: () => Promise<ControlSnapshot>;
  account: () => { rk: string; plan: Plan } | undefined;
  token: () => Promise<GoogleToken>;
  file: (maxBytes: number) => Pick<EncryptedCheckpointFile, 'publish'> | Promise<Pick<EncryptedCheckpointFile, 'publish'>>;
  readAt: (generation: string, revision: number, maxBytes: number) => Promise<readonly ReadingRecord[]>;
  now?: () => number;
};

export class CheckpointAlarm {
  constructor(private readonly deps: Dependencies) {}

  nextWake() {
    return this.deps.account() ? this.deps.jobs.nextWake() : null;
  }

  async run() {
    const { account, file, jobs, readAt, settings, token, now = Date.now } = this.deps;
    const wake = this.nextWake();
    if (wake === null || wake > now()) return;
    const control = await settings();
    const reader = account();
    if (!reader) return;
    const policy = checkpointSettings(reader.plan, control);
    const job = jobs.begin(now());
    if (!job) return;
    try {
      const access = await token();
      if (!account()) return;
      const publisher = await file(policy.maxBytes);
      if (!account()) return;
      const result = await publisher.publish(access, job, revision => readAt(job.generation, revision, policy.maxBytes));
      if (account()) jobs.complete(job.generation, result, reader.rk, now(), policy);
    } catch {
      if (account()) jobs.retry(job.generation, job.jobId, now(), policy);
    }
  }
}
