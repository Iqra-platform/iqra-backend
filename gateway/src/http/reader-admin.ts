import { parseReaderCommand } from '../core/account-admin';
import { parseUsageSeed } from '../core/usage';
import type { AuthEnv } from './auth-runtime';
import { signedInternal, signedPut, type ControlEnv } from './control';

const readerRoute = /^\/internal\/readers\/([A-Za-z0-9_-]{22})(?:\/(plan|entitlement|access|limits|state|sessions\/revoke|export|usage-seed))?$/;

export function readerAdmin(request: Request, path: string, env: AuthEnv & ControlEnv): Promise<Response> | undefined {
  const devUsageRoute = /^\/internal\/readers\/([A-Za-z0-9_-]{22})\/dev-usage\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/reset)?$/.exec(path);
  if (devUsageRoute) {
    const [, rk, accountId, reset] = devUsageRoute;
    const namespace = env.READER_LEDGER;
    const method = reset ? 'POST' : 'GET';
    return signedInternal(request, namespace && env.CP_HMAC_KEY_v1, method, false, async (_body, _delivery, headers) => {
      const stub = namespace!.getByName(rk);
      const result = reset ? await stub.resetDevUsage(accountId) : await stub.devUsage(accountId);
      return result ? Response.json(result, { headers }) : Response.json({ error: 'not_found' }, { status: 404, headers });
    });
  }
  const errorsRoute = /^\/internal\/readers\/([A-Za-z0-9_-]{22})\/errors\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(path);
  if (errorsRoute) {
    const [, rk, accountId] = errorsRoute;
    const namespace = env.READER_LEDGER;
    return signedInternal(request, namespace && env.CP_HMAC_KEY_v1, 'GET', false, async (_body, _delivery, headers) => {
      const result = await namespace!.getByName(rk).recentErrors(accountId);
      return result ? Response.json(result, { headers }) : Response.json({ error: 'not_found' }, { status: 404, headers });
    });
  }
  const usageRoute = /^\/internal\/readers\/([A-Za-z0-9_-]{22})\/usage\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(path);
  if (usageRoute) {
    const [, rk, accountId] = usageRoute;
    const namespace = env.READER_LEDGER;
    return signedInternal(request, namespace && env.CP_HMAC_KEY_v1, 'GET', false, async (_body, _delivery, headers) => {
      const result = await namespace!.getByName(rk).customerUsage(accountId);
      return result ? Response.json(result, { headers }) : Response.json({ error: 'not_found' }, { status: 404, headers });
    });
  }
  const route = readerRoute.exec(path);
  if (!route) return undefined;
  const [, rk, action] = route;
  const namespace = env.READER_LEDGER;
  const secret = namespace && env.CP_HMAC_KEY_v1;
  if (action === 'usage-seed') return signedPut(request, secret, async body => {
    const days = parseUsageSeed(body);
    if (!days) return false;
    await namespace!.getByName(rk).seedUsage(days);
    return true;
  });
  if (!action || action === 'export') return signedInternal(request, secret, 'GET', false, async (_body, _delivery, headers) => {
    const stub = namespace!.getByName(rk);
    const value = action === 'export' ? await stub.exportState() : await stub.summary();
    return value ? Response.json(value, { headers }) : Response.json({ error: 'not_found' }, { status: 404, headers });
  });
  const method = action === 'plan' || action === 'entitlement' || action === 'access' || action === 'limits' ? 'PUT' : 'POST';
  return signedInternal(request, secret, method, action !== 'sessions/revoke', async (body, delivery, headers) => {
    const command = parseReaderCommand(action, body, Date.now());
    if (!command) return Response.json({ error: 'bad_request' }, { status: 400, headers });
    const result = await namespace!.getByName(rk).admin(command, delivery);
    if (result.ok) return new Response(null, { status: 204, headers });
    const { code } = result.error;
    if (result.error.code === 'conflict') return Response.json({ error: code, revision: result.error.rev }, { status: 409, headers });
    return Response.json({ error: code }, { status: code === 'not_found' ? 404 : 503, headers });
  });
}
