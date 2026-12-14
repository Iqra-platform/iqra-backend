import { canonicalServiceRequest, serviceKey, toHex } from '../adapters/crypto/service-signature';

export type SupportAction = 'list' | 'detail' | 'create' | 'follow-up' | 'inbox' | 'read-inbox' | 'preferences' | 'set-preferences';
export type SupportIdentity = { sub: string; rk: string };
type SupportClient = (action: SupportAction, identity: SupportIdentity, input: Record<string, unknown>) => Promise<Response>;

export type SupportEnv = {
  SUPPORT_ENABLED?: string;
  SUPPORT_HMAC_KEY_v1?: string;
  // A private transport must provide Cloud Run invocation authentication.
  SUPPORT_CONTROL_PLANE?: Pick<Fetcher, 'fetch'>;
};

const encoder = new TextEncoder();
const ticketRoute = /^\/v1\/me\/tickets\/([0-9a-fA-F-]{36})(\/messages)?$/;
const ticketCollection = '/v1/me/tickets';
export const maxSupportBytes = 24 * 1024;

export function supportAction(path: string, method: string): { action: SupportAction; id?: string } | undefined {
  if (path === '/v1/me/notifications' && method === 'GET') return { action: 'inbox' };
  if (path === '/v1/me/notifications/read' && method === 'POST') return { action: 'read-inbox' };
  if (path === '/v1/me/notifications/preferences') {
    if (method === 'GET') return { action: 'preferences' };
    if (method === 'PUT') return { action: 'set-preferences' };
  }
  if (path === ticketCollection) {
    if (method === 'GET') return { action: 'list' };
    if (method === 'POST') return { action: 'create' };
  }
  const match = ticketRoute.exec(path);
  if (match) {
    if (method === 'GET' && !match[2]) return { action: 'detail', id: match[1] };
    if (method === 'POST' && match[2]) return { action: 'follow-up', id: match[1] };
  }
}

export function supportMethods(path: string): string[] {
  return ['GET', 'POST', 'PUT'].filter(method => supportAction(path, method));
}

export function supportClient(env: SupportEnv, now = Date.now): SupportClient | undefined {
  const transport = env.SUPPORT_CONTROL_PLANE;
  const secret = env.SUPPORT_HMAC_KEY_v1;
  if (env.SUPPORT_ENABLED !== 'true' || !transport || !secret) return undefined;
  return async (action, identity, input) => {
    const path = '/internal/support/' + action;
    const bytes = encoder.encode(JSON.stringify({ accountId: identity.sub, rk: identity.rk, input }));
    const timestamp = String(Math.floor(now() / 1000));
    const key = await serviceKey(secret, 'sign');
    const canonical = await canonicalServiceRequest(timestamp, 'POST', path, bytes);
    const signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, canonical.bytes)));
    return transport.fetch(new URL(path, 'https://support.internal'), {
      method: 'POST',
      body: bytes,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'Iqra-Key-Id': 'v1', 'Iqra-Signature': 't=' + timestamp + ',v1=' + signature },
    });
  };
}
