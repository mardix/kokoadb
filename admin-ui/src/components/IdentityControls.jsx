import { useState } from 'react';
import { formatStructuredDocument, parseStructuredDocument } from '../lib/structuredDocument.js';
import { Field } from './SettingsPanel.jsx';
import { StructuredEditor } from './StructuredEditor.jsx';

export const identityStatuses = ['active', 'inactive', 'suspended', 'deleted', 'banned'];
const identityProviders = ['', 'google', 'github', 'facebook', 'apple', 'microsoft', 'linkedin', 'x', 'discord', 'amazon', 'auth0', 'okta', 'custom'];

export function identityProfileDraft(user = {}, format = 'yaml') {
  return {
    user_id: user.id ?? '',
    email: user.email ?? '',
    username: user.username ?? '',
    phone: user.phone ?? '',
    first_name: user.first_name ?? '',
    last_name: user.last_name ?? '',
    profile_photo: user.profile_photo ?? '',
    status: user.status ?? 'active',
    status_reason: user.status_reason ?? '',
    requires_password_change: Boolean(user.requires_password_change),
    provider: '',
    provider_user_id: '',
    dataFormat: format,
    dataText: formatStructuredDocument(user.data ?? {}, format)
  };
}

export function parseIdentityData(text, format, label = 'Application data') {
  const data = parseStructuredDocument(text.trim() || '{}', format);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${label} must be an object.`);
  return data;
}

export function IdentityDataViewer({ label, data, minHeight = '140px' }) {
  const [format, setFormat] = useState('yaml');
  return (
    <StructuredEditor label={label} format={format} value={formatStructuredDocument(data ?? {}, format)} onChange={(_, next) => setFormat(next)} readOnly minHeight={minHeight} />
  );
}

export function IdentityProviderSelect({ value, onChange, label = 'Provider', allowEmpty = false, emptyLabel = 'Any Provider' }) {
  return (
    <label className="block">
      <span className="field-label">{label}</span>
      <select value={value || ''} onChange={(event) => onChange(event.target.value)} className="field-input">
        <option value="">{allowEmpty ? emptyLabel : 'Select Provider'}</option>
        {identityProviders.filter(Boolean).map((provider) => <option key={provider} value={provider}>{formatIdentityLabel(provider)}</option>)}
      </select>
    </label>
  );
}

export function IdentityStatusSelect({ value, onChange, label = 'Status', allowEmpty = false }) {
  return (
    <label className="block">
      <span className="field-label">{label}</span>
      <select value={value || ''} onChange={(event) => onChange(event.target.value)} className="field-input">
        {allowEmpty ? <option value="">No Scheduled Status</option> : null}
        {identityStatuses.map((status) => <option key={status} value={status}>{formatIdentityLabel(status)}</option>)}
      </select>
    </label>
  );
}

export function identityDisplayName(user) {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return fullName || user.username || user.email || 'Unnamed Identity';
}

export function formatIdentityLabel(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

export function IdentityStatusPill({ status }) {
  const value = String(status || 'unknown');
  const tone = value === 'active' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : value === 'deleted' || value === 'banned' ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-amber-50 text-amber-700 border-amber-200';
  return <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{value}</span>;
}

export function LoginMethods({ methods }) {
  const items = Array.isArray(methods) ? methods : [];
  if (!items.length) return <span className="text-xs text-slate-400">none</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((method) => (
        <span key={method} className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700">{method}</span>
      ))}
    </div>
  );
}

export function IdentityUserForm({ form, onChange, editing, busy = false }) {
  return (
    <>
      {editing ? <div className="sqlite-row-keys"><span className="field-label mb-0">Identity ID</span><code className="min-w-0 break-all text-xs font-semibold">{form.user_id}</code></div> : null}
      <section className={`space-y-2.5 ${editing ? 'document-drawer-card' : ''}`}>
        <h4 className="field-label">Identity Profile</h4>
        <div className="sqlite-row-fields">
          <Field label="Email" value={form.email} onChange={(email) => onChange({ email })} placeholder="user@example.com" />
          <Field label="Username" value={form.username} onChange={(username) => onChange({ username })} placeholder="username" />
          <Field label="First Name" value={form.first_name} onChange={(first_name) => onChange({ first_name })} placeholder="Ada" />
          <Field label="Last Name" value={form.last_name} onChange={(last_name) => onChange({ last_name })} placeholder="Lovelace" />
          <Field label="Phone" value={form.phone} onChange={(phone) => onChange({ phone })} placeholder="+15551234567" />
          {!editing ? <Field label="Identity ID (Optional)" value={form.user_id} onChange={(user_id) => onChange({ user_id })} placeholder="Generated when omitted" /> : null}
          <Field label="Profile Photo" value={form.profile_photo} onChange={(profile_photo) => onChange({ profile_photo })} placeholder="URL or file ID" className="sm:col-span-2" />
        </div>
        <label className="sqlite-row-keys">
          <input type="checkbox" checked={!!form.requires_password_change} onChange={(event) => onChange({ requires_password_change: event.target.checked })} className="mt-0.5" />
          <span>
            <span className="block text-sm font-semibold text-slate-900">Require Password Change</span>
            <span className="block text-xs text-muted">Signals that the application should prompt for a new password at the next password login.</span>
          </span>
        </label>
      </section>

      {!editing ? (
        <>
          <section className="space-y-2.5 border-t border-panel-line pt-3">
            <h4 className="field-label">Initial Status</h4>
            <div className="sqlite-row-fields">
              <IdentityStatusSelect value={form.status} onChange={(status) => onChange({ status })} />
              <Field label="Status Reason" value={form.status_reason} onChange={(status_reason) => onChange({ status_reason })} placeholder="Optional" />
            </div>
          </section>
          <section className="space-y-2.5 border-t border-panel-line pt-3">
            <h4 className="field-label">External Provider (Optional)</h4>
            <div className="sqlite-row-fields">
              <IdentityProviderSelect value={form.provider} onChange={(provider) => onChange({ provider })} allowEmpty emptyLabel="No Provider" />
              <Field label="Provider User ID" value={form.provider_user_id} onChange={(provider_user_id) => onChange({ provider_user_id })} placeholder="External ID" />
            </div>
          </section>
        </>
      ) : null}

      <StructuredEditor label="Application Data" value={form.dataText} format={form.dataFormat} onChange={(dataText, dataFormat) => onChange({ dataText, dataFormat })} minHeight="150px" readOnly={busy} />
    </>
  );
}
