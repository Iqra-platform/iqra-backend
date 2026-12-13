import assert from 'node:assert/strict';
import test from 'node:test';
import { runSyntheticWorkload } from '../tools/loadgen/workload.mjs';

const settings = { readers: 2, checks: 2, positions: 3, annotations: 2, batchSize: 2,
  transferBytes: 16, startAt: 1797033600000, seed: 'fixture' };

async function simulate() {
  const requests = [];
  let timestamp = 1;
  const report = await runSyntheticWorkload(settings, async request => {
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://synthetic-gateway.example.test');
    const device = request.headers.get('Iqra-Install-Id');
    const cursor = request.headers.get('X-Iqra-Applied-Cursor');
    assert.equal(request.headers.get('Authorization'), null);
    const data = { path: url.pathname, method: request.method, device, cursor };
    requests.push(data);
    switch (url.pathname) {
      case '/v1/sync/bootstrap':
        assert.equal(cursor, null);
        if (!url.searchParams.has('cursor')) return Response.json({ hasMore: true, nextCursor: 'bootstrap-page' });
        assert.equal(url.searchParams.get('cursor'), 'bootstrap-page');
        return Response.json({ hasMore: false, nextCursor: 'start' });
      case '/v1/sync/changes':
        if (request.method === 'POST') {
          data.body = await request.json();
          return Response.json({ revision: 999, accepted: data.body.operations.map(op => op.opId) });
        }
        data.after = url.searchParams.get('after');
        if (data.after === 'start') return Response.json({ hasMore: true, nextCursor: 'pull-page', changes: [] });
        return Response.json({ hasMore: false, nextCursor: 'caught-up', changes: [] });
      default:
        assert.match(url.pathname, /^\/v1\/books\/files\/[\da-f-]{36}$/);
        assert.equal(request.headers.get('Range'), 'bytes=0-15');
        assert.equal(cursor, 'caught-up');
        return new Response(Uint8Array.from({ length: 16 }, () => 7), { status: 206 });
    }
  }, () => timestamp++);
  return { report, requests };
}

test('replays stable batches, pulls with its applied cursor and measures streamed responses', async () => {
  const first = await simulate();
  assert.deepEqual(await simulate(), first);
  const writes = first.requests.filter(entry => entry.method === 'POST');
  assert.deepEqual(writes.map(entry => entry.body.operations.length), [2, 2, 1, 1, 2, 2, 1, 1]);
  assert.deepEqual(writes[2], writes[3]);
  assert.notEqual(writes[0].body.operations[0].opId, writes[4].body.operations[0].opId);
  const pull = first.requests.filter(entry => entry.after);
  assert.deepEqual(pull.slice(0, 3).map(({ cursor, after }) => [cursor, after]),
    [['start', 'start'], ['start', 'pull-page'], ['caught-up', 'caught-up']]);
  assert.notEqual(pull[0].device, writes[0].device);
  assert.equal(first.report.appendReadingChanges.requests, 8);
  assert.equal(first.report.pullReadingChanges.requests, 6);
  assert.equal(first.report.bootstrapReadingChanges.requests, 4);
  assert.deepEqual(first.report.downloadBook, {
    statuses: { 206: 2 }, requests: 2, responseBytes: 32, p50Ms: 1, p95Ms: 1,
  });
});

test('stops a stuck cursor and requires an injected fixture transport', async () => {
  await assert.rejects(runSyntheticWorkload(settings), /Invalid synthetic workload/);
  let calls = 0;
  await assert.rejects(runSyntheticWorkload(settings, async () => {
    calls++;
    return Response.json({ hasMore: true, nextCursor: 'stuck' });
  }), /Repeated synthetic cursor/);
  assert.equal(calls, 2);
});
