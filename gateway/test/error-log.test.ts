/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { base64url } from 'jose';
import { describe, expect, it } from 'vitest';
import { SqliteReaderErrors } from '../src/adapters/cloudflare/ledger/error-log';

describe('SqliteReaderErrors', () => {
  it('caps entries at 50 and prunes entries older than 14 days', async () => {
    const rk = base64url.encode(crypto.getRandomValues(new Uint8Array(16)));
    const stub = env.READER_LEDGER.getByName(rk);
    const items = await runInDurableObject(stub, (_instance, state) => {
      const log = new SqliteReaderErrors(state.storage.sql);
      const base = Date.UTC(2026, 11, 25, 0, 0, 0);
      log.record('books.download', 429, 'limit_exceeded', base - 15 * 86_400_000);
      for (let i = 0; i < 60; i++) {
        log.record('sync.write', i % 2 === 0 ? 429 : 503, `code_${i}`, base + i * 1000);
      }
      return log.list(base + 60_000);
    });
    expect(items).toHaveLength(50);
    expect(items[0].code).toBe('code_59');
    expect(items[49].code).toBe('code_10');
    expect(Object.keys(items[0]).sort()).toEqual(['at', 'code', 'route', 'status']);
  });
});
