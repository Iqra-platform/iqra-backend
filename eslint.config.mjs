import tseslint from 'typescript-eslint';

export default [
  { ignores: ['**/worker-configuration.d.ts', '**/build/**', '**/.wrangler/**', 'packages/contracts/generated/**'] },
  ...tseslint.configs.recommended,
  {
    files: ['gateway/src/core/**/*.ts', 'packages/sync-core/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['cloudflare:*', '**/adapters/**'] }],
    },
  },
];
