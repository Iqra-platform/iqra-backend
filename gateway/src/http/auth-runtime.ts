import { base64url, createRemoteJWKSet, importPKCS8, importSPKI, jwtVerify } from 'jose';
import type { ReaderLedger } from '../adapters/cloudflare/ledger/reader-ledger';
import { fromNamespace } from '../adapters/cloudflare/ledger/session-ledger';
import { AccessJwt } from '../adapters/crypto/access-jwt';
import { WebCrypto } from '../adapters/crypto/web-crypto';
import { GoogleOAuth } from '../adapters/google/oauth';
import { GoogleSyncDrive } from '../adapters/google/sync-drive';
import { GoogleBooksDrive } from '../adapters/google/books-drive';
import { GoogleCalendarClient } from '../adapters/google/calendar-drive';
import { GoogleSignIn } from '../core/auth/google-sign-in';
import { AuthHttp } from './auth';
import { supportClient, type SupportEnv } from './support';
import type { SyncShardsDrive, SyncShardsLedger } from './sync-shards';
import type { BooksDrive, BooksLedger } from './books';
import type { CalendarDrive, CalendarLedger } from './calendar';
import { LedgerFailure } from '../core/types';

export type AuthEnv = SupportEnv & {
  READER_LEDGER?: DurableObjectNamespace<ReaderLedger>;
  AUTH_ENABLED?: string;
  ACTIVITY_ENABLED?: string;
  DEV_METRICS_ENABLED?: string;
  AUTH_GOOGLE_DIAGNOSTICS?: string;
  AUTH_WEB_ORIGINS?: string;
  AUTH_ANDROID_REDIRECT_URIS?: string;
  DEV_ANDROID_ACCESS_AUD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ROUTING_SECRET?: string;
  TOKEN_KEY_v1?: string;
  JWT_ED25519_v1?: string;
  JWT_ED25519_PUBLIC_KEYS?: string;
  AUTH_JWT_ISSUER?: string;
  AUTH_JWT_AUDIENCE?: string;
};

export async function buildAuth(
  env: AuthEnv,
  googleFetch?: typeof fetch,
  overrides?: {
    syncDrive?: SyncShardsDrive;
    booksDrive?: BooksDrive;
    calendarDrive?: CalendarDrive;
    accessToken?: SyncShardsLedger['googleAccessToken'];
  },
) {
  if (env.AUTH_ENABLED !== 'true') return null;
  const namespace = env.READER_LEDGER;
  if (!namespace) throw new Error('Missing Reader Ledger binding');
  const web = list(required(env.AUTH_WEB_ORIGINS));
  for (const entry of web) {
    const url = new URL(entry);
    if (url.protocol !== 'https:' || url.origin !== entry) throw new Error('Invalid Auth origin');
  }
  const publicKeys: unknown = JSON.parse(required(env.JWT_ED25519_PUBLIC_KEYS));
  if (!publicKeys || typeof publicKeys !== 'object' || Array.isArray(publicKeys)) throw new Error('Invalid Iqra public keys');
  const keyEntries = Object.entries(publicKeys);
  if (!keyEntries.some(([kid]) => kid === 'v1')) throw new Error('Missing active Iqra public key');
  const [privateKey, verification, routingKey, grantKey] = await Promise.all([
    importPKCS8(required(env.JWT_ED25519_v1), 'Ed25519'),
    Promise.all(keyEntries.map(async ([kid, pem]) => {
      if (typeof pem !== 'string') throw new Error('Invalid Iqra public key');
      return [kid, await importSPKI(pem, 'Ed25519')] as const;
    })),
    crypto.subtle.importKey('raw', secretBytes(env.ROUTING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    crypto.subtle.importKey('raw', secretBytes(env.TOKEN_KEY_v1), 'AES-GCM', false, ['encrypt', 'decrypt']),
  ]);

  const ledger = fromNamespace(namespace);
  const oauth = new GoogleOAuth({
    clientId: required(env.GOOGLE_CLIENT_ID), clientSecret: required(env.GOOGLE_CLIENT_SECRET),
  }, googleFetch);
  const jwt = new AccessJwt({
    issuer: required(env.AUTH_JWT_ISSUER), audience: required(env.AUTH_JWT_AUDIENCE),
    signing: { kid: 'v1', key: privateKey }, verification: new Map(verification),
  });
  const google = new GoogleSignIn({
    oauth, ledger, routingKey, newAccountId: () => crypto.randomUUID(),
    grantCrypto: new WebCrypto(new Map([[1, grantKey]])), grantKeyVersion: 1,
    redirectUris: { web, android: env.AUTH_ANDROID_REDIRECT_URIS ? list(env.AUTH_ANDROID_REDIRECT_URIS) : [] },
    androidServerCode: !!env.DEV_ANDROID_ACCESS_AUD && env.AUTH_JWT_ISSUER === 'https://iqra-gateway-dev.ibrahim0diab.workers.dev',
  });
  const verifyNativeAccess = env.DEV_ANDROID_ACCESS_AUD &&
    env.AUTH_JWT_ISSUER === 'https://iqra-gateway-dev.ibrahim0diab.workers.dev'
    ? androidAccessVerifier(env.DEV_ANDROID_ACCESS_AUD) : undefined;
  const googleAccessToken: SyncShardsLedger['googleAccessToken'] = overrides?.accessToken ?? (async (identity) => {
    const reply = await namespace.getByName(identity.rk).googleAccessToken(identity);
    if (!reply.ok) throw new LedgerFailure(reply.error);
    return reply.data;
  });
  const syncShards: { ledger: SyncShardsLedger; drive: SyncShardsDrive } = {
    ledger: {
      googleAccessToken,
      observeSync: async identity => {
        const reply = await namespace.getByName(identity.rk).observeSync(identity);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      issueLiveTicket: async identity => {
        const reply = await namespace.getByName(identity.rk).issueLiveTicket(identity);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      getSyncState: async (identity, ctx) => {
        const reply = await namespace.getByName(identity.rk).getSyncState(identity, ctx);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      adoptShards: async (identity, listed) => {
        const reply = await namespace.getByName(identity.rk).adoptShards(identity, listed);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      getShard: async (identity, name) => {
        const reply = await namespace.getByName(identity.rk).getShard(identity, name);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      reserve: async (identity, ctx, op) => ledger.reserve(identity.rk, ctx, op),
      commit: async (identity, ctx, resId, actual) => ledger.commit(identity.rk, ctx, resId, actual),
      leaseShardWrite: async (identity, ctx, name, expectedRev, sizeBytes) => {
        const reply = await namespace.getByName(identity.rk).leaseShardWrite(identity, ctx, name, expectedRev, sizeBytes);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      commitShardWrite: async (identity, ctx, input) => {
        const reply = await namespace.getByName(identity.rk).commitShardWrite(identity, ctx, input);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      releaseShardLease: async (identity, name, leaseId) => {
        const reply = await namespace.getByName(identity.rk).releaseShardLease(identity, name, leaseId);
        if (!reply.ok) throw new LedgerFailure(reply.error);
      },
    },
    drive: overrides?.syncDrive ?? new GoogleSyncDrive(googleFetch),
  };
  const books: { ledger: BooksLedger; drive: BooksDrive } = {
    ledger: {
      googleAccessToken,
      getBooksFolder: async (identity) => {
        const reply = await namespace.getByName(identity.rk).getBooksFolder(identity);
        if (!reply.ok) throw new LedgerFailure(reply.error);
        return reply.data;
      },
      setBooksFolder: async (identity, folderId) => {
        const reply = await namespace.getByName(identity.rk).setBooksFolder(identity, folderId);
        if (!reply.ok) throw new LedgerFailure(reply.error);
      },
      reserve: async (identity, ctx, op) => ledger.reserve(identity.rk, ctx, op),
      commit: async (identity, ctx, resId, actual) => ledger.commit(identity.rk, ctx, resId, actual),
    },
    drive: overrides?.booksDrive ?? new GoogleBooksDrive(googleFetch),
  };
  const calendar: { ledger: CalendarLedger; drive: CalendarDrive } = {
    ledger: {
      googleAccessToken,
      reserve: async (identity, ctx, op) => ledger.reserve(identity.rk, ctx, op),
      commit: async (identity, ctx, resId, actual) => ledger.commit(identity.rk, ctx, resId, actual),
    },
    drive: overrides?.calendarDrive ?? new GoogleCalendarClient(googleFetch),
  };
  const devMetricsEnabled = env.AUTH_JWT_AUDIENCE === 'iqra-dev' || env.DEV_METRICS_ENABLED === 'true';
  return new AuthHttp({ ledger, jwt, google, verifyNativeAccess, activityEnabled: env.ACTIVITY_ENABLED === 'true', webOrigins: new Set(web), syncShards, books, calendar,
    devLab: {
      enabled: devMetricsEnabled,
      recordRequest: async (rk, input) => {
        if (!devMetricsEnabled) return;
        await namespace.getByName(rk).recordDevRequest(input);
      },
      recordActions: async (identity, platform, deltas) => {
        const reply = await namespace.getByName(identity.rk).recordDevActions(identity, platform, deltas);
        if (!reply.ok) throw new LedgerFailure(reply.error);
      },
    },
    support: supportClient(env, Date.now, fetch, async (identity) => {
      const reply = await namespace.getByName(identity.rk).supportRegistration(identity);
      if (!reply.ok) throw new LedgerFailure(reply.error);
      return reply.data;
    }),
  }, env.AUTH_GOOGLE_DIAGNOSTICS === 'true');
}

function list(value: string) {
  const entries = value.split(',').map(entry => entry.trim()).filter(Boolean);
  if (!entries.length) throw new Error('Empty authentication allowlist');
  return entries;
}

function required(value: string | undefined) {
  if (!value) throw new Error('Missing authentication configuration');
  return value;
}

function secretBytes(value: string | undefined) {
  const bytes = base64url.decode(required(value));
  if (bytes.length !== 32) throw new Error('Invalid authentication key length');
  return Uint8Array.from(bytes);
}

function androidAccessVerifier(audience: string) {
  const issuer = 'https://muddy-hat-6aaf.cloudflareaccess.com';
  const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 5000 });
  return async (assertion: string) => {
    try {
      const { payload } = await jwtVerify(assertion, keys, { algorithms: ['RS256'], issuer, audience });
      return typeof payload.email === 'string' && payload.email.length > 0 && typeof payload.sub === 'string' && !!payload.sub;
    } catch { return false; }
  };
}
