import type { GatewayEvent, GoogleToken, Rk } from '../../src/core/types';
import type { Clock, DriveClient, DriveFile, EventSink, GovernorLevel, GovernorPort, Ids } from '../../src/ports/services';

export class FakeClock implements Clock {
  constructor(private value = Date.UTC(2026, 11, 12, 12)) {}
  now() { return this.value; }
  advance(ms: number) { this.value += ms; }
}

export class FakeIds implements Ids {
  private value = 0;
  next() { return 'fake-' + ++this.value; }
  event() {
    let value = ++this.value;
    let encoded = '';
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    do {
      encoded = alphabet[value % 32] + encoded;
      value = Math.floor(value / 32);
    } while (value);
    return encoded.padStart(26, '0');
  }
}

export class RecordingEventSink implements EventSink {
  readonly messages: GatewayEvent[] = [];
  private nextError?: Error;

  failNext(error = new Error('Synthetic queue failure')) { this.nextError = error; }

  async sendBatch(messages: readonly GatewayEvent[]) {
    const error = this.nextError;
    this.nextError = undefined;
    if (error) throw error;
    this.messages.push(...structuredClone(messages));
  }
}

export class FakeGovernor implements GovernorPort {
  private readonly levels = new Map<number, GovernorLevel>();
  readonly reports: { shard: number; driveUnits: number; egressBytes: number }[] = [];

  setLevel(shard: number, level: GovernorLevel) { this.levels.set(shard, level); }
  async level(shard: number) { return this.levels.get(shard) ?? 'normal'; }
  async report(shard: number, usage: { driveUnits: number; egressBytes: number }) {
    this.reports.push({ shard, ...usage });
    return this.level(shard);
  }
}

type File = { owner: Rk; meta: DriveFile; bytes: Uint8Array; appData: boolean };
type DriveOperation = 'listAppData' | 'createAppData' | 'download' | 'startUpload' | 'delete';

export class FakeDrive implements DriveClient {
  private readonly files = new Map<string, File>();
  private readonly owners = new Map<string, Rk>();
  private readonly failures = new Map<DriveOperation, Error>();
  private readonly delays = new Map<DriveOperation, Promise<void>>();

  constructor(private readonly clock: Clock, private readonly ids: Ids) {}
  authorize(token: GoogleToken, owner: Rk) { this.owners.set(token.accessToken, owner); }
  failNext(operation: DriveOperation, error = new Error('Synthetic Drive failure')) { this.failures.set(operation, error); }
  delayNext(operation: DriveOperation, until: Promise<void>) { this.delays.set(operation, until); }

  seed(owner: Rk, name: string, bytes: Uint8Array, appData = true) {
    const meta = { id: this.ids.next(), name, size: bytes.byteLength, modifiedAt: this.clock.now() };
    this.files.set(meta.id, { owner, meta, bytes: bytes.slice(), appData });
    return { ...meta };
  }

  private async before(token: GoogleToken, operation: DriveOperation) {
    const delay = this.delays.get(operation);
    const error = this.failures.get(operation);
    this.delays.delete(operation);
    this.failures.delete(operation);
    await delay;
    if (error) throw error;
    const owner = this.owners.get(token.accessToken);
    if (!owner || token.expiresAt <= this.clock.now()) throw new Error('Synthetic Drive authorization failure');
    return owner;
  }

  private get(owner: Rk, id: string) {
    const file = this.files.get(id);
    if (!file || file.owner !== owner) throw new Error('Synthetic Drive file not found');
    return file;
  }

  async listAppData(token: GoogleToken) {
    const owner = await this.before(token, 'listAppData');
    return [...this.files.values()].filter((file) => file.appData && file.owner === owner).map(({ meta }) => ({ ...meta }));
  }

  async createAppData(token: GoogleToken, name: string, content: ReadableStream<Uint8Array>) {
    const owner = await this.before(token, 'createAppData');
    const bytes = new Uint8Array(await new Response(content).arrayBuffer());
    return this.seed(owner, name, bytes);
  }

  async download(token: GoogleToken, id: string, range?: { start: number; end: number }) {
    const owner = await this.before(token, 'download');
    const { bytes } = this.get(owner, id);
    const data = range ? bytes.slice(range.start, range.end + 1) : bytes.slice();
    return new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(data); controller.close(); } });
  }

  async startUpload(token: GoogleToken, input: { name: string; sizeBytes: number; mimeType: string }) {
    const owner = await this.before(token, 'startUpload');
    const { id } = this.seed(owner, input.name, new Uint8Array(), false);
    return { fileId: id, uploadUrl: 'https://drive.example.test/upload/' + id };
  }

  async delete(token: GoogleToken, id: string) {
    const owner = await this.before(token, 'delete');
    this.get(owner, id);
    this.files.delete(id);
  }
}
