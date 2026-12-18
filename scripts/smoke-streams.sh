#!/usr/bin/env bash
# Tests the stream gateway, manual compaction, and portable backup on a disposable database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
cargo build --locked
mkdir -p .smoke
SMOKE_DIR="$(mktemp -d ./.smoke/streams.XXXXXX)"
SMOKE_PORT="${KOKOADB_SMOKE_PORT:-18151}"
KOKOADB_PORT="$SMOKE_PORT" KOKOADB_STORAGE_MODE=local KOKOADB_SQLITE_WAL_ENABLED=false \
  KOKOADB_DATA_DIR="$SMOKE_DIR/data" KOKOADB_BACKUP_PATH="$SMOKE_DIR/backups" \
  KOKOADB_AUTH_MODE=none KOKOADB_BASE_PATH=/ KOKOADB_WRITE_MODE=accepted \
  KOKOADB_STREAM_HOT_MESSAGES=2 KOKOADB_STREAM_COMPACT_AFTER_IDLE_SECS=3600 \
  ./target/debug/kokoadb >"$SMOKE_DIR/server.log" 2>&1 &
SMOKE_PID=$!
trap 'kill "$SMOKE_PID" 2>/dev/null || true; wait "$SMOKE_PID" 2>/dev/null || true' EXIT

node - "$SMOKE_PORT" <<'NODE'
const assert = require('node:assert/strict');
const url = 'http://127.0.0.1:' + process.argv[2];
const db = 'streams/main';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(operation, payload = {}, extra = {}) {
  const res = await fetch(url + '/gateway', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({db, operation, payload, ...extra})
  });
  return [res.status, await res.json()];
}
async function ok(...args) {
  const [status, body] = await request(...args);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.status, 'success', JSON.stringify(body));
  return body.data;
}
async function waitFor(predicate, tries = 100) {
  for (let n = 0; n < tries; ++n) {
    const result = await predicate();
    if (result) return result;
    await pause(75);
  }
  assert.fail('condition did not become true');
}

async function main() {
  await waitFor(async () => {
    try { return (await fetch(url + '/ping')).ok; } catch { return false; }
  });
  const stream = 'chat:smoke';
  assert.equal((await request('stream_append', {stream,type:'chat',items:[{}]}))[0], 404);
  await ok('create_db');
  assert.equal((await request('stream_append', {stream,items:[{}]}))[0], 400);
  assert.equal((await request('stream_append', {stream,type:'chat',items:[{}],commit:false}))[0], 400);
  assert.equal((await request('stream_read', {stream}, {namespace:'users'}))[0], 400);

  const [status, append] = await request('stream_append', {
    stream, type: 'chat', tenant_id: 'tenant-42', user_id: 'user-17', metadata: {status:'open'},
    items: Array.from({length:6}, (_, i) => ({role:'user', text:'message '+(i+1)}))
  });
  assert.equal(status, 200, JSON.stringify(append));
  assert.equal(append.committed, true);
  assert.equal(append.data.first_seq, 1);
  assert.equal(append.data.last_seq, 6);
  assert.equal((await request('stream_append', {stream,user_id:'other',items:[{}]}))[0], 409);

  const reaped = await ok('reap_db', {commit:true});
  assert.equal(reaped.streams.compacted_items, 4);
  const mixed = await ok('stream_read', {stream, before:6, limit:3});
  assert.deepEqual(mixed.items.map(item => item.seq), [3,4,5]);
  assert.deepEqual(mixed.stats, {total_items:6, recent_items:2, compacted_items:4, chunks:1});
  assert.equal(mixed.tenant_id, 'tenant-42');
  assert.equal(mixed.user_id, 'user-17');
  assert.equal((await ok('stream_delete', {stream, seq:2})).deleted, true);
  assert.deepEqual((await ok('stream_read', {stream, after:1})).items.map(item => item.seq), [3,4,5,6]);

  await ok('stream_update_metadata', {stream, metadata:{status:'closed'}});
  assert.equal((await ok('stream_list', {filter:{type:'chat','metadata.status':'open'}})).total_items, 0);
  const summary = await ok('stream_list', {filter:{type:'chat',tenant_id:'tenant-42',user_id:'user-17','metadata.status':'closed'}});
  assert.equal(summary.items[0].stats.total_items, 5);
  const totals = await ok('stream_aggregate', {group_by:'type',filter:{tenant_id:'tenant-42',user_id:'user-17'}});
  assert.deepEqual(totals.items, [{type:'chat',compute:{streams:1,messages:5}}]);
  assert.equal((await ok('stream_list', {filter:{tenant_id:'other'}})).total_items, 0);

  const job = await ok('create_backup');
  const path = await waitFor(async () => {
    const { job: item } = await ok('get_job', {job_id:job.job_id});
    assert.notEqual(item.status, 'failed', JSON.stringify(item));
    return item.status === 'completed' && item.backup_db_path;
  });
  assert.equal((await ok('stream_drop', {stream})).deleted, true);
  assert.equal((await request('stream_read', {stream}))[0], 404);
  await ok('restore_backup', {backup_db_path:path});
  const restored = await ok('stream_read', {stream});
  assert.deepEqual(restored.items.map(item => item.seq), [1,3,4,5,6]);
  assert.equal(restored.stats.compacted_items, 3);
  assert.equal(restored.tenant_id, 'tenant-42');
  assert.equal(restored.user_id, 'user-17');
  assert.equal(restored.items[1].data.text, 'message 3');

  const newSeq = await Promise.all(Array.from({length:5}, () => ok('stream_append', {stream, items:[{}]})));
  assert.deepEqual(newSeq.map(data => data.first_seq).sort((a,b) => a-b), [7,8,9,10,11]);
  console.log('Streams smoke passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
NODE
echo "Smoke artifacts: $SMOKE_DIR"
