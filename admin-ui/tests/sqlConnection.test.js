import assert from 'node:assert/strict';
import test from 'node:test';
import { sqlConnectionDetails } from '../src/lib/sqlConnection.js';

test('connection URLs use the SQL port and encode the full database name', () => {
  const details = sqlConnectionDetails('https://kdb.example/_/kdb', 'tenant/app.main', {
    port: 7654, username: 'kokoa', tls_required: true, loopback_host: null
  });
  assert.equal(details.uri, 'postgresql://kokoa@kdb.example:7654/tenant%2Fapp.main?sslmode=verify-full');
  assert.equal(details.jdbcUrl, 'jdbc:postgresql://kdb.example:7654/tenant%2Fapp.main?user=kokoa&sslmode=verify-full');
});

test('loopback SQL bindings keep their own host and IPv6 hosts are bracketed', () => {
  const details = sqlConnectionDetails('https://kdb.example/_/kdb', 'app.main', {
    port: 6544, username: 'kokoa', tls_required: false, loopback_host: '::1'
  });
  assert.equal(details.host, '::1');
  assert.equal(details.uri, 'postgresql://kokoa@[::1]:6544/app.main?sslmode=disable');
});
