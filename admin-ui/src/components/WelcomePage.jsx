import { useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { connectionEndpoint } from '../lib/connectionProfiles.js';
import { KokoaIcon } from './KokoaIcon.jsx';

const TOOLS = [
  { page: 'metrics', title: 'System Metrics', icon: 'metrics', description: 'See uptime, traffic, memory, and write queues on the active instance.' },
  { page: 'admin', title: 'System Admin', icon: 'admin', description: 'Discover databases and manage instance storage, the system catalog, and maintenance.' }
];

export function WelcomePage({ setPage }) {
  const { connections, activeConnectionId, switchConnection, clearLocalData } = useAdmin();
  const [connectingId, setConnectingId] = useState('');
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const visibleConnections = connections.filter(({ settings }) =>
    `${settings.name || 'Connection'} ${connectionEndpoint(settings)}`.toLowerCase().includes(term)
  );

  async function connect(id) {
    setConnectingId(id);
    try {
      if (await switchConnection(id)) setPage('crud');
    } finally {
      setConnectingId('');
    }
  }

  return (
    <section aria-label="KDB Home" className="min-w-0 space-y-5">
      <header className="panel instance-page-header">
        <div className="instance-page-identity">
          <img src="./favicon.svg" alt="" className="size-11 shrink-0 rounded-md" />
          <div className="min-w-0">
            <h1>KDB Console</h1>
            <p>{connections.length
              ? 'Choose a saved host to browse its databases and open a workspace.'
              : 'Save a connection to browse databases and work with documents, identities, files, metrics, and SQL.'}</p>
          </div>
        </div>
        <div className="instance-page-actions">
          <button type="button" onClick={() => setPage('settings')} className="btn-primary">
            {connections.length ? 'Manage Connections' : 'Set Up Connection'}
          </button>
        </div>
      </header>

      <section aria-label="Saved Connections" className="panel overflow-hidden">
        <div className="panel-header-row flex-wrap bg-primary-soft">
          <div>
            <h2>Saved Connections</h2>
            <p>{connections.length ? 'KDB checks the host before opening its database list.' : 'There are no saved hosts in this browser.'}</p>
          </div>
          {connections.length ? (
            <label className="instance-connection-search">
              <span className="sr-only">Search Saved Connections</span>
              <input value={search} onChange={(event) => setSearch(event.target.value)} className="field-input" placeholder="Search names or endpoints" />
            </label>
          ) : null}
        </div>
        {visibleConnections.length ? (
          <div className="divide-y divide-panel-line">
            {visibleConnections.map(({ id, settings, createdAt }) => {
              const current = id === activeConnectionId;
              const endpoint = connectionEndpoint(settings);
              return (
                <div key={id} className="home-connection-row">
                  <span className="db-overview-icon"><KokoaIcon name="connection" /></span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-semibold text-slate-950 [overflow-wrap:anywhere]">{settings.name || 'Connection'}</h3>
                      {current ? <span className="badge badge-muted">Current</span> : null}
                    </div>
                    <code className="home-connection-endpoint" title={endpoint}>{endpoint}</code>
                  </div>
                  <span className="home-connection-date">Added {formatConnectionDate(createdAt)}</span>
                  <button type="button" onClick={() => connect(id)} disabled={Boolean(connectingId)} className={current ? 'btn-primary' : 'btn-secondary'}>
                    {id === connectingId ? 'Opening…' : current ? 'Open' : 'Connect'}
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="px-4 py-5 text-sm text-slate-700" role="status">
            {connections.length ? 'No connections match that search.' : 'Use Set Up Connection to add a KDB endpoint. Include an access key if the server requires one.'}
          </div>
        )}
        {term ? <p className="border-t border-panel-line px-4 py-2.5 text-xs text-slate-600">{visibleConnections.length} of {connections.length} saved connections</p> : null}
      </section>

      <section aria-label="Instance Tools">
        <h2 className="stats-group-title">Instance Tools</h2>
        <p className="mt-1 mb-3 text-sm text-slate-600">Inspect or manage the connected server.</p>
        <div className="home-tools-grid">
          {TOOLS.map(({ page, title, icon, description }) => (
            <button key={page} type="button" onClick={() => setPage(page)} className="panel db-overview-card">
              <span className="db-overview-card-heading">
                <span className="db-overview-icon"><KokoaIcon name={icon} /></span>
                <span className="db-overview-card-title">{title}</span>
                <span className="db-overview-arrow" aria-hidden="true">→</span>
              </span>
              <span className="db-overview-card-description mb-0">{description}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="panel home-local-data">
        <div>
          <h2 className="stats-group-title">Local Console Data</h2>
          <p className="mt-1 text-sm text-slate-600">Immediately clears saved hosts, cached inventories, request history, and preferences from this browser. Server data is not affected.</p>
        </div>
        <button type="button" onClick={() => { clearLocalData(); setSearch(''); setPage('home'); }} className="btn-danger">Clear Local Data</button>
      </section>
    </section>
  );
}

function formatConnectionDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return 'unknown';
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}
