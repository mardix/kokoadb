import { useRef, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { titleFromAlias } from '../lib/format.js';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import { InstanceHeader } from './InstanceHeader.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';
import { Field } from './SettingsPanel.jsx';
import { SystemCatalogPanel } from './SystemCatalogPanel.jsx';
import { SystemStoragePanel } from './SystemStoragePanel.jsx';

const SECTIONS = [
  { id: 'inventory', label: 'Inventory', icon: 'database', description: 'Find databases and inspect the available gateway operations.' },
  { id: 'databases', label: 'Database Helpers', icon: 'data', description: 'Check or create a database without opening its workspace.' },
  { id: 'catalog', label: 'System Catalog', icon: 'stats', description: 'Inspect inventory, historical snapshots, and catalog events.' },
  { id: 'storage', label: 'Storage', icon: 'folder', description: 'Inspect where this instance stores data locally and on S3.' },
  { id: 'cleanup', label: 'Maintenance', icon: 'admin', description: 'Remove stale temporary artifacts from this instance.' }
];

export function GlobalAdminPanel({ setPage }) {
  const { connectionStorageKey } = useAdmin();
  return <GlobalAdminWorkspace key={connectionStorageKey} setPage={setPage} />;
}

function GlobalAdminWorkspace({ setPage }) {
  const { gateway, runStatusCall, showToast, ping, openDocs } = useAdmin();
  const [dbName, setDbName] = useState('');
  const [cleanupSecs, setCleanupSecs] = useState('600');
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState('');
  const [view, setView] = useState('inventory');
  const resultRef = useRef(null);
  const section = SECTIONS.find((item) => item.id === view);
  const showResult = ['inventory', 'databases', 'cleanup'].includes(view);
  const seconds = Number(cleanupSecs || 600);

  async function run(body, message) {
    const label = titleFromAlias(body.operation);
    const start = performance.now();
    let failure;
    setRunning(label);
    try {
      const response = await runStatusCall(async () => {
        try {
          return await gateway(body);
        } catch (error) {
          failure = { status: 'error', message: error.message || 'Request failed' };
          throw error;
        }
      });
      setResult({ label, response: response ?? failure, durationMs: performance.now() - start });
      if (response && message) showToast(message);
    } finally {
      setRunning('');
    }
  }

  function inventoryAction(operation) {
    return run({ operation, payload: {} });
  }

  function dbAction(operation, message) {
    return run({ db: dbName.trim(), operation, payload: {} }, message);
  }

  return (
    <section aria-label="System Admin" className="space-y-3">
      <InstanceHeader
        title="System Admin"
        icon="admin"
        description="Manage this instance, its databases, and its storage."
        actions={
          <>
            <button type="button" className="btn-secondary" onClick={ping}>Ping</button>
            <button type="button" className="btn-secondary" onClick={openDocs}>Open Docs</button>
            <button type="button" className="btn-secondary" onClick={() => setPage('metrics')}>System Metrics</button>
          </>
        }
      />
      <DataBrowserFrame
        label="Admin Sections"
        className="admin-workspace instance-admin-frame"
        items={SECTIONS.map((item) => ({ ...item, icon: <KokoaIcon name={item.icon} /> }))}
        selected={view}
        onSelect={setView}
        showItemCount={false}
        searchable={false}
      >
        <div className="admin-workspace-toolbar">
          <div><h3>{section.label}</h3><p>{section.description}</p></div>
          {showResult && result ? <button type="button" className="btn-secondary" onClick={() => resultRef.current?.focus()}>View Last Result</button> : null}
        </div>
        <div className="admin-workspace-body">
          {view === 'catalog' ? <SystemCatalogPanel /> : null}
          {view === 'storage' ? <SystemStoragePanel /> : null}
          {showResult ? (
            <>
              <fieldset disabled={Boolean(running)} className="admin-workspace-tools">
                {view === 'inventory' ? (
                  <section className="panel admin-group">
                    <div className="panel-header-row"><h4>Discovery</h4></div>
                    <AdminAction label="List All Databases" detail="Discover loaded, local, and remote-known databases." onRun={() => inventoryAction('list_all_dbs')} />
                    <AdminAction label="List Loaded Databases" detail="Show databases currently open on this instance." onRun={() => inventoryAction('list_dbs')} />
                    <AdminAction label="List Commands" detail="Show all supported gateway operation names." onRun={() => inventoryAction('list_commands')} />
                  </section>
                ) : null}
                {view === 'databases' ? (
                  <section className="panel admin-group">
                    <div className="panel-header-row"><h4>Database Path</h4></div>
                    <div className="admin-form">
                      <Field label="Database Path" value={dbName} onChange={setDbName} placeholder="tenant/app.main" />
                      <div className="admin-form-footer">
                        <button type="button" disabled={!dbName.trim()} onClick={() => dbAction('db_exists')} className="btn-secondary">Check If Exists</button>
                        <button type="button" disabled={!dbName.trim()} onClick={() => dbAction('create_db', 'Database created')} className="btn-primary">Create Database</button>
                      </div>
                    </div>
                  </section>
                ) : null}
                {view === 'cleanup' ? (
                  <section className="panel admin-group admin-group-danger">
                    <div className="panel-header-row"><h4>Temporary Artifacts</h4></div>
                    <div className="admin-form">
                      <Field label="Older Than (Seconds)" type="number" value={cleanupSecs} onChange={setCleanupSecs} placeholder="600" />
                      <div className="admin-form-footer">
                        <p>Only temporary artifacts older than this threshold are removed.</p>
                        <button type="button" disabled={!Number.isSafeInteger(seconds) || seconds < 0} className="btn-danger" onClick={() => {
                          if (window.confirm(`Remove temporary artifacts older than ${seconds} seconds?`)) {
                            void run({ operation: 'cleanup_temp_artifacts', payload: { older_than_secs: seconds } }, 'Temporary artifact cleanup completed');
                          }
                        }}>Clean Up Temporary Artifacts</button>
                      </div>
                    </div>
                  </section>
                ) : null}
              </fieldset>

              <p role="status" className={running ? 'text-sm text-slate-700' : 'sr-only'}>{running ? `Running ${running}…` : result ? `${result.label} ${result.response?.status === 'error' ? 'failed' : 'finished'}.` : ''}</p>
              {result ? (
                <div ref={resultRef} tabIndex={-1} className="admin-result">
                  <ResponsePanel title={`Last Result: ${result.label}`} data={result.response} durationMs={result.durationMs} workspace />
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </DataBrowserFrame>
    </section>
  );
}

function AdminAction({ label, detail, onRun }) {
  return (
    <div className="admin-action">
      <p>{detail}</p>
      <button type="button" onClick={onRun} className="btn-secondary">{label}</button>
    </div>
  );
}
