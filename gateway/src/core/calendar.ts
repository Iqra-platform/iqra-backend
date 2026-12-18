export const calendarIdPattern = /^[A-Za-z0-9_.@%-]{1,256}$/;
export const eventIdPattern = /^iqra[a-z0-9_-]{1,120}$/;

export type CalendarEventInput = {
  id?: string;
  calendarId?: string;
  title: string;
  description: string;
  startsAt: string;
  endsAt: string;
  timeZone?: string;
};

export type CalendarEventView = {
  id: string;
  start: string;
  status: 'confirmed' | 'cancelled';
  title: string;
  description: string;
};

export function isValidCalendarId(value: string): boolean {
  return calendarIdPattern.test(value);
}

export function isValidEventId(value: string): boolean {
  return eventIdPattern.test(value);
}

export function parseEnsureCalendar(value: unknown): { existingId?: string; timeZone?: string } | null {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const existingId = obj.existingId;
  const timeZone = obj.timeZone;
  if (existingId !== undefined && (typeof existingId !== 'string' || !isValidCalendarId(existingId))) return null;
  if (timeZone !== undefined && (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64)) return null;
  return {
    ...(existingId ? { existingId } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
}

export function parseCalendarEvent(value: unknown, requireId = false): CalendarEventInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const id = obj.id;
  if (id !== undefined) {
    if (typeof id !== 'string' || !isValidEventId(id)) return null;
  } else if (requireId) {
    return null;
  }
  const calendarId = obj.calendarId;
  if (calendarId !== undefined && (typeof calendarId !== 'string' || !isValidCalendarId(calendarId))) return null;
  const title = typeof obj.title === 'string' ? obj.title : typeof obj.summary === 'string' ? obj.summary : null;
  if (title === null || title.length === 0 || title.length > 512) return null;
  const description = typeof obj.description === 'string' ? obj.description : '';
  if (description.length > 4096) return null;
  const startsAt = typeof obj.startsAt === 'string' ? obj.startsAt : typeof obj.start === 'string' ? obj.start : null;
  const endsAt = typeof obj.endsAt === 'string' ? obj.endsAt : typeof obj.end === 'string' ? obj.end : null;
  if (!startsAt || !endsAt || !isIsoString(startsAt) || !isIsoString(endsAt)) return null;
  const timeZone = obj.timeZone;
  if (timeZone !== undefined && (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64)) return null;
  return {
    ...(id ? { id } : {}),
    ...(calendarId ? { calendarId } : {}),
    title,
    description,
    startsAt,
    endsAt,
    ...(timeZone ? { timeZone } : {}),
  };
}

function isIsoString(value: string): boolean {
  return value.length >= 10 && value.length <= 64 && Number.isFinite(Date.parse(value));
}
