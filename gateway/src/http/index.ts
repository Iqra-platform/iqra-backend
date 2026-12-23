import { supportMethods } from './support';
import { sessionMethod } from './auth';
import { buildAuth, type AuthEnv } from './auth-runtime';
import { controlPath, updateControl, type ControlEnv } from './control';
import { readerAdmin } from './reader-admin';
import { syncShardMethods } from './sync-shards';
import { liveTicketReader } from '../adapters/cloudflare/ledger/live-tickets';
import { booksMethods } from './books';
import { calendarMethods } from './calendar';
import { governorShards } from '../core/governor';
import type { GovernorEnv } from '../adapters/cloudflare/governor/governor-object';

export { ReaderLedger } from '../adapters/cloudflare/ledger/reader-ledger';
export { Control } from '../adapters/cloudflare/control/control-object';
export { Governor } from '../adapters/cloudflare/governor/governor-object';

let auth: ReturnType<typeof buildAuth> | undefined;
let lastAuthEnv: AuthEnv | undefined;

export default {
  async scheduled(controller, env) {
    const shards = env.GOVERNOR;
    if (!shards || !env.CP_INBOX) return;
    await Promise.all(Array.from({ length: governorShards }, (_, shard) =>
      shards.getByName(String(shard)).sendDaily(shard, controller.scheduledTime)));
  },
  async fetch(request: Request, env: AuthEnv & ControlEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/v1/sync/live') {
      const headers = { 'Cache-Control': 'no-store' };
      if (env.AUTH_ENABLED !== 'true' || !env.READER_LEDGER) return new Response(null, { status: 404, headers });
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return Response.json({ error: 'bad_request' }, { status: 400, headers });
      const origin = request.headers.get('Origin');
      if (origin && origin !== 'https://localhost' && !env.AUTH_WEB_ORIGINS?.split(',').map(value => value.trim()).includes(origin)) {
        return Response.json({ error: 'csrf_failed' }, { status: 403, headers });
      }
      const rk = liveTicketReader(url.searchParams.get('ticket'));
      if (!rk || url.searchParams.getAll('ticket').length !== 1) return Response.json({ error: 'session_revoked' }, { status: 401, headers });
      return env.READER_LEDGER.getByName(rk).fetch(request);
    }
    if (path === '/v1/health') {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (path === controlPath) return updateControl(request, env);
    const admin = readerAdmin(request, path, env);
    if (admin) return admin;
    const isSyncShard = syncShardMethods(path) !== null;
    const isBooks = booksMethods(path) !== null;
    const isCalendar = calendarMethods(path) !== null;
    if (!sessionMethod(path) && !isSyncShard && !isBooks && !isCalendar && !supportMethods(path).length) return new Response(null, { status: 404 });
    try {
      if (!auth || lastAuthEnv !== env) {
        lastAuthEnv = env;
        auth = buildAuth(env);
      }
      const handler = await auth;
      if (handler) return handler.fetch(request, ctx ? promise => ctx.waitUntil(promise) : undefined);
    } catch {
      auth = undefined;
    }
    return Response.json({ error: 'busy' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Iqra-Request-Id': crypto.randomUUID() } });
  },
} satisfies ExportedHandler<AuthEnv & ControlEnv & GovernorEnv>;
