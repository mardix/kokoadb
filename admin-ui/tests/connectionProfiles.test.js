import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionEndpoint } from '../src/lib/connectionProfiles.js';

test('saved connection endpoints keep their full configured path', () => {
  assert.equal(connectionEndpoint({ serverUrl: 'https://kdb.example/', basePath: '/team/kdb/' }), 'https://kdb.example/team/kdb');
  assert.equal(connectionEndpoint({ serverUrl: 'https://kdb.example' }), 'https://kdb.example/_/kdb');
});

test('explicit root deployments resolve without a path or doubled slash', () => {
  for (const basePath of ['', '/']) {
    assert.equal(`${connectionEndpoint({ serverUrl: 'https://kdb.example/', basePath })}/gateway`, 'https://kdb.example/gateway');
  }
});
