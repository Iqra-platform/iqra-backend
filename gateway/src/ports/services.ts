import type { GatewayEvent, Plan, GoogleToken, Rk } from '../core/types';
import type { LimitKey } from '@iqra/contracts/limits';
import type { components } from '@iqra/contracts/gateway-public';

export interface Clock { now(): number }
export interface Ids { next(): string; event(): string }
export interface Crypto {
  digest(value: Uint8Array): Promise<Uint8Array>;
  seal(plaintext: Uint8Array, keyVersion: number): Promise<Uint8Array>;
  open(ciphertext: Uint8Array, keyVersion: number): Promise<Uint8Array>;
  randomBytes(size: number): Uint8Array;
}

export interface ShortWindowCounter {
  increment(reader: Rk, key: LimitKey, minute: number): number;
}

export type GovernorLevel = 'normal' | 'defer' | 'essential';
export interface GovernorPort {
  report(shard: number, usage: { driveUnits: number; egressBytes: number }): Promise<GovernorLevel>;
  level(shard: number): Promise<GovernorLevel>;
}

export interface EventSink { sendBatch(messages: readonly GatewayEvent[]): Promise<void> }

export interface LimitsSource {
  get(): Promise<{
    version: number;
    perPlan: Record<Plan, Partial<Record<LimitKey, number>>>;
    switches: Readonly<Partial<Record<LimitKey, boolean>>>;
  }>;
}

export type DriveFile = { id: string; name: string; size: number; modifiedAt: number };
export interface DriveClient {
  listAppData(token: GoogleToken): Promise<DriveFile[]>;
  createAppData(token: GoogleToken, name: string, content: ReadableStream<Uint8Array>): Promise<DriveFile>;
  download(token: GoogleToken, fileId: string, range?: { start: number; end: number }): Promise<ReadableStream<Uint8Array>>;
  startUpload(token: GoogleToken, input: { name: string; sizeBytes: number; mimeType: string }): Promise<{ uploadUrl: string; fileId?: string }>;
  delete(token: GoogleToken, fileId: string): Promise<void>;
}

export type CalendarEvent = components['schemas']['CalendarEvent'];
export interface CalendarClient {
  calendars(token: GoogleToken): Promise<{ id: string; summary: string }[]>;
  events(token: GoogleToken, calendarId: string, prefix: string): Promise<CalendarEvent[]>;
  create(token: GoogleToken, calendarId: string, event: CalendarEvent): Promise<CalendarEvent>;
  update(token: GoogleToken, calendarId: string, id: string, event: CalendarEvent): Promise<CalendarEvent>;
  delete(token: GoogleToken, calendarId: string, id: string): Promise<void>;
}

export interface OAuthClient {
  exchange(code: string, redirectUri: string): Promise<GoogleToken & { refreshToken?: string; idToken: string; scopes: string }>;
  refresh(refreshToken: string): Promise<GoogleToken>;
  revoke(token: string): Promise<void>;
}

export type GoogleIdentity = {
  subject: string;
  email: string;
  name: string | null;
  picture: string | null;
};

export interface GoogleIdentityVerifier {
  verifyIdentity(idToken: string): Promise<GoogleIdentity>;
}

type GoogleOAuthDiagnostic = {
  stage: 'token_endpoint' | 'token_response' | 'id_token_verification';
  reason: 'timeout' | 'request_failed' | 'unexpected_redirect' | 'invalid_json' | 'invalid_response'
    | 'invalid_client' | 'unauthorized_client' | 'redirect_uri_mismatch' | 'invalid_grant'
    | 'invalid_request' | 'provider_rejected' | 'missing_id_token' | 'invalid_grant_fields'
    | 'invalid_access_token' | 'invalid_id_token' | 'verification_unavailable';
  upstreamStatus?: number;
};

export class GoogleOAuthFailure extends Error {
  constructor(
    readonly code: 'reauth_required' | 'google_error',
    readonly diagnostic?: GoogleOAuthDiagnostic,
  ) {
    super(code);
    this.name = 'GoogleOAuthFailure';
  }
}
