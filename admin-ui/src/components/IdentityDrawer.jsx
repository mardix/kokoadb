import { useEffect, useRef, useState } from 'react';
import { formatTimestamp } from '../lib/format.js';
import {
  formatIdentityLabel, identityDisplayName, identityProfileDraft, IdentityDataViewer, IdentityProviderSelect,
  IdentityStatusPill, IdentityStatusSelect, IdentityUserForm, LoginMethods
} from './IdentityControls.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { Field } from './SettingsPanel.jsx';
import { StructuredEditor } from './StructuredEditor.jsx';

const TABS = [['profile', 'Profile'], ['providers', 'Providers'], ['lifecycle', 'Lifecycle']];

export function IdentityDrawer({
  details, onClose, onSaveProfile, providerForm, onProviderChange, onLinkProvider, onUnlinkProvider,
  statusForm, onStatusChange, onSaveStatus, onDelete, onPurge
}) {
  const dialog = useRef(null);
  const [tab, setTab] = useState('profile');
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const { item: user, providers = [], events = [] } = details;
  const editing = tab === 'profile' && Boolean(draft);

  useEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element.showModal();
    return () => {
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  async function run(action, message = '') {
    if (pending) return;
    setFeedback(null);
    setPending(true);
    try {
      const error = await action();
      if (error) {
        setFeedback({ error: true, text: error });
        return false;
      }
      if (message) setFeedback({ text: message });
      return true;
    } catch (error) {
      setFeedback({ error: true, text: error.message || 'Could not complete the action.' });
      return false;
    } finally {
      setPending(false);
    }
  }

  async function saveProfile() {
    if (await run(() => onSaveProfile(draft), 'Profile saved.')) setDraft(null);
  }

  function changeTab(next) {
    setTab(next);
    setFeedback(null);
  }

  return (
    <dialog
      ref={dialog}
      aria-label="Identity Details"
      className="document-drawer identity-drawer"
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget && !pending) onClose(); }}
    >
      <div className="document-drawer-form">
        <header className="document-drawer-header">
          <span className="sqlite-dialog-icon"><KokoaIcon name="identity" className="size-5" /></span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-slate-600">Identity Details</p>
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-bold text-slate-950 [overflow-wrap:anywhere]">{identityDisplayName(user)}</h3>
              <IdentityStatusPill status={user.status} />
            </div>
            {user.email ? <p className="text-sm text-slate-700 [overflow-wrap:anywhere]">{user.email}</p> : null}
            <p className="mt-0.5 font-mono text-xs text-slate-600 [overflow-wrap:anywhere]">{user.id}</p>
          </div>
          <button type="button" onClick={onClose} disabled={pending} className="modal-close" aria-label="Close Identity Details" title="Close">
            <span aria-hidden="true">&times;</span>
          </button>
        </header>
        <div className="document-drawer-toolbar">
          <div role="group" aria-label="Identity views" className="flex flex-wrap gap-1">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" disabled={pending} onClick={() => changeTab(id)} aria-pressed={tab === id} className={`btn-tab ${tab === id ? 'btn-tab-active' : 'btn-tab-idle'}`}>{label}</button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={pending} onClick={() => run(async () => { await navigator.clipboard.writeText(user.id); }, 'Identity ID copied.')} className="btn-secondary">Copy ID</button>
            {tab === 'profile' && !editing ? (
              <button type="button" disabled={pending} onClick={() => { setDraft(identityProfileDraft(user)); setFeedback(null); }} className="btn-primary">Edit Identity</button>
            ) : null}
          </div>
        </div>
        <div className="document-drawer-body" aria-busy={pending}>
          {tab === 'profile' ? (
            editing ? (
              <fieldset disabled={pending} className="min-w-0 space-y-3">
                <IdentityUserForm form={draft} onChange={(patch) => setDraft((value) => ({ ...value, ...patch }))} editing busy={pending} />
              </fieldset>
            ) : <IdentityProfileSummary user={user} />
          ) : null}
          {tab === 'providers' ? (
            <>
              <section className="panel overflow-hidden">
                <div className="panel-header">
                  <h4>Linked Providers</h4>
                  <p>External sign-in identities linked to this account.</p>
                </div>
                {providers.length ? (
                  <ul className="divide-y divide-panel-line">
                    {providers.map((provider, index) => (
                      <li key={provider.id || `${provider.provider}:${provider.provider_user_id}:${index}`} className="identity-provider-row">
                        <div className="min-w-0">
                          <h5 className="text-sm font-semibold text-slate-950">{formatIdentityLabel(provider.provider)}</h5>
                          <p className="font-mono text-xs text-slate-700 [overflow-wrap:anywhere]">{provider.provider_user_id}</p>
                          <p className="text-sm text-slate-600 [overflow-wrap:anywhere]">{provider.email || 'No provider email'}</p>
                        </div>
                        <button type="button" disabled={pending} onClick={() => run(() => onUnlinkProvider(provider), 'Provider unlinked.')} className="btn-danger">Unlink</button>
                      </li>
                    ))}
                  </ul>
                ) : <p className="p-4 text-sm text-slate-600">No linked providers.</p>}
              </section>
              <section className="panel overflow-hidden">
                <div className="panel-header"><h4>Link Provider</h4><p>Attach an OAuth or external identity to this profile.</p></div>
                <form onSubmit={(event) => { event.preventDefault(); void run(onLinkProvider, 'Provider linked.'); }}>
                  <fieldset disabled={pending} className="admin-form">
                    <div className="admin-fields">
                      <IdentityProviderSelect value={providerForm.provider} onChange={(provider) => onProviderChange({ provider })} />
                      <Field label="Provider User ID" value={providerForm.provider_user_id} onChange={(provider_user_id) => onProviderChange({ provider_user_id })} placeholder="External stable ID" />
                      <Field label="Provider Email" value={providerForm.email} onChange={(email) => onProviderChange({ email })} placeholder="provider@example.com" className="sm:col-span-2" />
                    </div>
                    <StructuredEditor label="Provider Data" value={providerForm.dataText} format={providerForm.dataFormat} onChange={(dataText, dataFormat) => onProviderChange({ dataText, dataFormat })} minHeight="120px" readOnly={pending} />
                    <div className="admin-form-footer"><button type="submit" disabled={!providerForm.provider || !providerForm.provider_user_id.trim()} className="btn-primary">Link Provider</button></div>
                  </fieldset>
                </form>
              </section>
            </>
          ) : null}
          {tab === 'lifecycle' ? (
            <>
              <section className="panel overflow-hidden">
                <div className="panel-header"><h4>Status Lifecycle</h4><p>Change status now or schedule a transition to another status.</p></div>
                <form onSubmit={(event) => { event.preventDefault(); void run(onSaveStatus, 'Status saved.'); }}>
                  <fieldset disabled={pending} className="admin-form">
                    <div className="admin-fields">
                      <IdentityStatusSelect value={statusForm.status} onChange={(status) => onStatusChange({ status })} />
                      <Field label="Reason" value={statusForm.status_reason} onChange={(status_reason) => onStatusChange({ status_reason })} placeholder="Optional reason" />
                      <Field label="Expires In Seconds" value={statusForm.status_expires_in} onChange={(status_expires_in) => onStatusChange({ status_expires_in, status_expires_at: '' })} placeholder="172800" />
                      <Field label="Expires At" value={statusForm.status_expires_at} onChange={(status_expires_at) => onStatusChange({ status_expires_at, status_expires_in: '' })} placeholder="RFC3339 timestamp" />
                      <IdentityStatusSelect value={statusForm.status_next} onChange={(status_next) => onStatusChange({ status_next })} label="Next Status" allowEmpty />
                      <Field label="Next Status Reason" value={statusForm.status_next_reason} onChange={(status_next_reason) => onStatusChange({ status_next_reason })} placeholder="Temporary status expired" />
                      <Field label="Changed By" value={statusForm.changed_by} onChange={(changed_by) => onStatusChange({ changed_by })} placeholder="admin:42" />
                    </div>
                    <div className="admin-form-footer"><button type="submit" className="btn-primary">Save Status</button></div>
                  </fieldset>
                </form>
              </section>
              <section className="panel overflow-hidden">
                <div className="panel-header"><h4>Lifecycle Events</h4><p>Expand an event to see its stored data.</p></div>
                {events.length ? (
                  <div className="divide-y divide-panel-line">{events.map((event, index) => <IdentityEvent key={event.id ?? index} event={event} />)}</div>
                ) : <p className="p-4 text-sm text-slate-600">No identity events.</p>}
              </section>
              <section className="panel admin-group admin-group-danger">
                <div className="panel-header-row">
                  <div><h4>Delete Identity</h4><p>Soft delete reserves the email and provider mappings. Purge permanently removes related identity records.</p></div>
                  <div className="flex flex-wrap gap-3">
                    <button type="button" disabled={pending} onClick={() => run(onDelete)} className="btn-danger">Soft Delete</button>
                    <button type="button" disabled={pending} onClick={() => run(onPurge)} className="btn-danger">Purge Identity</button>
                  </div>
                </div>
              </section>
            </>
          ) : null}
        </div>
        {feedback || editing || pending ? (
          <footer className="sqlite-dialog-footer">
            {pending ? <p role="status" className="text-sm text-slate-700">Working...</p> : null}
            {feedback ? <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'min-w-0 text-sm text-danger' : 'min-w-0 text-sm text-slate-700'}>{feedback.text}</p> : null}
            {editing ? (
              <div className="ml-auto flex flex-wrap gap-2">
                <button type="button" disabled={pending} onClick={() => { setDraft(null); setFeedback(null); }} className="btn-secondary">Cancel</button>
                <button type="button" disabled={pending} onClick={saveProfile} className="btn-primary">Save Changes</button>
              </div>
            ) : null}
          </footer>
        ) : null}
      </div>
    </dialog>
  );
}

function IdentityProfileSummary({ user }) {
  const profile = [
    ['Email', user.email], ['Username', user.username], ['Phone', user.phone],
    ['First Name', user.first_name], ['Last Name', user.last_name], ['Profile Photo', user.profile_photo]
  ];
  const activity = [
    ['Email Verified', user.email_verified ? 'Yes' : 'No'],
    ['Password Change', user.requires_password_change ? 'Required' : 'Not Required'],
    ['Last Login', formatTimestamp(user.last_login_at)],
    ['Created', formatTimestamp(user.created_at)],
    ['Updated', formatTimestamp(user.updated_at)]
  ];
  return (
    <>
      <SummaryCard title="Profile" fields={profile} />
      <SummaryCard title="Sign-In & Activity" fields={activity}>
        <div className="mt-3 border-t border-panel-line pt-3">
          <span className="field-label">Login Methods</span>
          <LoginMethods methods={user.login_methods} />
        </div>
      </SummaryCard>
      <IdentityDataViewer label="Application Data" data={user.data} />
    </>
  );
}

function SummaryCard({ title, fields, children }) {
  return (
    <section className="document-drawer-card">
      <h4 className="stats-group-title">{title}</h4>
      <dl className="document-metadata-grid">
        {fields.map(([label, value]) => (
          <div className="min-w-0" key={label}>
            <dt className="field-label">{label}</dt>
            <dd className="text-sm text-slate-900 [overflow-wrap:anywhere]">{value || 'Not set'}</dd>
          </div>
        ))}
      </dl>
      {children}
    </section>
  );
}

function IdentityEvent({ event }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(change) => setOpen(change.currentTarget.open)}>
      <summary className="identity-event-summary">
        <span className="font-semibold text-slate-900">{formatIdentityLabel(event.event)}</span>
        <span className="ml-2 text-xs text-slate-600">{formatTimestamp(event.created_at)}</span>
      </summary>
      {open ? <div className="px-4 pb-3"><IdentityDataViewer label="Event Data" data={event.data} minHeight="100px" /></div> : null}
    </details>
  );
}
