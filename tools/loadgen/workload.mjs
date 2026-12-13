import { createHash } from 'node:crypto';

const fixtureOrigin = 'https://synthetic-gateway.example.test';
const pageLimit = 50;
const maxPages = 50;

export async function runSyntheticWorkload(settings, send, now = () => performance.now()) {
  const { readers, checks, positions, annotations, batchSize, transferBytes, startAt, seed } = settings;
  for (const [name, value] of Object.entries({ readers, checks, positions, annotations, batchSize, transferBytes, startAt })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid synthetic setting: ' + name);
  }
  if (readers < 1 || batchSize < 1 || batchSize > 50 || startAt > Number.MAX_SAFE_INTEGER - positions - annotations
    || typeof seed !== 'string' || !seed || typeof send !== 'function') throw new TypeError('Invalid synthetic workload');
  const report = new Map();

  async function request(operation, device, path, init = {}) {
    const headers = new Headers(init.headers);
    headers.set('Iqra-Install-Id', device);
    headers.set('Iqra-App-Version', '2.0.0-dev');
    const started = now();
    const response = await send(new Request(fixtureOrigin + '/v1' + path, { ...init, headers }));
    const payload = operation === 'downloadBook' ? null : await response.arrayBuffer();
    let bytes = payload?.byteLength ?? 0;
    if (payload === null && response.body) {
      for await (const chunk of response.body) bytes += chunk.byteLength;
    }
    const elapsed = now() - started;
    let metric = report.get(operation);
    if (!metric) {
      metric = { statuses: {}, totalBytes: 0, timings: [] };
      report.set(operation, metric);
    }
    metric.statuses[response.status] = (metric.statuses[response.status] ?? 0) + 1;
    metric.totalBytes += bytes;
    metric.timings.push(elapsed);
    return { ok: response.ok, status: response.status, json: () => JSON.parse(new TextDecoder().decode(payload)) };
  }

  async function readPages(operation, device, initialCursor) {
    let cursor = initialCursor;
    const seen = new Set(cursor ? [cursor] : []);
    for (let i = 0; i < maxPages; i++) {
      const bootstrap = operation === 'bootstrapReadingChanges';
      const args = new URLSearchParams({ limit: String(pageLimit) });
      if (cursor) args.set(bootstrap ? 'cursor' : 'after', cursor);
      const path = (bootstrap ? '/sync/bootstrap?' : '/sync/changes?') + args.toString();
      const headers = initialCursor ? { 'X-Iqra-Applied-Cursor': initialCursor } : {};
      const response = await request(operation, device, path, { headers });
      if (!response.ok) throw new Error('Synthetic ' + operation + ' failed with ' + response.status);
      const body = response.json();
      if (typeof body?.nextCursor !== 'string' || !body.nextCursor || typeof body.hasMore !== 'boolean') {
        throw new Error('Invalid synthetic cursor response');
      }
      if (!body.hasMore) return body.nextCursor;
      if (seen.has(body.nextCursor)) throw new Error('Repeated synthetic cursor');
      cursor = body.nextCursor;
      seen.add(cursor);
    }
    throw new Error('Synthetic pagination limit exceeded');
  }

  for (let reader = 0; reader < readers; reader++) {
    const bookId = uuid(seed, reader, 'book');
    const writer = uuid(seed, reader, 'writer');
    const otherDevice = uuid(seed, reader, 'pull');
    let cursor = await readPages('bootstrapReadingChanges', otherDevice);
    const operations = positions + annotations;
    let lastBatch;
    for (let first = 0; first < operations; first += batchSize) {
      const batch = [];
      for (let index = first; index < Math.min(first + batchSize, operations); index++) {
        const fields = { opId: uuid(seed, reader, index), bookId, modifiedAt: startAt + index, deleted: false };
        batch.push(index < positions
          ? { ...fields, kind: 'position', recordId: bookId, payload: { format: 'pdf', page: index + 1 } }
          : { ...fields, kind: 'annotation', recordId: uuid(seed, reader, 'note', index),
            payload: { type: 'note', tags: [], body: 'Synthetic note', createdAt: startAt + index } });
      }
      lastBatch = JSON.stringify({ operations: batch });
      await append(writer, lastBatch);
    }
    if (lastBatch) await append(writer, lastBatch);
    for (let i = 0; i < checks; i++) cursor = await readPages('pullReadingChanges', otherDevice, cursor);
    if (transferBytes) {
      const response = await request('downloadBook', otherDevice, '/books/files/' + bookId,
        { headers: { Range: 'bytes=0-' + (transferBytes - 1), 'X-Iqra-Applied-Cursor': cursor } });
      if (response.status !== 206) throw new Error('Expected synthetic partial download');
    }
  }

  return Object.fromEntries([...report.entries()].map(([operation, { statuses, totalBytes, timings }]) => {
    timings.sort((a, b) => a - b);
    return [operation, {
      statuses, responseBytes: totalBytes, requests: timings.length,
      p50Ms: percentile(timings, 0.50), p95Ms: percentile(timings, 0.95),
    }];
  }));

  async function append(device, body) {
    const response = await request('appendReadingChanges', device, '/sync/changes', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    if (!response.ok) throw new Error('Synthetic append failed with ' + response.status);
  }
}

function percentile(samples, fraction) {
  return samples[Math.ceil(samples.length * fraction) - 1];
}

function uuid(...seed) {
  const bytes = createHash('sha256').update(JSON.stringify(seed)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
