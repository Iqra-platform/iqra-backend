import { base64url } from 'jose';
import { controlObjectName, type Control } from '../adapters/cloudflare/control/control-object';
import { parseControlPatch } from '../core/control';

export const controlPath = '/internal/switches';
const maxBodyBytes = 32_768;
const maxSkewSeconds = 300;
const encoder = new TextEncoder();

export type ControlEnv = {
  CONTROL?: DurableObjectNamespace<Control>;
  CP_HMAC_KEY_v1?: string;
};

export async function updateControl(request: Request, env: ControlEnv, now = Date.now()): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store', 'Iqra-Request-Id': crypto.randomUUID() };
  if (!env.CONTROL || !env.CP_HMAC_KEY_v1) return new Response(null, { status: 404, headers });
  if (request.method !== 'PUT') return new Response(null, { status: 405, headers: { ...headers, Allow: 'PUT' } });
  if (request.headers.has('Origin')) return Response.json({ error: 'csrf_failed' }, { status: 403, headers });

  const match = /^t=(\d{1,11}),v1=([a-fA-F0-9]{64})$/.exec(request.headers.get('Iqra-Signature') ?? '');
  if (request.headers.get('Iqra-Key-Id') !== 'v1' || !match
    || Math.abs(Math.floor(now / 1000) - Number(match[1])) > maxSkewSeconds) {
    return Response.json({ error: 'session_revoked' }, { status: 401, headers });
  }

  try {
    const body = await readBody(request);
    if (!body) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    const bytes = Uint8Array.from(base64url.decode(env.CP_HMAC_KEY_v1));
    if (bytes.length !== 32) throw new Error('Invalid control signing key length');
    const key = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
    const bodyHash = toHex(digest);
    const signed = encoder.encode([match[1], 'PUT', controlPath, bodyHash].join('\n'));
    if (!await crypto.subtle.verify('HMAC', key, fromHex(match[2]), signed)) {
      return Response.json({ error: 'session_revoked' }, { status: 401, headers });
    }

    const patch = parseControlPatch(parseJson(body));
    if (!patch) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    await env.CONTROL.getByName(controlObjectName).update(patch, {
      id: Number(match[1]) + ':' + bodyHash,
      now: Math.floor(now / 1000),
      expiresAt: Number(match[1]) + maxSkewSeconds,
    });
    return new Response(null, { status: 204, headers });
  } catch {
    return Response.json({ error: 'busy' }, { status: 503, headers });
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

function toHex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string) {
  return Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
}
