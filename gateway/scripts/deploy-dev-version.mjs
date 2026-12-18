import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '9ecb84d067d54416d92b9a1d83da8ed1';
const scriptName = process.env.CLOUDFLARE_WORKER_NAME || 'iqra-gateway-dev';
const token = process.env.CLOUDFLARE_API_TOKEN;
const distDir = process.argv[2] || 'gateway/dist-dev';
const message = process.env.DEPLOY_MESSAGE || `CI deploy develop ${(process.env.GITHUB_SHA || '').slice(0, 7)}`;

if (!token) {
  throw new Error('CLOUDFLARE_API_TOKEN is required');
}

const apiBase = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${scriptName}`;

async function cf(path, init = {}) {
  const res = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...init.headers,
    },
  });
  const json = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(`Cloudflare API ${path} failed (${res.status}): ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.result;
}

const settings = await cf('/settings');
const existingBindings = Array.isArray(settings.bindings) ? settings.bindings : [];
const nonSecretBindings = existingBindings.filter((binding) => binding.type !== 'secret_text');

const files = (await readdir(distDir)).filter((name) => name.endsWith('.js') || name.endsWith('.mjs'));
if (!files.includes('index.js')) {
  throw new Error(`Expected index.js in ${distDir}, found: ${files.join(', ')}`);
}

const metadata = {
  main_module: 'index.js',
  compatibility_date: settings.compatibility_date || '2026-07-01',
  bindings: nonSecretBindings,
  keep_bindings: ['secret_text'],
  annotations: {
    'workers/message': message,
  },
};

const form = new FormData();
form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
for (const file of files) {
  const content = await readFile(join(distDir, file));
  form.append(file, new Blob([content], { type: 'application/javascript+module' }), file);
}

const version = await cf('/versions', { method: 'POST', body: form });
const versionId = version.id;
if (!versionId) throw new Error('Cloudflare did not return a version ID');

const deployment = await cf('/deployments', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    strategy: 'percentage',
    versions: [{ version_id: versionId, percentage: 100 }],
    annotations: { 'workers/message': message },
  }),
});

console.log(`Deployed ${scriptName}: version=${versionId}, deployment=${deployment.id}, bindingsPreserved=${existingBindings.length}`);
