import { useEffect, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { formatBytes } from '../lib/format.js';
import { KokoaIcon } from './KokoaIcon.jsx';

export function SystemStoragePanel() {
  const { gateway } = useAdmin();
  const [details, setDetails] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    gateway({ operation: 'system_get_storage_info', payload: {} })
      .then(({ data }) => {
        if (current) setDetails(data);
      })
      .catch((err) => {
        if (current) setError(err.message || 'Could not load storage information.');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => { current = false; };
    // Run on mount and explicit refresh. The parent remounts on connection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh]);

  function refreshStorage() {
    setError('');
    setLoading(true);
    setRefresh((value) => value + 1);
  }

  const s3 = details?.s3;
  const size = details?.local_size_bytes;

  return (
    <section className="panel" aria-labelledby="system-storage-heading">
      <div className="panel-header-row flex-wrap bg-primary-soft">
        <div>
          <h2 id="system-storage-heading" className="text-sm font-semibold text-slate-950">Instance Storage</h2>
          <p className="text-xs text-slate-600">Data locations and local folder size for this server.</p>
        </div>
        <button type="button" onClick={refreshStorage} disabled={loading} className="btn-secondary inline-flex items-center gap-1.5">
          <KokoaIcon name="refresh" />
          {loading ? 'Measuring…' : 'Refresh Storage'}
        </button>
      </div>
      {error ? <p role="alert" className="border-b border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">{error}{details ? ' Showing the previous measurement.' : ''}</p> : null}
      {loading && !details ? <p role="status" className="p-4 text-sm text-slate-600">Measuring the local data folder…</p> : null}
      {details ? (
        <div className="stats-summary" aria-busy={loading}>
          <section className="stats-group">
            <h3 className="stats-group-title flex items-center gap-2">
              <KokoaIcon name="folder" className="h-4 w-4 text-primary" /> Local Storage
            </h3>
            <dl className="mt-4 space-y-3">
              <StorageField label="Total Local Folder Size" mono>
                <span className="text-2xl font-semibold text-slate-900">{size == null ? 'Unavailable' : formatBytes(size)}</span>
                {size != null && size >= 1024 ? <span className="ml-2 text-xs text-slate-600">{size.toLocaleString()} bytes</span> : null}
              </StorageField>
              <StorageField label="Storage Mode">{details.mode === 's3' ? 'S3-backed' : 'Local'}</StorageField>
              <StorageField label="Data Directory" mono>{details.local_data_dir}</StorageField>
            </dl>
            {details.local_size_error ? <p className="mt-2 text-xs text-rose-800">{details.local_size_error}</p>
              : <p className="mt-2 text-xs text-slate-600">Includes all files under the data directory, including SQLite sidecars and any backups or exports stored there.</p>}
          </section>
          <section className="stats-group">
            <h3 className="stats-group-title flex items-center gap-2">
              <KokoaIcon name="database" className="h-4 w-4 text-primary" /> S3 Storage
            </h3>
            {s3 ? (
              <dl className="mt-4 grid gap-3 sm:grid-cols-2">
                <StorageField label="Data Path" mono wide>{s3.uri}</StorageField>
                <StorageField label="Region" mono>{s3.region}</StorageField>
                <StorageField label="Server Topology">{s3.topology === 'multi' ? 'Multi-server' : 'Single-server'}</StorageField>
                <StorageField label="Replication">{s3.replication_mode === 'sync' ? 'Synchronous' : 'Asynchronous'}</StorageField>
                <StorageField label="Remote Polling">{s3.remote_sync_interval_secs == null ? 'Off' : `Every ${s3.remote_sync_interval_secs} s`}</StorageField>
              </dl>
            ) : <p className="mt-4 text-sm text-slate-600">This instance uses local storage for live database files.</p>}
          </section>
        </div>
      ) : null}
    </section>
  );
}

function StorageField({ label, mono = false, wide = false, children }) {
  return (
    <div className={wide ? 'min-w-0 sm:col-span-2' : 'min-w-0'}>
      <dt className="text-xs font-medium text-slate-600">{label}</dt>
      <dd className={`mt-1 [overflow-wrap:anywhere] text-sm text-slate-900 ${mono ? 'font-mono' : ''}`}>{children}</dd>
    </div>
  );
}
