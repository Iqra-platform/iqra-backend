import type { operations } from '@iqra/contracts/gateway-public';
import type { SessionLedger, SessionResult } from '../adapters/cloudflare/ledger/session-ledger';
import { maxSupportBytes, supportAction, supportMethods, type supportClient } from './support';
import { handleSyncShards, syncShardMethods, type SyncShardsDrive, type SyncShardsLedger } from './sync-shards';
import { booksMethods, handleBooks, type BooksDrive, type BooksLedger } from './books';
import { calendarMethods, handleCalendar, type CalendarDrive, type CalendarLedger } from './calendar';
import type { AccessJwt } from '../adapters/crypto/access-jwt';
import type { GoogleSignIn } from '../core/auth/google-sign-in';
import { parseRefreshToken } from '../core/sessions/refresh-token';
import { LedgerFailure } from '../core/types';
import { GoogleOAuthFailure } from '../ports/services';
import { parseDevActions, type DevActionDeltas, type DevLabRecordInput, type DevRouteKey } from '../adapters/cloudflare/ledger/dev-usage-lab';
import type { SessionIdentity } from '../adapters/crypto/access-jwt';

type SignInRequest = operations['signIn']['requestBody']['content']['application/json'];
type RequestData = { origin: string | null; installId: string; appVersion: string };
const refreshCookie = '__Host-iqra_rt';
const deviceRoute = /^\/v1\/me\/devices\/([^/]+)$/;
const allowHeaders = ['authorization', 'content-type', 'iqra-install-id', 'iqra-app-version', 'x-iqra-csrf', 'idempotency-key', 'if-match', 'if-none-match', 'range'];
const routes = new Map([
  ['/v1/auth/google', 'POST'], ['/v1/auth/refresh', 'POST'], ['/v1/auth/signout', 'POST'],
  ['/v1/auth/signout-all', 'POST'], ['/v1/me', 'GET'], ['/v1/me/activity', 'POST'], ['/v1/account', 'DELETE'],
  ['/v1/dev/metrics', 'POST'],
]);

export function sessionMethod(path: string) {
  return routes.get(path) ?? (deviceRoute.test(path) ? 'DELETE' : undefined);
}

class RequestFailure extends Error {
  constructor(readonly code: 'bad_request' | 'csrf_failed' | 'session_revoked' | 'payload_too_large', readonly status: number) {
    super(code);
  }
}

type Dependencies = {
  ledger: SessionLedger;
  jwt: AccessJwt;
  google: Pick<GoogleSignIn<SessionResult>, 'execute'>;
  activityEnabled?: boolean;
  support?: ReturnType<typeof supportClient>;
  verifyNativeAccess?: (assertion: string) => Promise<boolean>;
  webOrigins: ReadonlySet<string>;
  syncShards?: { ledger: SyncShardsLedger; drive: SyncShardsDrive };
  books?: { ledger: BooksLedger; drive: BooksDrive };
  calendar?: { ledger: CalendarLedger; drive: CalendarDrive };
  devLab?: {
    enabled: boolean;
    recordRequest(rk: string, input: DevLabRecordInput): Promise<void>;
    recordActions(identity: SessionIdentity, platform: 'web' | 'android' | 'unknown', deltas: DevActionDeltas): Promise<void>;
  };
};

export class AuthHttp {
  constructor(private readonly deps: Dependencies, private readonly googleDiagnostics = false) {}

  async fetch(request: Request, waitUntil?: (promise: Promise<unknown>) => void): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const shardMethods = this.deps.syncShards ? syncShardMethods(path) : null;
    const bookRouteMethods = this.deps.books ? booksMethods(path) : null;
    const calendarRouteMethods = this.deps.calendar ? calendarMethods(path) : null;
    const standard = sessionMethod(path);
    const methods = shardMethods ?? bookRouteMethods ?? calendarRouteMethods ?? (standard ? [standard] : this.deps.support ? supportMethods(path) : []);
    const method = request.method;
    const requestId = crypto.randomUUID();
    const headers = new Headers({ 'Cache-Control': 'no-store', 'Iqra-Request-Id': requestId, Vary: 'Origin' });
    const origin = request.headers.get('Origin');
    if (origin && this.deps.webOrigins.has(origin)) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Credentials', 'true');
      headers.set('Access-Control-Expose-Headers', bookRouteMethods
        ? 'Iqra-Request-Id, Accept-Ranges, Content-Range, Content-Length, Retry-After'
        : shardMethods
          ? 'Iqra-Request-Id, ETag, X-Iqra-Sync-Revision, X-Iqra-Active-Peers, Iqra-Config-Version, Retry-After'
          : 'Iqra-Request-Id, Retry-After');
    }

    try {
      if (!methods.length) return new Response(null, { status: 404, headers });
      if (origin !== null && !headers.has('Access-Control-Allow-Origin')) throw forbidden();
      if (request.method === 'OPTIONS') {
        const requestedHeaders = request.headers.get('Access-Control-Request-Headers')?.split(',') ?? [];
        if (!origin || !methods.includes(request.headers.get('Access-Control-Request-Method') ?? '')
          || requestedHeaders.some(header => !allowHeaders.includes(header.trim().toLowerCase()))) throw forbidden();
        headers.set('Access-Control-Allow-Methods', methods.join(', '));
        headers.set('Access-Control-Allow-Headers', allowHeaders.join(', '));
        headers.set('Access-Control-Max-Age', '600');
        return new Response(null, { status: 204, headers });
      }
      if (!methods.includes(method)) {
        headers.set('Allow', methods.join(', '));
        return new Response(null, { status: 405, headers });
      }

      const installId = validHeader(request.headers.get('Iqra-Install-Id'), 256);
      const appVersion = validHeader(request.headers.get('Iqra-App-Version'), 128);
      const data = { installId, appVersion, origin };
      const native = request.headers.get('Iqra-Native-Client');
      const nativeAuthorization = request.headers.get('Iqra-Native-Authorization');
      if (native || nativeAuthorization) {
        const assertion = request.headers.get('Cf-Access-Jwt-Assertion');
        if (native !== 'android' || origin || !assertion || assertion.length > 8192
          || !this.deps.verifyNativeAccess || !await this.deps.verifyNativeAccess(assertion)) throw forbidden();
        if (path !== '/v1/auth/google' && path !== '/v1/auth/refresh' && path !== '/v1/auth/signout'
          && path !== '/v1/me' && path !== '/v1/dev/metrics' && !shardMethods && !bookRouteMethods && !calendarRouteMethods && !supportMethods(path).length) throw forbidden();
      }

      if (path === '/v1/auth/google') return await this.signIn(request, data, headers, waitUntil);
      if (path === '/v1/auth/refresh') return await this.refresh(request, data, headers, waitUntil);
      const match = /^Bearer ([^\s]+)$/i.exec((native ? nativeAuthorization : request.headers.get('Authorization')) ?? '');
      if (!match || match[1].length > 4096) throw revoked();
      const identity = await this.deps.jwt.verify(match[1], installId);
      if (path === '/v1/me/activity') {
        if (!this.deps.activityEnabled || !this.deps.ledger.recordForeground) return new Response(null, { status: 404, headers });
        if (origin || readRefreshCookie(request)) requireCsrf(request, origin);
        const country = request.cf?.country;
        const observed = typeof country === 'string' && /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null;
        await this.deps.ledger.recordForeground(identity.rk, identity, observed);
        return new Response(null, { status: 204, headers });
      }
      if (path === '/v1/dev/metrics') {
        if (!this.deps.devLab?.enabled) return new Response(null, { status: 404, headers });
        if (origin || readRefreshCookie(request)) requireCsrf(request, origin);
        const body = await readJson(request, 8192);
        if (Object.keys(body).length !== 1 || !('actions' in body)) throw badRequest();
        const deltas = parseDevActions(body.actions);
        if (deltas === null) throw badRequest();
        if (Object.keys(deltas).length > 0) {
          await this.deps.devLab.recordActions(identity, native === 'android' ? 'android' : 'web', deltas);
        }
        return new Response(null, { status: 204, headers });
      }
      const platform: 'web' | 'android' = native === 'android' ? 'android' : 'web';
      const upBytes = parseContentLength(request.headers.get('Content-Length'));
      const track = (response: Response, route: DevRouteKey, extra?: Partial<DevLabRecordInput>) => {
        if (!this.deps.devLab?.enabled) return response;
        const downBytes = extra?.downBytes ?? parseContentLength(response.headers.get('Content-Length'));
        const work = this.deps.devLab.recordRequest(identity.rk, {
          installId,
          platform,
          route,
          status: response.status,
          upBytes,
          downBytes,
          ...extra,
        }).catch(() => undefined);
        if (waitUntil) waitUntil(work);
        return response;
      };
      const route = supportAction(path, method);
      if (route && this.deps.support && this.deps.ledger.authorizeSupport) {
        if (method !== 'GET' && (origin || readRefreshCookie(request))) requireCsrf(request, origin);
        const retryAt = await this.deps.ledger.authorizeSupport(
          identity.rk, identity, method !== 'GET' && (route.action === 'redeem-coupon' ? 'coupon' : route.action === 'read-inbox' || route.action === 'set-preferences' ? 'inbox' : 'ticket'),
        );
        if (retryAt !== null) {
          headers.set('Retry-After', String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))));
          return Response.json({ error: 'support_rate_limited', retryAt: new Date(retryAt).toISOString() }, { status: 429, headers });
        }
        const input = await readSupport(request, route);
        const response = await this.deps.support(route.action, identity, input);
        if (response.status === 204 && (route.action === 'read-inbox' || route.action === 'set-preferences')) return new Response(null, { status: 204, headers });
        if (![200, 201, 400, 404, 409, 413, 422, 429].includes(response.status)) {
          return Response.json({ error: 'busy' }, { status: 503, headers });
        }
        headers.set('Content-Type', 'application/json');
        const retryAfter = response.headers.get('Retry-After');
        if (response.status === 429 && retryAfter && /^\d{1,6}$/.test(retryAfter)) headers.set('Retry-After', retryAfter);
        return new Response(response.body, { status: response.status, headers });
      }
      if (route) return Response.json({ error: 'busy' }, { status: 503, headers });
      if (shardMethods && this.deps.syncShards) {
        if (method !== 'GET' && (origin || readRefreshCookie(request))) requireCsrf(request, origin);
        const shardMetrics = {
          driveUnits: 0,
          driveRequests: 0,
          driveOps: {},
          syncWrites: 0,
          upBytes: 0,
          downBytes: 0,
        };
        const response = await handleSyncShards(
          request, path, identity, requestId, headers, this.deps.syncShards.ledger, this.deps.syncShards.drive, shardMetrics,
        );
        if (response) {
          const ok = response.status >= 200 && response.status < 300;
          if (path === '/v1/sync/state') {
            return track(response, response.status === 304 ? 'state304' : 'state200', {
              driveUnits: shardMetrics.driveUnits,
              driveRequests: shardMetrics.driveRequests,
              driveOps: shardMetrics.driveOps,
              downBytes: shardMetrics.downBytes,
              syncChecks: response.status === 304 || ok ? 1 : 0,
              estSqliteReads: 2,
              estSqliteWrites: shardMetrics.driveRequests > 0 ? 1 : 0,
            });
          }
          if (path === '/v1/sync/live-ticket') {
            return track(response, 'liveTicket', { estSqliteReads: 2, estSqliteWrites: 0 });
          }
          if (path === '/v1/sync/batch') {
            return track(response, 'batch', {
              driveUnits: shardMetrics.driveUnits,
              driveRequests: shardMetrics.driveRequests,
              driveOps: shardMetrics.driveOps,
              syncWrites: shardMetrics.syncWrites,
              upBytes: shardMetrics.upBytes || upBytes,
              downBytes: shardMetrics.downBytes,
              estSqliteReads: 3,
              estSqliteWrites: shardMetrics.syncWrites * 2,
            });
          }
          const isPut = method === 'PUT';
          return track(response, isPut ? 'shardPut' : 'shardGet', {
            driveUnits: shardMetrics.driveUnits,
            driveRequests: shardMetrics.driveRequests,
            driveOps: shardMetrics.driveOps,
            syncWrites: shardMetrics.syncWrites,
            upBytes: shardMetrics.upBytes || upBytes,
            downBytes: shardMetrics.downBytes,
            estSqliteReads: isPut ? 3 : 2,
            estSqliteWrites: shardMetrics.syncWrites * 2,
          });
        }
      }
      if (bookRouteMethods && this.deps.books) {
        if (method !== 'GET' && (origin || readRefreshCookie(request))) requireCsrf(request, origin);
        const response = await handleBooks(
          request, path, url, identity, requestId, headers, this.deps.books.ledger, this.deps.books.drive,
        );
        if (response) {
          const ok = response.status >= 200 && response.status < 300;
          const isStartUpload = method === 'POST' && path === '/v1/books/uploads';
          const isCompleteUpload = method === 'POST' && path.endsWith('/complete');
          const driveUnits = !ok ? 0 : method === 'GET' ? 200 : isStartUpload ? 50 : isCompleteUpload ? 5 : method === 'DELETE' ? 5 : 0;
          const driveOps = !ok ? undefined
            : method === 'GET' ? { bookDownload: 1 }
            : isStartUpload ? { bookUpload: 1 }
            : method === 'DELETE' ? { bookDelete: 1 }
            : undefined;
          return track(response, 'books', {
            driveUnits,
            driveRequests: ok ? 1 : 0,
            driveOps,
            estSqliteReads: 2,
            estSqliteWrites: ok ? 1 : 0,
          });
        }
      }
      if (calendarRouteMethods && this.deps.calendar) {
        if (method !== 'GET' && (origin || readRefreshCookie(request))) requireCsrf(request, origin);
        const response = await handleCalendar(
          request, path, url, identity, requestId, headers, this.deps.calendar.ledger, this.deps.calendar.drive,
        );
        if (response) {
          const ok = response.status >= 200 && response.status < 300;
          return track(response, 'calendar', {
            driveUnits: ok ? 1 : 0,
            driveRequests: ok ? 1 : 0,
            driveOps: ok ? { calendar: 1 } : undefined,
            estSqliteReads: 1,
            estSqliteWrites: ok ? 1 : 0,
          });
        }
      }
      if (path === '/v1/me') {
        const mePayload = JSON.stringify(await this.deps.ledger.me(identity.rk, identity));
        headers.set('Content-Type', 'application/json');
        return track(new Response(mePayload, { status: 200, headers }), 'other', {
          downBytes: new TextEncoder().encode(mePayload).byteLength,
          estSqliteReads: 3,
          estSqliteWrites: 1,
        });
      }

      if (origin || readRefreshCookie(request)) requireCsrf(request, origin);
      if (path === '/v1/account') {
        const body = await readJson(request);
        if (Object.keys(body).length !== 2 || body.confirm !== true || typeof body.wipeAppData !== 'boolean') throw badRequest();
        await this.deps.ledger.deleteAccount(identity.rk, identity, body.wipeAppData);
        if (origin) headers.set('Set-Cookie', cookie('', 0));
        return new Response(null, { status: 202, headers });
      }
      const device = deviceRoute.exec(path);
      if (device) {
        const targetSid = device[1];
        await this.deps.ledger.revokeDevice(identity.rk, identity, targetSid);
        if (origin && targetSid === identity.sid) headers.set('Set-Cookie', cookie('', 0));
        return new Response(null, { status: 204, headers });
      }
      await this.deps.ledger.signOut(identity.rk, identity, path === '/v1/auth/signout-all');
      if (origin) headers.set('Set-Cookie', cookie('', 0));
      return new Response(null, { status: 204, headers });
    } catch (error) {
      if (this.googleDiagnostics && path === '/v1/auth/google' && error instanceof GoogleOAuthFailure && error.diagnostic) {
        console.warn({ event: 'iqra_google_sign_in_failed', requestId, ...error.diagnostic });
      }
      const { status, code } = errorResponse(error);
      return Response.json({ error: code }, { status, headers });
    }
  }

  private async signIn(request: Request, data: RequestData, headers: Headers, waitUntil?: (promise: Promise<unknown>) => void) {
    const body = await readJson(request);
    const { code, platform, redirectUri, appVersion } = body;
    if (Object.keys(body).length !== 4 || !nonEmptyString(code) || !nonEmptyString(redirectUri)
      || (platform !== 'web' && platform !== 'android') || appVersion !== data.appVersion) throw badRequest();
    if (platform === 'web') {
      requireCsrf(request, data.origin);
      if (redirectUri !== data.origin) throw badRequest();
    } else if (data.origin) {
      throw forbidden();
    }
    const input: SignInRequest = { code, platform, redirectUri, appVersion };
    const { rk, session, profile } = await this.deps.google.execute(input, data.installId, null);
    const view = await this.deps.ledger.me(rk, { sid: session.sid, iid: data.installId, sub: profile.id });
    const pair = await this.tokens(rk, session, data.installId, platform === 'web', headers);
    if (this.deps.devLab?.enabled) {
      const work = this.deps.devLab.recordRequest(rk, {
        installId: data.installId, platform, route: 'auth', status: 200, estSqliteReads: 3, estSqliteWrites: 2,
      }).catch(() => undefined);
      if (waitUntil) waitUntil(work);
    }
    return Response.json({ ...pair, account: profile, plan: session.plan, limits: view.limits }, { headers });
  }

  private async refresh(request: Request, data: RequestData, headers: Headers, waitUntil?: (promise: Promise<unknown>) => void) {
    const webToken = readRefreshCookie(request);
    let token: string;
    const isWeb = webToken !== null;
    if (isWeb) {
      requireCsrf(request, data.origin);
      token = webToken;
    } else {
      if (data.origin) throw revoked();
      const body = await readJson(request);
      if (Object.keys(body).length !== 1 || !nonEmptyString(body.refreshToken)) throw badRequest();
      token = body.refreshToken;
    }
    const parts = parseRefreshToken(token);
    if (!parts) throw revoked();
    const session = await this.deps.ledger.refresh(parts.rk, token, {
      installId: data.installId, appVersion: data.appVersion, platform: isWeb ? 'web' : 'android',
    });
    if (this.deps.devLab?.enabled) {
      const work = this.deps.devLab.recordRequest(parts.rk, {
        installId: data.installId, platform: isWeb ? 'web' : 'android', route: 'auth', status: 200, estSqliteReads: 2, estSqliteWrites: 1,
      }).catch(() => undefined);
      if (waitUntil) waitUntil(work);
    }
    return Response.json(await this.tokens(parts.rk, session, data.installId, isWeb, headers), { headers });
  }

  private async tokens(rk: string, session: SessionResult, installId: string, web: boolean, headers: Headers) {
    const expiresIn = (session.accessExpiresAt - session.issuedAt) / 1000;
    const accessToken = await this.deps.jwt.issue({
      sub: session.accountId, rk, sid: session.sid, iid: installId, plan: session.plan,
    }, expiresIn, session.issuedAt);
    if (web) {
      headers.set('Set-Cookie', cookie(session.refreshToken, session.idleDays * 86_400));
      return { accessToken, expiresIn };
    }
    return { accessToken, expiresIn, refreshToken: session.refreshToken };
  }
}

function validHeader(value: string | null, max: number): string {
  if (!value || value.length > max || /[\s,]/.test(value)) throw badRequest();
  return value;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseContentLength(value: string | null): number {
  if (!value || !/^\d{1,12}$/.test(value)) return 0;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

async function readJson(request: Request, maxBytes = 8192): Promise<Record<string, unknown>> {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) {
    throw badRequest();
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => undefined);
        if (maxBytes === maxSupportBytes) throw new RequestFailure('payload_too_large', 413);
        throw badRequest();
      }
      json += decoder.decode(part.value, { stream: true });
    }
    const value: unknown = JSON.parse(json + decoder.decode());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest();
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof RequestFailure || error instanceof LedgerFailure) throw error;
    throw badRequest();
  } finally {
    reader.releaseLock();
  }
}

async function readSupport(request: Request, route: NonNullable<ReturnType<typeof supportAction>>) {
  if (route.action === 'redeem-coupon') {
    const input = await readJson(request, 1024);
    if (Object.keys(input).length !== 1 || typeof input.code !== 'string'
      || !/^[A-Za-z0-9-]{3,64}$/.test(input.code.trim())) throw badRequest();
    return { code: input.code.trim() };
  }
  if (route.action === 'detail') return { id: route.id };
  if (route.action === 'preferences') return {};
  if (route.action === 'set-preferences') {
    const input = await readJson(request, maxSupportBytes);
    if (Object.keys(input).length !== 3 || typeof input.newsEnabled !== 'boolean'
      || (input.locale !== 'ar' && input.locale !== 'en')
      || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 1) throw badRequest();
    return input;
  }
  if (route.action === 'list' || route.action === 'inbox') {
    const params = new URL(request.url).searchParams;
    const cursor = params.get('cursor');
    const limit = params.get('limit');
    const unread = params.get('unread');
    const locale = params.get('locale');
    const allowed = route.action === 'inbox' ? ['cursor', 'limit', 'unread', 'locale'] : ['cursor', 'limit'];
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length > 1)
      || (unread !== null && unread !== 'true' && unread !== 'false')
      || (locale !== null && locale !== 'ar' && locale !== 'en')
      || (cursor !== null && (!cursor || cursor.length > 128))
      || (limit !== null && (!/^\d{1,2}$/.test(limit) || Number(limit) < 1 || Number(limit) > 50))) throw badRequest();
    return {
      ...(cursor && { cursor }), ...(limit && { limit: Number(limit) }),
      ...(unread !== null && { unread: unread === 'true' }), ...(locale && { locale }),
    };
  }
  if (route.action === 'read-inbox') {
    const input = await readJson(request, maxSupportBytes);
    if (Object.keys(input).length !== 1 || (!('ids' in input) && !('through' in input))) throw badRequest();
    return input;
  }
  const key = request.headers.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) throw badRequest();
  const input = await readJson(request, maxSupportBytes);
  const allowed = route.action === 'create'
    ? ['kind', 'subject', 'body', 'steps', 'diagnostics'] : ['revision', 'body'];
  if (Object.keys(input).some(field => !allowed.includes(field))) throw badRequest();
  return { ...input, key, ...(route.id && { id: route.id }) };
}

function requireCsrf(request: Request, origin: string | null) {
  if (!origin || request.headers.get('X-Iqra-Csrf') !== '1') throw forbidden();
}

function readRefreshCookie(request: Request) {
  const pieces = request.headers.get('Cookie')?.split(';') ?? [];
  const matches = pieces.map(piece => piece.trim()).filter(piece => piece.startsWith(refreshCookie + '='));
  if (matches.length > 1) throw badRequest();
  return matches.length === 0 ? null : matches[0].slice(refreshCookie.length + 1);
}

function cookie(token: string, maxAge: number) {
  return refreshCookie + '=' + token + '; Path=/; Max-Age=' + maxAge + '; Secure; HttpOnly; SameSite=Strict';
}

function badRequest() { return new RequestFailure('bad_request', 400); }
function forbidden() { return new RequestFailure('csrf_failed', 403); }
function revoked() { return new RequestFailure('session_revoked', 401); }

function errorResponse(error: unknown) {
  if (error instanceof RequestFailure) return { code: error.code, status: error.status };
  if (error instanceof GoogleOAuthFailure) return { code: error.code, status: error.code === 'reauth_required' ? 401 : 502 };
  if (error instanceof LedgerFailure) {
    const code = error.detail.code;
    switch (code) {
      case 'bad_request': return { code, status: 400 };
      case 'consent_required': return { code, status: 409 };
      case 'not_found': return { code, status: 404 };
      case 'reset_required': return { code, status: 410 };
      case 'feature_disabled':
      case 'account_suspended': return { code, status: 403 };
      case 'session_revoked':
      case 'token_expired': return { code, status: 401 };
    }
  }
  return { code: 'busy', status: 503 };
}
