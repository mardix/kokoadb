import assert from 'node:assert/strict';
import test from 'node:test';
import { formatStructuredDocument, parseStructuredDocument } from '../src/lib/structuredDocument.js';

test('JSON and YAML round-trip nested request values without changing their types', () => {
  const request = {
    db: 'example/main',
    operation: 'query',
    namespace: 'products',
    payload: {
      filter: { profile: { city: 'New York', active: true }, quantity: { $in: [2, 3] } },
      output: [{ id: '0012', value: 'false', time: '2026-01-01', detail: 'line one\nline two' }]
    }
  };
  const yaml = formatStructuredDocument(request, 'yaml');
  assert.match(yaml, /\n    profile:\n      city: New York/);
  assert.deepEqual(parseStructuredDocument(yaml, 'yaml'), request);
  assert.deepEqual(parseStructuredDocument(formatStructuredDocument(request, 'json'), 'json'), request);
});

test('YAML block and flow syntax are both parsed to JSON-compatible objects', () => {
  const draft = [
    'operation: query',
    'payload:',
    '  filter:',
    '    region: { $in: [west, east] }',
    '    active: false',
    '    status: null',
    '    yes: yes'
  ].join('\n');

  assert.deepEqual(parseStructuredDocument(draft, 'yaml'), {
    operation: 'query',
    payload: { filter: { region: { $in: ['west', 'east'] }, active: false, status: null, yes: 'yes' } }
  });
});

test('invalid YAML, aliases, duplicate keys, and non-finite values fail validation', () => {
  for (const draft of [
    'broken: [',
    'event: login\nevent: signup',
    'a: &base { id: 1 }\nb: *base',
    'amount: .inf',
    'thing: !unsupported data',
    'a: 1\n---\nb: 2'
  ]) {
    assert.throws(() => parseStructuredDocument(draft, 'yaml'), /Invalid YAML:/);
  }
  assert.throws(() => parseStructuredDocument('{"amount":1e999}', 'json'), /Numbers must be finite/);
});
