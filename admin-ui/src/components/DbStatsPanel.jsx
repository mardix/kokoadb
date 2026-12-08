import { useState } from 'react';
import { formatNumber, formatTimestamp } from '../lib/format.js';
import { DataBrowserTabs } from './DataBrowserFrame.jsx';
import { countLabel, COUNTERS, DbSummaryMetrics, StatsGroup, StatsValues } from './DbSummaryMetrics.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';

const VIEWS = [
  { id: 'overview', label: 'Overview' },
  { id: 'inventory', label: 'Inventory' },
  { id: 'history', label: 'Snapshot History' }
];

export function DbStatsPanel({ dbInfo, namespaces, stats, dataCount, rollups, onRefresh, onSnapshot }) {
  const [view, setView] = useState('overview');
  const [busy, setBusy] = useState('');
  const documents = dataCount?.documents;
  const latest = rollups.at(-1);
  const previous = rollups.at(-2);

  async function run(action, callback) {
    setBusy(action);
    try {
      const response = await callback();
      if (response && action === 'snapshot') setView('history');
    } finally {
      setBusy('');
    }
  }

  return (
    <section aria-label="Database Statistics">
      <DataBrowserTabs
        label="Stats"
        tabs={VIEWS}
        active={view}
        onChange={setView}
        actions={
          <>
            <button type="button" onClick={() => run('refresh', onRefresh)} disabled={Boolean(busy)} className="btn-secondary inline-flex items-center gap-1.5">
              <KokoaIcon name="refresh" />{busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
            </button>
            <button type="button" onClick={() => run('snapshot', onSnapshot)} disabled={Boolean(busy)} className="btn-primary">
              {busy === 'snapshot' ? 'Saving…' : 'Snapshot Now'}
            </button>
          </>
        }
      />
      <div role="tabpanel" aria-label={VIEWS.find((item) => item.id === view).label} className="mt-3 space-y-3">
        {view === 'overview' ? (
          <div className="panel min-w-0 overflow-hidden">
            <DbSummaryMetrics dbInfo={dbInfo} namespaces={namespaces} stats={stats} dataCount={dataCount} />
          </div>
        ) : null}

        {view === 'inventory' ? (
          <>
            <section className="panel">
              <StatsGroup title="Stored Data" hint="Exact counts across KDB products and user-created SQLite tables.">
                <StatsValues values={[
                  ['Users', countLabel(dataCount?.users?.total)],
                  ['Active Users', countLabel(dataCount?.users?.active)],
                  ['Files', countLabel(dataCount?.files?.total)],
                  ['Metric Events', countLabel(dataCount?.metrics?.events)],
                  ['SQLite Rows', countLabel(dataCount?.tables?.total_rows)]
                ]} />
              </StatsGroup>
            </section>
            <div className="grid min-w-0 gap-3 lg:grid-cols-2">
              <InventoryTable
                title="Document Namespaces"
                headers={['Namespace', 'Live', 'Archived']}
                rows={(documents?.items ?? namespaces).map((item) => [
                  item.namespace ?? item.collection ?? item.name,
                  formatNumber(item.total ?? item.live_count ?? item.count),
                  formatNumber(item.archived ?? item.__kdb_archive_count ?? item.archive_count)
                ])}
                empty="No document namespaces to display."
              />
              <InventoryTable
                title="User-Created SQLite Tables"
                headers={['Table', 'Rows']}
                rows={(dataCount?.tables?.items || []).map((item) => [item.name, formatNumber(item.rows)])}
                empty="No user-created tables to display."
              />
            </div>
          </>
        ) : null}

        {view === 'history' ? (
          <>
            {previous && latest ? (
              <section className="panel">
                <StatsGroup title="Change Between Snapshots" hint={`${formatTimestamp(previous.ts)} to ${formatTimestamp(latest.ts)}`}>
                  <StatsValues values={COUNTERS.map(([label, key]) => {
                    const delta = Number(latest[key] ?? 0) - Number(previous[key] ?? 0);
                    return [label, `${delta > 0 ? '+' : ''}${formatNumber(delta)}`];
                  })} />
                </StatsGroup>
              </section>
            ) : null}
            <InventoryTable
              title="Saved Snapshots"
              description={`${rollups.length} shown (up to 50). Snapshot Now saves the live request counters to the database.`}
              headers={['Captured At', ...COUNTERS.map(([label]) => label), 'In Flight', 'Last Access']}
              rows={[...rollups].reverse().map((item) => [
                formatTimestamp(item.ts),
                ...COUNTERS.map(([, key]) => formatNumber(item[key])),
                formatNumber(item.in_flight),
                item.last_accessed_at ? formatTimestamp(item.last_accessed_at) : '—'
              ])}
              textColumns={[0, 6]}
              empty="No stats snapshots yet."
            />
          </>
        ) : null}
      </div>
    </section>
  );
}

function InventoryTable({ title, description, headers, rows, empty, textColumns = [0] }) {
  return (
    <section className="panel min-w-0 overflow-hidden">
      <div className="panel-header">
        <h3>{title}</h3>
        {description ? <p>{description}</p> : null}
      </div>
      {rows.length ? (
        <div role="region" aria-label={title} tabIndex={0} className="stats-table-scroll">
          <table className="stats-table">
            <thead>
              <tr>{headers.map((header, index) => <th key={header} scope="col" className={textColumns.includes(index) ? 'text-left' : 'text-right'}>{header}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`${row[0]}-${rowIndex}`}>
                  {row.map((cell, index) => index === 0
                    ? <th key={index} scope="row">{cell}</th>
                    : <td key={index} className={textColumns.includes(index) ? 'text-left' : 'text-right'}>{cell}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="p-4 text-sm text-slate-600">{empty}</p>}
    </section>
  );
}
