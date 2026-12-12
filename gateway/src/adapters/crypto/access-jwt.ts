import { errors, jwtVerify, SignJWT } from 'jose';
import { limits } from '@iqra/contracts/limits';
import { isReaderKey, isSessionId } from '../../core/sessions/refresh-token';
import { LedgerFailure, type Plan } from '../../core/types';

const algorithm = 'Ed25519';
const tokenType = 'iqra-access+jwt';
const clockSkew = 60;
const accessTtl = limits['session.accessTtlSec'];

export type SessionIdentity = { sub: string; rk: string; sid: string; iid: string; plan: Plan };
type TimedIdentity = SessionIdentity & { iat: number; exp: number };
type Config = {
  issuer: string;
  audience: string;
  signing: { kid: string; key: CryptoKey };
  verification: ReadonlyMap<string, CryptoKey>;
};

export class AccessJwt {
  constructor(private readonly config: Config, private readonly now: () => number = Date.now) {}

  async issue(identity: SessionIdentity, ttlSeconds: number = accessTtl.defaults.free, issuedAt = this.now()) {
    if (!isSessionIdentity(identity) || !Number.isSafeInteger(ttlSeconds)
      || ttlSeconds < accessTtl.min || ttlSeconds > accessTtl.max) throw new Error('Invalid access token claims');
    const iat = Math.floor(issuedAt / 1000);
    const exp = iat + ttlSeconds;
    const { sub, rk, sid, iid, plan } = identity;
    return new SignJWT({ rk, sid, iid, plan })
      .setProtectedHeader({ alg: algorithm, kid: this.config.signing.kid, typ: tokenType })
      .setSubject(sub).setIssuer(this.config.issuer).setAudience(this.config.audience)
      .setIssuedAt(iat).setExpirationTime(exp).sign(this.config.signing.key);
  }

  async verify(token: string, installId: string): Promise<TimedIdentity> {
    try {
      const { payload } = await jwtVerify(token, ({ kid }) => {
        const key = kid === undefined ? undefined : this.config.verification.get(kid);
        if (!key) throw new Error('Unknown access token key');
        return key;
      }, {
        algorithms: [algorithm],
        typ: tokenType,
        issuer: this.config.issuer,
        audience: this.config.audience,
        requiredClaims: ['sub', 'rk', 'sid', 'iid', 'plan', 'iat', 'exp'],
        clockTolerance: clockSkew,
        currentDate: new Date(this.now()),
      });
      const { iat, exp } = payload;
      if (!isSessionIdentity(payload) || payload.iid !== installId
        || typeof iat !== 'number' || typeof exp !== 'number'
        || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)
        || iat > Math.floor(this.now() / 1000) + clockSkew || exp <= iat || exp - iat > accessTtl.max) {
        throw new Error('Invalid access token claims');
      }
      const { sub, rk, sid, iid, plan } = payload;
      return { sub, rk, sid, iid, plan, iat, exp };
    } catch (error) {
      const expired = error instanceof errors.JWTExpired && error.payload.iid === installId;
      throw new LedgerFailure({ code: expired ? 'token_expired' : 'session_revoked' });
    }
  }
}

function isSessionIdentity(value: Record<string, unknown>): value is SessionIdentity {
  return typeof value.sub === 'string' && value.sub.length > 0 && isReaderKey(value.rk)
    && isSessionId(value.sid) && typeof value.iid === 'string' && value.iid.length > 0
    && (value.plan === 'free' || value.plan === 'subscriber');
}
