import { useEffect, useId, useRef, useState } from 'react';
import { cleanPayload, formatDuration, formatNumber, formatTimestamp, parseOptionalInt, userFormValue } from '../lib/format.js';
import { extractArray } from '../lib/results.js';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import {
  formatIdentityLabel, identityDisplayName, identityProfileDraft, identityStatuses, IdentityProviderSelect, IdentityStatusPill,
  IdentityStatusSelect, IdentityUserForm, LoginMethods, parseIdentityData
} from './IdentityControls.jsx';
import { IdentityDrawer } from './IdentityDrawer.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { RecordIdButton } from './RecordIdButton.jsx';
import { Field } from './SettingsPanel.jsx';
import { WorkspaceActions, WorkspaceDialog, WorkspaceQuery } from './WorkspaceControls.jsx';

const IDENTITY_VIEWS = [
  { id: 'all', label: 'All Identities', icon: 'identity' },
  { id: 'active', label: 'Active Users', icon: 'data', status: 'active' },
  { id: 'unverified', label: 'Unverified', icon: 'search', emailVerified: false },
  { id: 'suspended', label: 'Suspended', icon: 'admin', status: 'suspended' }
];

const EMPTY_IDENTITY_QUERY = { search: '', status: '', emailVerified: '', email: '', username: '', sort: '', page: 1, perPage: 25 };
const EMPTY_IDENTITY_LOOKUP = { user_id: '', email: '', username: '', provider: '', provider_user_id: '' };

export function IdentityPanel({ db, gateway, runStatusCall, showToast }) {
  const [identityScope, setIdentityScope] = useState('all');
  const [activePanel, setActivePanel] = useState(null);
  const [draft, setDraft] = useState(EMPTY_IDENTITY_QUERY);
  const [applied, setApplied] = useState(EMPTY_IDENTITY_QUERY);
  const [lookup, setLookup] = useState(EMPTY_IDENTITY_LOOKUP);
  const [listResult, setListResult] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [selectedUserDetails, setSelectedUserDetails] = useState(null);
  const [bulkModal, setBulkModal] = useState(null);
  const [modal, setModal] = useState(null);
  const [statusForm, setStatusForm] = useState(null);
  const [providerForm, setProviderForm] = useState(null);
  const listRequestId = useRef(0);
  const detailRequestId = useRef(0);
  const queryButton = useRef(null);
  const findButton = useRef(null);
  const panelId = useId();
  const currentView = IDENTITY_VIEWS.find((view) => view.id === identityScope);
  const users = extractArray(listResult?.data, ['data.items', 'items']);
  const totalUsers = listResult?.data?.data?.total_items;
  const nextQuery = { ...draft, page: 1, perPage: applied.perPage };
  const lookupRequest = {
    db,
    operation: 'user_get',
    payload: cleanPayload(Object.fromEntries(Object.entries(lookup).map(([key, value]) => [key, userFormValue(value)])))
  };

  useEffect(() => {
    if (db) void refreshUsers(EMPTY_IDENTITY_QUERY);
    return () => {
      listRequestId.current += 1;
      detailRequestId.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db]);

  async function refreshUsers(query = applied, scope = identityScope) {
    const requestId = ++listRequestId.current;
    setLoading(true);
    try {
      await runStatusCall(async () => {
        const started = performance.now();
        const data = await gateway(buildIdentityListRequest(db, query));
        if (requestId !== listRequestId.current) return;
        setIdentityScope(scope);
        setApplied(query);
        setListResult({ data, durationMs: performance.now() - started });
        setSelectedUserIds([]);
      });
    } finally {
      if (requestId === listRequestId.current) setLoading(false);
    }
  }

  function viewFilters(view) {
    return { status: view.status ?? '', emailVerified: view.emailVerified ?? '' };
  }

  function selectIdentityScope(scope) {
    const view = IDENTITY_VIEWS.find((item) => item.id === scope);
    const next = { ...applied, ...viewFilters(view), page: 1 };
    setDraft(next);
    setActivePanel(null);
    void refreshUsers(next, scope);
  }

  function runQuery() {
    const scope = (currentView.status && currentView.status !== nextQuery.status)
      || (currentView.emailVerified === false && nextQuery.emailVerified !== false)
      ? 'all' : identityScope;
    return refreshUsers(nextQuery, scope);
  }

  function changePanel(panel) {
    setActivePanel((current) => current === panel ? null : panel);
  }

  function closePanel() {
    setActivePanel(null);
    (activePanel === 'query' ? queryButton : findButton).current?.focus();
  }

  function updateStatus(patch) {
    setStatusForm((prev) => ({ ...prev, ...patch }));
  }

  function updateProvider(patch) {
    setProviderForm((prev) => ({ ...prev, ...patch }));
  }

  async function fetchUserDetails(userId, requestId, open = false) {
    const data = await gateway({ db, operation: 'user_get_details', payload: { user_id: userId } });
    if (requestId !== detailRequestId.current) return;
    const details = data?.data;
    const item = details?.item;
    if (!item) return showToast('Identity not found', true);
    setSelectedUserDetails(details);
    setStatusForm({
      user_id: item.id,
      status: item.status || 'active',
      status_reason: item.status_reason || '',
      status_expires_in: '',
      status_expires_at: item.status_expires_at || '',
      status_next: item.status_next || '',
      status_next_reason: item.status_next_reason || '',
      changed_by: ''
    });
    if (open) {
      setProviderForm({ provider: 'github', provider_user_id: '', email: item.email || '', dataText: '{}', dataFormat: 'yaml' });
    }
  }

  async function loadUserDetails(user) {
    const requestId = ++detailRequestId.current;
    await runStatusCall(() => fetchUserDetails(user.id, requestId, true));
  }

  async function findIdentity() {
    const { user_id, email, username, provider, provider_user_id } = lookupRequest.payload;
    if (Boolean(provider) !== Boolean(provider_user_id)) return showToast('Provider and provider user ID must be provided together', true);
    if (!user_id && !email && !username && !provider) return showToast('Enter an identity ID, email, username, or provider identity', true);
    const requestId = ++detailRequestId.current;
    await runStatusCall(async () => {
      const data = await gateway(lookupRequest);
      if (requestId !== detailRequestId.current) return;
      const item = data?.data?.item;
      if (!item) return showToast('Identity not found', true);
      await fetchUserDetails(item.id, requestId, true);
    });
  }

  function closeDetails() {
    detailRequestId.current += 1;
    setSelectedUserDetails(null);
  }

  async function submitIdentity(form, editing = false) {
    if (!editing && Boolean(form.provider) !== Boolean(form.provider_user_id.trim())) {
      return 'Provider and provider user ID must be provided together.';
    }
    const requestId = detailRequestId.current;
    try {
      const data = parseIdentityData(form.dataText, form.dataFormat);
      await gateway(buildIdentityProfileRequest(db, form, editing, data));
    } catch (error) {
      return error.message || 'Could not save the identity.';
    }
    if (editing) {
      await runStatusCall(() => fetchUserDetails(form.user_id, requestId));
    } else setModal(null);
    showToast(editing ? 'Identity updated' : 'Identity created');
    await refreshUsers();
  }

  async function manageProvider(action, providerItem) {
    const source = providerItem || providerForm;
    const userId = selectedUserDetails?.item?.id;
    if (!userId) return;
    const payload = cleanPayload({
      user_id: userId,
      provider: source.provider,
      provider_user_id: userFormValue(source.provider_user_id),
      email: action === 'link' ? userFormValue(source.email) : undefined
    });
    if (!payload.provider || !payload.provider_user_id) return 'Provider and provider user ID are required.';
    if (action === 'link') {
      try {
        payload.data = parseIdentityData(providerForm.dataText, providerForm.dataFormat, 'Provider data');
      } catch (error) {
        return error.message;
      }
    }
    const operation = action === 'unlink' ? 'user_unlink_provider' : 'user_link_provider';
    const requestId = detailRequestId.current;
    await gateway({ db, operation, payload });
    if (requestId === detailRequestId.current) {
      if (action === 'link') updateProvider({ provider_user_id: '', email: selectedUserDetails.item.email || '', dataText: '{}' });
      await runStatusCall(() => fetchUserDetails(userId, requestId));
    }
    await refreshUsers();
  }

  async function updateSelectedStatus() {
    const requestId = detailRequestId.current;
    await gateway(buildIdentityStatusRequest(db, statusForm));
    if (requestId === detailRequestId.current) {
      await runStatusCall(() => fetchUserDetails(statusForm.user_id, requestId));
    }
    await refreshUsers();
  }

  async function deleteSelectedIdentity(purge) {
    const userId = selectedUserDetails?.item?.id;
    if (!userId) return;
    const label = purge ? 'Purge identity and all related metadata' : 'Soft delete identity';
    if (!window.confirm(`${label}?`)) return;
    const requestId = detailRequestId.current;
    await gateway({ db, operation: 'user_delete', payload: { user_id: userId, purge } });
    if (requestId === detailRequestId.current) closeDetails();
    await refreshUsers();
  }

  async function runBulkAction() {
    const ids = [...selectedUserIds];
    const { action, status, status_reason, purge } = bulkModal;
    if (!ids.length) return 'Select at least one user.';
    if (action === 'status' && !status.trim()) return 'Status is required.';
    let completed = 0;
    try {
      for (const user_id of ids) {
        const request = action === 'status'
          ? { db, operation: 'user_update_status', payload: cleanPayload({ user_id, status, status_reason }) }
          : { db, operation: 'user_delete', payload: cleanPayload({ user_id, status_reason, purge }) };
        await gateway(request);
        completed += 1;
      }
    } catch (error) {
      if (completed) {
        setSelectedUserIds(ids.slice(completed));
        setBulkModal((current) => ({ ...current, partial: true }));
        return `${completed} of ${ids.length} changes saved. ${error.message}`;
      }
      return error.message || 'Could not update the selected users.';
    }
    setBulkModal(null);
    showToast(`${completed} ${completed === 1 ? 'identity' : 'identities'} updated`);
    await refreshUsers();
  }

  return (
    <>
      <DataBrowserFrame
        label="Identity"
        className="identity-workspace"
        showItemCount={false}
        searchable={false}
        items={IDENTITY_VIEWS.map((view) => ({ ...view, icon: <KokoaIcon name={view.icon} />, count: view.id === identityScope ? totalUsers : undefined }))}
        selected={identityScope}
        onSelect={selectIdentityScope}
      >
        <section aria-label="Identity workspace" className={`data-browser-stack min-w-0 ${activePanel ? 'workspace-query-open' : ''}`}>
          <div className="shrink-0">
            <div className="admin-workspace-toolbar">
              <div><h3>{currentView.label}</h3><p>Browse profiles, providers, and account status.</p></div>
              <div className="flex flex-wrap gap-2">
                <button ref={queryButton} type="button" onClick={() => changePanel('query')} aria-expanded={activePanel === 'query'} aria-controls={activePanel === 'query' ? panelId : undefined} className={activePanel === 'query' ? 'btn-primary' : 'btn-secondary'}>Query</button>
                <button ref={findButton} type="button" onClick={() => changePanel('find')} aria-expanded={activePanel === 'find'} aria-controls={activePanel === 'find' ? panelId : undefined} className={activePanel === 'find' ? 'btn-primary' : 'btn-secondary'}>Find Identity</button>
                <WorkspaceActions addLabel="Add Identity" refreshLabel="Refresh Identities" onAdd={() => setModal(identityProfileDraft())} onRefresh={() => refreshUsers()} />
              </div>
            </div>
            {activePanel === 'query' ? (
              <WorkspaceQuery
                id={panelId}
                title="Identity Query"
                request={buildIdentityListRequest(db, nextQuery)}
                onClose={closePanel}
                onRun={runQuery}
                onReset={() => setDraft({ ...EMPTY_IDENTITY_QUERY, ...viewFilters(currentView) })}
                showToast={showToast}
                collapsiblePreview
              >
                <IdentityQueryFields form={draft} onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))} />
              </WorkspaceQuery>
            ) : null}
            {activePanel === 'find' ? (
              <WorkspaceQuery id={panelId} title="Exact Identity Lookup" runLabel="Find Identity" resetLabel="Reset" request={lookupRequest} onClose={closePanel} onRun={findIdentity} onReset={() => setLookup(EMPTY_IDENTITY_LOOKUP)} showToast={showToast} collapsiblePreview>
                <IdentityLookupForm form={lookup} onChange={setLookup} />
              </WorkspaceQuery>
            ) : null}
          </div>
          <IdentityUsersTable
            loading={loading}
            users={users}
            response={listResult?.data}
            durationMs={listResult?.durationMs}
            selectedIds={selectedUserIds}
            onSelectedIds={setSelectedUserIds}
            onPage={(page) => refreshUsers({ ...applied, page })}
            onPageSize={(perPage) => refreshUsers({ ...applied, page: 1, perPage })}
            onView={loadUserDetails}
            onBulk={(action) => setBulkModal({ action, status: 'active', status_reason: '', purge: false })}
          />
        </section>
      </DataBrowserFrame>

      {modal ? (
        <WorkspaceDialog
          icon="identity"
          title="Add Identity"
          subtitle="Store an identity profile and optionally link its first provider."
          submitLabel="Add Identity"
          busyLabel="Adding..."
          onClose={() => setModal(null)}
          onSubmit={() => submitIdentity(modal)}
        >
          <IdentityUserForm form={modal} onChange={(patch) => setModal((current) => ({ ...current, ...patch }))} />
        </WorkspaceDialog>
      ) : null}

      {selectedUserDetails ? (
        <IdentityDrawer
          key={selectedUserDetails.item.id}
          details={selectedUserDetails}
          onClose={closeDetails}
          onSaveProfile={(form) => submitIdentity(form, true)}
          providerForm={providerForm}
          onProviderChange={updateProvider}
          onLinkProvider={() => manageProvider('link')}
          onUnlinkProvider={(provider) => manageProvider('unlink', provider)}
          statusForm={statusForm}
          onStatusChange={updateStatus}
          onSaveStatus={updateSelectedStatus}
          onDelete={() => deleteSelectedIdentity(false)}
          onPurge={() => deleteSelectedIdentity(true)}
        />
      ) : null}

      {bulkModal ? (
        <IdentityBulkModal
          modal={bulkModal}
          selectedCount={selectedUserIds.length}
          onChange={(patch) => setBulkModal((prev) => ({ ...prev, ...patch }))}
          onClose={() => {
            setBulkModal(null);
            if (bulkModal.partial) void refreshUsers();
          }}
          onSubmit={runBulkAction}
        />
      ) : null}
    </>
  );
}

function IdentityLookupForm({ form, onChange }) {
  return (
    <div className="sqlite-query-builder space-y-2">
      <p className="text-xs text-muted">Use one exact selector, or a provider and its user ID. For a name or phone number, use Query.</p>
      <div className="workspace-query-fields">
        <Field label="Identity ID" value={form.user_id} onChange={(user_id) => onChange({ ...EMPTY_IDENTITY_LOOKUP, user_id })} placeholder="Dashless UUID" />
        <Field label="Email" value={form.email} onChange={(email) => onChange({ ...EMPTY_IDENTITY_LOOKUP, email })} placeholder="user@example.com" />
        <Field label="Username" value={form.username} onChange={(username) => onChange({ ...EMPTY_IDENTITY_LOOKUP, username })} placeholder="username" />
        <IdentityProviderSelect value={form.provider} onChange={(provider) => onChange({ ...EMPTY_IDENTITY_LOOKUP, provider, provider_user_id: form.provider_user_id })} allowEmpty emptyLabel="Select Provider" />
        <Field label="Provider User ID" value={form.provider_user_id} onChange={(provider_user_id) => onChange({ ...EMPTY_IDENTITY_LOOKUP, provider: form.provider, provider_user_id })} placeholder="External ID" />
      </div>
    </div>
  );
}

function IdentityQueryFields({ form, onChange }) {
  return (
    <div className="sqlite-query-builder">
      <div className="workspace-query-fields">
        <Field label="Search" value={form.search} onChange={(search) => onChange({ search })} placeholder="ID, email, name, username, or phone" />
        <label className="block">
          <span className="field-label">Status</span>
          <select value={form.status} onChange={(event) => onChange({ status: event.target.value })} className="field-input">
            <option value="">All Statuses</option>
            {identityStatuses.map((status) => <option key={status} value={status}>{formatIdentityLabel(status)}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="field-label">Email Verification</span>
          <select value={String(form.emailVerified)} onChange={(event) => onChange({ emailVerified: event.target.value === '' ? '' : event.target.value === 'true' })} className="field-input">
            <option value="">Any</option>
            <option value="true">Verified</option>
            <option value="false">Unverified</option>
          </select>
        </label>
        <Field label="Sort" value={form.sort} onChange={(sort) => onChange({ sort })} placeholder="created_at desc" />
        <Field label="Exact Email" value={form.email} onChange={(email) => onChange({ email })} placeholder="user@example.com" />
        <Field label="Exact Username" value={form.username} onChange={(username) => onChange({ username })} placeholder="username" />
      </div>
    </div>
  );
}

function IdentityUsersTable({ users, response, durationMs, loading, selectedIds, onSelectedIds, onPage, onPageSize, onView, onBulk }) {
  const pagination = response?.data?.pagination || {};
  const allSelected = users.length > 0 && users.every((user) => selectedIds.includes(user.id));

  function toggleAll(checked) {
    onSelectedIds(checked ? users.map((user) => user.id).filter(Boolean) : []);
  }

  function toggleOne(id, checked) {
    onSelectedIds(checked ? [...new Set([...selectedIds, id])] : selectedIds.filter((item) => item !== id));
  }

  return (
    <section className="panel data-browser-table-panel" aria-label="Identities" aria-busy={loading}>
      <div className="panel-header-row flex-wrap">
        <div>
          <h3 className="text-sm font-semibold text-slate-950">Identities</h3>
          <p className="text-xs text-slate-500">
            {loading ? 'Loading identities...' : `${formatNumber(response?.data?.total_items || 0)} total`}
            {durationMs != null && !loading ? <span className="ml-2 font-mono text-primary">Completed in {formatDuration(durationMs)}</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Bulk Actions" value="" onChange={(event) => event.target.value && onBulk(event.target.value)} disabled={!selectedIds.length || loading} className="field-input w-40 text-xs">
            <option value="">{selectedIds.length ? `${selectedIds.length} Selected` : 'Bulk Actions'}</option>
            <option value="status">Update Status</option>
            <option value="delete">Delete Selected</option>
          </select>
        </div>
      </div>
      <div className="data-browser-table-scroll" role="region" aria-label="Scrollable identities table" tabIndex={0}>
        {users.length ? (
          <table className="identity-table stats-table min-w-[1080px]">
            <thead>
              <tr>
                <th scope="col"><input type="checkbox" aria-label="Select all users on this page" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></th>
                {['#', 'ID', 'Identity', 'Username', 'Status', 'Login Methods', 'Password Change', 'Last Login', 'Created', 'Actions'].map((label) => (
                  <th key={label} scope="col" className={label === 'Actions' ? 'text-right' : label === 'ID' ? 'record-id-column text-left' : 'text-left'}>{label}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {users.map((user, index) => (
                <tr key={user.id || index} className={selectedIds.includes(user.id) ? 'identity-row-selected' : ''}>
                  <td><input type="checkbox" aria-label={`Select ${identityDisplayName(user)}`} checked={selectedIds.includes(user.id)} onChange={(event) => toggleOne(user.id, event.target.checked)} /></td>
                  <td>{Number(response?.data?.offset || 0) + index + 1}</td>
                  <td className="record-id-column"><RecordIdButton id={user.id} kind="identity" onOpen={() => onView(user)} /></td>
                  <td>
                    <div className="font-sans font-semibold text-slate-950">{identityDisplayName(user)}</div>
                    {user.email ? <span className="text-xs text-slate-600">{user.email} <span className={`ml-1 badge ${user.email_verified ? 'badge-ok' : 'badge-muted'}`}>{user.email_verified ? 'Verified' : 'Unverified'}</span></span> : null}
                  </td>
                  <td>{user.username || '-'}</td>
                  <td><IdentityStatusPill status={user.status} /></td>
                  <td><LoginMethods methods={user.login_methods} /></td>
                  <td>{user.requires_password_change ? <span className="badge badge-warn">Required</span> : 'No'}</td>
                  <td className="text-xs">{formatTimestamp(user.last_login_at)}</td>
                  <td className="text-xs">{formatTimestamp(user.created_at)}</td>
                  <td className="text-right">
                    <button type="button" onClick={() => onView(user)} className="btn-label-secondary">View</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="p-4 text-sm text-slate-600" role="status">{loading ? 'Loading identities...' : response ? 'No identities match this query.' : 'Could not load identities. Refresh to try again.'}</p>}
      </div>
      <PaginationBar
        page={pagination.page || 1}
        perPage={pagination.per_page || response?.data?.limit || 25}
        totalPages={pagination.total_pages || 0}
        count={response?.data?.count || 0}
        totalItems={response?.data?.total_items || 0}
        onPage={onPage}
        onPageSize={onPageSize}
        loading={loading}
      />
    </section>
  );
}

function IdentityBulkModal({ modal, selectedCount, onChange, onClose, onSubmit }) {
  const isStatus = modal.action === 'status';
  return (
    <WorkspaceDialog
      icon="identity"
      title={isStatus ? 'Update Selected Status' : 'Delete Selected Users'}
      subtitle={`${selectedCount} selected ${selectedCount === 1 ? 'user' : 'users'}`}
      submitLabel={isStatus ? 'Update Status' : modal.purge ? 'Purge Users' : 'Soft Delete Users'}
      busyLabel={isStatus ? 'Updating...' : 'Deleting...'}
      onClose={onClose}
      onSubmit={() => {
        if (!isStatus && !window.confirm(`${modal.purge ? 'Permanently purge' : 'Soft delete'} ${selectedCount} selected ${selectedCount === 1 ? 'user' : 'users'}?`)) return;
        return onSubmit();
      }}
      canSubmit={selectedCount > 0}
    >
      {isStatus ? <IdentityStatusSelect value={modal.status} onChange={(status) => onChange({ status })} label="New Status" /> : null}
      <Field label="Reason" value={modal.status_reason} onChange={(status_reason) => onChange({ status_reason })} placeholder="Optional" />
      {!isStatus ? (
        <label className="flex items-center gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700">
          <input type="checkbox" checked={modal.purge} onChange={(event) => onChange({ purge: event.target.checked })} />
          Purge: permanently delete identity records
        </label>
      ) : null}
    </WorkspaceDialog>
  );
}

function PaginationBar({ page, perPage, totalPages, count, totalItems, onPage, onPageSize, loading }) {
  const currentPage = Number(page || 1);
  const pages = Number(totalPages || 0);
  const canPrev = currentPage > 1;
  const canNext = pages ? currentPage < pages : count >= perPage;
  return (
    <div className="document-table-footer">
      <div>
        Showing page <span className="font-mono font-semibold text-slate-900">{currentPage}</span>
        {pages ? <> of <span className="font-mono font-semibold text-slate-900">{pages}</span></> : null}
        <span className="ml-2">Total {formatNumber(totalItems || 0)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Identities per page" value={perPage || 25} disabled={loading} onChange={(event) => onPageSize(Number(event.target.value))} className="document-table-select">
          {[10, 25, 50, 100, 200].map((value) => <option key={value} value={value}>{value} / page</option>)}
        </select>
        <button type="button" onClick={() => onPage(currentPage - 1)} disabled={!canPrev || loading} className="btn-secondary">Previous</button>
        <button type="button" onClick={() => onPage(currentPage + 1)} disabled={!canNext || loading} className="btn-secondary">Next</button>
      </div>
    </div>
  );
}

function buildIdentityProfileRequest(db, form, editing, data) {
  return {
    db,
    operation: editing ? 'user_update' : 'user_create',
    payload: cleanPayload({
      user_id: userFormValue(form.user_id),
      email: userFormValue(form.email),
      username: userFormValue(form.username),
      phone: userFormValue(form.phone),
      first_name: userFormValue(form.first_name),
      last_name: userFormValue(form.last_name),
      profile_photo: userFormValue(form.profile_photo),
      requires_password_change: !!form.requires_password_change,
      data,
      ...(!editing ? {
        status: userFormValue(form.status),
        status_reason: userFormValue(form.status_reason),
        provider: userFormValue(form.provider),
        provider_user_id: userFormValue(form.provider_user_id)
      } : {})
    })
  };
}

function buildIdentityStatusRequest(db, form) {
  return {
    db,
    operation: 'user_update_status',
    payload: cleanPayload({
      user_id: userFormValue(form.user_id),
      status: userFormValue(form.status),
      status_reason: userFormValue(form.status_reason),
      status_expires_in: parseOptionalInt(form.status_expires_in),
      status_expires_at: userFormValue(form.status_expires_at),
      status_next: userFormValue(form.status_next),
      status_next_reason: userFormValue(form.status_next_reason),
      changed_by: userFormValue(form.changed_by)
    })
  };
}

function buildIdentityListRequest(db, userQuery) {
  return {
    db,
    operation: 'user_query',
    payload: cleanPayload({
      search: userFormValue(userQuery.search),
      status: userFormValue(userQuery.status),
      email_verified: userQuery.emailVerified === false ? false : userQuery.emailVerified === true ? true : undefined,
      email: userFormValue(userQuery.email),
      username: userFormValue(userQuery.username),
      sort: userFormValue(userQuery.sort),
      page: parseOptionalInt(userQuery.page) || 1,
      per_page: parseOptionalInt(userQuery.perPage) || 25
    })
  };
}
