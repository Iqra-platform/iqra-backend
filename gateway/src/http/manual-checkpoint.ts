import type { AuthEnv } from './auth-runtime';
import { signedInternal, type ControlEnv } from './control';

export const manualCheckpointPath = '/internal/checkpoint';

export function manualCheckpoint(request: Request, env: AuthEnv & ControlEnv) {
  const reader = env.READING_SYNC_POC_READER_KEY;
  const ledger = env.READER_LEDGER;
  const secret = reader && ledger && env.CP_HMAC_KEY_v1 ? env.CP_HMAC_KEY_v1 : undefined;
  const method = request.method === 'POST' ? 'POST' : 'GET';
  return signedInternal(request, secret, method, method === 'POST', async (body, _delivery, headers) => {
    const payload = method === 'POST' ? parseRequest(body) : undefined;
    if (method === 'POST' && !payload) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    const result = await ledger!.getByName(reader!).manualCheckpoint(payload);
    if (!result.ok) {
      const status = result.error.code === 'not_found' ? 404 : result.error.code === 'conflict' ? 409 : 403;
      return Response.json({ error: result.error.code }, { status, headers });
    }
    return Response.json(result.data, { status: result.data?.outcome === 'accepted' ? 202 : 200, headers });
  });
}

function parseRequest(value: unknown) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return undefined;
  const { id, reason } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
    || typeof reason !== 'string' || reason.trim() !== reason || !reason || reason.length > 500) return undefined;
  return { id, reason };
}
