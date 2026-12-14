import { base64url } from 'jose';
import type { ReadingPullCursor, ReadingRecordCodec, ReadingSnapshotCursor } from '../cloudflare/ledger/reading-journal';
import { LedgerFailure, type ReadingRecord } from '../../core/types';
import { validCounter } from '../../core/usage';
import { toHex } from './service-signature';
import { WebCrypto } from './web-crypto';

const encoder = new TextEncoder();
const nonceLength = 12;

type Scope = { reader: string; generation: string };

async function deriveReadingKeys(secret: string, scope: Scope) {
  const raw = Uint8Array.from(base64url.decode(secret));
  if (raw.byteLength !== 32) throw new Error('Invalid reading content key');
  const master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
  const salt = encoder.encode(JSON.stringify([scope.reader, scope.generation]));
  const params = (label: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(label) });
  return {
    aes: (label: string) => crypto.subtle.deriveKey(params(label), master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    dedup: () => crypto.subtle.deriveKey(params('iqra-reading-dedup-v1'), master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
  };
}

export async function readingCheckpointCodec(secret: string, scope: Scope) {
  const material = await deriveReadingKeys(secret, scope);
  const cryptoPort = new WebCrypto(new Map([[1, await material.aes('iqra-reading-checkpoint-v1')]]));
  return { seal: (bytes: Uint8Array) => cryptoPort.seal(bytes, 1), open: (bytes: Uint8Array) => cryptoPort.open(bytes, 1) };
}

export async function readingRecordCodec(secret: string, scope: Scope): Promise<ReadingRecordCodec> {
  const material = await deriveReadingKeys(secret, scope);
  const [contentKey, dedupKey] = await Promise.all([
    material.aes('iqra-reading-content-v1'), material.dedup(),
  ]);
  function authenticatedData(context: { generation: string; operationId: string }) {
    if (context.generation !== scope.generation) throw new Error('Unexpected reading generation');
    return encoder.encode(JSON.stringify([context.generation, context.operationId, 1]));
  }
  return {
    async fingerprint(generation, canonical) {
      if (generation !== scope.generation) throw new Error('Unexpected reading generation');
      return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', dedupKey, encoder.encode(canonical))));
    },
    async seal(context, record) {
      const nonce = crypto.getRandomValues(new Uint8Array(nonceLength));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: authenticatedData(context) },
        contentKey, encoder.encode(JSON.stringify(record)));
      const payload = new Uint8Array(nonceLength + encrypted.byteLength);
      payload.set(nonce);
      payload.set(new Uint8Array(encrypted), nonceLength);
      return { payload: payload.buffer, keyVersion: 1 };
    },
    async open(context, sealed) {
      if (sealed.keyVersion !== 1 || sealed.payload.byteLength < nonceLength + 16) throw new Error('Invalid reading ciphertext');
      const bytes = new Uint8Array(sealed.payload);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, nonceLength), additionalData: authenticatedData(context) },
        contentKey, bytes.subarray(nonceLength));
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)) as ReadingRecord;
    },
  };
}

type ReadingCursor = ReadingPullCursor | ReadingSnapshotCursor;

export async function readingCursorCodec(secret: string, scope: Scope) {
  const material = await deriveReadingKeys(secret, scope);
  const cryptoPort = new WebCrypto(new Map([[1, await material.aes('iqra-reading-cursor-v1')]]));
  return {
    async encode(cursor: ReadingCursor) {
      return base64url.encode(await cryptoPort.seal(encoder.encode(JSON.stringify(cursor)), 1));
    },
    async decode(token: string): Promise<ReadingCursor> {
      try {
        if (token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid cursor');
        const cipher = base64url.decode(token);
        const plain = await cryptoPort.open(cipher, 1);
        const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
        if (value.generation === scope.generation) {
          if (value.kind === 'pull' && validCounter(value.after)
            && (value.through === undefined || validCounter(value.through))) return value;
          if (value.kind === 'snapshot' && validCounter(value.revision) && validCounter(value.expiresAt)
            && typeof value.afterKey === 'string' && value.afterKey.length <= 2048) return value;
        }
      } catch {
        // Expired, foreign and modified cursors all require a fresh snapshot.
      }
      throw new LedgerFailure({ code: 'reset_required' });
    },
  };
}
