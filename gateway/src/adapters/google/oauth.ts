import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { GoogleToken } from '../../core/types';
import { GoogleOAuthFailure, type GoogleIdentity, type GoogleIdentityVerifier, type OAuthClient } from '../../ports/services';

const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const revokeEndpoint = 'https://oauth2.googleapis.com/revoke';
const googleKeys = new URL('https://www.googleapis.com/oauth2/v3/certs');
const googleIssuers = ['https://accounts.google.com', 'accounts.google.com'];
const timeoutMs = 5_000;

type Config = { clientId: string; clientSecret: string };

export class GoogleOAuth implements OAuthClient, GoogleIdentityVerifier {
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    private readonly config: Config,
    private readonly request: typeof fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {
    this.keys = createRemoteJWKSet(googleKeys, {
      timeoutDuration: timeoutMs,
      [customFetch]: this.request,
    });
  }

  async exchange(code: string, redirectUri: string) {
    const data = await this.token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    if (!nonEmpty(data.id_token) || typeof data.scope !== 'string'
      || (data.refresh_token !== undefined && !nonEmpty(data.refresh_token))) {
      throw new GoogleOAuthFailure('google_error');
    }
    return {
      ...this.accessToken(data),
      idToken: data.id_token,
      scopes: data.scope,
      refreshToken: data.refresh_token,
    };
  }

  async refresh(refreshToken: string) {
    return this.accessToken(await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken }));
  }

  async revoke(token: string) {
    const response = await this.post(revokeEndpoint, { token });
    if (!response.ok) throw new GoogleOAuthFailure('google_error');
  }

  async verifyIdentity(idToken: string): Promise<GoogleIdentity> {
    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, this.keys, {
        algorithms: ['RS256'],
        issuer: googleIssuers,
        audience: this.config.clientId,
        requiredClaims: ['exp', 'iat', 'sub'],
        currentDate: new Date(this.now()),
      }));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const invalidToken = code === 'ERR_JWT_EXPIRED' || code === 'ERR_JWT_CLAIM_VALIDATION_FAILED'
        || code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' || code === 'ERR_JWS_INVALID'
        || code === 'ERR_JWT_INVALID' || code === 'ERR_JOSE_ALG_NOT_ALLOWED'
        || code === 'ERR_JWKS_NO_MATCHING_KEY';
      throw new GoogleOAuthFailure(invalidToken ? 'reauth_required' : 'google_error');
    }
    if (payload.aud !== this.config.clientId || !nonEmpty(payload.sub) || !nonEmpty(payload.email) || payload.email_verified !== true
      || (payload.azp !== undefined && payload.azp !== this.config.clientId)) {
      throw new GoogleOAuthFailure('reauth_required');
    }
    return {
      subject: payload.sub,
      email: payload.email,
      name: nonEmpty(payload.name) ? payload.name : null,
      picture: httpsPicture(payload.picture),
    };
  }

  private async token(fields: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.post(tokenEndpoint, {
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      ...fields,
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GoogleOAuthFailure('google_error');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new GoogleOAuthFailure('google_error');
    }
    const data = body as Record<string, unknown>;
    if (response.status === 400 && data.error === 'invalid_grant') {
      throw new GoogleOAuthFailure('reauth_required');
    }
    if (!response.ok) throw new GoogleOAuthFailure('google_error');
    return data;
  }

  private accessToken(data: Record<string, unknown>): GoogleToken {
    if (!nonEmpty(data.access_token) || typeof data.expires_in !== 'number'
      || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0) {
      throw new GoogleOAuthFailure('google_error');
    }
    const expiresAt = this.now() + data.expires_in * 1_000;
    if (!Number.isSafeInteger(expiresAt)) throw new GoogleOAuthFailure('google_error');
    return { accessToken: data.access_token, expiresAt };
  }

  private async post(url: string, fields: Record<string, string>): Promise<Response> {
    try {
      return await this.request(url, {
        method: 'POST',
        body: new URLSearchParams(fields),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GoogleOAuthFailure('google_error');
    }
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function httpsPicture(value: unknown): string | null {
  if (!nonEmpty(value)) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}
