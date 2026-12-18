/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { base64url, exportJWK, exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, expect, it, vi } from 'vitest';
import { buildAuth } from '../src/http/auth-runtime';
import type { CalendarDrive } from '../src/http/calendar';
import type { CalendarEventView } from '../src/core/calendar';

const origin = 'https://dev-app.example.test';
const gateway = 'https://dev-gateway.example.test';
const clientId = 'synthetic-google-client';
const version = '2.0.0-dev';

let googleKey: CryptoKey;
let googleJwk: Awaited<ReturnType<typeof exportJWK>>;
let pkcs8: string;
let spki: string;

beforeAll(async () => {
  const google = await generateKeyPair('RS256', { extractable: true });
  const iqra = await generateKeyPair('Ed25519', { extractable: true });
  googleKey = google.privateKey;
  googleJwk = { ...await exportJWK(google.publicKey), kid: 'g1', alg: 'RS256' };
  pkcs8 = await exportPKCS8(iqra.privateKey);
  spki = await exportSPKI(iqra.publicKey);
});

async function fixture() {
  const key = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const subject = crypto.randomUUID() + '-reader';
  const events = new Map<string, CalendarEventView>();

  const googleFetch = vi.fn<typeof fetch>(async (resource) => {
    const url = String(resource);
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [googleJwk] });
    if (url === 'https://oauth2.googleapis.com/token') {
      const idToken = await new SignJWT({ email: 'reader@example.test', email_verified: true, name: 'Reader' })
        .setProtectedHeader({ alg: 'RS256', kid: 'g1' }).setIssuer('https://accounts.google.com')
        .setAudience(clientId).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(googleKey);
      return Response.json({
        access_token: 'synthetic-google-access',
        expires_in: 3600,
        scope: 'openid email calendar.app.created',
        id_token: idToken,
        refresh_token: 'synthetic-google-refresh',
      });
    }
    throw new Error('Unexpected Google URL: ' + url);
  });

  const calendarDrive: CalendarDrive = {
    async listCalendars() {
      return [{ id: 'cal_iqra', summary: 'Iqra' }];
    },
    async ensureCalendar(_token, existingId) {
      return { id: existingId === 'cal_iqra' ? 'cal_iqra' : 'cal_new', summary: 'Iqra' };
    },
    async listEvents(_token, _calendarId, prefix) {
      return [...events.values()].filter(e => !prefix || e.id.startsWith(prefix));
    },
    async createEvent(_token, _calendarId, input) {
      const id = input.id ?? 'iqra1001';
      if (events.has(id) && events.get(id)!.status === 'confirmed') {
        return { outcome: 'exists', event: events.get(id)! };
      }
      const ev: CalendarEventView = { id, start: input.startsAt, status: 'confirmed', title: input.title, description: input.description };
      events.set(id, ev);
      return { outcome: 'created', event: ev };
    },
    async updateEvent(_token, _calendarId, eventId, input) {
      const ev: CalendarEventView = { id: eventId, start: input.startsAt, status: 'confirmed', title: input.title, description: input.description };
      events.set(eventId, ev);
      return ev;
    },
    async deleteEvent(_token, _calendarId, eventId) {
      events.delete(eventId);
    },
  };

  const handler = await buildAuth({
    READER_LEDGER: env.READER_LEDGER,
    AUTH_ENABLED: 'true',
    AUTH_WEB_ORIGINS: origin,
    AUTH_JWT_ISSUER: gateway,
    AUTH_JWT_AUDIENCE: 'iqra-dev-test',
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: 'synthetic-secret',
    ROUTING_SECRET: key,
    TOKEN_KEY_v1: key,
    JWT_ED25519_v1: pkcs8,
    JWT_ED25519_PUBLIC_KEYS: JSON.stringify({ v1: spki }),
  }, googleFetch, {
    calendarDrive,
    accessToken: async () => ({ accessToken: 'cached-access', expiresAt: Date.now() + 3_600_000 }),
  });
  if (!handler) throw new Error('Auth handler did not start');

  const baseHeaders = { Origin: origin, 'Iqra-Install-Id': 'inst-1', 'Iqra-App-Version': version, 'X-Iqra-Csrf': '1' };
  const signInRes = await handler.fetch(new Request(gateway + '/v1/auth/google', {
    method: 'POST',
    headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'ok', platform: 'web', redirectUri: origin, appVersion: version }),
  }));
  const { accessToken } = await signInRes.json<{ accessToken: string }>();

  const hmacKey = await crypto.subtle.importKey('raw', Uint8Array.from(base64url.decode(key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(subject));
  const rk = base64url.encode(new Uint8Array(digest)).slice(0, 22);

  return { handler, rk, authHeaders: { ...baseHeaders, Authorization: 'Bearer ' + accessToken } };
}

it('lists/ensures calendars and manages reminder events through the Gateway', async () => {
  const f = await fixture();

  const cals = await f.handler.fetch(new Request(gateway + '/v1/calendar/calendars', { headers: f.authHeaders }));
  expect(cals.status).toBe(200);
  expect(await cals.json()).toEqual([{ id: 'cal_iqra', summary: 'Iqra' }]);

  const ensured = await f.handler.fetch(new Request(gateway + '/v1/calendar/calendars', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ existingId: 'cal_iqra', timeZone: 'Africa/Cairo' }),
  }));
  expect(ensured.status).toBe(200);
  expect(await ensured.json()).toEqual({ id: 'cal_iqra', summary: 'Iqra' });

  const create = await f.handler.fetch(new Request(gateway + '/v1/calendar/events', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'iqra20261218',
      calendarId: 'cal_iqra',
      title: 'Read 15 minutes',
      description: 'Daily goal',
      startsAt: '2026-12-19T20:00:00+02:00',
      endsAt: '2026-12-19T20:15:00+02:00',
      timeZone: 'Africa/Cairo',
    }),
  }));
  expect(create.status).toBe(200);
  expect(await create.json()).toMatchObject({ outcome: 'created', id: 'iqra20261218' });

  const dup = await f.handler.fetch(new Request(gateway + '/v1/calendar/events', {
    method: 'POST',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'iqra20261218',
      calendarId: 'cal_iqra',
      title: 'Read 15 minutes',
      description: 'Daily goal',
      startsAt: '2026-12-19T20:00:00+02:00',
      endsAt: '2026-12-19T20:15:00+02:00',
    }),
  }));
  expect(await dup.json()).toMatchObject({ outcome: 'exists', id: 'iqra20261218' });

  const list = await f.handler.fetch(new Request(gateway + '/v1/calendar/events?calendarId=cal_iqra&prefix=iqra', { headers: f.authHeaders }));
  expect(list.status).toBe(200);
  expect(await list.json()).toHaveLength(1);

  const upd = await f.handler.fetch(new Request(gateway + '/v1/calendar/events/iqra20261218', {
    method: 'PUT',
    headers: { ...f.authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      calendarId: 'cal_iqra',
      title: 'Read 20 minutes',
      description: 'Updated',
      startsAt: '2026-12-19T20:30:00+02:00',
      endsAt: '2026-12-19T20:45:00+02:00',
    }),
  }));
  expect(upd.status).toBe(200);
  expect(await upd.json()).toMatchObject({ id: 'iqra20261218', title: 'Read 20 minutes' });

  const del = await f.handler.fetch(new Request(gateway + '/v1/calendar/events/iqra20261218?calendarId=cal_iqra', {
    method: 'DELETE',
    headers: f.authHeaders,
  }));
  expect(del.status).toBe(204);
});

it('enforces calendar.callsPerDay budget limit with 429', async () => {
  const f = await fixture();
  await runInDurableObject(env.READER_LEDGER.getByName(f.rk), async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO overrides (key, value, reason, set_by, set_at, expires_at) VALUES ('calendar.callsPerDay', '1', 'test', 'admin', ?, NULL)",
      Date.now(),
    );
  });

  const first = await f.handler.fetch(new Request(gateway + '/v1/calendar/calendars', { headers: f.authHeaders }));
  expect(first.status).toBe(200);

  const second = await f.handler.fetch(new Request(gateway + '/v1/calendar/calendars', { headers: f.authHeaders }));
  expect(second.status).toBe(429);
});
