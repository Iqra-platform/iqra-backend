import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { parse } from 'yaml';
import { errors } from '../errors.ts';
import { limits } from '../limits.ts';

const root = new URL('../', import.meta.url);
const readJson = (file) => JSON.parse(readFileSync(new URL(file, root), 'utf8').replace(/^\uFEFF/u, ''));
const jsonSchema = (file) => readJson(file);
const ajv = addFormats(new Ajv2020({ strict: true, allErrors: true }));
const specs = readdirSync(new URL('openapi/', root)).filter((name) => name.endsWith('.yaml'));

function resolveSchema(value, api) {
  if (Array.isArray(value)) return value.map((item) => resolveSchema(item, api));
  if (typeof value !== 'object' || value === null) return value;
  if (value.$ref?.startsWith('#/components/schemas/')) {
    const target = api.components.schemas[basename(value.$ref)];
    assert.ok(target, value.$ref);
    return resolveSchema(target, api);
  }
  if (value.$ref?.startsWith('../messages/')) return jsonSchema(value.$ref.slice(3));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveSchema(item, api)]));
}

function validateExamples(value, api, location) {
  if (typeof value !== 'object' || value === null) return 0;
  if (value.schema && Object.hasOwn(value, 'example')) {
    const check = ajv.compile(resolveSchema(value.schema, api));
    assert.ok(check(value.example), `${location}: ${JSON.stringify(check.errors)}`);
    return 1;
  }
  return Object.entries(value).reduce(
    (count, [key, item]) => count + validateExamples(item, api, `${location}/${key}`), 0,
  );
}

for (const spec of specs) {
  test(`${spec} documents valid examples and the shared errors`, () => {
    const api = parse(readFileSync(new URL(`openapi/${spec}`, root), 'utf8'));
    const count = validateExamples(api, api, spec);
    if (spec === 'gateway-public.yaml' || spec === 'control-plane-internal.yaml') assert.ok(count > 1);
    assert.deepEqual(api.components.schemas.Error.properties.error.enum, Object.keys(errors));
  });
}

for (const file of readdirSync(new URL('messages/', root))) {
  const kind = file.replace(/\.schema\.json$/u, '');
  test(`${kind} accepts its fixture and rejects malformed or extra fields`, () => {
    const check = ajv.compile(jsonSchema(`messages/${file}`));
    const valid = readJson(`fixtures/${kind}.valid.json`);
    assert.ok(check(valid), JSON.stringify(check.errors));
    assert.equal(check(readJson(`fixtures/${kind}.invalid.json`)), false);
    assert.equal(check({ ...valid, note: 'unrelated reading content' }), false);
    assert.equal(check({ ...valid, v: 2 }), false);
  });
}

test('configured defaults fit their declared ranges and ordering', () => {
  for (const [key, definition] of Object.entries(limits)) {
    for (const value of Object.values(definition.defaults)) {
      if (definition.type === 'boolean') assert.equal(typeof value, 'boolean', key);
      else for (const n of Array.isArray(value) ? value : [value]) {
        assert.ok(n >= definition.min && n <= definition.max, key);
      }
    }
  }
  for (const plan of ['free', 'subscriber']) {
    assert.ok(limits['governor.deferAt'].defaults[plan] < limits['governor.essentialAt'].defaults[plan]);
    assert.ok(limits['readingSync.activePollSec'].defaults[plan] <= limits['readingSync.idlePollSec'].defaults[plan]);
  }
});

test('ingest accepts documented events in a bounded batch', () => {
  const api = parse(readFileSync(new URL('openapi/control-plane-internal.yaml', root), 'utf8'));
  const schema = api.paths['/internal/ingest'].post.requestBody.content['application/json'].schema;
  const check = ajv.compile(resolveSchema(schema, api));
  const created = readJson('fixtures/account.created.valid.json');
  const governor = readJson('fixtures/governor.daily.valid.json');
  assert.ok(check({ messages: [created, governor] }), JSON.stringify(check.errors));
  assert.equal(check({ messages: Array(101).fill(created) }), false);
  assert.equal(check({ messages: [{ ...created, email: 'broken' }, governor] }), false);
});
