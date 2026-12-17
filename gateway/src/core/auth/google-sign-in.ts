import type { operations } from '@iqra/contracts/gateway-public';
import type { LedgerClient } from '../../ports/ledger-client';
import type { Crypto, GoogleIdentityVerifier, OAuthClient } from '../../ports/services';
import { LedgerFailure, type GoogleGrant, type SignInResult } from '../types';

type Request = operations['signIn']['requestBody']['content']['application/json'];

type LedgerSignIn = LedgerClient['signIn'];

type Dependencies<Result extends SignInResult> = {
  oauth: Pick<OAuthClient, 'exchange'> & GoogleIdentityVerifier;
  ledger: { signIn(...args: Parameters<LedgerSignIn>): Promise<Result> };
  grantCrypto: Pick<Crypto, 'seal'>;
  routingKey: CryptoKey;
  grantKeyVersion: number;
  redirectUris: Readonly<Record<Request['platform'], readonly string[]>>;
  newAccountId: () => string;
  androidServerCode?: boolean;
};

const encoder = new TextEncoder();

export class GoogleSignIn<Result extends SignInResult = SignInResult> {
  constructor(private readonly deps: Dependencies<Result>) {}

  async execute(input: Request, installId: string, networkKey: string | null) {
    const { oauth, ledger, grantCrypto, routingKey, grantKeyVersion, redirectUris, newAccountId } = this.deps;
    const allowed = redirectUris[input.platform];
    if (!input.code || !input.appVersion || !installId || !Array.isArray(allowed) || !allowed.includes(input.redirectUri)) {
      throw new LedgerFailure({ code: 'bad_request' });
    }

    const redirectUri = input.platform === 'android' && this.deps.androidServerCode ? '' : input.redirectUri;
    const exchange = await oauth.exchange(input.code, redirectUri);
    const { subject, email, name, picture } = await oauth.verifyIdentity(exchange.idToken);
    const [rk, installHash, netHash] = await Promise.all([
      hmac(routingKey, subject).then(hash => hash.slice(0, 22)),
      hmac(routingKey, 'install:' + installId),
      networkKey === null ? null : hmac(routingKey, 'network:' + networkKey),
    ]);
    let grant: GoogleGrant | undefined;
    if (exchange.refreshToken) {
      const sealed = await grantCrypto.seal(encoder.encode(exchange.refreshToken), grantKeyVersion);
      grant = { refreshEnc: base64url(sealed), keyVersion: grantKeyVersion, scopes: exchange.scopes, status: 'ok' };
    }

    const profile = { id: newAccountId(), email, name, picture };
    const session = await ledger.signIn(rk, {
      profile,
      device: { installId, platform: input.platform, appVersion: input.appVersion },
      grant,
      installHash,
      netHash,
    });
    return { rk, session, profile: { ...profile, id: session.accountId } };
  }
}

async function hmac(key: CryptoKey, value: string) {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}

function base64url(bytes: Uint8Array) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
