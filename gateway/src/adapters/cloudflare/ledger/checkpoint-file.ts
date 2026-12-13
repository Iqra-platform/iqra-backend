import { checkpointFileName } from '../../../core/checkpoint-file';
import type { Checkpoint, CheckpointResult, GoogleToken, ReadingRecord } from '../../../core/types';
import type { DriveClient } from '../../../ports/services';

type Job = Checkpoint & { generation: string };
type Snapshot = { version: 1; generation: string; targetRev: number; jobId: string; records: readonly ReadingRecord[] };
type Codec = {
  seal(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
  open(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>>;
};
type Drive = Pick<DriveClient, 'createAppData' | 'download'> & {
  findByName(token: GoogleToken, name: string): Promise<{ id: string } | undefined>;
};

export class EncryptedCheckpointFile {
  constructor(private readonly drive: Drive, private readonly codec: Codec, private readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid checkpoint file limit');
  }

  async publish(token: GoogleToken, job: Job, readAt: (revision: number) => Promise<readonly ReadingRecord[]>): Promise<CheckpointResult> {
    const name = checkpointFileName(job.jobId);
    // The serialized reader alarm owns the job. Recover an upload whose response was lost.
    const existing = await this.drive.findByName(token, name);
    if (existing) {
      await this.restore(token, existing.id, job);
      return { jobId: job.jobId, targetRev: job.targetRev, manifestId: existing.id };
    }
    const records = await readAt(job.targetRev);
    const payload: Snapshot = { version: 1, generation: job.generation, targetRev: job.targetRev, jobId: job.jobId, records };
    const plain = new TextEncoder().encode(JSON.stringify(payload));
    if (plain.byteLength > this.maxBytes) throw new Error('Checkpoint file exceeds configured limit');
    const sealed = await this.codec.seal(plain);
    if (sealed.byteLength > this.maxBytes) throw new Error('Checkpoint file exceeds configured limit');
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(sealed); controller.close(); } });
    const file = await this.drive.createAppData(token, name, body);
    return { jobId: job.jobId, targetRev: job.targetRev, manifestId: file.id };
  }

  async restore(token: GoogleToken, fileId: string, expected: Pick<Job, 'generation' | 'targetRev' | 'jobId'>) {
    const stream = await this.drive.download(token, fileId);
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > this.maxBytes) throw new Error('Checkpoint file exceeds configured limit');
        chunks.push(value);
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock();
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = await this.codec.open(data);
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded)) as Snapshot;
    if (payload?.version !== 1 || payload.generation !== expected.generation || payload.targetRev !== expected.targetRev
      || payload.jobId !== expected.jobId || !Array.isArray(payload.records)) throw new Error('Unexpected checkpoint file');
    return payload.records;
  }
}
