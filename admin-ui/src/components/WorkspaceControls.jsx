import { useEffect, useId, useRef, useState } from 'react';
import { pretty } from '../lib/format.js';
import { KokoaIcon } from './KokoaIcon.jsx';

export function WorkspaceActions({ addLabel, refreshLabel, onAdd, onRefresh }) {
  return (
    <>
      <button type="button" onClick={onAdd} className="btn-primary">{addLabel}</button>
      <button type="button" onClick={onRefresh} className="btn-secondary inline-flex h-7 w-7 items-center justify-center self-center p-0" aria-label={refreshLabel} title={refreshLabel}>
        <KokoaIcon name="refresh" />
      </button>
    </>
  );
}

export function WorkspaceQuery({ id, title, request, onClose, onRun, onReset, showToast, error, collapsiblePreview = false, runLabel = 'Run Query', resetLabel = 'Reset Filters', children }) {
  const requestText = request ? pretty(request) : '';

  async function copyRequest() {
    try {
      await navigator.clipboard.writeText(requestText);
      showToast('Request copied');
    } catch {
      showToast('Could not copy the request', true);
    }
  }

  const preview = (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={`${id}-preview`} className={collapsiblePreview ? 'sr-only' : 'field-label mb-0'}>Request Preview</label>
        <button type="button" onClick={copyRequest} disabled={!!error} className="btn-label-secondary">Copy Request</button>
      </div>
      <textarea id={`${id}-preview`} value={requestText} readOnly spellCheck={false} className="sqlite-query-textarea" />
    </div>
  );

  return (
    <section id={id} aria-label={title} className="sqlite-query-panel">
      <form className="sqlite-query-request" onSubmit={(event) => { event.preventDefault(); if (!error) void onRun(); }}>
        <h4 className="text-sm font-semibold text-slate-950">{title}</h4>
        {children}
        {collapsiblePreview ? (
          <details className="rounded border border-panel-line bg-primary-soft p-2.5">
            <summary className="cursor-pointer text-xs font-semibold text-slate-800">Request Preview</summary>
            <div className="mt-2">{preview}</div>
          </details>
        ) : preview}
        {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onReset} className="btn-secondary mr-auto">{resetLabel}</button>
          <button type="button" onClick={onClose} className="btn-secondary">Close</button>
          <button type="submit" disabled={!!error} className="btn-primary">{runLabel}</button>
        </div>
      </form>
    </section>
  );
}

export function WorkspaceDialog({ title, subtitle, icon = 'sql', submitLabel, busyLabel, onClose, onSubmit, onDelete, canSubmit = true, wide = false, destructive = false, className = '', children }) {
  const dialogRef = useRef(null);
  const deleteButtonRef = useRef(null);
  const keepButtonRef = useRef(null);
  const titleId = useId();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement;
    dialog.showModal();
    dialog.querySelector('fieldset input:not([type="checkbox"]), fieldset textarea')?.focus();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  useEffect(() => {
    if (confirmDelete) keepButtonRef.current?.focus();
  }, [confirmDelete]);

  async function run(action, label) {
    if (busy) return;
    setError('');
    setBusy(label);
    try {
      const message = await action();
      if (message) setError(message);
    } finally {
      setBusy('');
    }
  }

  return (
    <dialog ref={dialogRef} aria-labelledby={titleId} className={`sqlite-dialog ${wide ? 'sqlite-dialog-wide' : ''} ${className}`} onCancel={(event) => {
      event.preventDefault();
      if (busy) return;
      if (confirmDelete) keepRow();
      else onClose();
    }}>
      <form onSubmit={(event) => { event.preventDefault(); if (canSubmit && !confirmDelete) void run(onSubmit, busyLabel); }} className="sqlite-dialog-form">
        <header className="sqlite-dialog-header">
          <span className="sqlite-dialog-icon"><KokoaIcon name={icon} className="h-5 w-5" /></span>
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="text-lg font-semibold leading-tight text-slate-950">{title}</h3>
            <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted">{subtitle}</div>
          </div>
          <button type="button" onClick={onClose} disabled={!!busy} className="modal-close" aria-label={`Close ${title}`} title="Close"><span aria-hidden="true">&times;</span></button>
        </header>
        <div className="sqlite-dialog-body">
          <fieldset disabled={!!busy} inert={!!busy} className="min-w-0 space-y-4">
            {children}
          </fieldset>
          {error ? <p role="alert" className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-danger">{error}</p> : null}
        </div>
        <footer className="sqlite-dialog-footer">
          {onDelete ? (
            <button ref={deleteButtonRef} type="button" onClick={() => setConfirmDelete(true)} disabled={!!busy} hidden={confirmDelete} className="btn-danger">Delete Row</button>
          ) : null}
          {confirmDelete ? (
            <>
              <p role="status" className="text-xs font-semibold text-danger">Permanently delete this row?</p>
              <div className="ml-auto flex flex-wrap gap-2">
                <button ref={keepButtonRef} type="button" onClick={keepRow} disabled={!!busy} className="btn-secondary">Keep Row</button>
                <button type="button" onClick={() => run(onDelete, 'Deleting...')} disabled={!!busy} className="btn-primary bg-danger hover:bg-danger/90">{busy || 'Delete Permanently'}</button>
              </div>
            </>
          ) : (
            <div className="ml-auto flex gap-2">
              <button type="button" onClick={onClose} disabled={!!busy} className="btn-secondary">Cancel</button>
              <button type="submit" disabled={!canSubmit || !!busy} className={destructive ? 'btn-danger' : 'btn-primary'}>{busy === busyLabel ? busy : submitLabel}</button>
            </div>
          )}
        </footer>
      </form>
    </dialog>
  );

  function keepRow() {
    setConfirmDelete(false);
    requestAnimationFrame(() => deleteButtonRef.current?.focus());
  }
}

