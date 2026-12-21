import { base64url } from 'jose';
import { isReaderKey } from '../../../core/sessions/refresh-token';
import type { SessionReference } from './session-ledger';

export const liveTicketTtlMs = 60_000;
const maxTickets = 10;

export function liveTicketReader(ticket: string | null): string | null {
  const parts = ticket?.split('.');
  if (!parts || parts.length !== 2 || !isReaderKey(parts[0]) || !/^[A-Za-z0-9_-]{32}$/.test(parts[1])) return null;
  return parts[0];
}

export type LiveAttachment = { sid: string; installId: string; connectedAt: number; frameMinute?: number; frames?: number };

type StoredTicket = { reference: SessionReference; expiresAt: number };

/** Ephemeral capabilities intentionally disappear on hibernation; clients retry with a fresh ticket. */
export class LiveTickets {
  private readonly entries = new Map<string, StoredTicket>();

  async issue(rk: string, reference: SessionReference, authorized: () => boolean): Promise<string | null> {
    const token = rk + '.' + base64url.encode(crypto.getRandomValues(new Uint8Array(24)));
    const hash = await this.hash(token);
    if (!authorized()) return null;
    const now = Date.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
    while (this.entries.size >= maxTickets) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(hash, { reference, expiresAt: now + liveTicketTtlMs });
    return token;
  }

  async consume(token: string): Promise<SessionReference | null> {
    const hash = await this.hash(token);
    const entry = this.entries.get(hash);
    this.entries.delete(hash);
    return entry && entry.expiresAt > Date.now() ? entry.reference : null;
  }

  private async hash(token: string): Promise<string> {
    return base64url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
  }
}
