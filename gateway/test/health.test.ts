import { exports } from 'cloudflare:workers';
import { expect, test } from 'vitest';

test('reports gateway health without using external services', async () => {
  const response = await exports.default.fetch('https://example.test/v1/health');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(response.headers.get('cache-control')).toBe('no-store');
});

test('rejects unsupported methods and paths', async () => {
  const wrongMethod = await exports.default.fetch('https://example.test/v1/health', { method: 'POST' });
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get('allow')).toBe('GET');
  expect((await exports.default.fetch('https://example.test/unknown')).status).toBe(404);
});
