import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        READING_SYNC_POC_READER_KEY: 'Z'.repeat(22),
        READING_CONTENT_KEY_v1: Buffer.alloc(32, 23).toString('base64url'),
        TOKEN_KEY_v1: Buffer.alloc(32, 24).toString('base64url'),
        GOOGLE_CLIENT_ID: 'local-reading-fixture',
        GOOGLE_CLIENT_SECRET: 'synthetic-local-only',
      },
    },
  })],
});
