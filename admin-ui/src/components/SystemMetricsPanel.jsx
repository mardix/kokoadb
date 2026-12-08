import { useEffect, useRef, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { formatNumber, formatTimestamp } from '../lib/format.js';
import { DataBrowserTabs } from './DataBrowserFrame.jsx';
import { bytesLabel, countLabel, StatsGroup, StatsValues } from './DbSummaryMetrics.jsx';
import { InstanceHeader } from './InstanceHeader.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';

const TABS = [
  { id: 'traffic', label: 'Traffic' },
  { id: 'capacity', label: 'Capacity' },
  { id: 'response', label: 'Response' }
];
const WINDOWS = [['5m', '5 Minutes'], ['15m', '15 Minutes'], ['30m', '30 Minutes'], ['1h', '1 Hour']];

export function SystemMetricsPanel() {
  const { connectionStorageKey } = useAdmin();
  return <SystemMetricsWorkspace key={connectionStorageKey} />;
}

function SystemMetricsWorkspace() {
  const { gateway, runStatusCall, ping, openDocs } = useAdmin();
  const [view, setView] = useState('traffic');
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const data = snapshot?.response?.data ?? snapshot?.response;
  const stats = data?.system_stats || {};

  async function refresh(isCurrent = () => true) {
    setLoading(true);
    setError('');
    const startedAt = performance.now();
    await runStatusCall(async () => {
      try {
        const response = await gateway({ operation: 'get_system_stats', payload: {} });
        if (isCurrent()) setSnapshot({ response, fetchedAt: new Date(), durationMs: performance.now() - startedAt });
      } catch (err) {
        if (isCurrent()) setError(err.message || 'Could not load system metrics.');
        throw err;
      } finally {
        if (isCurrent()) setLoading(false);
      }
    });
  }

  useEffect(() => {
    let current = true;
    void refresh(() => current);
    return () => { current = false; };
    // The workspace remounts when the active connection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section aria-label="System Metrics" className="min-w-0 space-y-3">
      <InstanceHeader
        title="System Metrics"
        icon="metrics"
        description="Live counters for this instance. History is kept in memory and resets on restart."
        actions={<><button type="button" onClick={ping} className="btn-secondary">Ping</button><button type="button" onClick={openDocs} className="btn-secondary">Open Docs</button></>}
      />
      <DataBrowserTabs label="Metrics" tabs={TABS} active={view} onChange={setView} actions={
        <>
          {snapshot ? <span className="text-xs text-slate-600">Updated {snapshot.fetchedAt.toLocaleTimeString()}</span> : null}
          <button type="button" onClick={() => refresh()} disabled={loading} className="btn-secondary inline-flex items-center gap-1.5">
            <KokoaIcon name="refresh" />{loading ? 'Refreshing…' : 'Refresh Metrics'}
          </button>
        </>
      } />
      {error ? <p role="alert" className="instance-notice">{error}{snapshot ? ' Showing the previous reading.' : ''}</p> : null}
      <div role="tabpanel" aria-label={TABS.find((tab) => tab.id === view).label} className="min-w-0 space-y-3">
        {!snapshot ? <p className="panel p-4 text-sm text-slate-600" role="status">{loading ? 'Loading metrics…' : 'Refresh to try again.'}</p> : (
          <>
            {view === 'traffic' ? <TrafficView stats={stats} /> : null}
            {view === 'capacity' ? <CapacityView data={data} /> : null}
            {view === 'response' ? (
              <div className="panel overflow-hidden admin-result">
                <ResponsePanel title="Last Metrics Response" data={snapshot.response} durationMs={snapshot.durationMs} workspace />
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

function TrafficView({ stats }) {
  const { service = {}, requests = {}, windows = {}, buckets = [] } = stats;
  return (
    <>
      <section className="panel stats-summary">
        <StatsGroup title="Request Activity" hint="Counters since this instance started.">
          <StatsValues values={[
            ['Requests', countLabel(requests.total)],
            ['In Flight', countLabel(requests.in_flight)],
            ['Errors', countLabel(requests.errors)],
            ['Avg. Latency', latencyLabel(requests.avg_latency_ms)]
          ]} />
          <DetailList items={[[ 'Max Latency', latencyLabel(requests.max_latency_ms) ]]} />
        </StatsGroup>
        <StatsGroup title="Instance" hint="Current server details.">
          <StatsValues values={[
            ['Uptime', service.uptime_seconds == null ? '—' : formatDurationSeconds(service.uptime_seconds)],
            ['Version', service.version || '—']
          ]} />
          <DetailList items={[
            ['Started', service.started_at ? formatTimestamp(service.started_at) : '—'],
            ['Hostname', service.hostname || '—'],
            ['Scope', stats.scope || 'instance']
          ]} />
        </StatsGroup>
      </section>

      <TrafficChart buckets={buckets} />
      <section className="panel overflow-hidden">
        <header className="panel-header"><h3>Recent Windows</h3><p>Request rates and latency by time window.</p></header>
        <div className="stats-table-scroll" role="region" aria-label="Recent traffic windows" tabIndex={0}>
          <table className="stats-table">
            <thead><tr>{['Window', 'Requests / Min', 'Requests', 'Reads', 'Writes', 'Admin', 'Errors', 'Avg. Latency'].map((label, index) => (
              <th key={label} scope="col" className={index ? 'text-right' : 'text-left'}>{label}</th>
            ))}</tr></thead>
            <tbody>{WINDOWS.map(([id, label]) => {
              const window = windows[id] || {};
              const cells = [
                window.requests_per_minute == null ? '—' : formatNumberDecimal(window.requests_per_minute),
                ...['requests', 'reads', 'writes', 'admin', 'errors'].map((key) => countLabel(window[key])),
                latencyLabel(window.avg_latency_ms)
              ];
              return <tr key={id}><th scope="row">{label}</th>{cells.map((value, index) => <td key={index} className="text-right">{value}</td>)}</tr>;
            })}</tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function CapacityView({ data }) {
  const { process_memory: memory = {}, write_queue: queue = {}, background = {} } = data || {};
  const items = Array.isArray(queue.items) ? queue.items : [];
  return (
    <>
      <section className="panel stats-summary">
        <StatsGroup title="Memory & Databases" hint="Memory used by the process and its current database load.">
          <StatsValues values={[
            ['Physical Memory', bytesLabel(memory.physical_bytes)],
            ['Virtual Memory', bytesLabel(memory.virtual_bytes)],
            ['Active Databases', countLabel(data?.active_db_count)]
          ]} />
          <DetailList items={[
            ['Active DB Limit', countLabel(data?.max_active_dbs)],
            ['Idle DB Close', secondsLabel(data?.db_idle_close_secs)]
          ]} />
        </StatsGroup>
        <StatsGroup title="Background Work" hint="Write queues and worker limits.">
          <StatsValues values={[
            ['Queued Writes', countLabel(queue.queued_total)],
            ['Job Concurrency', countLabel(background.job_worker_concurrency)],
            ['Sync Concurrency', countLabel(background.sync_concurrency)]
          ]} />
          <DetailList items={[
            ['Write Queue', queue.enabled == null ? '—' : queue.enabled ? 'Enabled' : 'Disabled'],
            ['Queue Capacity', countLabel(queue.capacity)],
            ['Queue Idle', secondsLabel(queue.idle_secs)]
          ]} />
        </StatsGroup>
      </section>
      <section className="panel overflow-hidden">
        <header className="panel-header">
          <h3>Write Queues by Database</h3>
          <p>{formatNumber(items.length)} active. Capacity is shown per database.</p>
        </header>
        {items.length ? <div className="divide-y divide-panel-line">{items.map((item) => <QueueRow key={item.db} item={item} />)}</div> : (
          <p className="p-4 text-sm text-slate-600">No active write queues right now.</p>
        )}
      </section>
    </>
  );
}

function DetailList({ items }) {
  return (
    <dl className="stats-footnote">
      {items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd className="[overflow-wrap:anywhere]">{value}</dd></div>)}
    </dl>
  );
}

function QueueRow({ item }) {
  const capacity = Number(item.capacity || 0);
  const queued = Number(item.queued || 0);
  return (
    <div className="system-queue-row">
      <div className="min-w-0 font-mono text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">{item.db}</div>
      <progress value={queued} max={capacity || 1} aria-label={`Queue usage for ${item.db}`} className="w-full accent-primary" />
      <span className="font-mono text-sm text-slate-700">{formatNumber(queued)} / {formatNumber(capacity)} queued</span>
    </div>
  );
}

function secondsLabel(value) {
  return value == null ? '—' : `${formatNumber(value)} s`;
}

function latencyLabel(value) {
  return value == null ? '—' : `${formatNumberDecimal(value)} ms`;
}

function TrafficChart({ buckets }) {
  const chartRef = useRef(null);
  useEffect(() => {
    const chart = chartRef.current;
    if (chart) chart.scrollLeft = chart.scrollWidth;
  }, []);

  const points = padBuckets(buckets, 60);
  const maxRequests = Math.max(4, ...points.map((item) => Number(item.requests || 0)));
  const totalRequests = points.reduce((sum, item) => sum + Number(item.requests || 0), 0);
  const totalErrors = points.reduce((sum, item) => sum + Number(item.errors || 0), 0);
  const width = 920;
  const height = 310;
  const plot = { left: 58, right: 18, top: 18, bottom: 52 };
  const plotWidth = width - plot.left - plot.right;
  const plotHeight = height - plot.top - plot.bottom;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    value: Math.round(maxRequests * ratio),
    y: plot.top + plotHeight - (ratio * plotHeight)
  }));
  const labelStep = Math.max(1, Math.ceil(points.length / 6));
  return (
    <section className="panel overflow-hidden">
      <header className="panel-header-row flex-wrap">
        <div>
          <h3>Traffic by Minute</h3>
          <p className="text-xs text-slate-500">Up to 60 minutes of activity. Red marks indicate errors.</p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded-full bg-slate-100 px-2 py-1 font-semibold text-slate-600">{formatNumber(totalRequests)} requests</span>
          <span className="rounded-full bg-rose-50 px-2 py-1 font-semibold text-rose-700">{formatNumber(totalErrors)} errors</span>
        </div>
      </header>
      <div ref={chartRef} className="system-traffic-chart" role="region" aria-label="Traffic chart" tabIndex={0}>
        <svg viewBox={`0 0 ${width} ${height}`} className="min-w-[560px] w-full" role="img" aria-label="Requests and errors by minute">
          <title>Requests and errors by minute</title>
          {yTicks.map((tick) => (
            <g key={tick.y}>
              <line x1={plot.left} x2={width - plot.right} y1={tick.y} y2={tick.y} stroke="var(--color-panel-line)" />
              <text x={plot.left - 10} y={tick.y + 4} textAnchor="end" fontSize="11" fill="var(--color-slate-600)">{formatNumber(tick.value)}</text>
            </g>
          ))}
          <line x1={plot.left} x2={width - plot.right} y1={plot.top + plotHeight} y2={plot.top + plotHeight} stroke="var(--color-slate-400)" />
          {points.map((item, idx) => {
            const requests = Number(item.requests || 0);
            const errors = Number(item.errors || 0);
            const slotWidth = plotWidth / points.length;
            const barWidth = Math.max(4, slotWidth - 3);
            const x = plot.left + (idx * slotWidth) + ((slotWidth - barWidth) / 2);
            const requestHeight = requests ? Math.max(3, (requests / maxRequests) * plotHeight) : 2;
            const errorHeight = errors ? Math.max(3, (errors / maxRequests) * plotHeight) : 0;
            const requestY = plot.top + plotHeight - requestHeight;
            return (
              <g key={`${item.ts || 'empty'}-${idx}`}>
                <title>{`${formatChartTime(item.ts)}: ${formatNumber(requests)} requests, ${formatNumber(errors)} errors, ${formatNumberDecimal(item.avg_latency_ms)}ms average latency`}</title>
                <rect x={x} y={requestY} width={barWidth} height={requestHeight} rx="2" fill={requests ? 'var(--color-primary)' : 'var(--color-panel-line)'} opacity={requests ? '0.82' : '1'} />
                {errorHeight ? <rect x={x} y={plot.top + plotHeight - errorHeight} width={barWidth} height={errorHeight} rx="2" fill="var(--color-danger)" opacity="0.9" /> : null}
                {idx % labelStep === 0 || idx === points.length - 1 ? (
                  <text x={x + (barWidth / 2)} y={height - 23} textAnchor="middle" fontSize="11" fill="var(--color-slate-600)">{formatChartAxis(item.ts, idx, points.length)}</text>
                ) : null}
              </g>
            );
          })}
          <text x="12" y={plot.top + (plotHeight / 2)} textAnchor="middle" fontSize="11" fill="var(--color-slate-600)" transform={`rotate(-90 12 ${plot.top + (plotHeight / 2)})`}>Requests</text>
          <text x={plot.left} y={height - 6} textAnchor="start" fontSize="11" fill="var(--color-slate-600)">Older</text>
          <text x={width - plot.right} y={height - 6} textAnchor="end" fontSize="11" fill="var(--color-slate-600)">Now</text>
        </svg>
      </div>
    </section>
  );
}

function padBuckets(buckets, count) {
  const normalized = buckets.slice(-count);
  const missing = Math.max(0, count - normalized.length);
  return [
    ...Array.from({ length: missing }, () => ({ requests: 0, errors: 0, avg_latency_ms: 0 })),
    ...normalized
  ];
}

function formatNumberDecimal(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return '0';
  return num >= 10 ? num.toFixed(0) : num.toFixed(1);
}

function formatDurationSeconds(value) {
  let seconds = Number(value || 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const days = Math.floor(seconds / 86400);
  seconds -= days * 86400;
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds = Math.floor(seconds - minutes * 60);
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!parts.length || seconds) parts.push(`${seconds}s`);
  return parts.slice(0, 3).join(' ');
}

function formatChartTime(value) {
  if (!value) return 'No traffic';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatChartAxis(value, index, total) {
  if (!value) return index === total - 1 ? 'Now' : '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
