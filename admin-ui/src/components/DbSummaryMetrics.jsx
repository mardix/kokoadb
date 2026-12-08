import { formatBytes, formatNumber, formatTimestamp } from '../lib/format.js';

export const COUNTERS = [
  ['Requests', 'requests_total'],
  ['Reads', 'reads_total'],
  ['Writes', 'writes_total'],
  ['Errors', 'errors_total']
];

export function DbSummaryMetrics({ dbInfo, namespaces, stats, dataCount }) {
  const { count, live, archived, liveBytes } = documentTotals(dataCount?.documents, namespaces);
  const onDisk = dbInfo?.local_size_bytes ?? (dbInfo?.on_local ? dbInfo.size_bytes : null);
  const errors = stats?.errors_total;
  const requests = stats?.requests_total;
  const errorRate = errors != null && requests != null
    ? (requests > 0 ? `${((errors / requests) * 100).toFixed(1)}%` : '0%')
    : '—';
  const storage = [dbInfo?.on_local && 'Local', dbInfo?.on_s3 && 'S3'].filter(Boolean).join(' + ');

  return (
    <div className="stats-summary">
      <StatsGroup title="Storage & Documents" hint="Current database inventory">
        <StatsValues values={[
          ['Namespaces', countLabel(count)],
          ['Live Documents', countLabel(live)],
          ['Archived Documents', countLabel(archived)],
          ['On Disk', bytesLabel(onDisk)]
        ]} />
        <StatsFootnote items={[
          ['Live Data', bytesLabel(liveBytes)],
          ['Runtime', dbInfo?.loaded == null ? '—' : dbInfo.loaded ? 'Loaded' : 'Not Loaded'],
          ['Storage', storage || (dbInfo ? 'Unavailable' : '—')]
        ]} />
      </StatsGroup>
      <StatsGroup title="Request Activity" hint="Live counters for this instance">
        <StatsValues values={COUNTERS.map(([label, key]) => [label, countLabel(stats?.[key])])} />
        <StatsFootnote items={[
          ['In Flight', countLabel(stats?.in_flight)],
          ['Error Rate', errorRate],
          ['Last Access', stats?.last_accessed_at ? formatTimestamp(stats.last_accessed_at) : '—']
        ]} />
      </StatsGroup>
    </div>
  );
}

export function StatsGroup({ title, hint, children }) {
  return (
    <section className="stats-group">
      <h3 className="stats-group-title">{title}</h3>
      <p className="mt-1 text-sm text-slate-600">{hint}</p>
      {children}
    </section>
  );
}

export function StatsValues({ values }) {
  return (
    <dl className="stats-values">
      {values.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function StatsFootnote({ items }) {
  return (
    <dl className="stats-footnote">
      {items.map(([label, value]) => (
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

export function documentTotals(documents, namespaces) {
  const sum = (key, fallback) => namespaces?.reduce((total, item) => total + Number(item[key] ?? item[fallback] ?? 0), 0);
  return {
    count: documents?.namespaces ?? namespaces?.length,
    live: documents?.total ?? sum('live_count', 'count'),
    archived: documents?.archived ?? sum('__kdb_archive_count', 'archive_count'),
    liveBytes: documents?.size_bytes ?? sum('live_bytes', 'size_bytes')
  };
}

export function countLabel(value) {
  return value == null ? '—' : formatNumber(value);
}

export function bytesLabel(value) {
  return value == null ? '—' : formatBytes(value);
}
