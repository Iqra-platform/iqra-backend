import { supportMethods } from './support';
import { sessionMethod } from './auth';
import { buildAuth, type AuthEnv } from './auth-runtime';
import { controlPath, updateControl, type ControlEnv } from './control';
import { readerAdmin } from './reader-admin';
import { manualCheckpoint, manualCheckpointPath } from './manual-checkpoint';
import { syncShardMethods } from './sync-shards';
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
  async fetch(request: Request, env: AuthEnv & ControlEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/v1/health') {
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
      return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (path === controlPath) return updateControl(request, env);
    if (path === manualCheckpointPath) return manualCheckpoint(request, env);
    const admin = readerAdmin(request, path, env);
    if (admin) return admin;
    const isReadingPoc = path === '/v1/sync/changes' || path === '/v1/sync/bootstrap';
    const isSyncShard = syncShardMethods(path) !== null;
    const isBooks = booksMethods(path) !== null;
    const isCalendar = calendarMethods(path) !== null;
    if ((!sessionMethod(path) && !isSyncShard && !isBooks && !isCalendar && !supportMethods(path).length)
      || (isReadingPoc && !env.READING_SYNC_POC_READER_KEY)) return new Response(null, { status: 404 });
    try {
      if (!auth || lastAuthEnv !== env) {
        lastAuthEnv = env;
        auth = buildAuth(env);
      }
      const handler = await auth;
      if (handler) return handler.fetch(request);
    } catch {
      auth = undefined;
    }
    return Response.json({ error: 'busy' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Iqra-Request-Id': crypto.randomUUID() } });
  },
} satisfies ExportedHandler<AuthEnv & ControlEnv & GovernorEnv>;
