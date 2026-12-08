import { useEffect, useId, useRef, useState } from 'react';
import { pretty, tryParseJson } from '../lib/format.js';
import { JsonEditor } from './JsonEditor.jsx';
import { Field } from './SettingsPanel.jsx';

const NEW_TRANSITION = {
  name: '',
  timing: 'after',
  afterSeconds: '3600',
  at: '',
  when: '{}',
  update: '{\n  "status": "expired"\n}',
  ttl: '',
  behavior: 'archive'
};

function secondsFrom(value, minimum) {
  const seconds = Number(value);
  return /^\d+$/.test(value.trim()) && Number.isSafeInteger(seconds) && seconds >= minimum ? seconds : null;
}

export function describeDocumentTtl(expiresAt, savedTtl) {
  if (savedTtl) return savedTtl.seconds ? `Set for ${savedTtl.seconds.toLocaleString()} seconds` : 'TTL cleared';
  return expiresAt ? `Expires at ${expiresAt}` : 'Current TTL not reported';
}

export function DocumentLifecycle({ document, savedTtl, onTtlSaved, onOperation, pending, onPendingChange }) {
  const { id, namespace, expiresAt, expiryBehavior } = document;
  const [ttl, setTtl] = useState(() => ({ seconds: '', behavior: savedTtl?.behavior || expiryBehavior, dryRun: false }));
  const [ttlStatus, setTtlStatus] = useState(null);
  const [form, setForm] = useState(NEW_TRANSITION);
  const [editing, setEditing] = useState(false);
  const [transitions, setTransitions] = useState([]);
  const [transitionStatus, setTransitionStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const latestLoad = useRef(0);
  const transitionForm = useRef(null);
  const whenId = useId();
  const updateId = useId();

  useEffect(() => {
    if (id) void loadTransitions();
    return () => { latestLoad.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, namespace]);

  async function loadTransitions() {
    const requestId = ++latestLoad.current;
    setLoading(true);
    try {
      // Document IDs are unique within the database.
      const data = await onOperation('list_transitions', { document_id: id, page: 1, per_page: 100 });
      if (requestId === latestLoad.current) setTransitions(data?.data?.items || []);
    } catch (error) {
      if (requestId === latestLoad.current) setTransitionStatus({ error: error.message || 'Could not load transitions.' });
    } finally {
      if (requestId === latestLoad.current) setLoading(false);
    }
  }

  async function applyTtl(clear) {
    if (!id || pending) return;
    const seconds = clear ? 0 : secondsFrom(ttl.seconds, 1);
    if (seconds === null) return setTtlStatus({ error: 'Enter a positive whole number of seconds, or choose Clear TTL.' });
    setTtlStatus(null);
    onPendingChange(true);
    try {
      const behavior = seconds ? ttl.behavior : undefined;
      const data = await onOperation('set_ttl', {
        ids: [id],
        ttl_seconds: seconds,
        expiry_behavior: behavior,
        dry_run: ttl.dryRun || undefined,
        commit: true
      }, namespace);
      if (!data?.data?.matched_count) throw new Error('This document was not found.');
      if (ttl.dryRun) {
        setTtlStatus({ message: seconds ? `Preview: TTL would be set to ${seconds.toLocaleString()} seconds.` : 'Preview: TTL would be cleared.' });
      } else {
        onTtlSaved({ seconds, behavior: behavior || savedTtl?.behavior || expiryBehavior });
        if (clear) setTtl((current) => ({ ...current, seconds: '' }));
        setTtlStatus({ message: seconds ? 'Document TTL updated.' : 'Document TTL cleared.' });
      }
    } catch (error) {
      setTtlStatus({ error: error.message || 'Could not update TTL.' });
    } finally {
      onPendingChange(false);
    }
  }

  async function transitionAction(operation, payload, message) {
    if (!id || pending) return false;
    setTransitionStatus(null);
    onPendingChange(true);
    try {
      await onOperation(operation, payload, namespace);
      setTransitionStatus({ message });
      await loadTransitions();
      return true;
    } catch (error) {
      setTransitionStatus({ error: error.message || 'Could not update the transition.' });
      return false;
    } finally {
      onPendingChange(false);
    }
  }

  async function saveTransition(event) {
    event.preventDefault();
    const [when, whenError] = tryParseJson(form.when || '{}');
    const [update, updateError] = tryParseJson(form.update);
    const name = form.name.trim();
    const at = form.timing === 'at' ? form.at.trim() : undefined;
    const afterSeconds = form.timing === 'after' ? secondsFrom(form.afterSeconds, 1) : undefined;
    const ttlSeconds = form.ttl.trim() ? secondsFrom(form.ttl, 0) : undefined;
    if (!name) return setTransitionStatus({ error: 'Enter a transition name.' });
    if (at === '' || afterSeconds === null) return setTransitionStatus({ error: 'Choose a valid execution time.' });
    if (ttlSeconds === null) return setTransitionStatus({ error: 'Transition TTL must be zero or a positive whole number of seconds.' });
    if (whenError || !when || typeof when !== 'object' || Array.isArray(when)) return setTransitionStatus({ error: 'The condition must be a JSON object.' });
    if (updateError || !update || typeof update !== 'object' || Array.isArray(update) || !Object.keys(update).length) {
      return setTransitionStatus({ error: 'The update must be a non-empty JSON object.' });
    }
    const saved = await transitionAction('schedule_transition', {
      document_id: id,
      name,
      at,
      after_seconds: afterSeconds,
      when,
      update,
      ttl_seconds: ttlSeconds,
      expiry_behavior: ttlSeconds !== undefined ? form.behavior : undefined
    }, editing ? 'Transition updated.' : 'Transition scheduled.');
    if (saved) resetTransition();
  }

  function resetTransition() {
    setEditing(false);
    setForm(NEW_TRANSITION);
  }

  function editTransition(transition) {
    setEditing(true);
    setTransitionStatus(null);
    setForm({
      ...NEW_TRANSITION,
      name: transition.name,
      timing: 'at',
      at: transition.execute_at,
      when: pretty(transition.when),
      update: pretty(transition.update),
      ttl: String(transition.ttl_seconds ?? ''),
      behavior: transition.expiry_behavior || 'archive'
    });
    transitionForm.current?.scrollIntoView({ block: 'start' });
  }

  return (
    <>
      <form className="document-drawer-card space-y-3" aria-label="Document TTL" onSubmit={(event) => { event.preventDefault(); void applyTtl(false); }}>
        <div>
          <h4 className="text-sm font-semibold text-ink">Document TTL</h4>
          <p className="mt-0.5 text-xs text-muted">{describeDocumentTtl(expiresAt, savedTtl)}</p>
        </div>
        <fieldset disabled={pending || !id} className="sqlite-row-fields">
          <Field label="TTL Seconds" type="number" value={ttl.seconds} onChange={(seconds) => setTtl({ ...ttl, seconds })} placeholder="3600" />
          <ExpirySelect label="On Expiry" value={ttl.behavior} onChange={(behavior) => setTtl({ ...ttl, behavior })} />
          <label className="flex items-center gap-2 text-sm text-ink">
            <input type="checkbox" checked={ttl.dryRun} onChange={(event) => setTtl({ ...ttl, dryRun: event.target.checked })} />
            Dry Run
          </label>
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <button type="button" onClick={() => applyTtl(true)} className="btn-secondary">{ttl.dryRun ? 'Preview Clear TTL' : 'Clear TTL'}</button>
            <button type="submit" className="btn-primary">{ttl.dryRun ? 'Preview TTL' : 'Set TTL'}</button>
          </div>
        </fieldset>
        <Feedback value={ttlStatus} />
      </form>

      <form ref={transitionForm} className="document-drawer-card space-y-3" aria-label="Transition settings" onSubmit={saveTransition}>
        <div>
          <h4 className="text-sm font-semibold text-ink">{editing ? 'Edit Transition' : 'Schedule Transition'}</h4>
          <p className="mt-0.5 text-xs text-muted">Apply a conditional update to this document at a future time.</p>
        </div>
        <fieldset disabled={pending || !id} className="space-y-3">
          <div className="sqlite-row-fields">
            <Field label="Name" value={form.name} disabled={editing} onChange={(name) => setForm({ ...form, name })} placeholder="expire_invitation" />
            <label>
              <span className="field-label">Timing</span>
              <select value={form.timing} onChange={(event) => setForm({ ...form, timing: event.target.value })} className="field-input">
                <option value="after">After Seconds</option>
                <option value="at">At Date/Time</option>
              </select>
            </label>
            {form.timing === 'after'
              ? <Field label="After Seconds" type="number" value={form.afterSeconds} onChange={(afterSeconds) => setForm({ ...form, afterSeconds })} placeholder="3600" />
              : <Field label="Execute At" value={form.at} onChange={(at) => setForm({ ...form, at })} placeholder="RFC3339 timestamp" />}
            <Field label="TTL After Transition" type="number" value={form.ttl} onChange={(ttl) => setForm({ ...form, ttl })} placeholder="Optional seconds; 0 clears" />
            {form.ttl ? <ExpirySelect label="Transition Expiry Behavior" value={form.behavior} onChange={(behavior) => setForm({ ...form, behavior })} /> : null}
          </div>
          <div className="sqlite-row-fields">
            <div className="min-w-0">
              <label htmlFor={whenId} className="field-label">When (Filter Operators)</label>
              <JsonEditor id={whenId} value={form.when} onChange={(when) => setForm({ ...form, when })} minHeight="88px" className="sqlite-query-textarea" />
            </div>
            <div className="min-w-0">
              <label htmlFor={updateId} className="field-label">Update</label>
              <JsonEditor id={updateId} value={form.update} onChange={(update) => setForm({ ...form, update })} minHeight="88px" className="sqlite-query-textarea" />
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {editing ? <button type="button" onClick={resetTransition} className="btn-secondary">Cancel Edit</button> : null}
            <button type="submit" className="btn-primary">{editing ? 'Save Transition' : 'Schedule Transition'}</button>
          </div>
        </fieldset>
        <Feedback value={transitionStatus} />
      </form>

      <section className="document-drawer-card space-y-3" aria-label="Transition history">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-ink">Transition History</h4>
          <button type="button" onClick={() => { setTransitionStatus(null); void loadTransitions(); }} disabled={!id || loading || pending} className="btn-secondary">{loading ? 'Loading...' : 'Refresh Transitions'}</button>
        </div>
        {transitions.length ? (
          <div className="overflow-x-auto">
            <table className="data-grid min-w-full">
              <thead><tr><th className="data-grid-head">Name</th><th className="data-grid-head">Execute At</th><th className="data-grid-head">Status</th><th className="data-grid-head">Attempts</th><th className="data-grid-head">TTL</th><th className="data-grid-head text-right">Actions</th></tr></thead>
              <tbody>
                {transitions.map((transition) => (
                  <tr key={transition.transition_id}>
                    <td className="data-grid-cell font-semibold">{transition.name}</td>
                    <td className="data-grid-cell">{transition.execute_at}</td>
                    <td className="data-grid-cell"><span className="badge badge-muted">{transition.status}</span></td>
                    <td className="data-grid-cell">{transition.attempts ?? 0}</td>
                    <td className="data-grid-cell">{transition.ttl_seconds ?? 'None'}</td>
                    <td className="data-grid-cell text-right">
                      {transition.status === 'pending' ? (
                        <div className="flex justify-end gap-2">
                          <button type="button" disabled={pending} onClick={() => editTransition(transition)} className="btn-label">Edit</button>
                          <button type="button" disabled={pending} onClick={() => transitionAction('cancel_transition', { transition_id: transition.transition_id }, 'Transition cancelled.')} className="btn-label-secondary">Cancel</button>
                        </div>
                      ) : null}
                      {transition.status === 'failed' ? <button type="button" disabled={pending} onClick={() => transitionAction('retry_transition', { transition_id: transition.transition_id }, 'Transition scheduled to retry.')} className="btn-label-secondary">Retry</button> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="text-sm text-muted">{loading ? 'Loading transitions...' : 'No lifecycle transitions have been scheduled for this document.'}</p>}
      </section>
    </>
  );
}

function ExpirySelect({ value, onChange, label }) {
  return (
    <label className="block">
      <span className="field-label">{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)} className="field-input">
        <option value="archive">Archive</option>
        <option value="delete">Delete</option>
      </select>
    </label>
  );
}

function Feedback({ value }) {
  if (!value) return null;
  return value.error
    ? <p role="alert" className="text-xs text-danger">{value.error}</p>
    : <p role="status" className="text-xs text-muted">{value.message}</p>;
}
