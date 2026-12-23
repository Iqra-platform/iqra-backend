import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: {
      bindings: {
        TOKEN_KEY_v1: Buffer.alloc(32, 24).toString('base64url'),
        GOOGLE_CLIENT_ID: 'local-reading-fixture',
        GOOGLE_CLIENT_SECRET: 'synthetic-local-only',
      },
    },
  })],
});
