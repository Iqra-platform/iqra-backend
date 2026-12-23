import { controlObjectName, type Control } from '../adapters/cloudflare/control/control-object';
import { canonicalServiceRequest, serviceKey } from '../adapters/crypto/service-signature';
import { parseControlPatch } from '../core/control';

export const controlPath = '/internal/switches';
const maxBodyBytes = 32_768;
const maxSkewSeconds = 300;

export type ControlEnv = {
  CONTROL?: Pick<DurableObjectNamespace<Control>, 'getByName'>;
  CP_HMAC_KEY_v1?: string;
};

type SignedDelivery = { id: string; now: number; signedAt: number; expiresAt: number };
type SignedAction = (body: unknown, delivery: SignedDelivery) => Promise<boolean>;

export async function updateControl(request: Request, env: ControlEnv): Promise<Response> {
  const control = env.CONTROL;
  return signedInternal(request, control && env.CP_HMAC_KEY_v1, 'PUT', true, async (body, delivery, headers) => {
    const patch = parseControlPatch(body);
    if (!patch || !control) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    const applied = await control.getByName(controlObjectName).update(patch, delivery);
    return applied ? new Response(null, { status: 204, headers })
      : Response.json({ error: 'conflict' }, { status: 409, headers });
  });
}

export async function signedPut(request: Request, secret: string | undefined, apply: SignedAction, now = Date.now()) {
  return signedInternal(request, secret, 'PUT', true, async (body, delivery, headers) =>
    await apply(body, delivery) ? new Response(null, { status: 204, headers })
      : Response.json({ error: 'bad_request' }, { status: 400, headers }), now);
}

export async function signedInternal(
  request: Request, secret: string | undefined, method: 'GET' | 'PUT' | 'POST', json: boolean,
  apply: (body: unknown, delivery: SignedDelivery, headers: Record<string, string>) => Promise<Response>,
  now = Date.now(),
) {
  const headers = { 'Cache-Control': 'no-store', 'Iqra-Request-Id': crypto.randomUUID() };
  if (!secret) return new Response(null, { status: 404, headers });
  if (request.method !== method) return new Response(null, { status: 405, headers: { ...headers, Allow: method } });
  if (request.headers.has('Origin')) return Response.json({ error: 'csrf_failed' }, { status: 403, headers });

  const match = /^t=(\d{1,11}),v1=([a-fA-F0-9]{64})$/.exec(request.headers.get('Iqra-Signature') ?? '');
  if (request.headers.get('Iqra-Key-Id') !== 'v1' || !match
    || Math.abs(Math.floor(now / 1000) - Number(match[1])) > maxSkewSeconds) {
    return Response.json({ error: 'session_revoked' }, { status: 401, headers });
  }

  try {
    const body = json ? await readBody(request) : await readEmptyBody(request);
    if (!body) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    const key = await serviceKey(secret, 'verify');
    const path = new URL(request.url).pathname;
    const signed = await canonicalServiceRequest(match[1], method, path, body);
    if (!await crypto.subtle.verify('HMAC', key, fromHex(match[2]), signed.bytes)) {
      return Response.json({ error: 'session_revoked' }, { status: 401, headers });
    }

    return await apply(json ? parseJson(body) : undefined, {
      id: path === controlPath ? Number(match[1]) + ':' + signed.bodyHash
        : Number(match[1]) + ':' + method + ':' + path + ':' + signed.bodyHash,
      now: Math.floor(now / 1000),
      signedAt: Number(match[1]),
      expiresAt: Number(match[1]) + maxSkewSeconds,
    }, headers);
  } catch {
    return Response.json({ error: 'busy' }, { status: 503, headers });
  }
}

async function readEmptyBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  try {
    const first = await reader.read();
    if (first.done || (first.value && first.value.byteLength === 0 && (await reader.read()).done)) {
      return new Uint8Array();
    }
    void reader.cancel().catch(() => undefined);
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function readBody(request: Request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) {
    return null;
  }
  const reader = request.body.getReader();
  const buffer = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return buffer.subarray(0, length);
      if (length + chunk.value.byteLength > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      buffer.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return null;
  }
}

function fromHex(hex: string) {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}
