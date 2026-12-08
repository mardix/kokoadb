import { useEffect, useId, useRef, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { defaultMetricForm, metricPayloadFromForm } from '../lib/presets.js';
import { aliasFromField, pretty, titleFromAlias, tryParseJson } from '../lib/format.js';
import { Field } from './SettingsPanel.jsx';
import { JsonEditor, formatJsonText } from './JsonEditor.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import { WorkspaceActions, WorkspaceDialog, WorkspaceQuery } from './WorkspaceControls.jsx';

const ALL_EVENTS = 'all';
const EVENT_PREFIX = 'event:';
const quickRanges = ['1h', '6h', '24h', '7d', '30d', 'today', 'yesterday', 'this_week', 'this_month'];
const quickIntervals = ['minute', 'hour', 'day', 'week', 'month'];

function metricFormForEvent(event = '') {
  return { ...defaultMetricForm(), event, groups: '' };
}

export function MetricsEventsPanel({ db }) {
  const { settings, gateway, runStatusCall, showToast } = useAdmin();
  const activeDb = db || settings.db;
  const [form, setForm] = useState(metricFormForEvent);
  const [selectedEvent, setSelectedEvent] = useState('');
  const [queryOpen, setQueryOpen] = useState(false);
  const [result, setResult] = useState(null);
  const [catalog, setCatalog] = useState({ events: [], loading: false, error: '' });
  const [dimensions, setDimensions] = useState({ event: '', items: [], error: '' });
  const [dimensionRevision, setDimensionRevision] = useState(0);
  const [ingestOpen, setIngestOpen] = useState(false);
  const queryButton = useRef(null);
  const queryId = useId();
  const queryRequestId = useRef(0);
  const catalogRequestId = useRef(0);
  const draftEvent = form.event.trim();
  const { request, error } = queryOpen ? buildMetricQuery(activeDb, form) : {};
  const currentResult = result?.request.payload.event === selectedEvent ? result : null;

  useEffect(() => {
    if (activeDb) void loadCatalog();
    return () => {
      queryRequestId.current += 1;
      catalogRequestId.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDb]);

  useEffect(() => {
    if (!activeDb || !queryOpen || !draftEvent) return;
    let ignore = false;
    const timer = window.setTimeout(async () => {
      try {
        const data = await gateway({ db: activeDb, operation: 'metrics_catalog', payload: { type: 'dimension', name: draftEvent, limit: 500 } });
        if (!ignore) setDimensions({ event: draftEvent, items: catalogValues(data), error: '' });
      } catch (error) {
        if (!ignore) setDimensions({ event: draftEvent, items: [], error: error.message || 'Unable to load event dimensions.' });
      }
    }, 250);
    return () => {
      ignore = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDb, queryOpen, draftEvent, dimensionRevision]);

  async function loadCatalog() {
    const requestId = ++catalogRequestId.current;
    setCatalog((current) => ({ ...current, loading: true, error: '' }));
    try {
      const data = await gateway({ db: activeDb, operation: 'metrics_catalog', payload: { type: 'event', limit: 500 } });
      if (requestId === catalogRequestId.current) setCatalog({ events: catalogValues(data), loading: false, error: '' });
    } catch (error) {
      if (requestId === catalogRequestId.current) {
        setCatalog((current) => ({ ...current, loading: false, error: error.message || 'Unable to load metrics catalog.' }));
      }
    }
  }

  async function runQuery(nextRequest, nextForm, refresh = false) {
    if (!nextRequest) return;
    const requestId = ++queryRequestId.current;
    await runStatusCall(async () => {
      const started = performance.now();
      // Ingest does not invalidate cached metrics; an explicit Refresh reads fresh data.
      const data = await gateway(refresh ? { ...nextRequest, payload: { ...nextRequest.payload, cache: false } } : nextRequest);
      if (requestId !== queryRequestId.current) return;
      setSelectedEvent(nextRequest.payload.event);
      setResult({ request: nextRequest, form: nextForm, data, durationMs: performance.now() - started });
    });
  }

  function selectEvent(event) {
    const nextForm = currentResult?.form.event === event ? currentResult.form : metricFormForEvent(event);
    setForm(nextForm);
    setQueryOpen(false);
    setSelectedEvent(event);
    if (!event) {
      queryRequestId.current += 1;
      setResult(null);
      return;
    }
    setDimensions({ event: '', items: [], error: '' });
    void runQuery(buildMetricQuery(activeDb, nextForm).request, nextForm);
  }

  async function refreshMetrics() {
    setDimensionRevision((value) => value + 1);
    await Promise.all([
      loadCatalog(),
      currentResult ? runQuery(currentResult.request, currentResult.form, true) : undefined
    ]);
  }

  function update(key, value) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function addGroup(field) {
    setForm((current) => ({ ...current, groups: addCsvValue(current.groups, field) }));
  }

  function addMetric(op, field) {
    setForm((current) => ({ ...current, metrics: addMetricToText(current.metrics, op, field) }));
  }

  async function submitIngest(events) {
    if (!activeDb) return 'Select a database first.';
    const ingestRequest = buildIngestRequest(activeDb, events);
    try {
      const data = await gateway(ingestRequest);
      const count = data?.data?.count ?? events.length;
      const queued = data?.data?.queued === true || data?.committed === false;
      setIngestOpen(false);
      showToast(`${count} metric ${count === 1 ? 'event' : 'events'} ${queued ? 'queued' : 'ingested'}`);
      if (!queued) await refreshMetrics();
    } catch (error) {
      return error.message || 'Could not ingest metric events.';
    }
  }

  return (
    <>
      <DataBrowserFrame
        label="Metrics"
        showItemCount={false}
        items={[
          { id: ALL_EVENTS, label: 'All Metrics', count: catalog.events.length, icon: '◫' },
          ...catalog.events.map((event) => ({ id: EVENT_PREFIX + event, label: event, icon: '∿' }))
        ]}
        selected={selectedEvent ? EVENT_PREFIX + selectedEvent : ALL_EVENTS}
        onSelect={(id) => selectEvent(id === ALL_EVENTS ? '' : id.slice(EVENT_PREFIX.length))}
        searchPlaceholder="Filter event types..."
        emptyMessage="No matching event types."
      >
        <section aria-label="Metrics workspace" className="metrics-workspace data-browser-stack min-w-0">
          <div className="shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line bg-slate-50 px-4 py-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h4 className="min-w-0 break-all font-mono text-xs font-bold text-slate-900">{selectedEvent || 'All Metrics'}</h4>
                {currentResult ? <span className="badge badge-muted">{currentResult.form.rangeMode === 'custom' ? 'Custom Range' : currentResult.form.range} | {titleFromAlias(currentResult.form.interval || 'none')}</span> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                <button ref={queryButton} type="button" onClick={() => setQueryOpen(!queryOpen)} aria-expanded={queryOpen} aria-controls={queryOpen ? queryId : undefined} className={queryOpen ? 'btn-primary' : 'btn-secondary'}>Query</button>
                <WorkspaceActions addLabel="Ingest Events" refreshLabel="Refresh Metrics" onAdd={() => setIngestOpen(true)} onRefresh={refreshMetrics} />
              </div>
            </div>
            {queryOpen ? (
              <WorkspaceQuery
                id={queryId}
                title="Metrics Query"
                request={request}
                error={error}
                onClose={() => { setQueryOpen(false); queryButton.current?.focus(); }}
                onRun={() => runQuery(request, form)}
                onReset={() => setForm(metricFormForEvent(selectedEvent))}
                showToast={showToast}
                collapsiblePreview
              >
                <MetricsQueryFields
                  form={form}
                  dimensions={dimensions.event === draftEvent ? dimensions : null}
                  onChange={update}
                  onAddGroup={addGroup}
                  onAddMetric={addMetric}
                  onQuickRange={(range) => setForm((current) => ({ ...current, rangeMode: 'preset', range }))}
                />
              </WorkspaceQuery>
            ) : null}
          </div>

          {!selectedEvent ? (
            <MetricsCatalogTable events={catalog.events} loading={catalog.loading} error={catalog.error} onSelect={selectEvent} />
          ) : currentResult ? (
            <ResponsePanel title="Metrics Results" data={currentResult.data} metrics durationMs={currentResult.durationMs} />
          ) : (
            <section className="p-8 text-center">
              <h3 className="text-sm font-semibold text-slate-950">No Results Yet</h3>
              <p className="mt-1 text-sm text-muted">Use Query to set the time window, metrics, and filters.</p>
            </section>
          )}
        </section>
      </DataBrowserFrame>

      {ingestOpen ? <MetricsIngestDialog db={activeDb} event={selectedEvent} onClose={() => setIngestOpen(false)} onSubmit={submitIngest} showToast={showToast} /> : null}
    </>
  );
}

function buildMetricQuery(db, form) {
  if (!db) return { error: 'Select a database first.' };
  if (!form.event.trim()) return { error: 'Enter an event name or select an event to run a query.' };
  if (form.rangeMode === 'custom' && (!form.start || !form.end)) return { error: 'Choose a start and end for the custom time window.' };
  try {
    const payload = metricPayloadFromForm(form);
    if (!Array.isArray(payload.metrics) || !payload.metrics.length || payload.metrics.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
      return { error: 'Metrics must be a non-empty array of objects.' };
    }
    if (!payload.filter || typeof payload.filter !== 'object' || Array.isArray(payload.filter)) return { error: 'Filters must be a JSON object.' };
    return { request: { db, operation: 'metrics_query', payload } };
  } catch (error) {
    return { error: `Invalid metrics or filter JSON: ${error.message}` };
  }
}

function MetricsCatalogTable({ events, loading, error, onSelect }) {
  return (
    <section className="panel overflow-hidden">
      <div className="panel-header-row">
        <div>
          <h3 className="panel-title">Metric Event Types</h3>
          <p className="panel-subtitle">Choose an event to inspect its time-series metrics and dimensions.</p>
        </div>
      </div>
      {error ? <div className="border-b border-red-100 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div> : null}
      <div className="overflow-x-auto">
        <table className="data-grid min-w-full">
          <thead>
            <tr>
              <th className="data-grid-head w-16">#</th>
              <th className="data-grid-head">Event Type</th>
              <th className="data-grid-head w-32 text-right">Action</th>
            </tr>
          </thead>
          <tbody>
            {events.map((eventName, index) => (
              <tr key={eventName}>
                <td className="data-grid-cell text-slate-400">{index + 1}</td>
                <td className="data-grid-cell font-mono font-medium text-slate-900">{eventName}</td>
                <td className="data-grid-cell text-right"><button type="button" className="btn-label" onClick={() => onSelect(eventName)}>Open</button></td>
              </tr>
            ))}
            {!events.length ? (
              <tr><td colSpan="3" className="data-grid-cell py-10 text-center text-sm text-slate-500">{loading ? 'Loading metric events...' : 'No metric events discovered yet.'}</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function MetricsQueryFields({ form, dimensions, onChange, onAddGroup, onAddMetric, onQuickRange }) {
  const [metricsRawOpen, setMetricsRawOpen] = useState(false);
  const [filterRawOpen, setFilterRawOpen] = useState(false);
  const [groupInput, setGroupInput] = useState('');
  const groupId = useId();

  function commitGroupInput() {
    const value = groupInput.trim();
    if (!value) return;
    onAddGroup(value);
    setGroupInput('');
  }

  return (
    <div className="sqlite-query-builder metrics-query-fields">
      <div className="metrics-query-grid">
        <section className="min-w-0 space-y-2.5">
          <Field label="Event Name" value={form.event} onChange={(value) => onChange('event', value)} placeholder="api.request" />
          <CompactTimeControls form={form} onChange={onChange} onQuickRange={onQuickRange} />
        </section>
        <section className="min-w-0 space-y-2.5">
          <GroupByBuilder id={groupId} groups={csvValues(form.groups)} value={groupInput} onInput={setGroupInput} onCommit={commitGroupInput} onRemove={(field) => onChange('groups', removeCsvValue(form.groups, field))} />
          <MetricsDimensionPicker dimensions={dimensions} onAddGroup={onAddGroup} onAddMetric={onAddMetric} />
        </section>
      </div>
      <div className="metrics-query-grid border-t border-panel-line pt-2.5">
        <MetricsQuerySection title="Metrics" action={<button type="button" onClick={() => setMetricsRawOpen(!metricsRawOpen)} className="btn-label">{metricsRawOpen ? 'Wizard' : 'JSON'}</button>}>
          <CompactMetricsEditor value={form.metrics} rawOpen={metricsRawOpen} onChange={(value) => onChange('metrics', value)} />
        </MetricsQuerySection>
        <MetricsQuerySection title="Filters" action={<button type="button" onClick={() => setFilterRawOpen(!filterRawOpen)} className="btn-label">{filterRawOpen ? 'Wizard' : 'JSON'}</button>}>
          <CompactFilterEditor value={form.filter} rawOpen={filterRawOpen} onChange={(value) => onChange('filter', value)} />
        </MetricsQuerySection>
      </div>
    </div>
  );
}

function MetricsQuerySection({ title, action, children }) {
  return (
    <section aria-label={title} className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="field-label mb-0">{title}</h4>
        {action}
      </div>
      {children}
    </section>
  );
}

function MetricsDimensionPicker({ dimensions, onAddGroup, onAddMetric }) {
  if (dimensions?.error) return <p role="status" className="text-xs text-danger">{dimensions.error}</p>;
  if (!dimensions?.items.length) return null;
  return (
    <details className="rounded border border-panel-line bg-white p-2.5">
      <summary className="cursor-pointer text-xs font-semibold text-slate-800">Available Dimensions ({dimensions.items.length})</summary>
      <div className="mt-2 max-h-40 space-y-1.5 overflow-auto">
        {dimensions.items.map((path) => (
          <div key={path} className="metrics-inspector-item flex-wrap">
            <code className="min-w-0 break-all text-xs text-slate-700">{path}</code>
            <div className="flex gap-1">
              <button type="button" onClick={() => onAddGroup(path)} className="btn-label">Group</button>
              <button type="button" onClick={() => onAddMetric('count', path)} className="btn-label">Count</button>
              {looksNumericDimension(path) ? <button type="button" onClick={() => onAddMetric('avg', path)} className="btn-label-secondary">Avg</button> : null}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function CompactTimeControls({ form, onChange, onQuickRange }) {
  const custom = form.rangeMode === 'custom';
  return (
    <div className="space-y-3">
      <label className="block">
        <span className="field-label">Time Window</span>
        <select value={form.rangeMode || 'preset'} onChange={(event) => onChange('rangeMode', event.target.value)} className="mini-select"><option value="preset">Preset Range</option><option value="custom">Custom Dates</option></select>
      </label>
      {custom ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block"><span className="field-label">Start</span><input type="datetime-local" value={form.start || ''} onChange={(event) => onChange('start', event.target.value)} className="mini-input" /></label>
          <label className="block"><span className="field-label">End</span><input type="datetime-local" value={form.end || ''} onChange={(event) => onChange('end', event.target.value)} className="mini-input" /></label>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">{quickRanges.map((range) => <button key={range} type="button" onClick={() => onQuickRange(range)} aria-pressed={form.range === range} className={`btn-chip ${form.range === range ? 'btn-chip-active' : ''}`}>{range}</button>)}</div>
      )}
      <div>
        <div className="field-label">Interval</div>
        <div className="flex flex-wrap gap-1.5">{quickIntervals.map((interval) => <button key={interval} type="button" onClick={() => onChange('interval', interval)} aria-pressed={form.interval === interval} className={`btn-chip ${form.interval === interval ? 'btn-chip-active' : ''}`}>{titleFromAlias(interval)}</button>)}</div>
      </div>
    </div>
  );
}

function CompactMetricsEditor({ value, rawOpen, onChange }) {
  const editorId = useId();
  const metrics = parseMetrics(value);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ op: 'count', field: '*', alias: 'events', label: 'Events' });

  function addMetric() {
    const field = draft.field.trim() || '*';
    const op = draft.op || 'count';
    const alias = draft.alias.trim() || metricAlias(op, field);
    onChange(pretty([...metrics, { op, field, alias, label: draft.label.trim() || titleFromAlias(alias) }]));
    setDraft({ op: 'count', field: '*', alias: 'events', label: 'Events' });
    setAdding(false);
  }

  if (rawOpen) return <><label htmlFor={editorId} className="sr-only">Metrics JSON</label><JsonEditor id={editorId} value={value} onChange={onChange} minHeight="128px" className="sqlite-query-textarea" /></>;
  return (
    <div className="space-y-2">
      {metrics.map((metric, index) => (
        <div key={`${metric.alias || metric.field}-${index}`} className="metrics-inspector-item">
          <div className="min-w-0"><div className="truncate text-xs font-semibold text-slate-800">{metric.label || metric.alias || metric.op}</div><div className="truncate text-[11px] text-slate-500">{metric.op} · {metric.field || '*'}</div></div>
          <button type="button" onClick={() => onChange(pretty(metrics.filter((_, itemIndex) => itemIndex !== index)))} className="metrics-remove-button" aria-label={`Remove ${metric.alias || metric.field || 'metric'}`}>×</button>
        </div>
      ))}
      {adding ? (
        <div className="metrics-inspector-editor">
          <label><span className="field-label">Operation</span><select value={draft.op} onChange={(event) => setDraft((previous) => ({ ...previous, op: event.target.value }))} className="mini-select"><option value="count">Count</option><option value="sum">Sum</option><option value="avg">Average</option><option value="min">Minimum</option><option value="max">Maximum</option><option value="distinct">Distinct</option><option value="count_distinct">Count Distinct</option></select></label>
          <Field label="Field" value={draft.field} onChange={(field) => setDraft((previous) => ({ ...previous, field }))} placeholder="* or duration_ms" />
          <Field label="Alias" value={draft.alias} onChange={(alias) => setDraft((previous) => ({ ...previous, alias }))} placeholder="requests" />
          <Field label="Label" value={draft.label} onChange={(label) => setDraft((previous) => ({ ...previous, label }))} placeholder="Requests" />
          <div className="flex gap-2"><button type="button" onClick={addMetric} className="btn-primary">Add</button><button type="button" onClick={() => setAdding(false)} className="btn-secondary">Cancel</button></div>
        </div>
      ) : <button type="button" onClick={() => setAdding(true)} className="btn-secondary">Add Metric</button>}
    </div>
  );
}

function CompactFilterEditor({ value, rawOpen, onChange }) {
  const editorId = useId();
  const rows = filterRowsFromJson(value);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ field: '', op: '$eq', value: '' });

  function addFilter() {
    if (!draft.field.trim()) return;
    onChange(pretty(filterJsonFromRows([...rows, draft])));
    setDraft({ field: '', op: '$eq', value: '' });
    setAdding(false);
  }

  if (rawOpen) return <><label htmlFor={editorId} className="sr-only">Filters JSON</label><JsonEditor id={editorId} value={value} onChange={onChange} minHeight="128px" className="sqlite-query-textarea" /></>;
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={`${row.field}-${index}`} className="metrics-inspector-item">
          <div className="min-w-0 truncate text-xs text-slate-700"><span className="font-semibold">{row.field}</span> <span className="text-slate-500">{row.op}</span> {row.value}</div>
          <button type="button" onClick={() => onChange(pretty(filterJsonFromRows(rows.filter((_, itemIndex) => itemIndex !== index))))} className="metrics-remove-button" aria-label={`Remove ${row.field || 'filter'}`}>×</button>
        </div>
      ))}
      {adding ? (
        <div className="metrics-inspector-editor">
          <Field label="Field" value={draft.field} onChange={(field) => setDraft((previous) => ({ ...previous, field }))} placeholder="dimensions.status" />
          <label><span className="field-label">Operator</span><select value={draft.op} onChange={(event) => setDraft((previous) => ({ ...previous, op: event.target.value }))} className="mini-select"><option value="$eq">Equals</option><option value="$ne">Not Equal</option><option value="$gt">Greater Than</option><option value="$gte">At Least</option><option value="$lt">Less Than</option><option value="$lte">At Most</option><option value="$in">In List</option></select></label>
          <Field label="Value" value={draft.value} onChange={(nextValue) => setDraft((previous) => ({ ...previous, value: nextValue }))} placeholder="200 or [200, 201]" />
          <div className="flex gap-2"><button type="button" onClick={addFilter} className="btn-primary">Add</button><button type="button" onClick={() => setAdding(false)} className="btn-secondary">Cancel</button></div>
        </div>
      ) : <button type="button" onClick={() => setAdding(true)} className="btn-secondary">Add Filter</button>}
    </div>
  );
}

function GroupByBuilder({ id, groups, value, onInput, onCommit, onRemove }) {
  return (
    <div>
      <label htmlFor={id} className="field-label">Group By</label>
      <div className="rounded-md border border-panel-line bg-white p-2 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20">
        <div className="flex flex-wrap gap-2">
          {groups.map((group) => (
            <span key={group} className="inline-flex items-center gap-2 rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
              <span className="min-w-0 break-all">{group}</span>
              <button type="button" onClick={() => onRemove(group)} className="text-slate-400 hover:text-rose-600" aria-label={`Remove ${group}`}>X</button>
            </span>
          ))}
          <input
            id={id}
            value={value}
            onChange={(event) => onInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ',') {
                event.preventDefault();
                onCommit();
              }
            }}
            onBlur={onCommit}
            placeholder={groups.length ? 'Add another path...' : 'dimensions.endpoint'}
            className="min-w-24 flex-1 border-0 bg-transparent px-1 py-1 text-sm outline-none"
          />
        </div>
      </div>
    </div>
  );
}

function buildIngestRequest(db, events) {
  return { db, operation: 'metrics_ingest', payload: { events, commit: false } };
}

function MetricsIngestDialog({ db, event, onClose, onSubmit, showToast }) {
  const eventsId = useId();
  const [value, setValue] = useState(() => pretty(event ? [{ event, value: 1 }] : []));
  const [formatError, setFormatError] = useState('');

  function updateValue(next) {
    setValue(next);
    setFormatError('');
  }

  function validateEvents() {
    const [events, error] = tryParseJson(value);
    if (error) return { error: `Invalid events JSON: ${error.message}` };
    if (!Array.isArray(events) || !events.length) return { error: 'Enter a non-empty JSON array of events.' };
    if (events.some((item) => typeof item?.event !== 'string' || !item.event.trim())) return { error: 'Every event needs a non-empty event name.' };
    return { events };
  }

  function formatEvents() {
    try {
      updateValue(formatJsonText(value));
    } catch (error) {
      setFormatError(error.message);
    }
  }

  async function copyIngestRequest() {
    const { events, error } = validateEvents();
    if (error) return setFormatError(error);
    try {
      await navigator.clipboard.writeText(pretty(buildIngestRequest(db, events)));
      setFormatError('');
      showToast('Request copied');
    } catch {
      showToast('Could not copy the request', true);
    }
  }

  return (
    <WorkspaceDialog
      icon="metrics"
      title="Ingest Events"
      subtitle="Append one or more metric events to the active database."
      submitLabel="Ingest Events"
      busyLabel="Submitting..."
      onClose={onClose}
      onSubmit={() => {
        const { events, error } = validateEvents();
        return error || onSubmit(events);
      }}
      wide
    >
      <p className="text-xs text-muted">Each object needs an <code>event</code> name. The server assigns the current UTC time if <code>ts</code> is omitted. Events may be queued before they appear in queries.</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={eventsId} className="field-label mb-0">Events JSON</label>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => updateValue(pretty([{ event: event || 'api.request', value: 1, dimensions: { endpoint: '/api', status: 200 } }]))} className="btn-secondary">Use Sample</button>
          <button type="button" onClick={formatEvents} className="btn-secondary">Format</button>
          <button type="button" onClick={copyIngestRequest} className="btn-secondary">Copy Request</button>
        </div>
      </div>
      <JsonEditor id={eventsId} value={value} onChange={updateValue} minHeight="180px" className="sqlite-query-textarea" />
      {formatError ? <p role="alert" className="text-xs text-danger">{formatError}</p> : null}
    </WorkspaceDialog>
  );
}

function catalogValues(data) {
  const items = data?.data?.items || data?.items || [];
  const values = items.map((item) => String(item.value || '').trim()).filter(Boolean);
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function addCsvValue(current, value) {
  const existing = String(current || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!existing.includes(value)) existing.push(value);
  return existing.join(', ');
}

function removeCsvValue(current, value) {
  return csvValues(current).filter((item) => item !== value).join(', ');
}

function csvValues(current) {
  return String(current || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseMetrics(metricsText) {
  const [parsed, error] = tryParseJson(metricsText, []);
  return !error && Array.isArray(parsed) ? parsed.filter((metric) => metric && typeof metric === 'object' && !Array.isArray(metric)) : [];
}

function addMetricToText(metricsText, op, field) {
  const metrics = parseMetrics(metricsText);
  const cleanField = field || '*';
  const alias = metricAlias(op, cleanField);
  if (metrics.some((metric) => metric.alias === alias)) return pretty(metrics);
  const next = {
    op,
    field: cleanField,
    alias,
    label: titleFromAlias(alias)
  };
  return pretty([...metrics, next]);
}

function metricAlias(op, field) {
  if (field === '*') return op === 'count' ? 'events' : op;
  const fieldAlias = aliasFromField(field.replace(/^dimensions\./, ''));
  return `${fieldAlias}_${op}`.replace(/_+/g, '_');
}

function looksNumericDimension(path) {
  return /(amount|avg|bytes|count|duration|latency|max|min|ms|score|size|sum|time|tokens|total|value)$/i.test(String(path || '').split('.').pop());
}

function filterRowsFromJson(filterText) {
  const [parsed, error] = tryParseJson(filterText, {});
  if (error || !parsed || Array.isArray(parsed) || typeof parsed !== 'object') return [];
  return Object.entries(parsed).map(([field, condition]) => {
    if (condition && !Array.isArray(condition) && typeof condition === 'object') {
      const [[op, rawValue] = []] = Object.entries(condition);
      return { field, op: op || '$eq', value: stringifyFilterValue(rawValue) };
    }
    return { field, op: '$eq', value: stringifyFilterValue(condition) };
  });
}

function filterJsonFromRows(rows) {
  return rows.reduce((acc, row) => {
    const field = String(row.field || '').trim();
    if (!field) return acc;
    const value = parseFilterValue(row.value);
    acc[field] = row.op === '$eq' ? value : { [row.op]: value };
    return acc;
  }, {});
}

function parseFilterValue(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const [parsed, error] = tryParseJson(raw);
  return error ? raw : parsed;
}

function stringifyFilterValue(value) {
  return typeof value === 'string' ? value : pretty(value);
}
