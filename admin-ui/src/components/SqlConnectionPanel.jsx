import { useEffect, useState } from 'react';
import { useAdmin } from '../context/AdminContext.jsx';
import { sqlConnectionDetails } from '../lib/sqlConnection.js';

export function SqlConnectionPanel({ db }) {
  const { connectionStorageKey, gateway, origin, showToast } = useAdmin();
  const [connection, setConnection] = useState({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setConnection({ status: 'loading' });
    gateway({ db, operation: 'get_system_config', payload: {} })
      .then(({ data }) => {
        if (cancelled) return;
        if (data?.sql_connection) {
          setConnection({ status: 'ready', info: data.sql_connection });
        } else {
          setConnection({ status: data?.sql_connection === null ? 'disabled' : 'not-reported' });
        }
      })
      .catch(() => {
        if (!cancelled) setConnection({ status: 'error' });
      });
    return () => { cancelled = true; };
    // Reload only when the database or saved connection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, connectionStorageKey]);

  async function copyUrl(value) {
    try {
      await navigator.clipboard.writeText(value);
      showToast('Connection URL copied');
    } catch {
      showToast('Could not copy the URL. You can select and copy it manually.', true);
    }
  }

  const { status, info } = connection;
  const details = status === 'ready' ? sqlConnectionDetails(origin, db, info) : null;

  return (
    <section className="panel" aria-label="External SQL Access">
      <div className="panel-header">
        <h3 className="text-sm font-semibold text-slate-950">External SQL Access</h3>
        <p className="text-xs text-muted">Read-only SQLite queries using the PostgreSQL driver in DBeaver and other SQL clients.</p>
      </div>
      {!details ? (
        <p className="p-4 text-sm text-muted" role="status">
          {status === 'loading' ? 'Checking the SQL listener...'
            : status === 'disabled' ? <>The SQL listener is off. Set <code>KOKOADB_SQL_BIND</code> and <code>KOKOADB_SQL_PASSWORD</code>, then restart KDB.</>
            : status === 'not-reported'
              ? 'The connected backend does not report SQL connection details. If you updated only the Admin UI, rebuild and restart the KDB server too.'
              : 'Could not read the database settings. Check the connection and access key, then reopen Database Admin.'}
        </p>
      ) : (
        <div className="space-y-4 p-4">
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <ConnectionField label="Host" value={details.host} />
            <ConnectionField label="Port" value={info.port} />
            <ConnectionField label="Database" value={db} />
            <ConnectionField label="Username" value={info.username} />
            <ConnectionField label="SSL Mode" value={details.sslMode} />
          </dl>
          <ConnectionUrl label="DBeaver JDBC URL" value={details.jdbcUrl} onCopy={() => copyUrl(details.jdbcUrl)} />
          <ConnectionUrl label="PostgreSQL URI" value={details.uri} onCopy={() => copyUrl(details.uri)} />
          <p className="text-xs leading-5 text-muted">
            Enter the configured SQL password in your client. It is not included in either URL. Enable auto-commit.
            {' '}{info.loopback_host
              ? 'This listener is local to the server. For remote access, use an SSH tunnel and substitute the forwarded host and port.'
              : 'Use the published SQL host and port if they differ from the values above. Configure the client to trust the server certificate.'}
          </p>
        </div>
      )}
    </section>
  );
}

function ConnectionField({ label, value }) {
  return (
    <div className="min-w-0">
      <dt className="field-label">{label}</dt>
      <dd className="break-all font-mono text-sm font-medium text-slate-800">{value}</dd>
    </div>
  );
}

function ConnectionUrl({ label, value, onCopy }) {
  return (
    <div>
      <div className="field-label">{label}</div>
      <div className="flex flex-wrap items-start gap-2 rounded-md border border-panel-line bg-primary-soft p-2">
        <code className="min-w-0 flex-1 break-all self-center text-xs text-neutral">{value}</code>
        <button type="button" onClick={onCopy} className="btn-secondary" aria-label={`Copy ${label}`}>Copy</button>
      </div>
    </div>
  );
}
