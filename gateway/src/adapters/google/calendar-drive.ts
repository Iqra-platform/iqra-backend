import {
  isValidCalendarId, isValidEventId, type CalendarEventInput, type CalendarEventView,
} from '../../core/calendar';
import type { GoogleToken } from '../../core/types';

const origin = 'https://www.googleapis.com';
const calendarName = 'Iqra';
const timeoutMs = 15_000;

export type CalendarSummary = { id: string; summary: string };

export class GoogleCalendarFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GoogleCalendarFailure';
  }
}

/** Google Calendar v3 adapter using the reader's token inside the Gateway. */
export class GoogleCalendarClient {
  constructor(private readonly request: typeof fetch = (input, init) => fetch(input, init)) {}

  async listCalendars(token: GoogleToken): Promise<CalendarSummary[]> {
    const url = new URL('/calendar/v3/users/me/calendarList', origin);
    url.search = new URLSearchParams({ minAccessRole: 'writer' }).toString();
    const res = await this.call(url, token);
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new GoogleCalendarFailure(res.status, 'Calendar list failed');
    }
    const data = await res.json<{ items?: { id?: unknown; summary?: unknown }[] }>();
    const out: CalendarSummary[] = [];
    for (const item of data.items ?? []) {
      if (typeof item.id === 'string' && typeof item.summary === 'string') {
        out.push({ id: item.id, summary: item.summary });
      }
    }
    return out;
  }

  async ensureCalendar(token: GoogleToken, existingId?: string, timeZone?: string): Promise<CalendarSummary> {
    if (existingId && isValidCalendarId(existingId)) {
      const checkUrl = new URL(`/calendar/v3/calendars/${encodeURIComponent(existingId)}`, origin);
      const checkRes = await this.call(checkUrl, token);
      if (checkRes.ok) {
        const data = await checkRes.json<{ id?: unknown; summary?: unknown }>();
        return {
          id: typeof data.id === 'string' ? data.id : existingId,
          summary: typeof data.summary === 'string' ? data.summary : calendarName,
        };
      }
      void checkRes.body?.cancel().catch(() => undefined);
      if (checkRes.status !== 403 && checkRes.status !== 404 && checkRes.status !== 410) {
        throw new GoogleCalendarFailure(checkRes.status, 'Calendar check failed');
      }
    }
    const createRes = await this.call(new URL('/calendar/v3/calendars', origin), token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: calendarName, ...(timeZone ? { timeZone } : {}) }),
    });
    if (!createRes.ok) {
      void createRes.body?.cancel().catch(() => undefined);
      throw new GoogleCalendarFailure(createRes.status, 'Calendar creation failed');
    }
    const created = await createRes.json<{ id?: unknown; summary?: unknown }>();
    if (typeof created.id !== 'string' || !created.id) {
      throw new GoogleCalendarFailure(502, 'Invalid calendar ID returned');
    }
    return { id: created.id, summary: typeof created.summary === 'string' ? created.summary : calendarName };
  }

  async listEvents(token: GoogleToken, calendarId: string, prefix?: string): Promise<CalendarEventView[]> {
    if (!isValidCalendarId(calendarId)) throw new GoogleCalendarFailure(400, 'Invalid calendar ID');
    const out: CalendarEventView[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, origin);
      url.search = new URLSearchParams({
        timeMin: new Date().toISOString(),
        singleEvents: 'true',
        maxResults: '250',
        showDeleted: 'true',
        ...(pageToken ? { pageToken } : {}),
      }).toString();
      const res = await this.call(url, token);
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new GoogleCalendarFailure(res.status, 'Calendar events list failed');
      }
      const data = await res.json<{
        items?: { id?: string; status?: string; summary?: string; description?: string; start?: { dateTime?: string; date?: string } }[];
        nextPageToken?: string;
      }>();
      for (const item of data.items ?? []) {
        if (!item.id) continue;
        if (prefix && !item.id.startsWith(prefix)) continue;
        out.push({
          id: item.id,
          start: item.start?.dateTime ?? item.start?.date ?? '',
          status: item.status === 'cancelled' ? 'cancelled' : 'confirmed',
          title: item.summary ?? '',
          description: item.description ?? '',
        });
      }
      pageToken = data.nextPageToken && data.nextPageToken !== pageToken ? data.nextPageToken : undefined;
    } while (pageToken);
    return out;
  }

  async createEvent(token: GoogleToken, calendarId: string, event: CalendarEventInput): Promise<{ outcome: 'created' | 'exists'; event: CalendarEventView }> {
    if (!isValidCalendarId(calendarId)) throw new GoogleCalendarFailure(400, 'Invalid calendar ID');
    const url = new URL(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`, origin);
    const res = await this.call(url, token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(eventBody(event)),
    });
    if (res.status === 409 && event.id && isValidEventId(event.id)) {
      void res.body?.cancel().catch(() => undefined);
      const getUrl = new URL(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(event.id)}`, origin);
      const existingRes = await this.call(getUrl, token);
      if (!existingRes.ok) {
        void existingRes.body?.cancel().catch(() => undefined);
        throw new GoogleCalendarFailure(existingRes.status, 'Calendar conflict check failed');
      }
      const existing = await existingRes.json<{ id?: string; status?: string; summary?: string; description?: string; start?: { dateTime?: string; date?: string } }>();
      if (existing.status !== 'cancelled') {
        return {
          outcome: 'exists',
          event: {
            id: existing.id ?? event.id,
            start: existing.start?.dateTime ?? existing.start?.date ?? event.startsAt,
            status: 'confirmed',
            title: existing.summary ?? event.title,
            description: existing.description ?? event.description,
          },
        };
      }
      const updated = await this.updateEvent(token, calendarId, event.id, event);
      return { outcome: 'created', event: updated };
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new GoogleCalendarFailure(res.status, 'Calendar event creation failed');
    }
    const created = await res.json<{ id?: string; status?: string; summary?: string; description?: string; start?: { dateTime?: string; date?: string } }>();
    return {
      outcome: 'created',
      event: {
        id: created.id ?? event.id ?? '',
        start: created.start?.dateTime ?? created.start?.date ?? event.startsAt,
        status: created.status === 'cancelled' ? 'cancelled' : 'confirmed',
        title: created.summary ?? event.title,
        description: created.description ?? event.description,
      },
    };
  }

  async updateEvent(token: GoogleToken, calendarId: string, eventId: string, event: CalendarEventInput): Promise<CalendarEventView> {
    if (!isValidCalendarId(calendarId) || !isValidEventId(eventId)) throw new GoogleCalendarFailure(400, 'Invalid calendar or event ID');
    const url = new URL(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, origin);
    const res = await this.call(url, token, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...eventBody({ ...event, id: eventId }), status: 'confirmed' }),
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new GoogleCalendarFailure(res.status, 'Calendar event update failed');
    }
    const updated = await res.json<{ id?: string; status?: string; summary?: string; description?: string; start?: { dateTime?: string; date?: string } }>();
    return {
      id: updated.id ?? eventId,
      start: updated.start?.dateTime ?? updated.start?.date ?? event.startsAt,
      status: updated.status === 'cancelled' ? 'cancelled' : 'confirmed',
      title: updated.summary ?? event.title,
      description: updated.description ?? event.description,
    };
  }

  async deleteEvent(token: GoogleToken, calendarId: string, eventId: string): Promise<void> {
    if (!isValidCalendarId(calendarId) || !isValidEventId(eventId)) throw new GoogleCalendarFailure(400, 'Invalid calendar or event ID');
    const url = new URL(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`, origin);
    const res = await this.call(url, token, { method: 'DELETE' });
    void res.body?.cancel().catch(() => undefined);
    if (res.status === 404 || res.status === 410 || res.ok) return;
    throw new GoogleCalendarFailure(res.status, 'Calendar event deletion failed');
  }

  private call(url: URL, token: GoogleToken, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', 'Bearer ' + token.accessToken);
    return this.request(url, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  }
}

function eventBody(event: CalendarEventInput) {
  return {
    ...(event.id ? { id: event.id } : {}),
    summary: event.title,
    description: event.description,
    start: { dateTime: event.startsAt, ...(event.timeZone ? { timeZone: event.timeZone } : {}) },
    end: { dateTime: event.endsAt, ...(event.timeZone ? { timeZone: event.timeZone } : {}) },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 0 }] },
  };
}
