import { sessionMethod } from './auth';
import { buildAuth, type AuthEnv } from './auth-runtime';
import { controlPath, signedPut, updateControl, type ControlEnv } from './control';
import { parseUsageSeed } from '../core/usage';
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
    const usageSeed = /^\/internal\/readers\/([A-Za-z0-9_-]{22})\/usage-seed$/.exec(path);
    if (usageSeed) {
      const ledger = env.READER_LEDGER;
      return signedPut(request, ledger && env.CP_HMAC_KEY_v1, async body => {
        const days = parseUsageSeed(body);
        if (!days || !ledger) return false;
        await ledger.getByName(usageSeed[1]).seedUsage(days);
        return true;
      });
    }
    if (!sessionMethod(path)) return new Response(null, { status: 404 });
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
