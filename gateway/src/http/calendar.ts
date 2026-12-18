import {
  isValidCalendarId, isValidEventId, parseCalendarEvent, parseEnsureCalendar,
  type CalendarEventInput, type CalendarEventView,
} from '../core/calendar';
import { LedgerFailure, type Ctx, type GoogleToken } from '../core/types';
import type { SessionIdentity } from '../adapters/crypto/access-jwt';
import { GoogleCalendarFailure, type CalendarSummary } from '../adapters/google/calendar-drive';

export type CalendarDrive = {
  listCalendars(token: GoogleToken): Promise<CalendarSummary[]>;
  ensureCalendar(token: GoogleToken, existingId?: string, timeZone?: string): Promise<CalendarSummary>;
  listEvents(token: GoogleToken, calendarId: string, prefix?: string): Promise<CalendarEventView[]>;
  createEvent(token: GoogleToken, calendarId: string, event: CalendarEventInput): Promise<{ outcome: 'created' | 'exists'; event: CalendarEventView }>;
  updateEvent(token: GoogleToken, calendarId: string, eventId: string, event: CalendarEventInput): Promise<CalendarEventView>;
  deleteEvent(token: GoogleToken, calendarId: string, eventId: string): Promise<void>;
};

export type CalendarLedger = {
  googleAccessToken(identity: SessionIdentity): Promise<GoogleToken>;
  reserve(
    identity: SessionIdentity,
    ctx: Ctx,
    op: { kind: 'calendar'; estimate: { driveUnits: number; bytes: number } },
  ): Promise<{ resId: string }>;
  commit(identity: SessionIdentity, ctx: Ctx, resId: string, actual: { driveUnits: number; bytes: number }): Promise<void>;
};

const eventRoute = /^\/v1\/calendar\/events\/([^/]+)$/;

export function calendarMethods(path: string): string[] | null {
  if (path === '/v1/calendar/calendars') return ['GET', 'POST'];
  if (path === '/v1/calendar/events') return ['GET', 'POST'];
  if (eventRoute.test(path)) return ['PUT', 'DELETE'];
  return null;
}

export async function handleCalendar(
  request: Request,
  path: string,
  url: URL,
  identity: SessionIdentity,
  requestId: string,
  headers: Headers,
  ledger: CalendarLedger,
  drive: CalendarDrive,
): Promise<Response | null> {
  const ctx: Ctx = { sid: identity.sid, installId: identity.iid, requestId, limitsVersion: 1, now: Date.now() };
  try {
    const metered = async <T>(work: (token: GoogleToken) => Promise<T>): Promise<T> => {
      const reservation = await ledger.reserve(identity, ctx, { kind: 'calendar', estimate: { driveUnits: 1, bytes: 0 } });
      try {
        const token = await ledger.googleAccessToken(identity);
        return await work(token);
      } finally {
        await ledger.commit(identity, ctx, reservation.resId, { driveUnits: 1, bytes: 0 }).catch(() => undefined);
      }
    };

    if (path === '/v1/calendar/calendars') {
      if (request.method === 'GET') {
        const items = await metered(token => drive.listCalendars(token));
        return Response.json(items, { status: 200, headers });
      }
      if (request.method === 'POST') {
        const raw = await request.text();
        let json: unknown = undefined;
        if (raw.trim()) {
          try { json = JSON.parse(raw); } catch { return Response.json({ error: 'bad_request' }, { status: 400, headers }); }
        }
        const parsed = parseEnsureCalendar(json);
        if (!parsed) return Response.json({ error: 'bad_request' }, { status: 400, headers });
        const result = await metered(token => drive.ensureCalendar(token, parsed.existingId, parsed.timeZone));
        return Response.json(result, { status: 200, headers });
      }
    }

    if (path === '/v1/calendar/events') {
      if (request.method === 'GET') {
        const calendarId = url.searchParams.get('calendarId');
        const prefix = url.searchParams.get('prefix') ?? undefined;
        if (!calendarId || !isValidCalendarId(calendarId)) {
          return Response.json({ error: 'bad_request' }, { status: 400, headers });
        }
        const events = await metered(token => drive.listEvents(token, calendarId, prefix));
        return Response.json(events, { status: 200, headers });
      }
      if (request.method === 'POST') {
        const body = parseCalendarEvent(await request.json().catch(() => null));
        if (!body || !body.calendarId) return Response.json({ error: 'bad_request' }, { status: 400, headers });
        const { outcome, event } = await metered(token => drive.createEvent(token, body.calendarId!, body));
        return Response.json({ outcome, ...event }, { status: 200, headers });
      }
    }

    const match = eventRoute.exec(path);
    if (match) {
      const eventId = decodeURIComponent(match[1]);
      if (!isValidEventId(eventId)) return Response.json({ error: 'bad_request' }, { status: 400, headers });
      if (request.method === 'PUT') {
        const body = parseCalendarEvent(await request.json().catch(() => null));
        if (!body || !body.calendarId) return Response.json({ error: 'bad_request' }, { status: 400, headers });
        const event = await metered(token => drive.updateEvent(token, body.calendarId!, eventId, body));
        return Response.json(event, { status: 200, headers });
      }
      if (request.method === 'DELETE') {
        const calendarId = url.searchParams.get('calendarId');
        if (!calendarId || !isValidCalendarId(calendarId)) {
          return Response.json({ error: 'bad_request' }, { status: 400, headers });
        }
        await metered(token => drive.deleteEvent(token, calendarId, eventId));
        return new Response(null, { status: 204, headers });
      }
    }
    return null;
  } catch (error) {
    if (error instanceof GoogleCalendarFailure) {
      if (error.status === 401 || error.status === 403) {
        return Response.json({ error: 'consent_required' }, { status: 403, headers });
      }
      if (error.status === 404) return Response.json({ error: 'not_found' }, { status: 404, headers });
      return Response.json({ error: 'upstream_error' }, { status: 502, headers });
    }
    if (error instanceof LedgerFailure) {
      const detail = error.detail;
      if (detail.code === 'rate_limited') {
        headers.set('Retry-After', String(detail.retryAfterSec));
        return Response.json({ error: detail.code, limit: detail.limit, retryAfterSec: detail.retryAfterSec }, { status: 429, headers });
      }
      if (detail.code === 'session_revoked' || detail.code === 'token_expired' || detail.code === 'reauth_required') {
        return Response.json({ error: detail.code }, { status: 401, headers });
      }
      if (detail.code === 'consent_required' || detail.code === 'account_suspended' || detail.code === 'feature_disabled') {
        return Response.json({ error: detail.code }, { status: 403, headers });
      }
      return Response.json({ error: detail.code }, { status: 400, headers });
    }
    throw error;
  }
}
