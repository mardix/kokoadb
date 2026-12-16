#!/usr/bin/env bash
# Verifies gateway read isolation, cancellation, and bounded results on a disposable database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
cargo build --locked
mkdir -p .smoke
SMOKE_DIR="$(mktemp -d ./.smoke/sqlite-wal.XXXXXX)"
SMOKE_PORT="${KOKOADB_SMOKE_PORT:-18149}"
KOKOADB_PORT="$SMOKE_PORT" KOKOADB_STORAGE_MODE=local KOKOADB_SQLITE_WAL_ENABLED= \
  KOKOADB_DATA_DIR="$SMOKE_DIR/data" KOKOADB_AUTH_MODE=none KOKOADB_BASE_PATH=/ \
  KOKOADB_OPERATION_TIMEOUT_MS=1500 KOKOADB_WRITE_MODE=committed \
  ./target/debug/kokoadb >"$SMOKE_DIR/server.log" 2>&1 &
SMOKE_PID=$!
trap 'kill "$SMOKE_PID" 2>/dev/null || true; wait "$SMOKE_PID" 2>/dev/null || true' EXIT

node - "$SMOKE_PORT" <<'NODE'
const assert = require('node:assert/strict');
const root = `http://127.0.0.1:${process.argv[2]}`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const db = 'wal/main';
async function request(operation, payload = {}, namespace) {
  const response = await fetch(root + '/gateway', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({db, operation, namespace, payload})
  });
  return [response.status, await response.json()];
}
async function ok(...args) {
  const [status, response] = await request(...args);
  assert.equal(status, 200, JSON.stringify(response));
  return response.data;
}
async function eventually(predicate) {
  for (let i = 0; i < 100; ++i) {
    if (await predicate()) return;
    await pause(20);
  }
  assert.fail('condition did not become true');
}
const readers = async () => (await ok('system_memory')).memory_breakdown.http_readers;
async function main() {
  await eventually(async () => {
    try { return (await fetch(root + '/ping')).ok; } catch { return false; }
  });
  assert.equal((await readers()).enabled, true, 'local storage must enable WAL by default');
  await ok('insert', {data: {_id: 'one', name: 'before'}, commit: true}, 'items');
  let completed = false;
  const slow = request('sql_execute', {cache: false, sql:
    'WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<1000000000) SELECT sum(i) FROM n'
  }).finally(() => { completed = true; });
  await eventually(async () => (await readers()).in_use === 1);
  const [maintenanceStatus] = await request('delete_db', {commit: true});
  assert.equal(maintenanceStatus, 409, 'maintenance must not delete a live reader');
  const fast = await ok('query', {cache: false}, 'items');
  assert.equal(fast.items[0].name, 'before');
  await ok('update', {data: {_id: 'one', name: 'after'}, commit: true}, 'items');
  assert.equal((await ok('query', {cache: false}, 'items')).items[0].name, 'after');
  assert.equal(completed, false, 'fast requests should finish while the slow read is running');
  const [status, response] = await slow;
  assert.equal(status, 408, JSON.stringify(response));
  await eventually(async () => (await readers()).in_use === 0);
  assert.equal((await readers()).timed_out, 1);
  const [oversized, body] = await request('sql_execute', {sql: 'SELECT printf(\'%9000000s\', \'x\') AS large'});
  assert.equal(oversized, 400, JSON.stringify(body));
  assert.match(body.error, /data budget/);
  assert.equal((await ok('query', {cache: false}, 'items')).items[0].name, 'after');
  console.log('SQLite WAL smoke passed');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
NODE
echo "Smoke artifacts: $SMOKE_DIR"
