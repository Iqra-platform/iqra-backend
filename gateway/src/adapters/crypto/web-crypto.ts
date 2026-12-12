import type { Crypto } from '../../ports/services';

const nonceLength = 12;
const tagLength = 16;

export class WebCrypto implements Crypto {
  constructor(private readonly grantKeys: ReadonlyMap<number, CryptoKey>) {}

  async digest(value: Uint8Array) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(value)));
  }

  randomBytes(size: number) {
    return crypto.getRandomValues(new Uint8Array(size));
  }

  async seal(plaintext: Uint8Array, keyVersion: number) {
    const nonce = this.randomBytes(nonceLength);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce }, this.key(keyVersion), Uint8Array.from(plaintext),
    ));
    const sealed = new Uint8Array(nonceLength + ciphertext.length);
    sealed.set(nonce);
    sealed.set(ciphertext, nonceLength);
    return sealed;
  }

  async open(sealed: Uint8Array, keyVersion: number) {
    if (sealed.length < nonceLength + tagLength) throw new Error('Invalid sealed grant');
    const nonce = Uint8Array.from(sealed.subarray(0, nonceLength));
    const ciphertext = Uint8Array.from(sealed.subarray(nonceLength));
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce }, this.key(keyVersion), ciphertext,
    ));
  }

  private key(version: number) {
    const key = this.grantKeys.get(version);
    if (!key || key.algorithm.name !== 'AES-GCM' || (key.algorithm as AesKeyAlgorithm).length !== 256) {
      throw new Error('Missing AES-256-GCM grant key');
    }
    return key;
  }
}
