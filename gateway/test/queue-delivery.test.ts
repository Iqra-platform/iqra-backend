import { base64url } from 'jose';
import { expect, it, vi } from 'vitest';
import { forwardEvents } from '../src/adapters/cloudflare/queue/consumer';
import { QueueEventSink } from '../src/adapters/cloudflare/queue/producer';
import type { GatewayEvent } from '../src/core/types';

const secret = new Uint8Array(32).fill(11);
const config = { CP_HMAC_KEY_v1: base64url.encode(secret), CP_INGEST_ORIGIN: 'https://control.example.test' };
const now = Date.UTC(2026, 11, 12);
const at = String(now / 1000);

function event(id: string): GatewayEvent {
  return {
    kind: 'limit.hit', id, v: 1, at: now, rk: 'synthetic', accountId: 'f0000000-0000-4000-8000-000000000000',
    limit: 'drive.unitsPerDay', window: 'day', limitValue: 1000, value: 1200, op: 'book.download',
  };
}

function batch() {
  const messages = ['01J00000000000000000000001', '01J00000000000000000000002'].map(id => ({
    body: event(id), id, timestamp: new Date(now), attempts: 1, ack: vi.fn(), retry: vi.fn(),
  }));
  return { messages, ackAll: vi.fn(), retryAll: vi.fn() };
}

function hex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

it('serializes Queue events as JSON without changing their IDs', async () => {
  const sendBatch = vi.fn().mockResolvedValue(undefined);
  const sink = new QueueEventSink({ sendBatch });
  const msg = event('01J00000000000000000000003');
  await sink.sendBatch([]);
  await sink.sendBatch([msg]);
  expect(sendBatch).toHaveBeenCalledExactlyOnceWith([{ body: msg, contentType: 'json' }]);
});

it('forwards a signed batch to ingest and acknowledges all events including duplicates', async () => {
  const pending = batch();
  const request = vi.fn<typeof fetch>(async (url, options) => {
    const outgoing = new Request(url, options);
    expect(outgoing.url).toBe('https://control.example.test/internal/ingest');
    expect(outgoing.redirect).toBe('manual');
    expect(outgoing.headers.get('Iqra-Key-Id')).toBe('v1');
    const raw = await outgoing.text();
    expect(JSON.parse(raw)).toEqual({ messages: pending.messages.map(message => message.body) });
    const encoder = new TextEncoder();
    const digest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(raw)));
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = hex(await crypto.subtle.sign('HMAC', key, encoder.encode([at, 'POST', '/internal/ingest', digest].join('\n'))));
    expect(outgoing.headers.get('Iqra-Signature')).toBe(`t=${at},v1=${mac}`);
    return Response.json({ accepted: 1, duplicates: 1 });
  });
  await forwardEvents(pending, config, request, now);
  expect(request).toHaveBeenCalledTimes(1);
  expect(pending.ackAll).toHaveBeenCalledOnce();
  expect(pending.retryAll).not.toHaveBeenCalled();
});

it('retries on upstream failure and incomplete acknowledgement', async () => {
  for (const reply of [new Response(null, { status: 503 }), Response.json({ accepted: 1, duplicates: 0 })]) {
    const pending = batch();
    await forwardEvents(pending, config, vi.fn<typeof fetch>().mockResolvedValue(reply), now);
    expect(pending.retryAll).toHaveBeenCalledOnce();
    expect(pending.ackAll).not.toHaveBeenCalled();
  }
});

it('signs late redeliveries afresh and acknowledges a duplicate after the receiver recovers', async () => {
  const hour = 3_600_000;
  const minute = 60_000;
  const first = batch();
  const applied = new Map<string, GatewayEvent>();
  const arrivals: GatewayEvent[][] = [];
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const encoder = new TextEncoder();
  const attempts = [
    { time: now, unavailable: true, loseReply: false },
    { time: now + 6 * hour - minute, unavailable: true, loseReply: false },
    { time: now + 6 * hour, unavailable: false, loseReply: true },
    { time: now + 6 * hour + minute, unavailable: false, loseReply: false },
  ];
  const received: { keyId: string | null; signature: string | null; expected: string }[] = [];

  for (const [index, attempt] of attempts.entries()) {
    // Supply explicit deliveries. The fake does not implement Cloudflare scheduling or retention.
    const pending = index === 0 ? first : batch();
    const request = vi.fn<typeof fetch>(async (url, options) => {
      const outgoing = new Request(url, options);
      const raw = await outgoing.arrayBuffer();
      const { messages } = JSON.parse(new TextDecoder().decode(raw)) as { messages: GatewayEvent[] };
      arrivals.push(messages);
      const timestamp = String(attempt.time / 1000);
      const bodyHash = hex(await crypto.subtle.digest('SHA-256', raw));
      const mac = hex(await crypto.subtle.sign('HMAC', key, encoder.encode([timestamp, 'POST', '/internal/ingest', bodyHash].join('\n'))));
      received.push({ keyId: outgoing.headers.get('Iqra-Key-Id'), signature: outgoing.headers.get('Iqra-Signature'),
        expected: `t=${timestamp},v1=${mac}` });
      if (attempt.unavailable) return new Response(null, { status: 503 });
      let accepted = 0;
      for (const message of messages) {
        if (!applied.has(message.id)) {
          accepted++;
          applied.set(message.id, message);
        }
      }
      if (attempt.loseReply) throw new Error('Synthetic response loss after ingest');
      return Response.json({ accepted, duplicates: messages.length - accepted });
    });
    await forwardEvents(pending, config, request, attempt.time);
    expect(request).toHaveBeenCalledOnce();
    expect(pending.ackAll).toHaveBeenCalledTimes(index === attempts.length - 1 ? 1 : 0);
    expect(pending.retryAll).toHaveBeenCalledTimes(index === attempts.length - 1 ? 0 : 1);
    expect(applied.size).toBe(attempt.unavailable ? 0 : first.messages.length);
  }

  expect(arrivals).toEqual(attempts.map(() => first.messages.map(message => message.body)));
  expect([...applied.values()]).toEqual(first.messages.map(message => message.body));
  expect(received).toEqual(received.map(({ expected }) => ({ keyId: 'v1', signature: expected, expected })));
  expect(new Set(received.map(attempt => attempt.signature)).size).toBe(attempts.length);
});

it('acknowledges valid siblings of a partial ingest and retries only invalid messages', async () => {
  const pending = batch();
  const request = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ error: 'bad_request', message: 'synthetic invalid event', invalidIndices: [1] }, { status: 400 }),
  );
  await forwardEvents(pending, config, request, now);
  expect(pending.messages[0].ack).toHaveBeenCalledOnce();
  expect(pending.messages[1].retry).toHaveBeenCalledOnce();
  expect(pending.messages[1].ack).not.toHaveBeenCalled();
  expect(pending.ackAll).not.toHaveBeenCalled();
});
