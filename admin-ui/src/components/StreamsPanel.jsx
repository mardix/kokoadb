import { useEffect, useRef, useState } from 'react';
import { formatNumber, formatTimestamp, pretty } from '../lib/format.js';
import { JsonEditor } from './JsonEditor.jsx';
import { WorkspaceActions, WorkspaceDialog } from './WorkspaceControls.jsx';

const EMPTY_FILTER = { limit: 25, offset: 0 };
const JSON_CLASS = 'sqlite-query-textarea';

function useStreamQuery(gateway, db, operation, payload, revision) {
  const [result, setResult] = useState({ loading: true });
  const latest = useRef(gateway);
  latest.current = gateway;
  useEffect(() => {
    let active = true;
    setResult((previous) => ({ ...previous, loading: true, error: '' }));
    latest.current({ db, operation, payload }).then(
      ({ data }) => { if (active) setResult({ data, loading: false }); },
      (error) => { if (active) setResult({ error: error.message, loading: false }); }
    );
    return () => { active = false; };
  }, [db, operation, payload, revision]);
  return result;
}

export function StreamsPanel({ db, gateway, showToast }) {
  const [query, setQuery] = useState(EMPTY_FILTER);
  const [prefix, setPrefix] = useState('');
  const [type, setType] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [filterText, setFilterText] = useState('{}');
  const [filterError, setFilterError] = useState('');
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  const [totals, setTotals] = useState(null);
  const [totalsBusy, setTotalsBusy] = useState(false);
  const totalsRequest = useRef(0);
  const list = useStreamQuery(gateway, db, 'stream_list', query, revision);
  const refresh = () => {
    totalsRequest.current += 1;
    setTotals(null);
    setTotalsBusy(false);
    setRevision((value) => value + 1);
  };

  function applyFilters(event) {
    event.preventDefault();
    try {
      const advanced = parseObject(filterText, 'Filter');
      const scope = {};
      if (tenantId.trim()) scope.tenant_id = tenantId.trim();
      if (userId.trim()) scope.user_id = userId.trim();
      const filter = Object.keys(scope).some((key) => Object.hasOwn(advanced, key))
        ? { ...scope, $and: [advanced] }
        : { ...advanced, ...scope };
      setQuery({ ...EMPTY_FILTER, prefix: prefix.trim() || undefined, type: type.trim() || undefined, filter });
      refresh();
      setFilterError('');
    } catch (error) { setFilterError(error.message); }
  }

  async function loadTotals(offset = 0) {
    const request = ++totalsRequest.current;
    setTotalsBusy(true);
    try {
      const { data } = await gateway({
        db, operation: 'stream_aggregate',
        payload: { prefix: query.prefix, type: query.type, filter: query.filter, group_by: 'type', limit: 25, offset }
      });
      if (totalsRequest.current === request) setTotals(data);
    } catch (error) { if (totalsRequest.current === request) showToast(error.message, true); }
    finally { if (totalsRequest.current === request) setTotalsBusy(false); }
  }

  if (selected) {
    return <StreamTimeline key={selected} stream={selected} {...{ db, gateway, showToast }} onBack={() => {
      setSelected('');
      refresh();
    }} />;
  }

  return (
    <section className="panel min-w-0 overflow-hidden" aria-label="Streams">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line px-4 py-3">
        <div>
          <h3 className="text-base font-bold text-slate-950">Streams</h3>
          <p className="text-sm text-muted">Find a timeline, inspect its messages, or compare totals by type.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" disabled={totalsBusy} onClick={() => totals ? setTotals(null) : void loadTotals()}>{totals ? 'Hide Totals' : 'Totals by Type'}</button>
          <WorkspaceActions addLabel="New Stream" refreshLabel="Refresh streams" onAdd={() => setCreating(true)} onRefresh={refresh} />
        </div>
      </header>
      <form className="space-y-3 border-b border-panel-line px-4 py-3" onSubmit={applyFilters}>
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-48 flex-1"><span className="field-label">Stream Prefix</span><input className="field-input w-full" value={prefix} onChange={(event) => setPrefix(event.target.value)} placeholder="conversation-" /></label>
          <label className="min-w-40"><span className="field-label">Type</span><input className="field-input w-full" value={type} onChange={(event) => setType(event.target.value)} placeholder="chat or log" /></label>
          <label className="min-w-40"><span className="field-label">Tenant ID</span><input className="field-input w-full" value={tenantId} onChange={(event) => setTenantId(event.target.value)} /></label>
          <label className="min-w-40"><span className="field-label">User ID</span><input className="field-input w-full" value={userId} onChange={(event) => setUserId(event.target.value)} /></label>
          <button type="submit" className="btn-secondary">Apply Filters</button>
        </div>
        <details>
          <summary className="text-sm font-semibold text-slate-800">Advanced Filter</summary>
          <p className="mt-2 text-xs text-muted">Use a filter object, such as {'{"metadata.status":"open"}'}.</p>
          <JsonEditor value={filterText} onChange={setFilterText} minHeight="72px" className={JSON_CLASS} />
        </details>
        {filterError ? <p role="alert" className="text-sm text-danger">{filterError}</p> : null}
      </form>

      {totals ? (
        <section className="border-b border-panel-line bg-slate-50 px-4 py-3" aria-label="Totals by type">
          <h4 className="mb-2 text-sm font-bold">Totals by Type</h4>
          {totals.items.length ? (
            <div className="flex flex-wrap gap-2">
              {totals.items.map((item) => <span key={item.type} className="rounded border border-panel-line bg-white px-3 py-2 text-sm"><strong>{item.type}</strong> · {formatNumber(item.compute.streams)} streams · {formatNumber(item.compute.messages)} messages</span>)}
            </div>
          ) : <p className="text-sm text-muted">No matching streams.</p>}
          {totals.offset || totals.next_offset !== null ? (
            <div className="mt-2 flex gap-2">
              <button type="button" className="btn-secondary" disabled={totalsBusy || !totals.offset} onClick={() => loadTotals(Math.max(0, totals.offset - totals.limit))}>Previous Types</button>
              <button type="button" className="btn-secondary" disabled={totalsBusy || totals.next_offset === null} onClick={() => loadTotals(totals.next_offset)}>Next Types</button>
            </div>
          ) : null}
        </section>
      ) : null}

      <div aria-busy={list.loading} className="overflow-x-auto">
        {list.error ? <p role="alert" className="p-4 text-sm text-danger">{list.error}</p> : null}
        {!list.data && list.loading ? <p className="p-4 text-sm text-muted">Loading streams...</p> : null}
        {list.data?.items.length ? (
          <table className="w-full text-left text-sm">
            <thead className="border-b border-panel-line bg-slate-50 text-xs font-semibold uppercase">
              <tr>{['Stream', 'Type', 'Tenant ID', 'User ID', 'Messages', 'Compacted', 'Last Append'].map((label) => <th key={label} scope="col" className="px-4 py-2">{label}</th>)}</tr>
            </thead>
            <tbody>{list.data.items.map((item) => (
              <tr key={item.stream} className="border-b border-panel-line">
                <th scope="row" className="break-all px-4 py-2.5"><button type="button" className="text-left font-mono font-semibold underline-offset-2 hover:underline" onClick={() => setSelected(item.stream)}>{item.stream}</button></th>
                <td className="px-4 py-2.5">{item.type}</td>
                <td className="max-w-36 truncate px-4 py-2.5" title={item.tenant_id ?? undefined}>{item.tenant_id ?? '-'}</td>
                <td className="max-w-36 truncate px-4 py-2.5" title={item.user_id ?? undefined}>{item.user_id ?? '-'}</td>
                <td className="px-4 py-2.5 tabular-nums">{formatNumber(item.stats.total_items)}</td>
                <td className="px-4 py-2.5 tabular-nums">{formatNumber(item.stats.compacted_items)}</td>
                <td className="whitespace-nowrap px-4 py-2.5">{formatTimestamp(item.last_append_at)}</td>
              </tr>
            ))}</tbody>
          </table>
        ) : list.data ? <p className="p-4 text-sm text-muted">No matching streams. Append the first messages to create one.</p> : null}
      </div>
      {list.data ? (
        <footer className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
          <span>{formatNumber(list.data.total_items)} matching streams</span>
          <div className="flex gap-2">
            <button type="button" className="btn-secondary" disabled={list.loading || !query.offset} onClick={() => setQuery({ ...query, offset: Math.max(0, query.offset - query.limit) })}>Previous</button>
            <button type="button" className="btn-secondary" disabled={list.loading || list.data.next_offset === null} onClick={() => setQuery({ ...query, offset: list.data.next_offset })}>Next</button>
          </div>
        </footer>
      ) : null}

      {creating ? <StreamWriteDialog {...{ db, gateway }} mode="create" onClose={() => setCreating(false)} onSaved={(key) => {
        setCreating(false);
        setSelected(key);
        showToast('Stream created');
      }} /> : null}
    </section>
  );
}

function StreamTimeline({ db, stream, gateway, showToast, onBack }) {
  const [cursor, setCursor] = useState({ stream, limit: 25 });
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState(null);
  const [raw, setRaw] = useState(false);
  const result = useStreamQuery(gateway, db, 'stream_read', cursor, revision);
  const data = result.data;
  const refresh = () => setRevision((value) => value + 1);
  const latest = () => setCursor({ stream, limit: cursor.limit });

  return (
    <section className="panel min-w-0 overflow-hidden" aria-label="Stream timeline">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-panel-line px-4 py-3">
        <div className="min-w-0">
          <button type="button" onClick={onBack} className="btn-label-secondary">Back to Streams</button>
          <h3 className="mt-1 break-all font-mono text-base font-bold">{stream}</h3>
          {data ? <p className="mt-1 text-sm text-muted">
            <strong>{data.type}</strong> · {formatNumber(data.stats.total_items)} messages · {formatNumber(data.stats.recent_items)} recent · {formatNumber(data.stats.compacted_items)} compacted
          </p> : null}
          {data?.tenant_id || data?.user_id ? <dl className="mt-1 flex flex-wrap gap-x-4 text-sm text-muted">
            {data.tenant_id ? <div className="flex gap-1"><dt>Tenant ID:</dt><dd className="break-all font-mono">{data.tenant_id}</dd></div> : null}
            {data.user_id ? <div className="flex gap-1"><dt>User ID:</dt><dd className="break-all font-mono">{data.user_id}</dd></div> : null}
          </dl> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {data ? <button type="button" className="btn-secondary" onClick={() => setDialog('metadata')}>Edit Metadata</button> : null}
          {data ? <button type="button" className="btn-danger" onClick={() => setDialog('drop')}>Drop Stream</button> : null}
          <WorkspaceActions addLabel="Append Messages" refreshLabel="Refresh messages" onAdd={() => setDialog('append')} onRefresh={refresh} />
        </div>
      </header>
      {result.error ? <p role="alert" className="p-4 text-sm text-danger">{result.error}</p> : null}
      {result.loading ? <p className="px-4 py-2 text-sm text-muted" role="status">Loading timeline...</p> : null}
      {data ? (
        <div aria-busy={result.loading}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-panel-line px-4 py-2 text-sm">
            <span>{formatNumber(data.count)} messages on this page</span>
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs font-semibold">Page Size <select className="field-input" value={cursor.limit} onChange={(event) => setCursor({ stream, limit: Number(event.target.value) })}>
                {[25, 50, 100, 200].map((limit) => <option key={limit}>{limit}</option>)}
              </select></label>
              <button type="button" className="btn-secondary" aria-pressed={raw} onClick={() => setRaw((value) => !value)}>{raw ? 'Timeline' : 'Raw JSON'}</button>
              <button type="button" className="btn-secondary" disabled={result.loading} onClick={latest}>Latest</button>
            </div>
          </div>
          {raw ? <pre tabIndex="0" className="max-h-[36rem] overflow-auto p-4 text-xs">{pretty(data)}</pre> : (
            <ol className="divide-y divide-panel-line">
              {data.items.map((item) => (
                <li key={item.seq} className="px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-muted">
                      <strong className="font-mono text-slate-900">#{item.seq}</strong> · {formatTimestamp(item.ts)}
                      {typeof item.data.role === 'string' ? <> · {item.data.role}</> : null}
                    </span>
                    <button type="button" className="btn-label-secondary" onClick={() => setDialog(item.seq)} aria-label={`Delete message ${item.seq}`}>Delete</button>
                  </div>
                  {typeof item.data.text === 'string' ? <p className="mt-2 whitespace-pre-wrap break-words text-sm">{item.data.text}</p> : null}
                  <details className="mt-2 text-xs">
                    <summary className="font-semibold">{typeof item.data.text === 'string' ? 'Message JSON' : 'View Message'}</summary>
                    <pre className="mt-2 max-h-72 overflow-auto rounded border border-panel-line bg-slate-50 p-3">{pretty(item.data)}</pre>
                  </details>
                </li>
              ))}
              {!data.items.length ? <li className="p-4 text-sm text-muted">No messages on this page.</li> : null}
            </ol>
          )}
          <footer className="flex justify-between gap-2 border-t border-panel-line px-4 py-3">
            <button type="button" className="btn-secondary" disabled={result.loading || !data.has_older} onClick={() => setCursor({ stream, limit: cursor.limit, before: data.first_seq })}>Older</button>
            <button type="button" className="btn-secondary" disabled={result.loading || !data.has_newer} onClick={() => setCursor({ stream, limit: cursor.limit, after: data.last_seq })}>Newer</button>
          </footer>
        </div>
      ) : null}

      {dialog === 'append' || dialog === 'metadata' ? <StreamWriteDialog {...{ db, gateway, stream }} mode={dialog} initialMetadata={data?.metadata} onClose={() => setDialog(null)} onSaved={() => {
        setDialog(null);
        if (dialog === 'append') latest();
        else refresh();
        showToast(dialog === 'append' ? 'Messages appended' : 'Metadata saved');
      }} /> : null}
      {dialog === 'drop' || typeof dialog === 'number' ? <WorkspaceDialog title={dialog === 'drop' ? 'Drop Stream' : 'Delete Message'}
        subtitle={stream} icon="stream" destructive submitLabel={dialog === 'drop' ? 'Drop Stream' : 'Delete Message'} busyLabel="Deleting..."
        onClose={() => setDialog(null)} onSubmit={async () => {
          try {
            const dropping = dialog === 'drop';
            await gateway({ db, operation: dropping ? 'stream_drop' : 'stream_delete',
              payload: dropping ? { stream } : { stream, seq: dialog } });
            setDialog(null);
            if (dropping) onBack();
            else refresh();
            showToast(dropping ? 'Stream dropped' : 'Message deleted');
          } catch (error) { return error.message; }
        }}>
        <p className="text-sm">{dialog === 'drop' ? 'Permanently remove this stream and all its messages?' : `Permanently remove message #${dialog}?`}</p>
        <p className="text-xs text-muted">Existing backups are not changed.</p>
      </WorkspaceDialog> : null}
    </section>
  );
}

function parseObject(text, label) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a JSON object.`);
  return value;
}

function StreamWriteDialog({ db, gateway, stream, mode, initialMetadata, onClose, onSaved }) {
  const create = mode === 'create';
  const edit = mode === 'metadata';
  const [key, setKey] = useState(stream || '');
  const [type, setType] = useState('chat');
  const [tenantId, setTenantId] = useState('');
  const [userId, setUserId] = useState('');
  const [items, setItems] = useState('[\n  {"role": "user", "text": ""}\n]');
  const [metadata, setMetadata] = useState(pretty(initialMetadata || {}));
  const title = create ? 'New Stream' : edit ? 'Edit Metadata' : 'Append Messages';
  return <WorkspaceDialog title={title} subtitle={stream || db} icon="stream" wide
    submitLabel={edit ? 'Save Metadata' : 'Append Messages'} busyLabel="Saving..."
    canSubmit={(!create || !!key.trim() && !!type.trim()) && (edit || !!items.trim())}
    onClose={onClose} onSubmit={async () => {
      try {
        const payload = { stream: key.trim() };
        if (create) {
          payload.type = type.trim();
          if (tenantId.trim()) payload.tenant_id = tenantId.trim();
          if (userId.trim()) payload.user_id = userId.trim();
        }
        if (create || edit) payload.metadata = parseObject(metadata, 'Metadata');
        if (!edit) {
          payload.items = JSON.parse(items);
          if (!Array.isArray(payload.items) || !payload.items.length || payload.items.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
            return 'Messages must be a nonempty JSON array of objects.';
          }
        }
        const { data } = await gateway({ db, operation: edit ? 'stream_update_metadata' : 'stream_append', payload });
        onSaved(data.stream);
      } catch (error) { return error.message; }
    }}>
    {create ? <div className="grid gap-3 sm:grid-cols-2">
      <label><span className="field-label">Stream Name</span><input className="field-input w-full" maxLength={256} value={key} onChange={(event) => setKey(event.target.value)} /></label>
      <label><span className="field-label">Type</span><input className="field-input w-full" maxLength={64} value={type} onChange={(event) => setType(event.target.value)} /></label>
      <label><span className="field-label">Tenant ID (Optional)</span><input className="field-input w-full" maxLength={256} value={tenantId} onChange={(event) => setTenantId(event.target.value)} /></label>
      <label><span className="field-label">User ID (Optional)</span><input className="field-input w-full" maxLength={256} value={userId} onChange={(event) => setUserId(event.target.value)} /></label>
    </div> : null}
    {create || edit ? <div><label htmlFor="stream-form-metadata" className="field-label">Metadata (JSON Object)</label>
      <JsonEditor id="stream-form-metadata" value={metadata} onChange={setMetadata} minHeight="72px" className={JSON_CLASS} /></div> : null}
    {!edit ? <div><label htmlFor="stream-form-messages" className="field-label">Messages (JSON Array)</label>
      <JsonEditor id="stream-form-messages" value={items} onChange={setItems} minHeight="120px" className={JSON_CLASS} /></div> : null}
  </WorkspaceDialog>;
}
