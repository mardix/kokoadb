import { useMemo, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { connectionEndpoint, normalizeBasePath } from '../lib/connectionProfiles.js';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import { InstanceHeader } from './InstanceHeader.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';

export function SettingsPanel() {
  const {
    settings, connections, activeConnectionId, updateConnectionSettings, switchConnection,
    createConnection, duplicateConnection, deleteConnection, testConnection, openDocs, showToast
  } = useAdmin();
  const [mode, setMode] = useState(connections.length ? 'edit' : 'new');
  const [edits, setEdits] = useState(null);
  const [newDraft, setNewDraft] = useState(() => newConnectionDraft(settings));
  const [testing, setTesting] = useState(false);
  const [lastTest, setLastTest] = useState(null);

  const creating = mode === 'new' || !connections.length;
  const savedDraft = useMemo(() => settingsToDraft(settings), [settings]);
  const draft = edits?.base === savedDraft ? edits.form : savedDraft;
  const form = creating ? newDraft : draft;
  const resolved = draftToSettings(form);
  const dirty = !sameConnectionDraft(draft, savedDraft);
  const canSave = Boolean(form.endpoint.trim()) && (creating || dirty);
  const testStatus = lastTest?.form === form ? lastTest.ok : null;
  const items = connections.map(({ id, settings: connection }) => ({
    id,
    label: connection.name || 'Connection',
    subtitle: connectionEndpoint(connection),
    icon: <KokoaIcon name="connection" />
  }));

  function update(field, value) {
    if (creating) setNewDraft((current) => ({ ...current, [field]: value }));
    else setEdits({ base: savedDraft, form: { ...draft, [field]: value } });
  }

  async function pingDraft() {
    setTesting(true);
    try {
      const response = await testConnection(resolved);
      setLastTest({ form, ok: Boolean(response) });
    } finally {
      setTesting(false);
    }
  }

  function save(event) {
    event.preventDefault();
    if (!canSave) return;
    if (creating) {
      createConnection(resolved);
      setNewDraft(newConnectionDraft(settings));
      setMode('edit');
    } else {
      updateConnectionSettings(activeConnectionId, resolved);
      setEdits(null);
      showToast('Connection saved');
    }
  }

  function selectConnection(id) {
    setEdits(null);
    setLastTest(null);
    setMode('edit');
    void switchConnection(id);
  }

  return (
    <section aria-label="Connections" className="space-y-3">
      <InstanceHeader
        title="Connections"
        icon="connection"
        description="Manage saved KDB hosts and their default database settings. Profiles are stored in this browser."
        showConnection={false}
        actions={<button type="button" onClick={openDocs} className="btn-secondary">Open Docs</button>}
      />
      <DataBrowserFrame
        label="Saved Connections"
        className="instance-admin-frame connection-frame"
        items={items}
        selected={creating ? '' : activeConnectionId}
        onSelect={selectConnection}
        showItemCount={false}
        searchable={connections.length > 0}
        searchPlaceholder="Search names or endpoints"
        emptyMessage={connections.length ? 'No connections match.' : 'No saved connections yet.'}
        actions={<button type="button" className="btn-primary" onClick={() => setMode('new')}>New Connection</button>}
      >
        <div className="admin-workspace-toolbar">
          <div>
            <h3>{creating ? 'New Connection' : settings.name || 'Edit Connection'}</h3>
            <p>{creating ? 'Enter the full KDB base URL, including its path.' : 'Edit how this browser connects to this host.'}</p>
          </div>
          {!creating ? (
            <div className="instance-page-actions">
              <button type="button" onClick={duplicateConnection} className="btn-secondary">Duplicate</button>
              <button type="button" disabled={connections.length < 2} title={connections.length < 2 ? 'Keep at least one saved connection' : undefined} onClick={() => {
                if (window.confirm(`Remove the saved connection "${settings.name || 'Connection'}" from this browser?`)) deleteConnection(activeConnectionId);
              }} className="btn-danger">Delete Connection</button>
            </div>
          ) : null}
        </div>
        <div className="admin-workspace-body">
          <form onSubmit={save} className="panel admin-group">
            <div className="panel-header-row">
              <div><h4>Endpoint & Access</h4><p>The access key stays in this browser and is not part of the URL.</p></div>
            </div>
            <div className="connection-form-section">
              <div className="admin-fields">
                <Field label="Connection Name" value={form.name} onChange={(value) => update('name', value)} placeholder="Local, Staging, Production" />
                <Field label="Access Key" type="password" value={form.accessKey} onChange={(value) => update('accessKey', value)} placeholder="Optional" />
                <Field label="KDB Endpoint" value={form.endpoint} onChange={(value) => update('endpoint', value)} placeholder="https://api.example.com/_/kdb" className="sm:col-span-2" />
              </div>
              <div className="connection-gateway-preview">
                <span>Resolved Gateway</span>
                <code>{form.endpoint.trim() ? `${connectionEndpoint(resolved)}/gateway` : '—'}</code>
              </div>
            </div>
            <div className="connection-form-section border-t border-panel-line">
              <div>
                <h4 className="stats-group-title">Workspace Defaults</h4>
                <p className="mt-1 text-sm text-slate-600">Used when no database or namespace is selected.</p>
              </div>
              <div className="admin-fields">
                <Field label="Default Database" value={form.db} onChange={(value) => update('db', value)} placeholder="projects/db01.main" />
                <Field label="Default Namespace" value={form.namespace} onChange={(value) => update('namespace', value)} placeholder="Optional" />
              </div>
            </div>
            <div className="connection-form-footer">
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={pingDraft} disabled={testing || !form.endpoint.trim()} className="btn-secondary">{testing ? 'Testing…' : 'Ping'}</button>
                <span role="status" className={testStatus === false ? 'text-sm text-danger' : 'text-sm text-slate-700'}>
                  {testStatus === true ? 'Ping successful' : testStatus === false ? 'Ping failed' : !creating ? dirty ? 'Unsaved changes' : 'Saved' : ''}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {creating ? (
                  <button type="button" onClick={() => setMode('edit')} disabled={!connections.length} className="btn-secondary">Cancel</button>
                ) : (
                  <button type="button" onClick={() => { setEdits(null); setLastTest(null); }} disabled={!dirty} className="btn-secondary">Reset</button>
                )}
                <button type="submit" disabled={!canSave} className="btn-primary">{creating ? 'Create Connection' : 'Save Changes'}</button>
              </div>
            </div>
          </form>
        </div>
      </DataBrowserFrame>
    </section>
  );
}
function newConnectionDraft(settings) {
  return {
    name: 'New Connection',
    endpoint: connectionEndpoint(settings),
    accessKey: '',
    db: 'projects/db01.main',
    namespace: ''
  };
}

export function Field({ label, value, onChange, placeholder, type = 'text', className = '', disabled = false, readOnly = false }) {
  return (
    <label className={`block ${className}`}>
      <span className="field-label">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        readOnly={readOnly}
        className={`field-input ${disabled || readOnly ? 'field-input-disabled' : ''}`}
      />
    </label>
  );
}

function settingsToDraft(settings) {
  return {
    name: settings.name || '',
    endpoint: connectionEndpoint(settings),
    accessKey: settings.accessKey || '',
    db: settings.db || '',
    namespace: settings.namespace || ''
  };
}

function draftToSettings(draft) {
  const parsed = parseEndpoint(draft.endpoint);
  return {
    name: draft.name || 'Connection',
    serverUrl: parsed.serverUrl,
    basePath: parsed.basePath,
    accessKey: draft.accessKey || '',
    db: draft.db || 'projects/db01.main',
    namespace: draft.namespace || ''
  };
}

function sameConnectionDraft(a, b) {
  return JSON.stringify(normalizeDraft(a)) === JSON.stringify(normalizeDraft(b));
}

function normalizeDraft(draft) {
  const settings = draftToSettings(draft);
  return {
    name: settings.name,
    endpoint: connectionEndpoint(settings),
    accessKey: settings.accessKey,
    db: settings.db,
    namespace: settings.namespace
  };
}

function parseEndpoint(value) {
  const raw = String(value || '').trim();
  try {
    const url = new URL(raw || 'http://localhost:6543/_/kdb');
    return {
      serverUrl: `${url.protocol}//${url.host}`,
      basePath: normalizeBasePath(url.pathname)
    };
  } catch (_) {
    const clean = raw.replace(/\/+$/, '');
    const marker = clean.indexOf('/_/');
    if (marker > 0) {
      return {
        serverUrl: clean.slice(0, marker),
        basePath: normalizeBasePath(clean.slice(marker))
      };
    }
    return { serverUrl: clean || 'http://localhost:6543', basePath: '/_/kdb' };
  }
}
