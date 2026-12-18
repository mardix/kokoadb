import { useState } from 'react';
import { bytesLabel, countLabel, DbSummaryMetrics, documentTotals } from './DbSummaryMetrics.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';

const TOOLS = [
  { id: 'query', icon: 'query', title: 'Query Console' },
  { id: 'stats', icon: 'stats', title: 'Database Stats' },
  { id: 'admin', icon: 'admin', title: 'Database Admin' }
];

export function DbOverviewPanel({ db, dbInfo, namespaces, stats, dataCount, onOpen, onRefresh }) {
  const [refreshing, setRefreshing] = useState(false);
  const { count, live } = documentTotals(dataCount?.documents, namespaces);
  const workspaces = [
    ['crud', 'data', 'DocumentDB', 'Browse namespaces, edit documents, and search with FTS5.', [
      ['Documents', countLabel(live)], ['Namespaces', countLabel(count)]
    ]],
    ['identity', 'identity', 'Identity', 'Manage users, sign-in providers, and account status.', [
      ['Users', countLabel(dataCount?.users?.total)], ['Active', countLabel(dataCount?.users?.active)]
    ]],
    ['files', 'files', 'Files', 'Browse file metadata, storage paths, and ownership.', [
      ['Files', countLabel(dataCount?.files?.total)], ['Stored Data', bytesLabel(dataCount?.files?.size_bytes)]
    ]],
    ['metrics', 'metrics', 'Metrics', 'Ingest metric events and query time-based aggregates.', [
      ['Events', countLabel(dataCount?.metrics?.events)]
    ]],
    ['streams', 'stream', 'Streams', 'Browse chat and activity timelines, including compacted history.', []],
    ['sqlite', 'sql', 'SQLiteDB', 'Browse tables, inspect schemas, and execute SQL.', [
      ['Tables', countLabel(dataCount?.tables?.count)], ['Rows', countLabel(dataCount?.tables?.total_rows)]
    ]]
  ];

  async function refresh() {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <section aria-label="Database Overview" className="min-w-0 space-y-5">
      <div className="panel min-w-0 overflow-hidden" aria-busy={refreshing}>
        <header className="db-overview-header">
          <div className="min-w-0">
            <p className="db-overview-eyebrow">Database Overview</p>
            <h2>{db}</h2>
          </div>
          <button type="button" onClick={refresh} disabled={refreshing} className="btn-secondary inline-flex shrink-0 items-center gap-1.5">
            <KokoaIcon name="refresh" />{refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </header>
        <DbSummaryMetrics dbInfo={dbInfo} namespaces={namespaces} stats={stats} dataCount={dataCount} />
      </div>

      <section aria-label="Workspaces">
        <div className="mb-3">
          <h3 className="stats-group-title">Workspaces</h3>
          <p className="mt-1 text-sm text-slate-600">Open a workspace for this database.</p>
        </div>
        <div className="db-overview-grid">
          {workspaces.map(([id, icon, title, description, items]) => (
            <button key={id} type="button" onClick={() => onOpen(id)} className="panel db-overview-card">
              <span className="db-overview-card-heading">
                <span className="db-overview-icon"><KokoaIcon name={icon} /></span>
                <span className="db-overview-card-title">{title}</span>
                <span aria-hidden="true" className="db-overview-arrow">→</span>
              </span>
              <span className="db-overview-card-description">{description}</span>
              <span className="db-overview-card-meta">
                {items.map(([label, value]) => (
                  <span key={label}>{label} <strong>{value}</strong></span>
                ))}
              </span>
            </button>
          ))}
          <nav aria-label="Database Tools" className="panel db-overview-tools">
            <h4 className="db-overview-card-title">Database Tools</h4>
            {TOOLS.map(({ id, icon, title }) => (
              <button key={id} type="button" onClick={() => onOpen(id)} className="db-overview-tool">
                <KokoaIcon name={icon} />
                <span>{title}</span>
                <span aria-hidden="true" className="db-overview-arrow">→</span>
              </button>
            ))}
          </nav>
        </div>
      </section>
    </section>
  );
}
