import { devCloudRun, devFixtureAccounts, type CloudRunEnv } from '../../google/cloud-run';
import type { GatewayEvent } from '../../../core/types';
import { deliveryBatchSize } from '../../../core/reporting';
import { validCounter } from '../../../core/usage';
import { canonicalServiceRequest, serviceKey, toHex } from '../../crypto/service-signature';

type ConsumerEnv = { CP_INGEST_ORIGIN?: string; CP_HMAC_KEY_v1?: string };
type DevConsumerEnv = CloudRunEnv & Pick<ConsumerEnv, 'CP_HMAC_KEY_v1'> & {
  DEV_INGEST_ENABLED?: string;
  DEV_INGEST_FIXTURE_ACCOUNT_IDS?: string;
};
type EventBatch = Pick<MessageBatch<GatewayEvent>, 'messages' | 'ackAll' | 'retryAll'>;
const ingestPath = '/internal/ingest';
const encoder = new TextEncoder();

export async function forwardEvents(batch: EventBatch, env: ConsumerEnv, request: typeof fetch = fetch, now = Date.now()) {
  if (!batch.messages.length) return;
  try {
    if (!env.CP_INGEST_ORIGIN || !env.CP_HMAC_KEY_v1 || batch.messages.length > deliveryBatchSize) {
      throw new Error('Missing ingest configuration or invalid batch');
    }
    const base = new URL(env.CP_INGEST_ORIGIN);
    if (base.protocol !== 'https:' || base.origin !== env.CP_INGEST_ORIGIN.replace(/\/$/, '')) throw new Error('Invalid ingest origin');
    const raw = encoder.encode(JSON.stringify({ messages: batch.messages.map(message => message.body) }));
    const timestamp = String(Math.floor(now / 1000));
    const key = await serviceKey(env.CP_HMAC_KEY_v1, 'sign');
    const canonical = await canonicalServiceRequest(timestamp, 'POST', ingestPath, raw);
    const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, canonical.bytes)));
    const result = await request(new URL(ingestPath, base), {
      method: 'POST', body: raw, redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', 'Iqra-Key-Id': 'v1', 'Iqra-Signature': `t=${timestamp},v1=${signature}` },
    });
    if (result.status === 200) {
      const reply = await result.json<{ accepted?: unknown; duplicates?: unknown }>();
      if (validCounter(reply?.accepted) && validCounter(reply?.duplicates)
        && reply.accepted + reply.duplicates === batch.messages.length) {
        batch.ackAll();
        return;
      }
    } else if (result.status === 400) {
      const reply = await result.json<{ error?: unknown; invalidIndices?: unknown }>();
      if (reply?.error === 'bad_request' && Array.isArray(reply.invalidIndices) && reply.invalidIndices.length
        && reply.invalidIndices.every(index => validCounter(index) && index < batch.messages.length)) {
        const invalid = new Set(reply.invalidIndices);
        batch.messages.forEach((message, index) => {
          if (invalid.has(index)) message.retry();
          else message.ack();
        });
        return;
      }
    }
  } catch {
    // The same event IDs are retained for retry or dead-letter handling.
  }
  batch.retryAll();
}

export async function forwardDevFixtureEvents(batch: EventBatch, env: DevConsumerEnv,
  network: typeof fetch = fetch, now = Date.now) {
  if (!batch.messages.length) return;
  const accounts = devFixtureAccounts(env.DEV_INGEST_FIXTURE_ACCOUNT_IDS);
  const request = env.DEV_INGEST_ENABLED === 'true' && devCloudRun(env, network, now);
  if (!request || !accounts || batch.messages.length !== 1 || batch.messages.some(({ body }) =>
    body?.kind !== 'account.created' || !accounts.has(body.accountId))) {
    batch.retryAll();
    return;
  }
  await forwardEvents(batch, { CP_INGEST_ORIGIN: env.DEV_CLOUD_RUN_ORIGIN, CP_HMAC_KEY_v1: env.CP_HMAC_KEY_v1 },
    (url, init) => request(new URL(String(url)), init ?? {}), now());
}

export default {
  queue: (batch, env) => forwardEvents(batch, env),
} satisfies ExportedHandler<ConsumerEnv, GatewayEvent>;
