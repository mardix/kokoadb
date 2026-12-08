import { useRef, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { uploadPresignedFile } from '../lib/api.js';
import { cleanPayload, formatNumber, titleFromAlias } from '../lib/format.js';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import { Field } from './SettingsPanel.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';
import { SqlConnectionPanel } from './SqlConnectionPanel.jsx';

const SECTIONS = [
  { id: 'maintenance', label: 'Maintenance', icon: 'admin', description: 'Run cleanup, reclaim disk space, and refresh derived statistics.' },
  { id: 'storage', label: 'Storage & Snapshots', icon: 'database', description: 'Inspect local and S3 storage, manage snapshots, and sync the database.' },
  { id: 'backups', label: 'Backups & Downloads', icon: 'folder', description: 'Create backups and download stored artifacts.' },
  { id: 'transfer', label: 'Import & Export', icon: 'files', description: 'Move documents in or out using JSONL background jobs.' },
  { id: 'jobs', label: 'Jobs', icon: 'stats', description: 'Inspect the status of recent background work for this database.' },
  { id: 'indexes', label: 'Indexes & Search', icon: 'search', description: 'Inspect document indexes and manage full-text search (FTS).' },
  { id: 'sql', label: 'External SQL', icon: 'connection', description: 'Connect a read-only SQL client to this database.' },
  { id: 'danger', label: 'Danger Zone', icon: 'admin', description: 'Permanently remove this database from the live inventory.' }
];

const JOB_TYPES = [
  ['', 'All Job Types'],
  ['import_jsonl', 'JSONL Imports'],
  ['export_jsonl', 'JSONL Exports'],
  ['create_backup', 'Backups']
];

export function DbAdminPanel({ db, namespaces, onRefreshNamespaces, onDeleted }) {
  const { gateway, runStatusCall, showToast } = useAdmin();
  const [sectionId, setSectionId] = useState(SECTIONS[0].id);
  const [jobType, setJobType] = useState('');
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState('');
  const resultRef = useRef(null);
  const [backupTag, setBackupTag] = useState('');
  const [importForm, setImportForm] = useState({ namespace: '', source_path: '', source_hash: '', on_conflict: 'error', ignore_input_id: false, allow_system_timestamps: false });
  const [importFile, setImportFile] = useState(null);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [exportForm, setExportForm] = useState({ namespace: '', target_path: '', compress: true, include_system_timestamps: true, include_archive: false });
  const [downloadForm, setDownloadForm] = useState({ type: 'export', id: '', latest: false });
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const section = SECTIONS.find((item) => item.id === sectionId);
  const busy = Boolean(running) || uploading;

  async function runDbOperation(operation, payload = {}, successMessage = '', requestPatch = {}) {
    const startedAt = performance.now();
    const label = titleFromAlias(operation);
    let failure;
    setRunning(label);
    try {
      const data = await runStatusCall(async () => {
        try {
          return await gateway({ db, operation, ...requestPatch, payload: cleanPayload(payload) });
        } catch (error) {
          failure = { status: 'error', message: error.message || 'Request failed' };
          throw error;
        }
      });
      setResult({ label, data: data ?? failure, durationMs: performance.now() - startedAt });
      if (data?.status === 'success' && successMessage) showToast(successMessage);
      return data;
    } finally {
      setRunning('');
    }
  }

  function updateImport(patch) {
    setImportForm((prev) => ({ ...prev, ...patch }));
  }

  function updateExport(patch) {
    setExportForm((prev) => ({ ...prev, ...patch }));
  }

  async function uploadAndImport() {
    if (!importForm.namespace || !importFile) {
      showToast('Namespace and a .jsonl or .jsonl.zst file are required', true);
      return;
    }
    if (!importFile.name.endsWith('.jsonl') && !importFile.name.endsWith('.jsonl.zst')) {
      showToast('Upload file must end with .jsonl or .jsonl.zst', true);
      return;
    }

    setUploading(true);
    setUploadProgress(0);
    try {
      const contentType = importFile.type || (importFile.name.endsWith('.zst') ? 'application/zstd' : 'application/x-ndjson');
      const signed = await runDbOperation('create_import_upload_url', {
        filename: importFile.name,
        content_type: contentType,
        source_hash: importForm.source_hash || undefined,
        expires_in: 900
      });
      const upload = signed?.data;
      if (!upload?.upload_url || !upload?.source_path) return;

      const uploaded = await runStatusCall(() => uploadPresignedFile({
        uploadUrl: upload.upload_url,
        method: upload.method,
        headers: upload.required_headers,
        file: importFile,
        onProgress: setUploadProgress
      }));
      if (!uploaded) return;

      updateImport({ source_path: upload.source_path });
      await runDbOperation(
        'import_jsonl',
        importPayload({ ...importForm, source_path: upload.source_path }),
        'Upload completed and import job created',
        { namespace: importForm.namespace }
      );
    } finally {
      setUploading(false);
    }
  }

  async function downloadArtifact() {
    const payload = { type: downloadForm.type, expires_in: 300 };
    if (downloadForm.type === 'export') payload.job_id = downloadForm.id;
    if (downloadForm.type === 'backup') payload.backup_id = downloadForm.id;
    if (downloadForm.type === 'snapshot') {
      if (downloadForm.latest) payload.latest = true;
      else payload.snapshot_id = downloadForm.id;
    }
    if (!downloadForm.latest && !downloadForm.id.trim()) {
      showToast(`${downloadForm.type === 'export' ? 'Job' : downloadForm.type === 'backup' ? 'Backup' : 'Snapshot'} ID is required`, true);
      return;
    }
    const response = await runDbOperation('create_download_url', payload, 'Download URL created');
    const artifact = response?.data;
    if (!artifact?.download_url) return;
    const link = document.createElement('a');
    link.href = artifact.download_url;
    link.download = artifact.filename || '';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  async function deleteDatabase() {
    if (deleteConfirmation !== db) {
      showToast('Enter the exact database path to confirm deletion', true);
      return;
    }
    if (!window.confirm(`Archive, back up, and permanently delete ${db}?`)) return;
    const result = await runDbOperation('delete_db', {}, 'Database archived and deleted');
    if (result?.status === 'success') onDeleted?.(db);
  }

  return (
    <DataBrowserFrame
      label="Database Admin"
      className="admin-workspace"
      items={SECTIONS.map((item) => ({ ...item, icon: <KokoaIcon name={item.icon} /> }))}
      selected={sectionId}
      onSelect={setSectionId}
      showItemCount={false}
      searchable={false}
    >
      <header className="admin-workspace-toolbar">
        <div>
          <h3>{section.label}</h3>
          <p>{section.description}</p>
        </div>
        {result ? (
          <button type="button" onClick={() => resultRef.current?.focus()} className="btn-secondary">View Last Result</button>
        ) : null}
      </header>
      <div className="admin-workspace-body">
        <fieldset disabled={busy} className="admin-workspace-tools">
          {sectionId === 'maintenance' ? (
            <AdminGroup title="Database Upkeep" actions={
              <button type="button" onClick={onRefreshNamespaces} className="btn-secondary inline-flex items-center gap-1.5">
                <KokoaIcon name="refresh" />Refresh Namespaces
              </button>
            } description={`${formatNumber(namespaces.length)} namespaces loaded in the console`}>
              <AdminAction label="Reap Database" description="Process expired documents and archived records now." onRun={() => runDbOperation('reap_db', {}, 'Reaper executed')} />
              <AdminAction label="Vacuum Database" description="Queue SQLite compaction to reclaim unused space." onRun={() => runDbOperation('vacuum_db', {}, 'Vacuum queued')} />
              <AdminAction label="Recompute Stats" description="Queue a refresh of stored namespace statistics for this database." onRun={() => runDbOperation('recompute_stats', {}, 'Stats recompute queued')} />
            </AdminGroup>
          ) : null}

          {sectionId === 'storage' ? (
            <>
              <AdminGroup title="Storage & Synchronization">
                <AdminAction label="Sync Status" description="Inspect the manifest and snapshot status." onRun={() => runDbOperation('get_sync_status')} />
                <AdminAction label="Verify Database" description="Check local and remote database artifacts." onRun={() => runDbOperation('verify_db')} />
                <AdminAction label="Sync Database" description="Request a forced snapshot and manifest sync." onRun={() => runDbOperation('sync_db', {}, 'Sync requested')} />
                <AdminAction label="Compact WAL" description="Compact the manifest's write-ahead log segment list." onRun={() => runDbOperation('compact_wal')} />
                <AdminAction label="Load Database" description="Load the database in storage-backed mode." onRun={() => runDbOperation('load_db')} />
                <AdminAction label="Offload Database" description="Flush pending changes, close the database, and remove its local files." danger onRun={() => {
                  if (window.confirm(`Offload ${db} and remove its local files?`)) return runDbOperation('offload_db', {}, 'Offload requested');
                }} />
              </AdminGroup>
              <AdminGroup title="Database Snapshots">
                <AdminAction label="List Snapshots" description="Show available versions and their IDs." onRun={() => runDbOperation('list_snapshots')} />
                <AdminAction label="Create Snapshot" description="Create a new versioned storage snapshot." onRun={() => runDbOperation('create_snapshot', {}, 'Snapshot requested')} />
                <AdminAction label="Restore Snapshot" description="Restore the current storage snapshot. Use Query to restore a specific snapshot ID." danger onRun={() => {
                  if (window.confirm(`Restore the current storage snapshot for ${db}?`)) return runDbOperation('restore_snapshot', {}, 'Restore requested');
                }} />
              </AdminGroup>
            </>
          ) : null}

          {sectionId === 'backups' ? (
            <div className="admin-workspace-grid">
              <AdminGroup
                title="Point-in-Time Backups"
                description="Give a backup an optional tag so you can find it later."
                actions={<button type="button" onClick={() => runDbOperation('list_backups', { limit: 50 })} className="btn-secondary">List Backups</button>}
              >
                <div className="admin-form">
                  <Field label="Backup Tag (Optional)" value={backupTag} onChange={setBackupTag} placeholder="before-migration" />
                  <div className="admin-form-footer">
                    <button type="button" onClick={() => runDbOperation('create_backup', backupTag ? { backup_tag: backupTag } : {}, 'Backup job created')} className="btn-primary">Create Backup</button>
                  </div>
                </div>
              </AdminGroup>
              <AdminGroup title="Artifact Downloads" description="Download completed exports, backups, or snapshots directly from S3.">
                <div className="admin-form">
                  <div className="admin-fields">
                    <AdminSelect label="Artifact Type" value={downloadForm.type} onChange={(type) => setDownloadForm({ type, id: '', latest: false })} options={[
                      ['export', 'Export'], ['backup', 'Backup'], ['snapshot', 'Snapshot']
                    ]} />
                    <Field
                      label={downloadForm.type === 'export' ? 'Export Job ID' : downloadForm.type === 'backup' ? 'Backup ID' : 'Snapshot ID'}
                      value={downloadForm.id}
                      onChange={(id) => setDownloadForm((previous) => ({ ...previous, id }))}
                      disabled={downloadForm.latest}
                      placeholder="Paste the catalog ID"
                    />
                  </div>
                  {downloadForm.type === 'snapshot' ? <AdminCheckbox label="Use Current Snapshot" checked={downloadForm.latest} onChange={(latest) => setDownloadForm((previous) => ({ ...previous, latest }))} /> : null}
                  <div className="admin-form-footer">
                    <p>The signed link expires after five minutes.</p>
                    <button type="button" onClick={downloadArtifact} disabled={!downloadForm.latest && !downloadForm.id.trim()} className="btn-primary">Download</button>
                  </div>
                </div>
              </AdminGroup>
            </div>
          ) : null}

          <div hidden={sectionId !== 'transfer'} className={sectionId === 'transfer' ? 'admin-workspace-grid' : undefined}>
            <AdminGroup title="Import JSONL" description="Import from an existing path, or upload a JSONL file directly to S3.">
              <div className="admin-form">
                <div className="admin-fields">
                  <Field label="Namespace" value={importForm.namespace} onChange={(namespace) => updateImport({ namespace })} placeholder="users" />
                  <AdminSelect label="On Conflict" value={importForm.on_conflict} onChange={(on_conflict) => updateImport({ on_conflict })} options={[
                    ['error', 'Error'], ['skip', 'Skip'], ['replace', 'Replace'], ['merge', 'Merge']
                  ]} />
                </div>
                <Field label="Source Hash (Optional)" value={importForm.source_hash} onChange={(source_hash) => updateImport({ source_hash })} placeholder="Client-generated content identity" />
                <div className="admin-checkboxes">
                  <AdminCheckbox label="Ignore Input IDs" checked={importForm.ignore_input_id} onChange={(ignore_input_id) => updateImport({ ignore_input_id })} />
                  <AdminCheckbox label="Allow System Timestamps" checked={importForm.allow_system_timestamps} onChange={(allow_system_timestamps) => updateImport({ allow_system_timestamps })} />
                </div>
                <div className="admin-transfer-source">
                  <Field label="Existing Source Path" value={importForm.source_path} onChange={(source_path) => updateImport({ source_path })} placeholder="/imports/data.jsonl or s3://bucket/file" />
                  <div className="admin-form-footer">
                    <button type="button" disabled={!importForm.namespace.trim() || !importForm.source_path.trim()} onClick={() => runDbOperation('import_jsonl', importPayload(importForm), 'Import job created', { namespace: importForm.namespace })} className="btn-primary">Start Import</button>
                  </div>
                </div>
                <div className="admin-transfer-source">
                  <label className="block">
                    <span className="field-label">Upload to S3</span>
                    <input
                      type="file"
                      accept=".jsonl,.jsonl.zst,application/x-ndjson,application/zstd"
                      onChange={(event) => {
                        setImportFile(event.target.files?.[0] || null);
                        setUploadProgress(null);
                      }}
                      className="field-input file:mr-3 file:rounded file:border-0 file:bg-slate-100 file:px-3 file:py-1 file:text-sm file:font-semibold file:text-slate-700 hover:file:bg-slate-200"
                    />
                  </label>
                  {uploading ? (
                    <label className="block text-sm text-slate-700">
                      Upload Progress: {uploadProgress ?? 0}%
                      <progress className="mt-1 block w-full accent-primary" value={uploadProgress ?? 0} max={100} />
                    </label>
                  ) : null}
                  <div className="admin-form-footer">
                    <p>Accepts .jsonl or .jsonl.zst.</p>
                    <button type="button" disabled={!importFile || !importForm.namespace.trim()} onClick={uploadAndImport} className="btn-secondary">
                      {uploading ? 'Uploading…' : 'Upload & Start Import'}
                    </button>
                  </div>
                </div>
              </div>
            </AdminGroup>
            <AdminGroup title="Export JSONL" description="Create a background job for one namespace or for all documents.">
              <div className="admin-form">
                <Field label="Namespace (Optional)" value={exportForm.namespace} onChange={(namespace) => updateExport({ namespace })} placeholder="Leave blank to export all namespaces" />
                <Field label="Target Path (Optional)" value={exportForm.target_path} onChange={(target_path) => updateExport({ target_path })} placeholder="/exports/users or s3://bucket/path" />
                <div className="admin-checkboxes">
                  <AdminCheckbox label="Compress as .zst" checked={exportForm.compress} onChange={(compress) => updateExport({ compress })} />
                  <AdminCheckbox label="Include System Timestamps" checked={exportForm.include_system_timestamps} onChange={(include_system_timestamps) => updateExport({ include_system_timestamps })} />
                  <AdminCheckbox label="Include Archived Documents" checked={exportForm.include_archive} onChange={(include_archive) => updateExport({ include_archive })} />
                </div>
                <div className="admin-form-footer">
                  <button type="button" onClick={() => runDbOperation('export_jsonl', exportPayload(exportForm), 'Export job created', exportForm.namespace ? { namespace: exportForm.namespace } : {})} className="btn-primary">Start Export</button>
                </div>
              </div>
            </AdminGroup>
          </div>

          {sectionId === 'jobs' ? (
            <AdminGroup title="Recent Jobs" description="Show up to 50 jobs. Run again to check for updated statuses.">
              <div className="admin-form admin-fields sm:items-end">
                <AdminSelect label="Job Type" value={jobType} onChange={setJobType} options={JOB_TYPES} />
                <button type="button" onClick={() => runDbOperation('list_jobs', { job_type: jobType, limit: 50 })} className="btn-primary sm:justify-self-start">List Jobs</button>
              </div>
            </AdminGroup>
          ) : null}

          {sectionId === 'indexes' ? (
            <AdminGroup title="Document Indexes & FTS5">
              <AdminAction label="List Indexes" description="Inspect manually created and automatically managed indexes." onRun={() => runDbOperation('list_indexes')} />
              <AdminAction label="Get System Config" description="Inspect database settings, including whether FTS access is enabled." onRun={() => runDbOperation('get_system_config')} />
              <AdminAction label="Enable FTS Access" description="Allow full-text queries for this database without rebuilding the index." onRun={() => runDbOperation('enable_fts_index', { enable: true }, 'FTS access enabled')} />
              <AdminAction label="Disable FTS Access" description="Block full-text queries without dropping the index." onRun={() => runDbOperation('enable_fts_index', { enable: false }, 'FTS access disabled')} />
              <AdminAction label="Reindex FTS" description="Queue a full-text index rebuild and backfill." onRun={() => runDbOperation('reindex_fts', {}, 'FTS reindex queued')} />
              <AdminAction label="Drop FTS Index" description="Queue removal of the full-text index." danger onRun={() => {
                if (window.confirm(`Drop the full-text index for ${db}?`)) return runDbOperation('drop_fts_index', {}, 'FTS drop queued');
              }} />
            </AdminGroup>
          ) : null}

          {sectionId === 'sql' ? <SqlConnectionPanel db={db} /> : null}

          {sectionId === 'danger' ? (
            <AdminGroup title="Archive & Delete Database" danger description="KDB first creates a storage snapshot and tagged archive backup, then removes the live local and S3 artifacts.">
              <div className="admin-form">
                <Field label={`Type ${db} to confirm`} value={deleteConfirmation} onChange={setDeleteConfirmation} placeholder={db} />
                <div className="admin-form-footer">
                  <button type="button" onClick={deleteDatabase} disabled={deleteConfirmation !== db} className="btn-danger">Archive & Delete Database</button>
                </div>
              </div>
            </AdminGroup>
          ) : null}
        </fieldset>

        <p className={running ? 'text-sm text-slate-700' : 'sr-only'} role="status">
          {running ? `Running ${running}…` : result ? `${result.label} ${result.data?.status === 'error' ? 'failed' : 'finished'}.` : ''}
        </p>
        {result ? (
          <div ref={resultRef} tabIndex={-1} className="admin-result">
            <ResponsePanel title={`Last Result: ${result.label}`} data={result.data} durationMs={result.durationMs} workspace />
          </div>
        ) : null}
      </div>
    </DataBrowserFrame>
  );
}

function AdminGroup({ title, description, actions, danger = false, children }) {
  return (
    <section className={`admin-group panel ${danger ? 'admin-group-danger' : ''}`}>
      <div className="panel-header-row">
        <div>
          <h4>{title}</h4>
          {description ? <p>{description}</p> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

function AdminAction({ label, description, onRun, danger }) {
  return (
    <div className="admin-action">
      <p>{description}</p>
      <button type="button" onClick={onRun} className={danger ? 'btn-danger' : 'btn-secondary'}>{label}</button>
    </div>
  );
}

function AdminSelect({ label, value, onChange, options }) {
  return (
    <label className="block min-w-0">
      <span className="field-label">{label}</span>
      <select className="field-input" value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
      </select>
    </label>
  );
}

function AdminCheckbox({ label, checked, onChange }) {
  return (
    <label className="admin-checkbox">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

function exportPayload(form) {
  const payload = {
    target_path: form.target_path,
    compress: form.compress,
    include_system_timestamps: form.include_system_timestamps,
    include_archive: form.include_archive
  };
  if (!form.namespace) payload.scope = 'all';
  return payload;
}

function importPayload(form) {
  const payload = {
    source_path: form.source_path,
    on_conflict: form.on_conflict,
    ignore_input_id: form.ignore_input_id,
    allow_system_timestamps: form.allow_system_timestamps
  };
  if (form.source_hash) payload.source_hash = form.source_hash;
  return payload;
}
