import { decodeJwt, importPKCS8, SignJWT } from 'jose';

export type CloudRunEnv = {
  DEV_CLOUD_RUN_ENABLED?: string;
  DEV_CLOUD_RUN_ORIGIN?: string;
  DEV_WIF_PROVIDER?: string;
  DEV_WIF_ISSUER?: string;
  DEV_WIF_KEY_ID?: string;
  DEV_WIF_PKCS8_B64?: string;
  DEV_WIF_SERVICE_ACCOUNT?: string;
};

const expectedSubject = 'iqra-gateway-dev';
const endpoint = 'https://sts.googleapis.com/v1/token';
const iamOrigin = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';
const allowedPath = /^\/internal\/(?:ingest|support\/(?:list|detail|create|follow-up|inbox|read-inbox|preferences|set-preferences|redeem-coupon))$/;
const refreshMargin = 30_000;
const maxGoogleBody = 24 * 1024;
export const devCloudRunTimeoutMs = 40_000;

type Credential = { token: string; expiresAt: number };
export type CloudRunFetch = (url: URL, init: RequestInit) => Promise<Response>;

export function devCloudRun(env: CloudRunEnv, network: typeof fetch = fetch, now = Date.now): CloudRunFetch | undefined {
  if (env.DEV_CLOUD_RUN_ENABLED !== 'true') return;
  const { DEV_CLOUD_RUN_ORIGIN: origin, DEV_WIF_PROVIDER: provider, DEV_WIF_ISSUER: issuer,
    DEV_WIF_KEY_ID: keyId, DEV_WIF_PKCS8_B64: signingKey, DEV_WIF_SERVICE_ACCOUNT: account } = env;
  if (!origin || !/^https:\/\/control-plane-dev-[a-z0-9-]+(?:\.a)?\.run\.app$/.test(origin)
    || !provider || !/^\/\/iam\.googleapis\.com\/projects\/[1-9][0-9]{5,19}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/.test(provider)
    || !issuer || !/^https:\/\/[a-z0-9][a-z0-9.-]+\/[A-Za-z0-9/_-]*gateway-dev$/.test(issuer)
    || !keyId || !/^[A-Za-z0-9_-]{1,64}$/.test(keyId) || !signingKey || !/^[A-Za-z0-9+/=]{1024,8192}$/.test(signingKey)
    || !account || !/^iqra-gateway-dev[-a-z0-9]*@[a-z][a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(account)) return;
  const config = { origin, provider, issuer, keyId, signingKey, account };
  // Workers cannot share in-flight I/O across requests. Cache only resolved credentials.
  let sts: Credential | undefined;
  let identity: Credential | undefined;
  let privateKey: CryptoKey | undefined;

  async function credentials(signal: AbortSignal) {
    if (identity && identity.expiresAt > now() + refreshMargin) return identity;
    if (!sts || sts.expiresAt <= now() + refreshMargin) {
      const issuerKey = privateKey ??= await importPKCS8(
        '-----BEGIN PRIVATE KEY-----\n' + config.signingKey + '\n-----END PRIVATE KEY-----', 'RS256',
      );
      const issued = Math.floor(now() / 1000);
      const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: config.keyId })
        .setIssuer(config.issuer).setSubject(expectedSubject).setAudience('https:' + config.provider).setIssuedAt(issued)
        .setExpirationTime(issued + 300).setJti(crypto.randomUUID()).sign(issuerKey);
      const exchanged = await postJson(network, endpoint, {
        grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
        requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        audience: config.provider,
        scope: 'https://www.googleapis.com/auth/cloud-platform',
        subjectToken: token,
      }, signal);
      const access = bearer(exchanged.access_token);
      const seconds = exchanged.expires_in;
      if (!Number.isInteger(seconds) || typeof seconds !== 'number' || seconds <= 0 || seconds > 3600) {
        throw new Error('Unexpected Google credential lifetime');
      }
      sts = { token: access, expiresAt: issued * 1000 + seconds * 1000 };
    }
    const federated = sts;
    const minted = await postJson(network, iamOrigin + encodeURIComponent(config.account) + ':generateIdToken', {
      audience: config.origin, includeEmail: true,
    }, signal, federated.token);
    const token = bearer(minted.token);
    const claims = decodeJwt(token);
    const exp = typeof claims.exp === 'number' ? claims.exp * 1000 : 0;
    if (claims.aud !== origin || claims.iss !== 'https://accounts.google.com' || claims.email !== account
      || claims.email_verified !== true || !Number.isSafeInteger(exp) || exp <= now() || exp > now() + 3_660_000) {
      throw new Error('Unexpected Cloud Run identity claims');
    }
    return identity = { token, expiresAt: exp };
  }

  return async (url, init) => {
    if (url.origin !== origin || url.username || url.password || url.search || url.hash
      || !allowedPath.test(url.pathname) || init.method !== 'POST') throw new Error('Invalid Cloud Run request target');
    const signature = new Headers(init.headers);
    const key = signature.get('Iqra-Key-Id');
    const signed = signature.get('Iqra-Signature');
    if (key !== 'v1' || !signed || !/^t=[0-9]{1,11},v1=[0-9a-f]{64}$/.test(signed)
      || signature.get('Content-Type') !== 'application/json' || !(init.body instanceof Uint8Array)) {
      throw new Error('Unsigned Cloud Run request');
    }
    const signal = bounded(init.signal, devCloudRunTimeoutMs);
    const credential = await credentials(signal);
    const result = await network(url, {
      method: 'POST', body: init.body, signal, redirect: 'manual',
      headers: {
        'Content-Type': 'application/json', 'Iqra-Key-Id': key, 'Iqra-Signature': signed,
        'X-Serverless-Authorization': 'Bearer ' + credential.token,
      },
    });
    if (result.status >= 300 && result.status < 400 || result.redirected) {
      void result.body?.cancel();
      throw new Error('Cloud Run redirect refused');
    }
    if ((result.status === 401 || result.status === 403) && identity === credential) identity = undefined;
    return result;
  };
}

function bounded(parent: AbortSignal | null | undefined, ms: number) {
  const limit = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, limit]) : limit;
}

async function postJson(
  network: typeof fetch, url: string, body: object, signal: AbortSignal, access?: string,
): Promise<Record<string, unknown>> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (access) headers.set('Authorization', 'Bearer ' + access);
  const response = await network(url, {
    method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: bounded(signal, 5000),
  });
  if (!response.ok || response.redirected || !response.body) {
    void response.body?.cancel();
    throw new Error('Google identity endpoint rejected request');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let json = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > maxGoogleBody) {
        void reader.cancel();
        throw new Error('Oversized Google identity response');
      }
      json += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const value = JSON.parse(json + decoder.decode()) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Google identity response');
  return value as Record<string, unknown>;
}

function bearer(token: unknown): string {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(token)) {
    throw new Error('Invalid Google identity credential');
  }
  return token;
}

export function devFixtureAccounts(raw: string | undefined): ReadonlySet<string> | undefined {
  const ids = raw?.split(',').map(value => value.trim());
  if (!ids?.length || ids.length > 10 || ids.some(value => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))) return;
  return new Set(ids);
}
