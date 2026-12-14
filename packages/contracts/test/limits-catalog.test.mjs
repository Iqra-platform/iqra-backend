import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { limits } from '../limits.ts';

test('exported limits catalogue agrees with the Gateway definitions', async () => {
  const generated = await readFile(new URL('../generated/limits.json', import.meta.url), 'utf8');
  assert.equal(generated, JSON.stringify(limits, null, 2) + '\n', 'Run node packages/contracts/scripts/export-limits.mjs');
});
