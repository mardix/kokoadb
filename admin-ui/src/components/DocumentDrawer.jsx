import { useEffect, useId, useRef, useState } from 'react';
import { formatStructuredDocument, parseStructuredDocument } from '../lib/structuredDocument.js';
import { describeDocumentTtl, DocumentLifecycle } from './DocumentLifecycle.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';
import { Field } from './SettingsPanel.jsx';
import { StructuredEditor } from './StructuredEditor.jsx';

function documentDraft(document, format) {
  return {
    namespace: document.namespace,
    customNamespace: false,
    userId: document.userId,
    format,
    text: formatStructuredDocument(document.body, format),
    replace: false,
    maxDocs: '1',
    dryRun: false
  };
}

export function DocumentDrawer({ document, namespaces, startsEditing, onClose, onSave, onSaveMetadata, onCopyId, onLifecycleOperation, onDelete }) {
  const dialog = useRef(null);
  const titleId = useId();
  const [tab, setTab] = useState('document');
  const [visitedLifecycle, setVisitedLifecycle] = useState(false);
  const [format, setFormat] = useState('yaml');
  const [metadataFormat, setMetadataFormat] = useState('yaml');
  const [draft, setDraft] = useState(() => startsEditing ? documentDraft(document, 'yaml') : null);
  const [metadataDraft, setMetadataDraft] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState(null);
  const [savedTtl, setSavedTtl] = useState(null);
  const showDocument = tab === 'document';
  const editable = showDocument ? !!draft : tab === 'metadata' && !!metadataDraft;
  const hasEdits = !!(draft || metadataDraft);
  const { id, namespace, userId, expiresAt, expiryBehavior, body, metadata, createdAt, modifiedAt } = document;

  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  function cancelEdit() {
    if (showDocument) {
      setDraft(null);
      setPreview(null);
    } else {
      setMetadataDraft(null);
    }
    setMessage('');
  }

  function updateDraft(patch) {
    setDraft((current) => ({ ...current, ...patch }));
    setPreview(null);
    setMessage('');
  }

  async function save() {
    if (!editable || pending) return;
    setMessage('');
    setPending(true);
    try {
      if (showDocument) {
        const result = await onSave(draft);
        if (result.preview) {
          setPreview(result);
        } else {
          setFormat(draft.format);
          setPreview(null);
          setDraft(null);
          setMessage(result.warning || '');
        }
      } else {
        const value = parseStructuredDocument(metadataDraft.text, metadataDraft.format);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Custom metadata must be an object.');
        await onSaveMetadata(value);
        setMetadataFormat(metadataDraft.format);
        setMetadataDraft(null);
      }
    } catch (error) {
      setMessage(error.message || 'Could not save changes.');
    } finally {
      setPending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="document-drawer"
      aria-labelledby={titleId}
      onClick={(event) => { if (!pending && event.target === event.currentTarget) onClose(); }}
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
    >
      <div className="document-drawer-form">
        <header className="document-drawer-header">
          <span className="sqlite-dialog-icon"><KokoaIcon name="data" className="h-5 w-5" /></span>
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="text-lg font-semibold text-ink">Document Details</h3>
            <p className="mt-0.5 break-all font-mono text-xs text-muted">{namespace} / {id || 'No ID'}</p>
          </div>
          <button type="button" onClick={onClose} disabled={pending} className="modal-close" aria-label="Close Document Details" title="Close"><span aria-hidden="true">&times;</span></button>
        </header>
        <div className="document-drawer-toolbar">
          <div role="group" aria-label="Document details" className="flex gap-1">
            {[['document', 'Document'], ['metadata', 'Metadata'], ['lifecycle', 'Lifecycle']].map(([value, label]) => (
              <button key={value} type="button" disabled={pending} onClick={() => {
                setTab(value);
                if (value === 'lifecycle') setVisitedLifecycle(true);
                setMessage('');
              }} aria-pressed={tab === value} className={`btn-tab ${tab === value ? 'btn-tab-active' : 'btn-tab-idle'}`}>{label}</button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {!hasEdits ? (
              <>
                <button type="button" onClick={onCopyId} disabled={!id || pending} className="btn-secondary">Copy ID</button>
                <button type="button" onClick={onDelete} disabled={!id || pending} className="btn-danger px-2">Delete</button>
              </>
            ) : null}
            {!editable && tab !== 'lifecycle' ? (
              <button type="button" disabled={!id || pending} onClick={() => {
                setMessage('');
                if (showDocument) setDraft(documentDraft(document, format));
                else setMetadataDraft({ format: metadataFormat, text: formatStructuredDocument(metadata, metadataFormat) });
              }} className="btn-primary">{showDocument ? 'Edit Document' : 'Edit Metadata'}</button>
            ) : null}
          </div>
        </div>
        <div className="document-drawer-body">
          {showDocument ? (
            <>
              {draft ? (
                <fieldset disabled={pending}>
                  <DocumentEditSettings draft={draft} originalNamespace={namespace} namespaces={namespaces} onChange={updateDraft} />
                </fieldset>
              ) : null}
              <StructuredEditor
                key="document"
                label="Document"
                format={draft?.format ?? format}
                value={draft?.text ?? formatStructuredDocument(body, format)}
                onChange={(text, next) => draft ? updateDraft({ text, format: next }) : setFormat(next)}
                readOnly={!draft || pending}
                minHeight="300px"
              />
              {preview ? <ResponsePanel title="Dry Run Preview" data={preview.preview} durationMs={preview.durationMs} workspace /> : null}
            </>
          ) : tab === 'metadata' ? (
            <>
              <section className="document-drawer-card" aria-label="System metadata">
                <div>
                  <h4 className="text-sm font-semibold text-ink">System Metadata</h4>
                  <p className="mt-0.5 text-xs text-muted">Managed by KDB and kept separate from the document and custom metadata.</p>
                </div>
                <dl className="document-metadata-grid">
                  <MetadataField label="_created_at" value={createdAt} />
                  <MetadataField label="_modified_at" value={modifiedAt} />
                  <MetadataField label="_user_id" value={userId} />
                  <MetadataField label="TTL" value={describeDocumentTtl(expiresAt, savedTtl)} />
                  <MetadataField label="On Expiry" value={savedTtl?.behavior || expiryBehavior} />
                </dl>
              </section>
              <StructuredEditor
                key="metadata"
                label="Custom Metadata"
                format={metadataDraft?.format ?? metadataFormat}
                value={metadataDraft?.text ?? formatStructuredDocument(metadata, metadataFormat)}
                onChange={(text, next) => metadataDraft ? setMetadataDraft({ text, format: next }) : setMetadataFormat(next)}
                minHeight="200px"
                readOnly={!metadataDraft || pending}
              />
            </>
          ) : null}
          {visitedLifecycle ? (
            <div hidden={tab !== 'lifecycle'} className="space-y-3">
              <DocumentLifecycle document={document} savedTtl={savedTtl} onTtlSaved={setSavedTtl} onOperation={onLifecycleOperation} pending={pending} onPendingChange={setPending} />
            </div>
          ) : null}
        </div>
        {message || editable ? (
          <footer className="sqlite-dialog-footer">
            {message ? <p role="alert" className="min-w-0 text-xs text-danger">{message}</p> : null}
            {editable ? (
              <div className="ml-auto flex gap-2">
                <button type="button" disabled={pending} onClick={cancelEdit} className="btn-secondary">Cancel</button>
                <button type="button" onClick={save} disabled={pending} className="btn-primary">
                  {pending ? 'Working...' : showDocument ? draft.dryRun ? 'Run Preview' : 'Save Changes' : 'Save Metadata'}
                </button>
              </div>
            ) : null}
          </footer>
        ) : null}
      </div>
    </dialog>
  );
}

function MetadataField({ label, value }) {
  return (
    <div className="min-w-0">
      <dt className="field-label">{label}</dt>
      <dd className="break-all font-mono text-xs text-ink">{value || 'Not available'}</dd>
    </div>
  );
}

function DocumentEditSettings({ draft, originalNamespace, namespaces, onChange }) {
  const choices = [...new Set([originalNamespace, ...namespaces].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return (
    <details className="document-drawer-card">
      <summary className="cursor-pointer text-sm font-semibold text-ink">Update Options</summary>
      <div className="sqlite-row-fields mt-3">
        <label className="block">
          <span className="field-label">Destination Namespace</span>
          <select
            className="field-input"
            value={draft.customNamespace ? '' : draft.namespace}
            onChange={(event) => onChange({ namespace: event.target.value, customNamespace: !event.target.value })}
          >
            {choices.map((namespace) => <option key={namespace} value={namespace}>{namespace}</option>)}
            <option value="">Create New Namespace...</option>
          </select>
        </label>
        {draft.customNamespace ? <Field label="New Namespace" value={draft.namespace} onChange={(namespace) => onChange({ namespace })} /> : null}
        <Field label="_user_id" value={draft.userId} onChange={(userId) => onChange({ userId })} placeholder="Optional identity user ID" />
        <Field label="Max Docs" value={draft.maxDocs} onChange={(maxDocs) => onChange({ maxDocs })} placeholder="1" />
        <label className="flex items-center gap-2 text-sm text-ink">
          <input type="checkbox" checked={draft.replace} onChange={(event) => onChange({ replace: event.target.checked })} />
          Replace Document
        </label>
        <label className="flex items-center gap-2 text-sm text-ink">
          <input type="checkbox" checked={draft.dryRun} onChange={(event) => onChange({ dryRun: event.target.checked })} />
          Dry Run
        </label>
      </div>
    </details>
  );
}
