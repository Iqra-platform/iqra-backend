import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

test('core rejects platform and adapter imports', async () => {
  const lint = new ESLint();
  const fixture = [
    "import '../adapters/cloudflare/ledger';",
    "import 'cloudflare:workers';",
    "import '../ports/ledger';",
  ].join('\n');
  const [result] = await lint.lintText(fixture, { filePath: 'gateway/src/core/fixture.ts' });
  assert.deepEqual(result.messages.map(({ ruleId, line }) => [ruleId, line]), [
    ['no-restricted-imports', 1],
    ['no-restricted-imports', 2],
  ]);
});
