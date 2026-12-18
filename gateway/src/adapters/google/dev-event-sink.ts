import { canonicalServiceRequest, serviceKey, toHex } from '../crypto/service-signature';
import type { EventSink } from '../../ports/services';
import { devCloudRun, devCloudRunTimeoutMs, type CloudRunEnv } from './cloud-run';

export type DevEventEnv = CloudRunEnv & {
  DEV_EVENT_INGEST_ENABLED?: string;
  CP_HMAC_KEY_v1?: string;
};

export function devEventSink(env: DevEventEnv, network: typeof fetch = fetch, now = Date.now): EventSink | undefined {
  if (env.DEV_EVENT_INGEST_ENABLED !== 'true' || !env.CP_HMAC_KEY_v1) return;
  const transport = devCloudRun(env, network, now);
  if (!transport) return;
  const secret = env.CP_HMAC_KEY_v1;
  const endpoint = new URL('/internal/ingest', env.DEV_CLOUD_RUN_ORIGIN);
  const encoder = new TextEncoder();
  return {
    async sendBatch(messages) {
      const body = encoder.encode(JSON.stringify({ messages }));
      const timestamp = String(Math.floor(now() / 1000));
      const key = await serviceKey(secret, 'sign');
      const canonical = await canonicalServiceRequest(timestamp, 'POST', endpoint.pathname, body);
      const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, canonical.bytes)));
      const response = await transport(endpoint, {
        method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(devCloudRunTimeoutMs),
        headers: { 'Content-Type': 'application/json', 'Iqra-Key-Id': 'v1', 'Iqra-Signature': 't=' + timestamp + ',v1=' + signature },
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Dev event delivery rejected'); }
      const result = await response.json() as {accepted?: unknown; duplicates?: unknown};
      if (typeof result.accepted !== 'number' || typeof result.duplicates !== 'number'
        || !Number.isSafeInteger(result.accepted) || !Number.isSafeInteger(result.duplicates)
        || result.accepted < 0 || result.duplicates < 0 || result.accepted + result.duplicates !== messages.length) {
        throw new Error('Incomplete Dev event acknowledgement');
      }
    },
  };
}
