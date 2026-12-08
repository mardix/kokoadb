import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { connectionScopedKey, useAdmin } from '../context/AdminContext.jsx';
import { crudPreset } from '../lib/presets.js';
import { bestRows, extractArray, flattenRow, formatCell, rowColumns } from '../lib/results.js';
import { cleanPayload, formatBytes, formatNumber, formatTimestamp, pretty, tryParseJson } from '../lib/format.js';
import { formatStructuredDocument, parseStructuredDocument } from '../lib/structuredDocument.js';
import { buildDbDirectoryTree, buildDbFolderView, dbLabel, inventoryFolderParts } from '../lib/inventoryFolders.js';
import { Field } from './SettingsPanel.jsx';
import { JsonEditor, formatJsonText } from './JsonEditor.jsx';
import { StructuredEditor } from './StructuredEditor.jsx';
import { PageHeader } from './Layout.jsx';
import { MetricsEventsPanel } from './MetricsEventsConsole.jsx';
import { ResponsePanel } from './ResponsePanel.jsx';
import { FtsIndexPanel } from './FullTextSearchPanel.jsx';
import { DocumentUiEditor } from './DocumentUiEditor.jsx';
import { DocumentDrawer } from './DocumentDrawer.jsx';
import { DataBrowserFrame } from './DataBrowserFrame.jsx';
import { KokoaIcon } from './KokoaIcon.jsx';
import { WorkspaceActions, WorkspaceDialog, WorkspaceQuery } from './WorkspaceControls.jsx';
import { DbAdminPanel } from './DbAdminPanel.jsx';
import { DbOverviewPanel } from './DbOverviewPanel.jsx';
import { DbStatsPanel } from './DbStatsPanel.jsx';

const SYSTEM_SETTINGS_NAMESPACE = '__system_settings';
const DEFAULT_DOCUMENT_TABLE_PREFERENCES = {
  columnOrder: [],
  hiddenColumns: [],
  topLevelOnly: true,
  defaultSort: '_created_at desc'
};
const DEFAULT_REQUEST_FORMAT = 'yaml';
const DEFAULT_DOCUMENT_QUERY = {
  search: '',
  filterText: '{}',
  sort: '_created_at desc',
  page: '1',
  perPage: '25',
  userId: '',
  attachUsers: false,
  attachUserFields: 'id, first_name, last_name, profile_photo'
};
const dbTabs = [
  { id: 'overview', label: 'Overview' },
  { id: 'crud', label: 'DocumentDB' },
  { id: 'identity', label: 'Identity' },
  { id: 'files', label: 'Files' },
  { id: 'metrics', label: 'Metrics' },
  // Retained only so old /fts hashes can be redirected into DocumentDB Search.
  { id: 'fts', label: 'Search' },
  { id: 'sqlite', label: 'SQL' },
  { id: 'query', label: 'Query' },
  { id: 'stats', label: 'Stats' },
  { id: 'admin', label: 'Admin' }
];
const dbSectionHeaders = {
  crud: {
    eyebrow: 'DocumentDB',
    description: 'Browse namespaces, inspect documents, build structured queries, and search FTS5 indexes.'
  },
  identity: {
    eyebrow: 'Identity',
    description: 'Manage users, linked providers, account status, tokens, and identity lifecycle events.'
  },
  files: {
    eyebrow: 'Files',
    description: 'Browse and manage application file metadata, ownership, storage locations, and lifecycle state.'
  },
  metrics: {
    eyebrow: 'Metrics',
    description: 'Ingest metric events and query time-based aggregates for this database.'
  },
  sqlite: {
    eyebrow: 'SQL',
    description: 'Browse relational tables, inspect schemas, edit rows, and execute SQLite queries.'
  },
  query: {
    eyebrow: 'Query',
    description: 'Run raw database-scoped gateway operations against the active database.'
  },
  stats: {
    eyebrow: 'Stats',
    description: 'Inspect database storage, namespace totals, request counters, and persisted stat snapshots.'
  },
  admin: {
    eyebrow: 'Database Admin',
    description: 'Run database maintenance, storage, backup, import, export, indexing, and job operations.'
  }
};

const sqliteColumnTypes = ['TEXT', 'INTEGER', 'REAL', 'NUMERIC', 'BLOB', 'BOOLEAN', 'DATE', 'DATETIME', 'JSON'];
const filterOperators = [
  { value: '=', label: '= Equals' },
  { value: '!=', label: '!= Not Equal' },
  { value: '>', label: '> Greater Than' },
  { value: '>=', label: '>= Greater Or Equal' },
  { value: '<', label: '< Less Than' },
  { value: '<=', label: '<= Less Or Equal' },
  { value: 'in', label: 'In Array' },
  { value: 'nin', label: 'Not In Array' },
  { value: 'contains', label: 'Contains' },
  { value: 'exists', label: 'Exists' }
];

export function DbCrudConsole() {
  const { settings, origin, updateSetting, gateway, runStatusCall, showToast, activeNamespaces, setActiveNamespaces, namespaceIntent, connectionStorageKey } = useAdmin();
  const [route, setRoute] = useState(() => parseCrudHash(window.location.hash));
  const [newDb, setNewDb] = useState(settings.db || 'projects/db01.main');
  const [dbSearch, setDbSearch] = useState('');
  const [requestText, setRequestText] = useState(() => formatStructuredDocument(crudPreset('query', settings.db, settings.namespace), DEFAULT_REQUEST_FORMAT));
  const [requestFormat, setRequestFormat] = useState(DEFAULT_REQUEST_FORMAT);
  const [response, setResponse] = useState(null);
  const [dbs, setDbs] = useState([]);
  const [namespaces, setNamespaces] = useState([]);
  const [requestOpen, setRequestOpen] = useState(true);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [dbSummary, setDbSummary] = useState(null);
  const [entryModal, setEntryModal] = useState(null);
  const [documentPage, setDocumentPage] = useState(1);
  const [documentPageSize, setDocumentPageSize] = useState(25);
  const [selectedIds, setSelectedIds] = useState([]);
  const [batchModal, setBatchModal] = useState(null);
  const [responseDurationMs, setResponseDurationMs] = useState(null);
  const [documentSort, setDocumentSort] = useState('_created_at desc');
  const [documentTablePreferences, setDocumentTablePreferences] = useState(DEFAULT_DOCUMENT_TABLE_PREFERENCES);
  const [requestHistory, setRequestHistory] = useState(() => loadRequestHistory(connectionStorageKey));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rowDrawer, setRowDrawer] = useState(null);
  const [drawerStartsEditing, setDrawerStartsEditing] = useState(false);
  const [modalReturnRow, setModalReturnRow] = useState(null);
  const [datastoreView, setDatastoreView] = useState('home');
  const [datastoreNamespace, setDatastoreNamespace] = useState('');
  const [datastoreQuery, setDatastoreQuery] = useState(DEFAULT_DOCUMENT_QUERY);
  const [appliedDocumentQuery, setAppliedDocumentQuery] = useState(DEFAULT_DOCUMENT_QUERY);
  const [documentResult, setDocumentResult] = useState(null);
  const datastoreQueryButton = useRef(null);
  const datastoreQueryId = useId();
  const documentLoadRef = useRef(0);
  const namespaceLoadRef = useRef(0);
  const statsLoadRef = useRef(0);
  const [dbInventoryMeta, setDbInventoryMeta] = useState(() => loadDbInventoryCache(connectionStorageKey));
  const [dbInventoryRefreshing, setDbInventoryRefreshing] = useState(false);
  const [dbInventoryError, setDbInventoryError] = useState('');
  const inventoryRequestRef = useRef(0);
  const loadedDbRef = useRef('');
  const namespacesDbRef = useRef('');
  const datastoreHomeLoadRef = useRef('');
  const activeDb = route.db || settings.db;
  const statsScope = JSON.stringify([connectionStorageKey, activeDb]);
  const currentSummary = dbSummary?.scope === statsScope ? dbSummary : null;

  useEffect(() => {
    setRowDrawer(null);
    setEntryModal(null);
    setBatchModal(null);
    setModalReturnRow(null);
  }, [activeDb, route.tab, connectionStorageKey]);

  useEffect(() => {
    const cached = loadDbInventoryCache(connectionStorageKey);
    if (cached?.items?.length) {
      setDbs(cached.items);
      setDbInventoryMeta(cached);
    } else {
      setDbs([]);
      setDbInventoryMeta(null);
    }
    setRequestHistory(loadRequestHistory(connectionStorageKey));
    setDbSearch('');
    setDocumentResult(null);
    setDatastoreView('home');
    setDatastoreNamespace('');
    setNamespaces([]);
    setActiveNamespaces([]);
    namespacesDbRef.current = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionStorageKey]);

  useEffect(() => {
    void listDbs({ silent: true });
    // Refresh on entry or return, never on folder changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionStorageKey, route.mode]);

  useEffect(() => {
    const onHashChange = () => setRoute(parseCrudHash(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    onHashChange();
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (route.mode !== 'db' || route.tab !== 'fts' || !route.db) return;
    setDatastoreView('query');
    window.location.hash = `#crud/db/${encodeDbForHash(route.db)}/crud`;
  }, [route.mode, route.tab, route.db]);

  useEffect(() => {
    if (route.mode === 'db' && route.db && settings.db !== route.db) updateSetting('db', route.db);
  }, [route.db, route.mode, settings.db, updateSetting]);

  useEffect(() => {
    if (route.mode === 'db' && route.db) {
      setNewDb(route.db);
      if (loadedDbRef.current !== route.db) {
        documentLoadRef.current += 1;
        namespaceLoadRef.current += 1;
        setDocumentResult(null);
        setDatastoreNamespace('');
        if (route.tab !== 'fts') setDatastoreView('home');
        loadedDbRef.current = route.db;
        namespacesDbRef.current = '';
        setNamespaces([]);
        setActiveNamespaces([]);
        const timer = window.setTimeout(async () => {
          const data = await listNamespaces(route.db);
          if (!data) loadedDbRef.current = '';
        }, 0);
        return () => window.clearTimeout(timer);
      }
      return undefined;
    }
    loadedDbRef.current = '';
    namespacesDbRef.current = '';
    setNamespaces([]);
    setActiveNamespaces([]);
    return undefined;
  }, [route.db, route.mode, setActiveNamespaces]);

  useEffect(() => {
    if (!route.db) return;
    setRequestText(formatStructuredDocument(crudPreset('query', route.db, settings.namespace), requestFormat));
    // Keep the raw draft independent of DocumentDB namespace changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.db]);

  useEffect(() => {
    if (!namespaceIntent?.at) return;
    if (route.mode !== 'db' || !route.db) return;
    if (namespaceIntent.db !== route.db) return;
    void openNamespace(namespaceIntent.namespace);
  }, [namespaceIntent, route.db, route.mode]);

  useEffect(() => {
    if (route.mode !== 'db' || !['overview', 'stats'].includes(route.tab) || !activeDb) return;
    void loadDbStats(route.tab === 'stats');
  }, [route.mode, route.tab, activeDb, connectionStorageKey]);

  useEffect(() => {
    if (route.mode !== 'db' || route.tab !== 'crud') {
      datastoreHomeLoadRef.current = '';
      return;
    }
    if (!['home', 'query'].includes(datastoreView) || namespacesDbRef.current !== activeDb || !activeNamespaces.length) return;
    const available = activeNamespaces.map(namespaceLabel).filter(Boolean);
    const namespace = [datastoreNamespace, settings.namespace].find((name) => available.includes(name)) || available[0];
    const loadKey = namespace ? `${activeDb}:${namespace}` : '';
    if (loadKey && datastoreHomeLoadRef.current !== loadKey) {
      datastoreHomeLoadRef.current = loadKey;
      void openNamespace(namespace, { keepView: datastoreView === 'query' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.mode, route.tab, datastoreView, activeDb, activeNamespaces.length]);

  const activeDbInfo = dbs.find((db) => dbLabel(db) === activeDb) || null;
  const sectionHeader = dbSectionHeaders[route.tab] || null;
  const isHome = route.mode !== 'db' || !route.db;
  const selectedNamespace = namespacesDbRef.current === activeDb
    ? activeNamespaces.map(namespaceLabel).find((namespace) => namespace && namespace === datastoreNamespace) || ''
    : '';
  const datastorePreview = datastoreView === 'query' && selectedNamespace
    ? buildDocumentQueryRequest(activeDb, selectedNamespace, datastoreQuery)
    : null;
  const activeDocumentResult = documentResult?.db === activeDb && documentResult.namespace === selectedNamespace ? documentResult : null;

  function selectDb(db) {
    navigateToDb(db);
  }

  function readGatewayRequest() {
    if (!activeDb) throw new Error('Select a DB first');
    const request = parseStructuredDocument(requestText, requestFormat);
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('The request body must be an object.');
    return { ...request, db: activeDb };
  }

  async function runRequest() {
    let request;
    try {
      request = readGatewayRequest();
    } catch (error) {
      return showToast(error.message, true);
    }
    await runStatusCall(async () => {
      const { data, durationMs } = await timedGateway(request);
      setResponse(data);
      setResponseDurationMs(durationMs);
      rememberRequest(request);
      return data;
    });
  }

  async function createDb() {
    const db = newDb.trim();
    if (!db) return showToast('Enter a DB path first', true);
    await runStatusCall(async () => {
      const { data, durationMs } = await timedGateway({ db, operation: 'create_db', payload: {} });
      setResponse(data);
      setResponseDurationMs(durationMs);
      setCreateModalOpen(false);
      await listDbs({ silent: true });
      navigateToDb(db);
      return data;
    });
  }

  async function listDbs(opts = {}) {
    const request = ++inventoryRequestRef.current;
    setDbInventoryRefreshing(true);
    setDbInventoryError('');
    const runner = async () => {
      try {
        const { data, durationMs } = await timedGateway({ operation: 'list_all_dbs', payload: {} });
        if (request !== inventoryRequestRef.current) return data;
        const items = extractArray(data, ['data.items', 'data.dbs', 'items', 'dbs']);
        const cached = saveDbInventoryCache(connectionStorageKey, items);
        setDbs(items);
        setDbInventoryMeta(cached);
        if (!opts.silent) {
          setResponse(data);
          setResponseDurationMs(durationMs);
        }
        return data;
      } catch (error) {
        if (request === inventoryRequestRef.current) {
          setDbInventoryError(error.message || 'Could not refresh the inventory.');
        }
        if (!opts.silent) throw error;
        return null;
      } finally {
        if (request === inventoryRequestRef.current) setDbInventoryRefreshing(false);
      }
    };
    return opts.silent ? runner() : runStatusCall(runner);
  }

  async function listNamespaces(dbOverride) {
    const db = dbOverride || settings.db;
    if (!db) return showToast('Select a DB first', true);
    const requestId = ++namespaceLoadRef.current;
    return runStatusCall(async () => {
      const data = await gateway({ db, operation: 'list_namespaces', payload: {} });
      if (requestId !== namespaceLoadRef.current) return null;
      const items = extractArray(data, ['data.items', 'data.namespaces', 'items', 'namespaces']);
      namespacesDbRef.current = db;
      setNamespaces(items);
      setActiveNamespaces(items);
      return data;
    });
  }

  async function loadDbStats(includeHistory = false) {
    if (!activeDb) return showToast('Select a DB first', true);
    const requestId = ++statsLoadRef.current;
    return runStatusCall(async () => {
      const [live, inventory, history] = await Promise.all([
        gateway({ db: activeDb, operation: 'get_db_stats', payload: {} }),
        gateway({ db: activeDb, operation: 'get_data_count', payload: {} }),
        includeHistory ? gateway({ db: activeDb, operation: 'query_db_stats', payload: { limit: 50 } }) : null
      ]);
      if (requestId !== statsLoadRef.current) return live;
      setDbSummary((previous) => ({
        scope: statsScope,
        stats: live?.data || null,
        dataCount: inventory?.data || null,
        rollups: history
          ? extractArray(history, ['data.items', 'items'])
          : previous?.scope === statsScope ? previous.rollups : []
      }));
      return live;
    });
  }

  async function snapshotDbStats() {
    if (!activeDb) return showToast('Select a DB first', true);
    const requestId = statsLoadRef.current;
    return runStatusCall(async () => {
      const data = await gateway({ db: activeDb, operation: 'snapshot_db_stats', payload: {} });
      if (requestId === statsLoadRef.current) await loadDbStats(true);
      return data;
    });
  }

  function selectNamespace(namespace) {
    setDatastoreNamespace(namespace);
    updateSetting('namespace', namespace);
  }

  async function openNamespace(namespace, { keepView = false } = {}) {
    datastoreHomeLoadRef.current = `${activeDb}:${namespace}`;
    if (!keepView) setDatastoreView('home');
    return loadNamespacePage(namespace, 1, documentPageSize, { openNamespace: true });
  }

  async function loadDocumentTablePreferences(namespace) {
    const target = String(namespace || '').trim();
    if (!activeDb || !target || target === SYSTEM_SETTINGS_NAMESPACE) {
      return DEFAULT_DOCUMENT_TABLE_PREFERENCES;
    }
    try {
      const data = await gateway({
        db: activeDb,
        operation: 'query',
        namespace: SYSTEM_SETTINGS_NAMESPACE,
        payload: { filter: { _id: documentTablePreferenceId(target) }, limit: 1, force_db: true }
      });
      const item = bestRows(data)[0];
      return normalizeDocumentTablePreferences(item?.preferences || item?.data?.preferences);
    } catch (_) {
      return DEFAULT_DOCUMENT_TABLE_PREFERENCES;
    }
  }

  async function saveDocumentTablePreferences(preferences) {
    const target = selectedNamespace;
    const normalized = normalizeDocumentTablePreferences(preferences);
    if (!activeDb || !target || target === SYSTEM_SETTINGS_NAMESPACE) {
      setDocumentTablePreferences(normalized);
      return;
    }
    const now = new Date().toISOString();
    await runStatusCall(async () => {
      const data = await gateway({
        db: activeDb,
        operation: 'upsert',
        namespace: SYSTEM_SETTINGS_NAMESPACE,
        payload: {
          filter: { _id: documentTablePreferenceId(target) },
          insert_data: { kind: 'admin_ui.document_table', target_namespace: target, preferences: normalized, created_at: now, updated_at: now },
          update_data: { preferences: normalized, updated_at: now },
          max_docs: 1,
          commit: true
        }
      });
      setDocumentTablePreferences(normalized);
      showToast('Table preferences saved');
      return data;
    });
  }

  async function loadNamespacePage(namespace, page = documentPage, pageSize = documentPageSize, opts = {}) {
    if (!activeDb || !namespace) return;
    const requestId = ++documentLoadRef.current;
    if (opts.openNamespace) {
      selectNamespace(namespace);
      setSelectedIds([]);
    }
    return runStatusCall(async () => {
      const preferences = opts.openNamespace ? await loadDocumentTablePreferences(namespace) : null;
      if (requestId !== documentLoadRef.current) return;
      const query = {
        ...(preferences ? DEFAULT_DOCUMENT_QUERY : appliedDocumentQuery),
        ...(preferences ? { sort: preferences.defaultSort } : {}),
        ...opts.query,
        page: String(page),
        perPage: String(pageSize)
      };
      const { request, error } = buildDocumentQueryRequest(activeDb, namespace, query);
      if (error) throw new Error(error);
      const { data, durationMs } = await timedGateway(request);
      if (requestId !== documentLoadRef.current) return data;
      if (preferences) setDocumentTablePreferences(preferences);
      setDocumentPage(request.payload.page);
      setDocumentPageSize(request.payload.per_page);
      setDocumentSort(request.payload.sort);
      setAppliedDocumentQuery(query);
      if (opts.syncDraft || preferences) setDatastoreQuery(query);
      setDocumentResult({ db: activeDb, namespace, request, data, durationMs });
      setSelectedIds([]);
      rememberRequest(request);
      if (route.tab !== 'crud') selectDbTab('crud');
      return data;
    });
  }

  function refreshCurrentPage() {
    if (selectedNamespace) return loadNamespacePage(selectedNamespace);
  }

  async function refreshDatastore() {
    const data = await listNamespaces(activeDb);
    if (!data) return;
    const names = extractArray(data, ['data.items', 'data.namespaces', 'items', 'namespaces']).map(namespaceLabel).filter(Boolean);
    if (names.includes(selectedNamespace)) {
      await refreshCurrentPage();
    } else if (names.length) {
      await openNamespace(names[0], { keepView: true });
    } else {
      documentLoadRef.current += 1;
      datastoreHomeLoadRef.current = '';
      setDocumentResult(null);
      setSelectedIds([]);
      setDatastoreView('home');
      setDatastoreNamespace('');
      updateSetting('namespace', '');
    }
  }

  function resetDocumentView() {
    if (!selectedNamespace) return;
    void loadNamespacePage(selectedNamespace, 1, documentPageSize, {
      query: { ...DEFAULT_DOCUMENT_QUERY, sort: documentTablePreferences.defaultSort },
      syncDraft: true
    });
  }

  function updateDatastoreQuery(patch) {
    setDatastoreQuery((prev) => ({ ...prev, ...patch }));
  }

  function toggleDatastorePanel(view) {
    if (datastoreView === view) {
      setDatastoreView('home');
      return;
    }
    setDatastoreView(view);
  }

  async function runDatastoreQuery() {
    if (!selectedNamespace) return;
    const { request, error } = buildDocumentQueryRequest(activeDb, selectedNamespace, datastoreQuery);
    if (error) return showToast(error, true);
    await loadNamespacePage(selectedNamespace, request.payload.page, request.payload.per_page, { query: datastoreQuery });
  }

  function openBatchAction(action) {
    if (!selectedIds.length) return showToast('Select at least one document first', true);
    setRowDrawer(null);
    setModalReturnRow(null);
    setBatchModal({
      action,
      ids: selectedIds,
      namespace: selectedNamespace,
      ttlSeconds: action === 'set_ttl' ? '3600' : '',
      expiryBehavior: 'archive',
      dryRun: false
    });
  }

  function closeDocumentModal(restoreDrawer = true) {
    setEntryModal(null);
    const row = modalReturnRow;
    setModalReturnRow(null);
    if (restoreDrawer && row && documentId(row)) openRowDrawer(row);
  }

  function closeBatchModal(restoreDrawer = true) {
    setBatchModal(null);
    const row = modalReturnRow;
    setModalReturnRow(null);
    if (restoreDrawer && row && documentId(row)) openRowDrawer(row);
  }

  function updateBatchModal(patch) {
    setBatchModal((prev) => prev ? { ...prev, ...patch } : prev);
  }

  async function submitBatchAction() {
    if (!batchModal || !activeDb || !batchModal.namespace) return 'Select a database and namespace first.';
    const ids = batchModal.ids || [];
    if (!ids.length) return 'Select at least one document first.';
    let request;
    if (batchModal.action === 'set_ttl') {
      request = {
        db: activeDb,
        operation: 'set_ttl',
        namespace: batchModal.namespace,
        payload: cleanPayload({
          ids,
          ttl_seconds: parseOptionalInt(batchModal.ttlSeconds),
          expiry_behavior: batchModal.expiryBehavior,
          dry_run: batchModal.dryRun || undefined
        })
      };
      if (request.payload.ttl_seconds === undefined) return 'TTL seconds is required.';
    } else {
      request = {
        db: activeDb,
        operation: 'delete',
        namespace: batchModal.namespace,
        payload: cleanPayload({
          ids,
          purge: batchModal.action === 'purge' || undefined,
          dry_run: batchModal.dryRun || undefined
        })
      };
    }
    try {
      const { data, durationMs } = await timedGateway(request);
      const restoreDrawer = Boolean(batchModal.dryRun) || (batchModal.action !== 'purge' && batchModal.action !== 'delete');
      closeBatchModal(restoreDrawer);
      if (batchModal.dryRun) {
        setDocumentResult({ db: activeDb, namespace: selectedNamespace, data, durationMs, request });
        return;
      }
      await refreshCurrentPage();
      showToast(batchModal.action === 'set_ttl' ? 'Document TTL updated' : 'Documents deleted');
    } catch (error) {
      return error.message || 'Could not apply the bulk action.';
    }
  }

  function openCreateEntry() {
    setRowDrawer(null);
    setModalReturnRow(null);
    const namespace = selectedNamespace;
    setEntryModal({
      mode: 'create',
      namespace,
      defaultNamespace: namespace,
      dataText: formatStructuredDocument({ name: '', value: '' }, 'yaml'),
      dataFormat: 'yaml',
      userId: appliedDocumentQuery.userId || '',
      ttlSeconds: '',
      expiryBehavior: 'archive',
      uniqueFields: '',
      onConflict: '',
      dryRun: false,
      useCustomNamespace: !namespace
    });
  }

  function ensureDocumentNamespace(namespace) {
    namespacesDbRef.current = activeDb;
    const add = (items) => items.some((item) => namespaceLabel(item) === namespace)
      ? items
      : [...items, { namespace, name: namespace }];
    setNamespaces(add);
    setActiveNamespaces(add);
  }

  function openDeleteEntry(row = null) {
    setRowDrawer(null);
    if (!row) setModalReturnRow(null);
    setEntryModal({
      mode: 'delete',
      namespace: namespaceFromRow(row) || selectedNamespace,
      id: row ? documentId(row) : '',
      ttlSeconds: '',
      purge: false,
      maxDocs: '1',
      dryRun: false,
      useCustomNamespace: false
    });
  }

  function updateEntryModal(patch) {
    setEntryModal((prev) => prev ? { ...prev, ...patch } : prev);
  }

  async function submitEntryModal() {
    if (!entryModal) return;
    if (!activeDb) return 'Select a DB first.';
    const namespace = String(entryModal.namespace || '').trim();
    if (!namespace) return 'Enter a namespace first.';
    let request;
    if (entryModal.mode === 'create') {
      let data;
      try {
        data = parseStructuredDocument(entryModal.dataText, entryModal.dataFormat);
      } catch (error) {
        return error.message;
      }
      if (!data || typeof data !== 'object' || (Array.isArray(data) && (!data.length || data.some((item) => !item || typeof item !== 'object' || Array.isArray(item))))) {
        return 'Insert data must be a JSON object or a non-empty array of objects.';
      }
      request = {
        db: activeDb,
        operation: 'insert',
        namespace,
        payload: cleanPayload({
          _user_id: userFormValue(entryModal.userId),
          data,
          ttl_seconds: parseOptionalInt(entryModal.ttlSeconds),
          expiry_behavior: entryModal.expiryBehavior || undefined,
          unique_fields: splitCsv(entryModal.uniqueFields),
          on_conflict: entryModal.onConflict || undefined,
          commit: true,
          dry_run: entryModal.dryRun || undefined
        })
      };
    } else if (entryModal.mode === 'delete') {
      const id = String(entryModal.id || '').trim();
      if (!id) return 'Delete requires a document ID.';
      request = {
        db: activeDb,
        operation: 'delete',
        namespace,
        payload: cleanPayload({
          id,
          ttl_seconds: parseOptionalInt(entryModal.ttlSeconds),
          purge: entryModal.purge || undefined,
          max_docs: parseOptionalInt(entryModal.maxDocs),
          dry_run: entryModal.dryRun || undefined
        })
      };
    } else {
      return;
    }

    try {
      const { data, durationMs } = await timedGateway(request);
      if (entryModal.dryRun) {
        closeDocumentModal(true);
        setDocumentResult({ db: activeDb, namespace: selectedNamespace, data, durationMs, request });
        return;
      }
      closeDocumentModal(false);
      if (entryModal.mode === 'create') ensureDocumentNamespace(namespace);
      const nextPage = entryModal.mode === 'create' ? 1 : documentPage;
      if (namespace !== selectedNamespace) {
        await openNamespace(namespace);
      } else {
        await loadNamespacePage(namespace, nextPage, documentPageSize);
      }
      showToast(entryModal.mode === 'create' ? 'Entry added' : 'Entry deleted');
    } catch (error) {
      return error.message || 'Could not save the change.';
    }
  }

  function formatRequest() {
    try {
      setRequestText(formatStructuredDocument(parseStructuredDocument(requestText, requestFormat), requestFormat));
    } catch (error) {
      showToast(error.message, true);
    }
  }

  async function copyCurrentCurl() {
    let request;
    try {
      request = readGatewayRequest();
    } catch (error) {
      return showToast(error.message, true);
    }
    const command = `curl -X POST '${settings.serverUrl}${settings.basePath}/gateway' -H 'content-type: application/json'${settings.accessKey ? ` -H 'x-access-key: ${settings.accessKey}'` : ''} --data '${JSON.stringify(request).replaceAll("'", "'\\''")}'`;
    await navigator.clipboard.writeText(command);
    showToast('cURL copied');
  }

  async function timedGateway(request) {
    const startedAt = performance.now();
    const data = await gateway(request);
    return { data, durationMs: performance.now() - startedAt };
  }

  function rememberRequest(request) {
    const item = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      at: new Date().toISOString(),
      operation: request.operation,
      namespace: namespaceSummary(request.namespace),
      db: request.db || activeDb || '',
      request
    };
    setRequestHistory((prev) => {
      const next = [item, ...prev.filter((entry) => pretty(entry.request) !== pretty(request))].slice(0, 20);
      localStorage.setItem(requestHistoryKey(connectionStorageKey), JSON.stringify(next));
      return next;
    });
  }

  function useHistoryRequest(item) {
    const request = { ...(item.request || {}) };
    request.db = activeDb;
    setRequestText(formatStructuredDocument(request, requestFormat));
    if (isConcreteNamespace(request.namespace)) updateSetting('namespace', request.namespace);
    setRequestOpen(true);
    setHistoryOpen(false);
  }

  function clearHistory() {
    setRequestHistory([]);
    localStorage.removeItem(requestHistoryKey(connectionStorageKey));
  }

  function sortDocuments(key) {
    if (!selectedNamespace || !key) return;
    const [currentKey, currentDir = 'asc'] = String(documentSort || '').trim().split(/\s+/);
    const nextDir = currentKey === key && currentDir.toLowerCase() === 'asc' ? 'desc' : 'asc';
    void loadNamespacePage(selectedNamespace, 1, documentPageSize, { query: { sort: `${key} ${nextDir}` } });
  }

  async function runDocumentLifecycleOperation(operation, payload, namespace) {
    if (!activeDb) throw new Error('Select a DB first.');
    return gateway(cleanPayload({
      db: activeDb,
      operation,
      namespace: namespace || undefined,
      payload
    }));
  }

  async function refreshDrawerDocument(row, namespace, fallback) {
    const id = documentId(row);
    const page = namespace === selectedNamespace ? await loadNamespacePage(namespace) : await openNamespace(namespace);
    let item = bestRows(page).find((candidate) => documentId(candidate) === id);
    if (!item) {
      // The document may no longer match the active filter or be on this page.
      try {
        const data = await gateway({
          db: activeDb,
          operation: 'query',
          namespace,
          payload: { filter: { _id: id }, limit: 1, include_metadata: true, cache: false, force_db: true }
        });
        item = bestRows(data)[0];
      } catch (error) {
        showToast(`Saved, but could not refresh document details: ${error.message}`, true);
      }
    }
    setRowDrawer((current) => current === row ? { ...(item || fallback), _namespace: namespace } : current);
  }

  async function saveDrawerDocument(row, draft) {
    const id = documentId(row);
    const source = namespaceFromRow(row) || selectedNamespace;
    const destination = draft.namespace.trim();
    if (!activeDb || !id || !source) throw new Error('A database, namespace, and document ID are required.');
    if (!destination || destination === '*') throw new Error('Enter a single destination namespace.');
    const body = parseStructuredDocument(draft.text, draft.format);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Document data must be an object.');
    if (Object.hasOwn(body, '_id') && body._id !== id) throw new Error('The document ID cannot be changed.');
    if (Object.hasOwn(body, '_created_at') || Object.hasOwn(body, '_modified_at')) {
      throw new Error('System timestamps are read-only. They are shown in Metadata.');
    }
    const request = {
      db: activeDb,
      namespace: source,
      operation: 'update',
      payload: cleanPayload({
        data: { ...body, _id: id },
        _user_id: userFormValue(draft.userId),
        replace: draft.replace || undefined,
        max_docs: parseOptionalInt(draft.maxDocs),
        dry_run: draft.dryRun || undefined,
        commit: true
      })
    };
    const { data, durationMs } = await timedGateway(request);
    if (!data.data?.matched_count && !data.data?.updated_count) {
      if (draft.dryRun) return { preview: data, durationMs };
      throw new Error('No document matched this update.');
    }
    let move;
    let warning;
    let namespace = source;
    if (destination !== source) {
      try {
        move = await gateway({
          db: activeDb,
          operation: 'change_namespace',
          payload: cleanPayload({ from_namespace: source, to_namespace: destination, ids: [id], max_docs: 1, dry_run: draft.dryRun || undefined, commit: true })
        });
        if (!draft.dryRun) {
          if (!move.data?.moved_count) throw new Error('The document was not found in its original namespace.');
          namespace = destination;
          ensureDocumentNamespace(namespace);
        }
      } catch (error) {
        if (draft.dryRun) throw error;
        warning = `The document was saved, but the namespace move failed: ${error.message}`;
      }
    }
    if (draft.dryRun) {
      return { preview: move ? { status: 'success', data: { update: data.data, change_namespace: move.data } } : data, durationMs };
    }
    const updated = bestRows(data)[0];
    const fallback = updated
      ? { _created_at: row._created_at, _modified_at: row._modified_at, _metadata: row._metadata, _user_id: draft.userId, ...updated }
      : row;
    await refreshDrawerDocument(row, namespace, fallback);
    if (!warning) showToast(namespace === source ? 'Document updated' : 'Document updated and moved');
    return { warning };
  }

  async function updateDocumentMetadata(row, metadata) {
    const id = documentId(row);
    const namespace = namespaceFromRow(row) || selectedNamespace;
    if (!activeDb || !id || !namespace) throw new Error('A database, namespace, and document ID are required.');
    const request = {
      db: activeDb,
      operation: 'update',
      namespace,
      payload: { data: { _id: id }, metadata, commit: true }
    };
    const data = await gateway(request);
    if (!data.data?.updated_count) throw new Error('The document was not found.');
    rememberRequest(request);
    await refreshDrawerDocument(row, namespace, { ...row, _metadata: metadata });
    showToast('Document metadata updated');
  }

  function openRowDrawer(row, editing = false) {
    if (editing && !documentId(row)) return;
    setModalReturnRow(null);
    setDrawerStartsEditing(editing);
    setRowDrawer(row);
  }

  function navigateToDb(db) {
    const value = String(db || '').trim();
    if (!value) return;
    window.location.hash = `#crud/db/${encodeDbForHash(value)}/overview`;
  }

  function selectDbTab(tab) {
    if (!route.db) return;
    window.location.hash = `#crud/db/${encodeDbForHash(route.db)}/${tab}`;
  }

  if (isHome) {
    return (
      <DbHome
        connectionName={settings.name}
        folderPath={route.folder}
        dbs={dbs}
        newDb={newDb}
        setNewDb={setNewDb}
        dbSearch={dbSearch}
        setDbSearch={setDbSearch}
        inventoryMeta={dbInventoryMeta}
        refreshing={dbInventoryRefreshing}
        inventoryError={dbInventoryError}
        openCreateModal={() => setCreateModalOpen(true)}
        createModalOpen={createModalOpen}
        createDb={createDb}
        closeCreateModal={() => setCreateModalOpen(false)}
        refreshDbs={() => listDbs()}
        selectDb={selectDb}
      />
    );
  }

  return (
    <section className="space-y-4">
      <DatabaseContextBar connectionName={settings.name} origin={origin} db={activeDb} />

      {route.tab === 'overview' ? (
        <DbOverviewPanel
          key={statsScope}
          db={activeDb}
          dbInfo={activeDbInfo}
          namespaces={namespacesDbRef.current === activeDb ? activeNamespaces : null}
          stats={currentSummary?.stats}
          dataCount={currentSummary?.dataCount}
          onOpen={selectDbTab}
          onRefresh={() => Promise.all([listNamespaces(activeDb), loadDbStats()])}
        />
      ) : null}

      {sectionHeader ? (
        <PageHeader
          eyebrow={sectionHeader.eyebrow}
          title={activeDb}
          description={sectionHeader.description}
        />
      ) : null}

      {route.tab === 'stats' ? (
        <DbStatsPanel
          key={statsScope}
          dbInfo={activeDbInfo}
          namespaces={namespacesDbRef.current === activeDb ? activeNamespaces : []}
          stats={currentSummary?.stats}
          dataCount={currentSummary?.dataCount}
          rollups={currentSummary?.rollups ?? []}
          onRefresh={() => loadDbStats(true)}
          onSnapshot={snapshotDbStats}
        />
      ) : null}
      {route.tab === 'metrics' ? <MetricsEventsPanel key={activeDb} db={activeDb} /> : null}
      {route.tab === 'identity' ? <IdentityPanel key={activeDb} db={activeDb} gateway={gateway} runStatusCall={runStatusCall} showToast={showToast} /> : null}
      {route.tab === 'files' ? <FileCatalogPanel key={activeDb} db={activeDb} gateway={gateway} runStatusCall={runStatusCall} showToast={showToast} /> : null}
      {route.tab === 'sqlite' ? <SQLiteDbPanel key={activeDb} db={activeDb} gateway={gateway} runStatusCall={runStatusCall} showToast={showToast} /> : null}
      {route.tab === 'admin' ? (
        <DbAdminPanel
          key={activeDb}
          db={activeDb}
          namespaces={namespaces}
          onRefreshNamespaces={() => listNamespaces(activeDb)}
          onDeleted={(deletedDb) => {
            const nextDbs = dbs.filter((item) => dbLabel(item) !== deletedDb);
            const cached = saveDbInventoryCache(connectionStorageKey, nextDbs);
            setDbs(nextDbs);
            setDbInventoryMeta(cached);
            setNamespaces([]);
            setActiveNamespaces([]);
            setDocumentResult(null);
            updateSetting('db', '');
            updateSetting('namespace', '');
            window.location.hash = '#crud/home';
          }}
        />
      ) : null}
      {route.tab === 'query' ? (
        <QueryConsole
          requestText={requestText}
          requestFormat={requestFormat}
          response={response}
          responseDurationMs={responseDurationMs}
          requestOpen={requestOpen}
          historyOpen={historyOpen}
          requestHistory={requestHistory}
          onToggleRequest={() => setRequestOpen((v) => !v)}
          onToggleHistory={() => setHistoryOpen((v) => !v)}
          onRequestChange={(text, format) => {
            setRequestText(text);
            setRequestFormat(format);
          }}
          onFormat={formatRequest}
          onCopyCurl={copyCurrentCurl}
          onRun={runRequest}
          onUseHistory={useHistoryRequest}
          onClearHistory={clearHistory}
        />
      ) : null}

      {route.tab === 'crud' ? (
        <DataBrowserFrame
          key={activeDb}
          label="DocumentDB"
          showItemCount={false}
          items={activeNamespaces.map((item) => ({
            id: namespaceLabel(item),
            label: namespaceLabel(item),
            count: item.live_count ?? item.count ?? item.document_count ?? 0,
            icon: '◇'
          })).filter((item) => item.id)}
          selected={selectedNamespace}
          onSelect={openNamespace}
          searchPlaceholder="Filter namespaces..."
          emptyMessage="No namespaces yet. Add an entry to create one."
        >
          <section aria-label="DocumentDB workspace" className={`data-browser-stack min-w-0 ${datastoreView === 'query' ? 'workspace-query-open' : ''}`}>
            <div className="shrink-0">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line bg-slate-50 px-4 py-2">
                <h4 className="min-w-0 break-all font-mono text-xs font-bold text-slate-900">{selectedNamespace || 'Documents'}</h4>
                <div className="flex flex-wrap gap-2">
                  <button ref={datastoreQueryButton} type="button" onClick={() => toggleDatastorePanel('query')} aria-expanded={datastoreView === 'query'} aria-controls={datastoreView === 'query' ? datastoreQueryId : undefined} disabled={!selectedNamespace} className={datastoreView === 'query' ? 'btn-primary' : 'btn-secondary'}>Query</button>
                  <button type="button" onClick={() => toggleDatastorePanel('namespaces')} aria-expanded={datastoreView === 'namespaces'} className={datastoreView === 'namespaces' ? 'btn-primary' : 'btn-secondary'}>Namespace Stats</button>
                  <button type="button" onClick={() => toggleDatastorePanel('fts')} aria-expanded={datastoreView === 'fts'} className={datastoreView === 'fts' ? 'btn-primary' : 'btn-secondary'}>FTS5 Index</button>
                  {selectedNamespace ? <button type="button" onClick={() => openDeleteEntry()} className="btn-secondary">Delete by ID</button> : null}
                  <WorkspaceActions addLabel="Add Entry" refreshLabel="Refresh Namespaces" onAdd={openCreateEntry} onRefresh={refreshDatastore} />
                </div>
              </div>

              {datastoreView === 'query' && selectedNamespace ? (
                <WorkspaceQuery
                  id={datastoreQueryId}
                  title="Document Query"
                  request={datastorePreview.request}
                  error={datastorePreview.error}
                  onClose={() => { setDatastoreView('home'); datastoreQueryButton.current?.focus(); }}
                  onRun={runDatastoreQuery}
                  onReset={() => setDatastoreQuery({ ...DEFAULT_DOCUMENT_QUERY, sort: documentTablePreferences.defaultSort, perPage: String(documentPageSize) })}
                  showToast={showToast}
                >
                  <DatastoreQueryFields form={datastoreQuery} onChange={updateDatastoreQuery} />
                </WorkspaceQuery>
              ) : null}

            </div>

            {datastoreView === 'namespaces' ? (
              <NamespacesPanel namespaces={activeNamespaces} selected={selectedNamespace} onSelect={openNamespace} />
            ) : datastoreView === 'fts' ? (
              <FtsIndexPanel db={activeDb} gateway={gateway} runStatusCall={runStatusCall} showToast={showToast} />
            ) : activeDocumentResult?.request.operation && activeDocumentResult.request.operation !== 'query' ? (
              <ResponsePanel data={activeDocumentResult.data} durationMs={activeDocumentResult.durationMs} />
            ) : selectedNamespace ? (
              <DocumentsPanel
                rows={bestRows(activeDocumentResult?.data)}
                response={activeDocumentResult?.data}
                durationMs={activeDocumentResult?.durationMs}
                sort={documentSort}
                namespace={selectedNamespace}
                requestText={activeDocumentResult ? pretty(activeDocumentResult.request) : ''}
                page={documentPage}
                pageSize={documentPageSize}
                selectedIds={selectedIds}
                onSelectedIds={setSelectedIds}
                onPage={(page) => loadNamespacePage(selectedNamespace, page)}
                onPageSize={(pageSize) => loadNamespacePage(selectedNamespace, 1, pageSize)}
                onSort={sortDocuments}
                onReset={resetDocumentView}
                onView={openRowDrawer}
                onEdit={(row) => openRowDrawer(row, true)}
                onBatch={openBatchAction}
                preferences={documentTablePreferences}
                onSavePreferences={saveDocumentTablePreferences}
              />
            ) : (
              <section className="p-8 text-center">
                <h3 className="text-sm font-semibold text-slate-950">{activeNamespaces.length ? 'Select a Namespace' : 'No Namespaces Yet'}</h3>
                <p className="mt-1 text-sm text-muted">{activeNamespaces.length ? 'Choose a namespace from the left to browse its documents.' : 'Use Add Entry to create your first document and namespace.'}</p>
              </section>
            )}
          </section>
        </DataBrowserFrame>
      ) : null}

      {entryModal ? (
        <EntryModal
          modal={entryModal}
          onChange={updateEntryModal}
          onClose={() => closeDocumentModal()}
          onSubmit={submitEntryModal}
        />
      ) : null}

      {batchModal ? (
        <BatchActionModal
          modal={batchModal}
          onChange={updateBatchModal}
          onClose={() => closeBatchModal()}
          onSubmit={submitBatchAction}
        />
      ) : null}

      {rowDrawer ? (
        <DocumentDrawer
          key={documentId(rowDrawer)}
          document={documentDrawerInfo(rowDrawer, selectedNamespace)}
          namespaces={activeNamespaces.map(namespaceLabel)}
          startsEditing={drawerStartsEditing}
          onClose={() => {
            setRowDrawer(null);
            setModalReturnRow(null);
          }}
          onSave={(draft) => saveDrawerDocument(rowDrawer, draft)}
          onDelete={() => {
            setModalReturnRow(rowDrawer);
            openDeleteEntry(rowDrawer);
          }}
          onCopyId={async () => {
            await navigator.clipboard.writeText(documentId(rowDrawer));
            showToast('Document id copied');
          }}
          onLifecycleOperation={runDocumentLifecycleOperation}
          onSaveMetadata={(metadata) => updateDocumentMetadata(rowDrawer, metadata)}
        />
      ) : null}
    </section>
  );
}

function DatabaseContextBar({ connectionName, origin, db }) {
  return (
    <div className="-mt-4 flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 rounded-b-md border-x border-b border-slate-200 bg-white/80 px-3 py-1.5 text-xs text-slate-500 lg:-mt-6">
      <button
        type="button"
        onClick={() => { window.location.hash = `#crud/db/${encodeDbForHash(db)}/overview`; }}
        className="inline-flex items-center gap-1.5 font-semibold text-accent transition hover:text-primary"
        aria-label="Open database overview"
      >
        <span className="hidden" aria-hidden="true">←</span>
        <span>Home</span>
      </button>
      <span className="h-4 w-px bg-slate-200" aria-hidden="true" />
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="text-slate-400">Connection:</span>
        <strong className="truncate font-semibold text-slate-700" title={connectionName || 'Connection'}>{connectionName || 'Connection'}</strong>
        <span className="truncate font-mono text-xs text-slate-600" title={origin}>@ {connectionHost(origin)}</span>
      </span>
      <span className="hidden h-4 w-px bg-slate-200 sm:block" aria-hidden="true" />
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <span className="text-slate-400">Database:</span>
        <code className="max-w-[min(52vw,32rem)] truncate font-mono text-xs font-semibold text-slate-700" title={db}>{db}</code>
      </span>
    </div>
  );
}

function connectionHost(origin) {
  try {
    return new URL(origin).host;
  } catch (_) {
    return origin;
  }
}

const inventoryColumns = 'grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-[minmax(0,1fr)_6rem_6rem_6rem_3.5rem]';

function DbHome({ connectionName, folderPath = '', dbs, newDb, setNewDb, dbSearch, setDbSearch, inventoryMeta, refreshing, inventoryError, openCreateModal, createModalOpen, createDb, closeCreateModal, refreshDbs, selectDb }) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const searchRef = useRef(null);
  const term = dbSearch.trim().toLowerCase();
  const eligibleDbs = useMemo(() => dbs.filter((db) => dbMatchesFilter(db, filter)), [dbs, filter]);
  const { folders, dbs: folderDbs } = useMemo(() => buildDbFolderView(eligibleDbs, folderPath), [eligibleDbs, folderPath]);
  const directoryTree = useMemo(() => buildDbDirectoryTree(dbs), [dbs]);
  const visibleDbs = useMemo(() => term ? searchDbInventory(eligibleDbs, term) : folderDbs, [eligibleDbs, folderDbs, term]);
  const totalPages = Math.max(1, Math.ceil(visibleDbs.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageItems = visibleDbs.slice((safePage - 1) * pageSize, safePage * pageSize);

  useEffect(() => setPage(1), [folderPath]);

  useEffect(() => {
    function focusSearch(event) {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented
          || createModalOpen || event.target.closest?.('input, textarea, select, [contenteditable]')) return;
      event.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [createModalOpen]);

  function updateSearch(value) {
    setDbSearch(value);
    setPage(1);
  }

  function browseFolder(path) {
    updateSearch('');
    const folder = inventoryFolderParts(path).join('/');
    window.location.hash = folder ? `#crud/home/${encodeDbForHash(folder)}` : '#crud/home';
  }

  return (
    <section className="space-y-3" aria-labelledby="database-inventory-heading">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-medium text-slate-500">Connection <strong className="ml-1 text-slate-700">{connectionName || 'Current host'}</strong></p>
          <h2 id="database-inventory-heading" className="mt-1 text-xl font-bold text-slate-900">Database Inventory</h2>
          <p className="mt-1 text-sm text-slate-600">Browse by folder or search across all databases.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 font-mono text-xs text-slate-600">{formatNumber(dbs.length)} databases</span>
          <button type="button" onClick={refreshDbs} disabled={refreshing} className="btn-secondary">{refreshing ? 'Refreshing…' : 'Refresh'}</button>
          <button type="button" onClick={openCreateModal} className="btn-primary">Create New DB</button>
        </div>
      </header>

      <div className="flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 focus-within:border-sky-700 focus-within:ring-1 focus-within:ring-sky-700">
        <KokoaIcon name="search" className="h-4 w-4 shrink-0 text-primary" />
        <input
          ref={searchRef}
          type="search"
          aria-label="Search databases"
          placeholder="Search all folders by name, path, or UUID"
          autoComplete="off"
          spellCheck={false}
          value={dbSearch}
          onChange={(event) => updateSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && dbSearch) {
              event.preventDefault();
              updateSearch('');
            }
            if (event.key === 'Enter' && term && pageItems.length === 1) selectDb(dbLabel(pageItems[0]));
          }}
          className="min-w-0 flex-1 bg-transparent py-2.5 text-base text-slate-800 outline-none"
        />
        <kbd aria-hidden="true" className="hidden rounded border border-slate-200 bg-slate-50 px-1.5 font-mono text-xs text-slate-500 sm:inline">/</kbd>
      </div>

      {inventoryError ? (
        <p role="alert" className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Could not refresh the inventory. {inventoryMeta ? 'Showing the last cached list.' : inventoryError}
        </p>
      ) : null}

      <div className="grid items-start gap-3 md:grid-cols-[minmax(10rem,13rem)_minmax(0,1fr)]">
        <aside className="panel min-w-0">
          <h3 className="border-b border-slate-200 px-3 py-2.5 text-sm font-semibold text-slate-900">Folders</h3>
          <DbDirectoryTree tree={directoryTree} selectedPath={term ? null : folderPath} onOpen={browseFolder} />
        </aside>

        <section className="panel min-w-0 overflow-hidden" aria-label={term ? 'Search Results' : 'Databases'}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2.5">
            <h3 className="text-sm font-semibold text-slate-900">{term ? 'Search Results' : 'Databases'}</h3>
            <span className="text-xs text-slate-500">
              {refreshing ? 'Refreshing…' : inventoryMeta?.cached_at ? `Updated ${formatRelativeTime(inventoryMeta.cached_at)}` : ''}
            </span>
          </div>
          <div className="border-b border-slate-200 bg-slate-50 px-3 py-2">
            {term ? <p className="text-xs text-slate-600">Searching across all folders</p> : (
              <div className="flex items-center gap-3">
                {folderPath ? <button type="button" onClick={() => browseFolder(parentDbFolder(folderPath))} className="btn-secondary shrink-0" aria-label="Open parent folder">Up</button> : null}
                <DbBreadcrumb path={folderPath} onOpen={browseFolder} />
              </div>
            )}
          </div>

          {(!term && folders.length) ? (
            <div className="grid gap-2 border-b border-slate-200 p-3 sm:grid-cols-2 2xl:grid-cols-3" aria-label="Subfolders">
              {folders.map((folder) => (
                <button key={folder.path} type="button" onClick={() => browseFolder(folder.path)} className="btn-secondary flex min-w-0 items-center gap-2 px-2.5 py-2 text-left" title={folder.path}>
                  <KokoaIcon name="pathGroup" className="h-4 w-4 shrink-0 text-primary" />
                  <span className="min-w-0 flex-1 truncate font-mono text-slate-800">{folder.name}</span>
                  <span className="shrink-0 text-slate-500">{formatNumber(folder.count)} <span className="sr-only">databases</span></span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
            <div className="flex flex-wrap gap-1.5" aria-label="Database filters">
              {['all', 'loaded', 'not_loaded', 'local', 's3'].map((item) => (
                <button key={item} type="button" aria-pressed={filter === item} onClick={() => { setFilter(item); setPage(1); }}
                  className={`btn-secondary ${filter === item ? '!border-sky-200 !bg-sky-50 !text-primary' : ''}`}>{dbFilterLabel(item)}</button>
              ))}
            </div>
            <select aria-label="Databases per page" value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }} className="rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700">
              {[25, 50, 100, 250].map((size) => <option key={size} value={size}>{size} / page</option>)}
            </select>
          </div>
          {pageItems.length ? (
            <div>
              <div className={`hidden ${inventoryColumns} items-center gap-3 border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-medium text-slate-600 xl:grid`} aria-hidden="true">
                <span>Database</span><span className="text-right">Local Size</span><span>Storage</span><span>Runtime</span><span className="text-right">Action</span>
              </div>
              {pageItems.map((db) => <DbBrowserRow key={dbLabel(db)} db={db} onOpen={() => selectDb(dbLabel(db))} />)}
            </div>
          ) : (
            <p className="px-3 py-7 text-center text-sm text-slate-600">
              {refreshing && !inventoryMeta ? 'Finding databases…'
                : inventoryError && !inventoryMeta ? 'Inventory unavailable.'
                : term ? 'No databases match. Try a shorter name, path, or UUID.'
                : !dbs.length ? 'No databases found. Create a database or refresh the inventory.'
                : filter !== 'all' ? 'No databases in this folder match the filter.'
                : folders.length ? 'Choose a subfolder to see its databases.' : 'This folder contains no databases.'}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600">
            <span role="status">
              {pageItems.length ? `${formatNumber((safePage - 1) * pageSize + 1)}–${formatNumber((safePage - 1) * pageSize + pageItems.length)} of ${formatNumber(visibleDbs.length)} databases` : '0 databases'}
            </span>
            {totalPages > 1 ? <div className="flex gap-2">
              <button type="button" onClick={() => setPage(safePage - 1)} disabled={safePage <= 1} className="btn-secondary">Prev</button>
              <button type="button" onClick={() => setPage(safePage + 1)} disabled={safePage >= totalPages} className="btn-secondary">Next</button>
            </div> : null}
          </div>
        </section>
      </div>

      {createModalOpen ? <CreateDbModal value={newDb} onChange={setNewDb} onClose={closeCreateModal} onSubmit={createDb} /> : null}
    </section>
  );
}

function CreateDbModal({ value, onChange, onClose, onSubmit }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4">
      <div className="w-full max-w-xl rounded-md border border-slate-300 bg-white shadow-2xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-lg font-semibold text-slate-950">Create new Db</h3>
          <p className="mt-1 text-sm text-slate-600">Enter the database path, then create and open it in the DB view.</p>
        </div>
        <div className="space-y-4 px-5 py-5">
          <Field label="DB path" value={value} onChange={onChange} placeholder="tenant.db.main" />
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button onClick={onClose} className="btn-secondary">Cancel</button>
          <button onClick={onSubmit} className="btn-primary">Create and open</button>
        </div>
      </div>
    </div>
  );
}

function DbBrowserRow({ db, onOpen }) {
  const path = dbLabel(db);
  const name = path.split('/').pop();
  const loaded = isLoadedDb(db);
  const onLocal = truthy(db.on_local);
  const onS3 = truthy(db.on_s3);
  const size = db.local_size_bytes ?? (onLocal ? db.size_bytes : null);
  const storage = onLocal && onS3 ? 'Local + S3' : onLocal ? 'Local' : onS3 ? 'S3' : 'Unavailable';
  const localSize = size != null ? formatBytes(size) : onLocal ? 'Unknown' : 'No local copy';
  const runtime = loaded ? 'Loaded' : 'Not loaded';

  return (
    <button type="button" onClick={onOpen}
      className={`group grid w-full ${inventoryColumns} items-center gap-x-3 gap-y-1 border-b border-slate-200 px-3 py-2.5 text-left last:border-b-0 hover:bg-sky-50/60 focus-visible:outline-offset-[-2px]`}
      aria-label={`Open ${path}, ${localSize}, ${storage}, ${runtime}`}>
      <span className="flex min-w-0 items-center gap-2">
        <KokoaIcon name="database" className="h-4 w-4 shrink-0 text-primary" />
        <span className="min-w-0">
          <span className="block truncate font-mono text-xs font-semibold text-slate-900 group-hover:text-primary" title={name}>{name}</span>
          <span className="mt-0.5 block truncate font-mono text-[11px] text-slate-600" title={path}>{path}</span>
        </span>
      </span>
      <span className={`hidden text-right text-xs xl:block ${size != null ? 'font-mono font-semibold text-slate-800' : 'text-slate-500'}`}>{localSize}</span>
      <span className="hidden text-xs text-slate-600 xl:block">{storage}</span>
      <span className={`hidden items-center gap-1.5 text-xs xl:flex ${loaded ? 'font-medium text-emerald-700' : 'text-slate-600'}`}>
        {loaded ? <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" aria-hidden="true" /> : null}{runtime}
      </span>
      <span className="justify-self-end text-xs font-semibold text-primary">Open <span aria-hidden="true">›</span></span>
      <span className="col-span-2 flex flex-wrap items-center gap-x-2 pl-6 text-[11px] text-slate-600 xl:hidden">
        <span className="font-mono">{localSize}</span><span aria-hidden="true">·</span>{storage}<span aria-hidden="true">·</span>
        <span className={loaded ? 'font-medium text-emerald-700' : ''}>{runtime}</span>
      </span>
    </button>
  );
}

function DbBreadcrumb({ path, onOpen }) {
  const parts = inventoryFolderParts(path);
  return (
    <nav aria-label="Folder path" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      {parts.length ? <button type="button" onClick={() => onOpen('')} className="font-semibold text-primary hover:underline">All Databases</button>
        : <span aria-current="page" className="font-semibold text-slate-900">All Databases</span>}
      {parts.map((part, index) => {
        const nextPath = parts.slice(0, index + 1).join('/');
        return (
          <span key={nextPath} className="flex min-w-0 items-center gap-2">
            <span className="text-slate-400" aria-hidden="true">/</span>
            {index === parts.length - 1
              ? <span aria-current="page" className="font-mono font-semibold break-all text-slate-900">{part}</span>
              : <button type="button" onClick={() => onOpen(nextPath)} className="font-mono break-all text-primary hover:underline">{part}</button>}
          </span>
        );
      })}
    </nav>
  );
}

function DbDirectoryTree({ tree, selectedPath, onOpen }) {
  const [expanded, setExpanded] = useState(() => new Set(selectedPathAncestors(selectedPath)));

  useEffect(() => {
    setExpanded((current) => {
      const next = new Set(current);
      selectedPathAncestors(selectedPath).forEach((path) => next.add(path));
      return next;
    });
  }, [selectedPath]);

  function toggle(path) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  return (
    <div className="max-h-[340px] overflow-auto p-2 lg:max-h-[650px]">
      <button type="button" onClick={() => onOpen('')} aria-current={selectedPath === '' ? 'page' : undefined} className={`flex w-full items-center gap-2 rounded px-2 py-2 text-left text-xs font-semibold ${selectedPath === '' ? 'bg-primary-selected text-primary-deep' : 'text-slate-700 hover:bg-primary-soft'}`}>
        <KokoaIcon name="overview" className="h-4 w-4 shrink-0 text-primary" />
        <span className="min-w-0 flex-1 truncate">All Databases</span>
        <span className="font-mono text-xs text-slate-500">{tree.count}</span>
      </button>
      <div className="mt-1">
        {tree.children.map((node) => (
          <DbDirectoryNode key={node.path} node={node} selectedPath={selectedPath} expanded={expanded} onToggle={toggle} onOpen={onOpen} depth={0} />
        ))}
      </div>
    </div>
  );
}

function DbDirectoryNode({ node, selectedPath, expanded, onToggle, onOpen, depth }) {
  const isExpanded = expanded.has(node.path);
  const selected = selectedPath === node.path;
  return (
    <div>
      <div className={`flex items-center rounded ${selected ? 'bg-primary-selected' : 'hover:bg-primary-soft'}`} style={{ paddingLeft: `${depth * 9}px` }}>
        {node.children.length ? (
          <button type="button" onClick={() => onToggle(node.path)} className="flex h-8 w-5 shrink-0 items-center justify-center text-xs text-slate-600" aria-expanded={isExpanded} aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${node.name}`}>
            <span aria-hidden="true">{isExpanded ? '▾' : '▸'}</span>
          </button>
        ) : <span className="w-5 shrink-0" aria-hidden="true" />}
        <button type="button" onClick={() => onOpen(node.path)} aria-current={selected ? 'page' : undefined} className="flex min-w-0 flex-1 items-center gap-2 py-2 pr-2 text-left">
          <KokoaIcon name="pathGroup" className="h-4 w-4 shrink-0 text-primary" />
          <span className={`min-w-0 flex-1 truncate font-mono text-xs ${selected ? 'font-bold text-slate-950' : 'font-semibold text-slate-700'}`} title={node.path}>{node.name}</span>
          <span className="font-mono text-[11px] text-slate-500">{node.count}</span>
        </button>
      </div>
      {isExpanded ? node.children.map((child) => (
        <DbDirectoryNode key={child.path} node={child} selectedPath={selectedPath} expanded={expanded} onToggle={onToggle} onOpen={onOpen} depth={depth + 1} />
      )) : null}
    </div>
  );
}

const FILE_VIEWS = [
  { id: 'all', label: 'All Files', icon: '▧' },
  { id: 'images', label: 'Images', icon: '▧', category: 'images' },
  { id: 'documents', label: 'Documents', icon: '▤', category: 'documents' },
  { id: 'processing', label: 'Processing', icon: '◌', status: 'processing' },
  { id: 'deleted', label: 'Deleted', icon: '⊘', status: 'deleted' }
];

const FILE_STATUSES = ['active', 'pending', 'processing', 'archived', 'deleted'];
const EMPTY_FILE_QUERY = { search: '', bucket: '', status: '', owner_type: '', owner_id: '', storage_backend: '', content_type: '', sort: '', category: '', page: 1, perPage: 25 };

function FileCatalogPanel({ db, gateway, runStatusCall, showToast }) {
  const [fileScope, setFileScope] = useState('all');
  const [queryOpen, setQueryOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY_FILE_QUERY);
  const [applied, setApplied] = useState(EMPTY_FILE_QUERY);
  const [listResult, setListResult] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const [modal, setModal] = useState(null);
  const queryId = useId();
  const queryButton = useRef(null);
  const listRequestId = useRef(0);
  const currentView = FILE_VIEWS.find((view) => view.id === fileScope);
  const nextQuery = { ...draft, perPage: applied.perPage, page: 1 };
  const files = extractArray(listResult?.data, ['data.items', 'items']);
  const totalFiles = listResult?.data?.data?.total_items;

  useEffect(() => {
    if (db) void refreshFiles(EMPTY_FILE_QUERY);
    return () => { listRequestId.current += 1; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db]);

  async function refreshFiles(query = applied, scope = fileScope) {
    const requestId = ++listRequestId.current;
    await runStatusCall(async () => {
      const started = performance.now();
      const data = await gateway(buildFileListRequest(db, query));
      if (requestId === listRequestId.current) {
        setFileScope(scope);
        setApplied(query);
        setListResult({ data, durationMs: performance.now() - started });
      }
    });
  }

  function selectFileScope(scope) {
    const view = FILE_VIEWS.find((item) => item.id === scope);
    const next = { ...applied, status: view.status || '', category: view.category || '', content_type: '', page: 1 };
    setDraft(next);
    setQueryOpen(false);
    void refreshFiles(next, scope);
  }

  function resetQuery() {
    setDraft({ ...EMPTY_FILE_QUERY, status: currentView.status || '', category: currentView.category || '' });
  }

  function openFileForm(file) {
    const form = emptyFileForm();
    if (file) {
      for (const field of Object.keys(form)) {
        if (field !== 'metadataText') form[field] = String(file[field] ?? '');
      }
      form.metadataText = pretty(file.metadata || {});
    }
    setSelectedFile(null);
    setModal({ editing: !!file, form });
  }

  async function viewFile(file) {
    setSelectedFile(file);
    await runStatusCall(async () => {
      const data = await gateway({ db, operation: 'file_get', payload: { id: file.id } });
      setSelectedFile((current) => current === file ? data?.data?.item || file : current);
    });
  }

  async function submitMetadata() {
    const { editing, form } = modal;
    const [metadata, error] = tryParseJson(form.metadataText || '{}');
    if (error) return `Invalid metadata JSON: ${error.message}`;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return 'Metadata must be a JSON object.';
    try {
      await gateway({
        db,
        operation: editing ? 'file_update' : 'file_create',
        payload: buildFileMetadataPayload(form, metadata)
      });
    } catch (error) {
      return error.message || 'Could not save file metadata.';
    }
    setModal(null);
    showToast(editing ? 'File metadata updated' : 'File metadata added');
    await refreshFiles();
  }

  async function deleteSelectedFile(purge = false) {
    if (!selectedFile?.id) return;
    const label = purge ? 'Purge metadata' : 'Soft delete metadata';
    if (!window.confirm(`${label} for ${selectedFile.id}? Actual object bytes are not deleted.`)) return;
    const result = await runStatusCall(() => gateway({
      db,
      operation: 'file_delete',
      payload: { id: selectedFile.id, purge }
    }));
    if (!result) return;
    setSelectedFile(null);
    showToast(purge ? 'File metadata purged' : 'File metadata soft deleted');
    await refreshFiles();
  }

  return (
    <DataBrowserFrame
      label="Files"
      showItemCount={false}
      items={FILE_VIEWS.map((view) => ({ ...view, count: view.id === fileScope ? totalFiles : undefined }))}
      selected={fileScope}
      onSelect={selectFileScope}
      searchPlaceholder="Filter file views..."
    >
      <section aria-label="Files workspace" className={`data-browser-stack min-w-0 ${queryOpen ? 'workspace-query-open' : ''}`}>
        <div className="shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line bg-slate-50 px-4 py-2">
            <h4 className="min-w-0 font-mono text-xs font-bold text-slate-900">{currentView.label}</h4>
            <div className="flex flex-wrap gap-2">
              <button ref={queryButton} type="button" onClick={() => setQueryOpen(!queryOpen)} aria-expanded={queryOpen} aria-controls={queryOpen ? queryId : undefined} className={queryOpen ? 'btn-primary' : 'btn-secondary'}>Query</button>
              <WorkspaceActions addLabel="Add File" refreshLabel="Refresh Files" onAdd={() => openFileForm()} onRefresh={() => refreshFiles()} />
            </div>
          </div>
          {queryOpen ? (
            <WorkspaceQuery
              id={queryId}
              title="File Query"
              request={buildFileListRequest(db, nextQuery)}
              onClose={() => { setQueryOpen(false); queryButton.current?.focus(); }}
              onRun={() => refreshFiles(nextQuery)}
              onReset={resetQuery}
              showToast={showToast}
            >
              <FileCatalogQuery form={draft} onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))} />
            </WorkspaceQuery>
          ) : null}
        </div>
        <FileCatalogTable
          title="Files"
          files={files}
          response={listResult?.data}
          durationMs={listResult?.durationMs}
          onView={viewFile}
          onEdit={openFileForm}
          onPage={(page) => refreshFiles({ ...applied, page })}
          onPageSize={(perPage) => refreshFiles({ ...applied, page: 1, perPage })}
        />
      </section>

      {modal ? (
        <WorkspaceDialog
          icon="files"
          title={modal.editing ? 'Edit File' : 'Add File'}
          subtitle={modal.editing
            ? <code className="min-w-0 break-all">{modal.form.filename || modal.form.id}</code>
            : 'Register file metadata without uploading the file bytes.'}
          submitLabel={modal.editing ? 'Save Changes' : 'Add File'}
          busyLabel={modal.editing ? 'Saving...' : 'Adding...'}
          onClose={() => setModal(null)}
          onSubmit={submitMetadata}
          canSubmit={!!(modal.form.storage_backend.trim() && modal.form.storage_path.trim())}
        >
          <FileCatalogForm form={modal.form} onChange={(patch) => setModal((current) => ({ ...current, form: { ...current.form, ...patch } }))} editing={modal.editing} />
        </WorkspaceDialog>
      ) : null}

      {selectedFile ? (
        <FileCatalogDetail
          file={selectedFile}
          onClose={() => setSelectedFile(null)}
          onEdit={() => openFileForm(selectedFile)}
          onSoftDelete={() => deleteSelectedFile()}
          onPurge={() => deleteSelectedFile(true)}
        />
      ) : null}
    </DataBrowserFrame>
  );
}

function FileCatalogQuery({ form, onChange }) {
  return (
    <div className="sqlite-query-builder">
      <div className="workspace-query-fields">
        <Field label="Search" value={form.search} onChange={(search) => onChange({ search })} placeholder="Filename, path, file or owner ID" />
        <Field label="Bucket" value={form.bucket} onChange={(bucket) => onChange({ bucket })} placeholder="All buckets" />
        <label className="block">
          <span className="field-label">Status</span>
          <select value={form.status} onChange={(event) => onChange({ status: event.target.value })} className="field-input">
            <option value="">Any non-deleted status</option>
            {FILE_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
          </select>
        </label>
        <Field label="Owner Type" value={form.owner_type} onChange={(owner_type) => onChange({ owner_type })} placeholder="user" />
        <Field label="Owner ID" value={form.owner_id} onChange={(owner_id) => onChange({ owner_id })} placeholder="user_123" />
        <Field label="Storage Backend" value={form.storage_backend} onChange={(storage_backend) => onChange({ storage_backend })} placeholder="s3, local, external" />
        <Field label="Content Type" value={form.content_type} onChange={(content_type) => onChange({ content_type })} placeholder="image/png" />
        <Field label="Sort" value={form.sort} onChange={(sort) => onChange({ sort })} placeholder="uploaded_at desc" />
      </div>
    </div>
  );
}

function FileCatalogForm({ form, onChange, editing }) {
  const [formatError, setFormatError] = useState('');
  const metadataId = useId();

  function formatMetadata() {
    try {
      onChange({ metadataText: formatJsonText(form.metadataText || '{}') });
      setFormatError('');
    } catch (error) {
      setFormatError(error.message);
    }
  }

  return (
    <>
      {editing ? <div className="sqlite-row-keys"><span className="field-label mb-0">File ID</span><code className="min-w-0 break-all text-xs font-semibold">{form.id}</code></div> : null}
      <section className="space-y-2.5">
        <h4 className="field-label">Storage Location</h4>
        <div className="sqlite-row-fields">
          <Field label="Storage Backend (Required)" value={form.storage_backend} onChange={(storage_backend) => onChange({ storage_backend })} placeholder="s3, local, external" />
          <Field label="Bucket" value={form.bucket} onChange={(bucket) => onChange({ bucket })} placeholder="default" />
          <Field label="Storage Path (Required)" value={form.storage_path} onChange={(storage_path) => onChange({ storage_path })} placeholder="s3://bucket/path/file.png" className="sm:col-span-2" />
        </div>
      </section>
      <section className="space-y-2.5 border-t border-panel-line pt-3">
        <h4 className="field-label">File Details</h4>
        <div className="sqlite-row-fields">
          <Field label="Filename" value={form.filename} onChange={(filename) => onChange({ filename })} placeholder="avatar.png" />
          <label className="block">
            <span className="field-label">Status</span>
            <select value={form.status} onChange={(event) => onChange({ status: event.target.value })} className="field-input">
              {[...new Set([...FILE_STATUSES, form.status])].map((status) => <option key={status} value={status}>{status}</option>)}
            </select>
          </label>
          <Field label="Content Type" value={form.content_type} onChange={(content_type) => onChange({ content_type })} placeholder="image/png" />
          <Field label="Size (Bytes)" type="number" value={form.size_bytes} onChange={(size_bytes) => onChange({ size_bytes })} placeholder="182331" />
          {!editing ? <Field label="File ID (Optional)" value={form.id} onChange={(id) => onChange({ id })} placeholder="Generated when omitted" /> : null}
          <Field label="SHA256" value={form.sha256} onChange={(sha256) => onChange({ sha256 })} />
        </div>
      </section>
      <section className="space-y-2.5 border-t border-panel-line pt-3">
        <h4 className="field-label">Ownership and Lifecycle</h4>
        <div className="sqlite-row-fields">
          <Field label="Owner Type" value={form.owner_type} onChange={(owner_type) => onChange({ owner_type })} placeholder="user" />
          <Field label="Owner ID" value={form.owner_id} onChange={(owner_id) => onChange({ owner_id })} placeholder="u123" />
          <Field label="Uploaded At" value={form.uploaded_at} onChange={(uploaded_at) => onChange({ uploaded_at })} placeholder="RFC3339 timestamp" />
          <Field label="Expires At" value={form.expires_at} onChange={(expires_at) => onChange({ expires_at })} placeholder="RFC3339 timestamp" />
        </div>
      </section>
      <section className="space-y-2.5 border-t border-panel-line pt-3">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={metadataId} className="field-label mb-0">Metadata JSON</label>
          <button type="button" onClick={formatMetadata} className="btn-label">Format</button>
        </div>
        <JsonEditor id={metadataId} value={form.metadataText} onChange={(metadataText) => { setFormatError(''); onChange({ metadataText }); }} minHeight="100px" className="sqlite-query-textarea" />
        {formatError ? <p role="alert" className="text-xs text-danger">{formatError}</p> : null}
      </section>
    </>
  );
}

function FileCatalogDetail({ file, onClose, onEdit, onSoftDelete, onPurge }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-label="File Details">
      <section className="w-full max-w-3xl overflow-hidden rounded-md border border-slate-300 bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-base font-semibold text-slate-950">{file.filename || file.id}</h3>
              <FileStatusPill status={file.status} />
            </div>
            <p className="mt-1 truncate font-mono text-xs text-slate-500" title={file.storage_path}>{file.storage_path}</p>
          </div>
          <button type="button" onClick={onClose} className="modal-close" aria-label="Close File Details" title="Close"><span aria-hidden="true">&times;</span></button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto p-5">
          <div className="grid gap-2 md:grid-cols-2">
            <IdentitySummaryRow label="Id" value={file.id} />
            <IdentitySummaryRow label="Bucket" value={file.bucket} />
            <IdentitySummaryRow label="Backend" value={file.storage_backend} />
            <IdentitySummaryRow label="Owner" value={[file.owner_type, file.owner_id].filter(Boolean).join(': ') || 'n/a'} />
            <IdentitySummaryRow label="Content Type" value={file.content_type} />
            <IdentitySummaryRow label="Size" value={file.size_bytes !== undefined ? `${formatNumber(file.size_bytes)} bytes` : 'n/a'} />
            <IdentitySummaryRow label="Uploaded" value={file.uploaded_at} />
            <IdentitySummaryRow label="Updated" value={file.updated_at} />
            <IdentitySummaryRow label="Expires" value={file.expires_at} />
            <IdentitySummaryRow label="SHA256" value={file.sha256} />
          </div>
          <details className="mt-4 rounded-md border border-slate-200 bg-slate-50 p-3">
            <summary className="cursor-pointer text-xs font-semibold text-slate-700">Metadata JSON</summary>
            <pre className="mt-3 max-h-56 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-xs text-slate-100">{pretty(file.metadata || {})}</pre>
          </details>
          <div className="mt-4 rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-800">Deleting here changes metadata only. KDB does not remove the underlying file bytes.</div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-4">
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={onSoftDelete} className="btn-danger">Soft Delete</button>
            <button type="button" onClick={onPurge} className="btn-danger">Purge Metadata</button>
          </div>
          <button type="button" onClick={onEdit} className="btn-primary">Edit Metadata</button>
        </div>
      </section>
    </div>
  );
}

function FileCatalogTable({ title = 'File Inventory', files, response, durationMs, onView, onEdit, onPage, onPageSize }) {
  const pagination = response?.data?.pagination || {};
  const page = Number(pagination.page || 1);
  const perPage = Number(pagination.per_page || response?.data?.limit || 25);
  const totalItems = Number(pagination.total_items || response?.data?.total_items || files.length || 0);
  return (
    <section className="panel data-browser-table-panel">
      <div className="panel-header-row">
        <div>
          <h3 className="text-sm font-semibold text-slate-950">{title}</h3>
          <p className="text-xs text-slate-500">
            {files.length} shown of {formatNumber(totalItems)}
            {durationMs !== null && durationMs !== undefined ? <span className="ml-2 font-mono text-emerald-700">Completed in {formatDuration(durationMs)}</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="Files per page" value={perPage} onChange={(event) => onPageSize(Number(event.target.value))} className="field-input w-24 text-xs">
            {[10, 25, 50, 100, 200].map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <button onClick={() => onPage(Math.max(1, page - 1))} disabled={page <= 1} className="btn-secondary disabled:opacity-50">Prev</button>
          <span className="font-mono text-xs text-slate-500">Page {page} / {pagination.total_pages || 1}</span>
          <button onClick={() => onPage(page + 1)} disabled={!pagination.next_page} className="btn-secondary disabled:opacity-50">Next</button>
        </div>
      </div>
      <div className="data-browser-table-scroll p-4">
        {!files.length ? <EmptyCards message="No file metadata found for this query." /> : (
          <table className="file-catalog-table w-full min-w-[980px] border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                {['#', 'File', 'Bucket', 'Owner', 'Backend', 'Size', 'Status', 'Uploaded', 'Actions'].map((key) => (
                  <th key={key} scope="col" className="sticky top-0 border-b border-slate-300 bg-slate-100 px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">{key}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {files.map((file, index) => (
                <tr key={file.id || index} className="odd:bg-white even:bg-slate-50">
                  <td className="border-b border-slate-200 px-3 py-2 font-mono text-xs text-slate-500">{((page - 1) * perPage) + index + 1}</td>
                  <td className="max-w-[320px] border-b border-slate-200 px-3 py-2">
                    <div className="truncate text-sm font-semibold text-slate-900" title={file.filename || file.id}>{file.filename || file.id}</div>
                    <div className="truncate font-mono text-[11px] text-slate-500" title={file.storage_path}>{file.storage_path}</div>
                  </td>
                  <td className="border-b border-slate-200 px-3 py-2 font-mono text-xs text-slate-700">{file.bucket}</td>
                  <td className="border-b border-slate-200 px-3 py-2 text-xs text-slate-700">{[file.owner_type, file.owner_id].filter(Boolean).join(': ') || 'n/a'}</td>
                  <td className="border-b border-slate-200 px-3 py-2 text-xs text-slate-700">{file.storage_backend}</td>
                  <td className="border-b border-slate-200 px-3 py-2 font-mono text-xs text-slate-700">{formatNumber(file.size_bytes || 0)}</td>
                  <td className="border-b border-slate-200 px-3 py-2"><FileStatusPill status={file.status} /></td>
                  <td className="border-b border-slate-200 px-3 py-2 text-xs text-slate-700">{formatTimestamp(file.uploaded_at)}</td>
                  <td className="border-b border-slate-200 px-3 py-2">
                    <div className="flex gap-2">
                      <button type="button" onClick={() => onView(file)} className="btn-label-secondary">View</button>
                      <button type="button" onClick={() => onEdit(file)} className="btn-label">Edit</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

function FileStatusPill({ status }) {
  const value = String(status || 'active');
  const tone = value === 'deleted'
    ? 'bg-rose-50 text-rose-700'
    : value === 'active'
      ? 'bg-emerald-50 text-emerald-700'
      : 'bg-slate-100 text-slate-700';
  return <span className={`rounded-full px-2 py-1 text-[11px] font-semibold ${tone}`}>{value}</span>;
}

function emptyFileForm() {
  return {
    id: '',
    bucket: 'default',
    storage_backend: 's3',
    storage_path: '',
    filename: '',
    content_type: '',
    size_bytes: '',
    sha256: '',
    status: 'active',
    owner_type: '',
    owner_id: '',
    uploaded_at: '',
    expires_at: '',
    metadataText: '{}'
  };
}

function buildFileListRequest(db, query) {
  return {
    db,
    operation: 'file_query',
    payload: cleanPayload({
      search: query.search,
      bucket: query.bucket,
      status: query.status,
      owner_type: query.owner_type,
      owner_id: query.owner_id,
      storage_backend: query.storage_backend,
      content_type: query.content_type,
      file_category: query.category,
      sort: query.sort,
      page: parseOptionalInt(query.page) || 1,
      per_page: parseOptionalInt(query.perPage) || 25
    })
  };
}

function buildFileMetadataPayload(form, metadata) {
  return cleanPayload({
    id: form.id,
    bucket: form.bucket,
    storage_backend: form.storage_backend,
    storage_path: form.storage_path,
    filename: form.filename,
    content_type: form.content_type,
    size_bytes: parseOptionalInt(form.size_bytes),
    sha256: form.sha256,
    status: form.status,
    owner_type: form.owner_type,
    owner_id: form.owner_id,
    uploaded_at: form.uploaded_at,
    expires_at: form.expires_at,
    metadata
  });
}

function buildDocumentQueryRequest(db, namespace, form) {
  const [filter, error] = tryParseJson(form.filterText || '{}');
  if (error) return { error: `Invalid filter JSON: ${error.message}` };
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return { error: 'Filter must be a JSON object.' };
  return {
    request: {
      db,
      operation: 'query',
      namespace,
      payload: cleanPayload({
        filter,
        search: userFormValue(form.search),
        sort: form.sort.trim() || '_created_at desc',
        page: Math.max(1, parseOptionalInt(form.page) || 1),
        per_page: Math.max(1, parseOptionalInt(form.perPage) || 25),
        _user_id: userFormValue(form.userId),
        attach_users: form.attachUsers || undefined,
        attach_user_fields: form.attachUsers ? splitCsv(form.attachUserFields) : undefined,
        include_system_timestamps: true,
        include_metadata: true
      })
    }
  };
}

function DatastoreQueryFields({ form, onChange }) {
  const filterId = useId();
  const [filterMode, setFilterMode] = useState(() => form.filterText === '{}' ? 'builder' : 'json');
  const [rules, setRules] = useState([]);
  const [draft, setDraft] = useState({ field: '', op: '=', value: '' });
  const builderFilter = pretty(compileFilterRules(rules));
  const builderIsCurrent = form.filterText === builderFilter;
  const shownRules = builderIsCurrent ? rules : [];

  function saveRules(next) {
    setRules(next);
    onChange({ filterText: pretty(compileFilterRules(next)), page: '1' });
  }

  function addRule() {
    const field = draft.field.trim();
    if (!field) return;
    saveRules([...shownRules, { ...draft, field, id: `${Date.now()}-${Math.random().toString(16).slice(2)}` }]);
    setDraft((current) => ({ ...current, field: '', value: '' }));
  }

  return (
    <div className="sqlite-query-builder space-y-3">
      <div className="workspace-query-fields">
        <Field label="Search (FTS5)" value={form.search} onChange={(search) => onChange({ search, page: '1' })} placeholder="Word, phrase, or prefix" />
        <Field label="Sort" value={form.sort} onChange={(sort) => onChange({ sort })} placeholder="_created_at desc, name asc" />
        <Field label="Page" type="number" value={form.page} onChange={(page) => onChange({ page })} placeholder="1" />
        <Field label="Per Page" type="number" value={form.perPage} onChange={(perPage) => onChange({ perPage })} placeholder="25" />
        <Field label="_user_id" value={form.userId} onChange={(userId) => onChange({ userId, page: '1' })} placeholder="Optional identity user ID" />
        <div className="flex items-end"><CheckboxField label="Attach Users" checked={form.attachUsers} onChange={(attachUsers) => onChange({ attachUsers })} /></div>
        {form.attachUsers ? <Field label="Attach User Fields" value={form.attachUserFields} onChange={(attachUserFields) => onChange({ attachUserFields })} placeholder="id, first_name, last_name, profile_photo" className="sm:col-span-2" /> : null}
      </div>

      <div className="space-y-2.5 border-t border-panel-line pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h5 className="field-label mb-0">Filter</h5>
          <div className="flex gap-1" aria-label="Filter editor mode">
            <button type="button" onClick={() => setFilterMode('builder')} aria-pressed={filterMode === 'builder'} className={filterMode === 'builder' ? 'btn-primary' : 'btn-secondary'}>Builder</button>
            <button type="button" onClick={() => setFilterMode('json')} aria-pressed={filterMode === 'json'} className={filterMode === 'json' ? 'btn-primary' : 'btn-secondary'}>JSON</button>
          </div>
        </div>
        {filterMode === 'builder' ? (
          <>
            <div className="workspace-query-fields" onKeyDown={(event) => {
              if (event.key === 'Enter' && event.target.tagName === 'INPUT') {
                event.preventDefault();
                addRule();
              }
            }}>
              <Field label="Field" value={draft.field} onChange={(field) => setDraft((current) => ({ ...current, field }))} placeholder="email, profile.age, tags[]" />
              <label className="block">
                <span className="field-label">Operator</span>
                <select value={draft.op} onChange={(event) => setDraft((current) => ({ ...current, op: event.target.value }))} className="field-input">
                  {filterOperators.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                </select>
              </label>
              <Field label="Value" value={draft.value} onChange={(value) => setDraft((current) => ({ ...current, value }))} placeholder='"active", 10, true, ["a","b"]' />
              <div className="flex items-end">
                <button type="button" onClick={addRule} disabled={!draft.field.trim()} className="btn-secondary">{!builderIsCurrent && form.filterText !== '{}' ? 'Replace Filter' : 'Add Rule'}</button>
              </div>
            </div>
            {shownRules.length ? (
              <div className="flex flex-wrap items-center gap-2">
                {shownRules.map((rule) => (
                  <span key={rule.id} className="inline-flex max-w-full items-center gap-2 rounded border border-panel-line bg-white px-2 py-1 font-mono text-xs">
                    <span className="truncate font-semibold">{rule.field} {rule.op} {rule.value || 'null'}</span>
                    <button type="button" onClick={() => saveRules(rules.filter((item) => item.id !== rule.id))} aria-label={`Remove rule for ${rule.field}`} className="btn-label-secondary">X</button>
                  </span>
                ))}
                <button type="button" onClick={() => saveRules([])} className="btn-label-secondary">Clear Rules</button>
              </div>
            ) : null}
          </>
        ) : (
          <div>
            <label className="sr-only" htmlFor={filterId}>Filter JSON</label>
            <JsonEditor id={filterId} value={form.filterText} onChange={(filterText) => onChange({ filterText, page: '1' })} minHeight="80px" className="sqlite-query-textarea" />
          </div>
        )}
      </div>
    </div>
  );
}

function QueryConsole({
  requestText,
  requestFormat,
  response,
  responseDurationMs,
  requestOpen,
  historyOpen,
  requestHistory,
  onToggleRequest,
  onToggleHistory,
  onRequestChange,
  onFormat,
  onCopyCurl,
  onRun,
  onUseHistory,
  onClearHistory
}) {
  const requestId = useId();
  const historyId = useId();

  return (
    <section aria-label="Query workspace" className="gateway-query-workspace">
      <header className="gateway-query-toolbar">
        <div className="flex flex-wrap items-center gap-2.5">
          <KokoaIcon name="query" className="h-4 w-4 text-primary-deep" />
          <h2 className="text-sm font-bold text-ink">Query</h2>
          <code className="rounded border border-panel-line bg-surface px-1.5 py-0.5 text-xs text-muted">POST /gateway</code>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={onToggleRequest} aria-expanded={requestOpen} aria-controls={requestId} className="btn-secondary">{requestOpen ? 'Hide Request' : 'Show Request'}</button>
          <button type="button" onClick={onToggleHistory} aria-expanded={historyOpen} aria-controls={historyId} className={historyOpen ? 'btn-primary' : 'btn-secondary'}>History</button>
          <button type="button" onClick={onRun} className="btn-primary">Send</button>
        </div>
      </header>
      <div id={historyId} hidden={!historyOpen}>
        {historyOpen ? <RequestHistory items={requestHistory} onUse={onUseHistory} onClear={onClearHistory} /> : null}
      </div>
      <div id={requestId} hidden={!requestOpen}>
        {requestOpen ? (
          <div className="gateway-query-request">
            <StructuredEditor
              label="Request"
              description="Requests use the active database and are always sent as JSON."
              format={requestFormat}
              value={requestText}
              onChange={onRequestChange}
              actions={(
                <>
                  <button type="button" onClick={onFormat} className="btn-secondary">Format</button>
                  <button type="button" onClick={onCopyCurl} className="btn-secondary">Copy cURL</button>
                </>
              )}
            />
          </div>
        ) : null}
      </div>
      <ResponsePanel data={response} durationMs={responseDurationMs} workspace />
    </section>
  );
}

function RequestHistory({ items, onUse, onClear }) {
  return (
    <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-600">Recent Requests</h4>
          <p className="text-xs text-slate-500">Stored in this browser so you can quickly rerun common admin requests.</p>
        </div>
        {items.length ? <button type="button" onClick={onClear} className="btn-secondary">Clear</button> : null}
      </div>
      {items.length ? (
        <div className="flex gap-2 overflow-auto pb-1">
          {items.map((item) => (
            <button key={item.id} type="button" onClick={() => onUse(item)} className="w-52 shrink-0 rounded-md border border-panel-line bg-white px-3 py-2 text-left transition hover:border-primary/50 hover:bg-primary-soft">
              <div className="truncate font-mono text-xs font-semibold text-slate-950">{item.operation}{item.namespace ? ` · ${item.namespace}` : ''}</div>
              <div className="mt-1 truncate text-[11px] text-slate-500">{formatTimestamp(item.at)}</div>
            </button>
          ))}
        </div>
      ) : <div className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-3 text-xs text-slate-500">No request history yet. Send a request and it will appear here.</div>}
    </div>
  );
}

function DocumentsPanel({ rows, response, durationMs, sort, namespace, requestText, page, pageSize, selectedIds, onSelectedIds, onPage, onPageSize, onSort, onReset, onView, onEdit, onBatch, preferences, onSavePreferences }) {
  const [tablePreferences, setTablePreferences] = useState(() => normalizeDocumentTablePreferences(preferences));
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [preferencesDirty, setPreferencesDirty] = useState(false);
  const normalizedRows = rows.map(normalizeDocumentForDisplay);
  const flattenedRows = tablePreferences.topLevelOnly
    ? normalizedRows
    : normalizedRows.map((row) => flattenDocumentForTable(row));
  const keys = [...new Set(flattenedRows.flatMap((row) => Object.keys(row)))];
  const orderedKeys = orderDocumentColumns(keys, tablePreferences.columnOrder);
  const shownKeys = orderedKeys.filter((key) => key.startsWith('_') || !tablePreferences.hiddenColumns.includes(key));
  const hiddenCount = orderedKeys.length - shownKeys.length;
  const scrollKeys = shownKeys.filter((key) => key !== '_id');
  const [sortKey, sortDir = ''] = String(sort || '').trim().split(/\s+/);
  const filterSummary = summarizeRequestFilter(requestText);
  const userScope = summarizeRequestUserId(requestText);
  const pagination = response?.data?.pagination || {};
  const totalItems = Number(response?.data?.total_items ?? pagination.total_items ?? rows.length);
  const totalPages = Number(pagination.total_pages || Math.max(1, Math.ceil(totalItems / Math.max(pageSize, 1))));
  const nextPage = response?.data?.next_page ?? pagination.next_page;
  const prevPage = pagination.prev_page || (page > 1 ? page - 1 : null);
  const allPageIds = rows.map(documentId).filter(Boolean);
  const allSelected = allPageIds.length > 0 && allPageIds.every((id) => selectedIds.includes(id));

  useEffect(() => {
    setTablePreferences(normalizeDocumentTablePreferences(preferences));
    setPreferencesDirty(false);
  }, [namespace, preferences]);

  function toggleAll(value) {
    if (!value) {
      onSelectedIds(selectedIds.filter((id) => !allPageIds.includes(id)));
      return;
    }
    onSelectedIds([...new Set([...selectedIds, ...allPageIds])]);
  }

  function toggleOne(id, value) {
    if (!id) return;
    if (value) onSelectedIds([...new Set([...selectedIds, id])]);
    else onSelectedIds(selectedIds.filter((item) => item !== id));
  }

  function toggleColumn(key) {
    if (key.startsWith('_')) return;
    updateTablePreferences({
      hiddenColumns: tablePreferences.hiddenColumns.includes(key)
        ? tablePreferences.hiddenColumns.filter((item) => item !== key)
        : [...tablePreferences.hiddenColumns, key]
    });
  }

  function updateTablePreferences(patch) {
    setTablePreferences((current) => normalizeDocumentTablePreferences({ ...current, ...patch }));
    setPreferencesDirty(true);
  }

  function moveColumn(key, direction) {
    const order = [...orderedKeys];
    const index = order.indexOf(key);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= order.length) return;
    [order[index], order[nextIndex]] = [order[nextIndex], order[index]];
    updateTablePreferences({ columnOrder: order });
  }

  async function copyResponseJson() {
    await navigator.clipboard.writeText(pretty(response || {}));
  }

  return (
    <section className="document-table-panel data-browser-table-panel">
      <div className="document-table-toolbar">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-bold text-slate-950">Documents</h3>
            {rows.length ? <span className="document-table-count">{rows.length}</span> : null}
          </div>
          <p className="mt-0.5 text-xs text-slate-600">{rows.length ? 'Results from the latest query.' : 'Run a query or select a namespace to load documents.'}{durationMs !== null && durationMs !== undefined ? <span className="ml-2 font-mono text-emerald-700">{formatDuration(durationMs)}</span> : null}</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="document-table-control-group">
            <button onClick={onReset} disabled={!namespace} className="document-table-control">Reset</button>
          </div>
          <div className="document-table-control-group">
            <button onClick={() => setColumnsOpen((value) => !value)} disabled={!orderedKeys.length} className={`document-table-control ${columnsOpen ? 'document-table-control-active' : ''}`}>Columns{hiddenCount ? ` · ${hiddenCount}` : ''}</button>
            <button onClick={() => updateTablePreferences({ topLevelOnly: !tablePreferences.topLevelOnly })} disabled={!rows.length} className={`document-table-control ${tablePreferences.topLevelOnly ? '' : 'document-table-control-active'}`}>{tablePreferences.topLevelOnly ? 'Expand Nested Columns' : 'Collapse Nested Columns'}</button>
            {preferencesDirty ? <button type="button" onClick={() => onSavePreferences(tablePreferences)} disabled={namespace === SYSTEM_SETTINGS_NAMESPACE} className="document-table-control document-table-control-save">Save View</button> : null}
          </div>
          <div className="document-table-control-group">
            <button onClick={() => setJsonOpen((value) => !value)} disabled={!response} className={`document-table-control ${jsonOpen ? 'document-table-control-active' : ''}`}>JSON</button>
            <button onClick={copyResponseJson} disabled={!response} className="document-table-control">Copy</button>
          </div>
          <select aria-label="Bulk Actions" onChange={(e) => e.target.value ? onBatch(e.target.value) : null} value="" disabled={!selectedIds.length} className="document-table-select">
            <option value="">{selectedIds.length ? `${selectedIds.length} selected` : 'Bulk Actions'}</option>
            <option value="delete">Delete selected</option>
            <option value="set_ttl">Set TTL</option>
            <option value="purge">Purge selected</option>
          </select>
          <select aria-label="Documents per page" value={pageSize} onChange={(e) => onPageSize(Number(e.target.value))} className="document-table-select">
            {[10, 25, 50, 100, 250].map((size) => <option key={size} value={size}>{size} rows</option>)}
          </select>
        </div>
      </div>
      <QueryContextBar
        namespace={namespace}
        sort={sort}
        page={page}
        pageSize={pageSize}
        totalItems={totalItems}
        selectedCount={selectedIds.length}
        filterSummary={filterSummary}
        userScope={userScope}
      />
      {columnsOpen ? (
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-4">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h4 className="text-sm font-bold text-slate-950">Table Settings</h4>
              <p className="text-xs text-slate-600">Choose fields, reorder columns, select nested-field mode, and save the default sort for this namespace.</p>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label>
                <span className="field-label">Default Sort</span>
                <input value={tablePreferences.defaultSort} onChange={(event) => updateTablePreferences({ defaultSort: event.target.value })} placeholder="_created_at desc" className="mini-input min-w-56" />
              </label>
              <button type="button" onClick={() => updateTablePreferences({ defaultSort: sort || '_created_at desc' })} className="btn-secondary">Use Current Sort</button>
              <button type="button" onClick={() => onSavePreferences(tablePreferences)} disabled={!preferencesDirty || namespace === SYSTEM_SETTINGS_NAMESPACE} className="btn-primary">Save Settings</button>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {orderedKeys.map((key, index) => (
              <div key={key} className={`flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 ${tablePreferences.hiddenColumns.includes(key) ? 'border-slate-200 bg-white text-slate-500' : 'border-slate-300 bg-white text-slate-900'}`}>
                <input type="checkbox" checked={!tablePreferences.hiddenColumns.includes(key)} disabled={key.startsWith('_')} onChange={() => toggleColumn(key)} aria-label={`Show ${key}`} />
                <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold" title={key}>{key}</span>
                <button type="button" onClick={() => moveColumn(key, -1)} disabled={index === 0} className="btn-label" aria-label={`Move ${key} left`}>←</button>
                <button type="button" onClick={() => moveColumn(key, 1)} disabled={index === orderedKeys.length - 1} className="btn-label" aria-label={`Move ${key} right`}>→</button>
              </div>
            ))}
          </div>
          {namespace === SYSTEM_SETTINGS_NAMESPACE ? <p className="mt-3 text-xs font-semibold text-amber-700">Table preferences are not persisted while browsing the reserved {SYSTEM_SETTINGS_NAMESPACE} namespace.</p> : null}
        </div>
      ) : null}
      {jsonOpen ? (
        <div className="border-b border-slate-200 p-4">
          <JsonEditor value={pretty(response || {})} onChange={() => {}} minHeight="220px" readOnly />
        </div>
      ) : null}
      <div className="document-table-viewport">
        {rows.length ? (
          <table className="document-table-grid">
            <thead>
              <tr>
                <th className="document-table-head document-table-head-number">#</th>
                <th className="document-table-head document-table-head-check"><input type="checkbox" checked={allSelected} onChange={(e) => toggleAll(e.target.checked)} aria-label="Select all rows on this page" /></th>
                <th className="document-table-head document-table-head-id">
                  <SortHeader label="_id" active={sortKey === '_id'} dir={sortDir} onClick={() => onSort('_id')} />
                </th>
                {scrollKeys.map((key) => <th key={key} className="document-table-head document-table-head-scroll"><SortHeader label={key} active={sortKey === key} dir={sortDir} onClick={() => onSort(key)} /></th>)}
                <th className="document-table-head document-table-head-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, idx) => {
                const flat = flattenedRows[idx] || {};
                const id = documentId(row);
                return (
                  <tr key={`${documentId(row) || idx}-${idx}`} className={`document-table-row ${selectedIds.includes(id) ? 'document-table-row-selected' : ''}`}>
                    <td className="document-table-cell document-table-cell-number">{(page - 1) * pageSize + idx + 1}</td>
                    <td className="document-table-cell document-table-cell-check"><input type="checkbox" checked={selectedIds.includes(id)} disabled={!id} onChange={(e) => toggleOne(id, e.target.checked)} aria-label={`Select document ${id}`} /></td>
                    <td className="document-table-cell document-table-cell-id">
                      <DocumentIdValue value={id || flat._id} onView={() => onView(row)} />
                    </td>
                    {scrollKeys.map((key) => (
                      <td key={key} className="document-table-cell document-table-cell-value">
                        <DocumentTableValue value={flat[key]} />
                      </td>
                    ))}
                    <td className="document-table-cell document-table-cell-actions">
                      <div className="flex flex-nowrap justify-end gap-2">
                        <button type="button" onClick={() => onView(row)} className="btn-label-secondary">View</button>
                        <button type="button" onClick={() => onEdit(row)} disabled={!id} className="btn-label">Edit</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <EmptyCards message={response ? 'No documents matched this query. Try changing the filter, sort, or namespace.' : 'Select a namespace or run a query to load documents here.'} />
        )}
      </div>
      <div className="document-table-footer">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>Page <strong className="font-mono text-slate-950">{page}</strong> of <strong className="font-mono text-slate-950">{totalPages}</strong></span>
          <span><strong className="font-mono text-slate-950">{formatNumber(totalItems)}</strong> total</span>
          {selectedIds.length ? <span className="font-semibold text-primary">{selectedIds.length} selected</span> : null}
        </div>
        <div className="flex gap-2">
          <button onClick={() => prevPage ? onPage(prevPage) : null} disabled={!prevPage} className="btn-secondary">Previous</button>
          <button onClick={() => nextPage ? onPage(nextPage) : null} disabled={!nextPage && page >= totalPages} className="btn-secondary">Next</button>
        </div>
      </div>
    </section>
  );
}

function DocumentIdValue({ value, onView }) {
  const [copied, setCopied] = useState(false);
  const text = formatCell(value);

  async function copy() {
    if (!text) return;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  return (
    <div className="flex min-w-0 items-center gap-2">
      <span onDoubleClick={copy} className="min-w-0 flex-1 cursor-copy truncate" title={`${text}\nDouble-click to copy`}>{truncateMiddle(text, 10, 8)}</span>
      {copied ? <span className="shrink-0 font-sans text-[10px] font-semibold text-emerald-700">Copied</span> : null}
      <button type="button" onClick={onView} className="shrink-0 rounded border border-slate-200 bg-white px-1.5 py-0.5 font-sans text-[10px] font-medium text-slate-500 hover:border-slate-300 hover:text-slate-800">View</button>
    </div>
  );
}

function DocumentTableValue({ value }) {
  const [expanded, setExpanded] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const structured = value !== null && typeof value === 'object';

  async function copyValue() {
    const content = structured ? pretty(value) : formatCell(value);
    await navigator.clipboard.writeText(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  if (structured) {
    const array = Array.isArray(value);
    const count = array ? value.length : Object.keys(value).length;
    const treeValue = array ? { value } : value;
    return (
      <div className="relative min-w-[150px] max-w-[280px]">
        <button type="button" onClick={() => setExpanded((current) => !current)} className="inline-flex items-center gap-1.5 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-sans text-[11px] font-medium text-slate-500 hover:border-slate-300 hover:bg-white hover:text-slate-700">
          <span>{expanded ? '⌄' : '›'}</span>
          <span>[{array ? 'Array' : 'Object'}]</span>
          <span className="text-slate-400">{count}</span>
        </button>
        {expanded ? (
          <div className="relative z-0 mt-2 max-h-64 w-full max-w-[280px] overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-2">
            <DocumentUiEditor value={pretty(treeValue)} readOnly />
            <div className="sticky bottom-0 mt-2 flex items-center gap-2 bg-slate-50 py-1 font-sans">
              <button type="button" onClick={() => setModalOpen(true)} className="text-xs font-semibold text-primary">Open Full Value</button>
              <button type="button" onClick={copyValue} className="text-xs font-semibold text-slate-600">Copy</button>
              {copied ? <span className="text-[10px] font-semibold text-emerald-700">Copied</span> : null}
            </div>
          </div>
        ) : null}
        {modalOpen ? <DocumentValueModal value={value} onClose={() => setModalOpen(false)} /> : null}
      </div>
    );
  }

  const text = formatCell(value);
  const long = text.length > 120 || text.includes('\n');
  const visible = expanded ? text.slice(0, 1200) : text.slice(0, 120);
  return (
    <div className="min-w-[150px] max-w-[300px]">
      <div onDoubleClick={copyValue} className={`${expanded ? 'max-h-32 overflow-auto whitespace-pre-wrap break-words' : 'truncate'} cursor-copy`} title={`${long && !expanded ? text : ''}${long && !expanded ? '\n' : ''}Double-click to copy`}>
        {visible}{text.length > visible.length ? '…' : ''}
      </div>
      {long ? (
        <div className="mt-1 flex gap-2 font-sans">
          <button type="button" onClick={() => setExpanded((current) => !current)} className="text-xs font-semibold text-primary">{expanded ? 'Collapse' : 'Expand'}</button>
          {expanded && text.length > 1200 ? <button type="button" onClick={() => setModalOpen(true)} className="text-xs font-semibold text-primary">View Full</button> : null}
          {copied ? <span className="text-[10px] font-semibold text-emerald-700">Copied</span> : null}
        </div>
      ) : null}
      {!long && copied ? <div className="mt-1 font-sans text-[10px] font-semibold text-emerald-700">Copied</div> : null}
      {modalOpen ? <DocumentValueModal value={value} onClose={() => setModalOpen(false)} /> : null}
    </div>
  );
}

function DocumentValueModal({ value, onClose }) {
  const [copied, setCopied] = useState(false);
  const content = value !== null && typeof value === 'object' ? pretty(value) : String(value ?? 'null');
  async function copy() {
    await navigator.clipboard.writeText(content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-label="Full document value">
      <div className="flex max-h-[88vh] w-full max-w-5xl flex-col rounded-md border border-slate-300 bg-white shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h3 className="text-base font-bold text-slate-950">Full Value</h3>
            <p className="text-xs text-slate-600">Complete untruncated field content.</p>
          </div>
          <div className="flex items-center gap-2">
            {copied ? <span className="text-xs font-semibold text-emerald-700">Copied</span> : null}
            <button type="button" onClick={copy} className="btn-secondary">Copy Value</button>
            <button type="button" onClick={onClose} className="modal-close" aria-label="Close Full Document Value" title="Close"><span aria-hidden="true">&times;</span></button>
          </div>
        </div>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words p-5 font-mono text-sm text-slate-800">{content}</pre>
      </div>
    </div>,
    document.body
  );
}

function QueryContextBar({ namespace, sort, page, pageSize, totalItems, selectedCount, filterSummary, userScope }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs">
      <ContextPill label="Namespace" value={namespace || 'none'} mono />
      <ContextPill label="Sort" value={sort || 'none'} mono />
      <ContextPill label="Page" value={`${page} / ${pageSize}`} mono />
      <ContextPill label="Total" value={formatNumber(totalItems)} mono />
      {userScope ? <ContextPill label="_user_id" value={userScope} mono tone="selected" /> : null}
      {filterSummary ? <ContextPill label="Filter" value={filterSummary} mono /> : <ContextPill label="Filter" value="none" />}
      {selectedCount ? <ContextPill label="Selected" value={formatNumber(selectedCount)} mono tone="selected" /> : null}
    </div>
  );
}

function ContextPill({ label, value, mono = false, tone = 'default' }) {
  return (
    <span className={`inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-1 ${tone === 'selected' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-slate-200 bg-white text-slate-600'}`}>
      <span className="font-semibold text-slate-500">{label}:</span>
      <span className={`truncate ${mono ? 'font-mono' : ''}`}>{value}</span>
    </span>
  );
}

function SortHeader({ label, active, dir, onClick }) {
  return (
    <button onClick={onClick} className="flex max-w-full items-center gap-1 text-left uppercase tracking-wide hover:text-primary" title={`Sort by ${label}`}>
      <span className="truncate">{label}</span>
      <span className={`text-[10px] ${active ? 'text-emerald-700' : 'text-slate-400'}`}>{active ? (String(dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC') : '↕'}</span>
    </button>
  );
}

function EntryModal({ modal, onChange, onClose, onSubmit }) {
  const deleting = modal.mode === 'delete';
  const title = deleting ? 'Delete Entry' : 'Add Entry';
  return (
    <WorkspaceDialog
      icon="data"
      title={title}
      subtitle={deleting ? 'Delete archives the entry unless you select Purge.' : 'Choose a namespace and enter the document in YAML or JSON.'}
      submitLabel={modal.dryRun ? 'Run Preview' : title}
      busyLabel={modal.dryRun ? 'Running...' : deleting ? 'Deleting...' : 'Saving...'}
      onClose={onClose}
      onSubmit={onSubmit}
      canSubmit={!!modal.namespace?.trim() && (!deleting || !!modal.id?.trim())}
      destructive={deleting && !modal.dryRun}
      wide={!deleting}
    >
      <section className="space-y-2.5">
        <h4 className="field-label">Entry Settings</h4>
        <div className="sqlite-row-fields">
          <Field label="Namespace" value={modal.namespace || ''} onChange={(namespace) => onChange({ namespace })} placeholder="users, products, events..." readOnly={deleting || !modal.useCustomNamespace} />
          {deleting ? (
            <>
              <Field label="Document ID" value={modal.id || ''} onChange={(id) => onChange({ id })} placeholder="Document ID" />
              <Field label="TTL Seconds" value={modal.ttlSeconds} onChange={(ttlSeconds) => onChange({ ttlSeconds })} placeholder="Archive TTL" />
              <Field label="Max Docs" value={modal.maxDocs} onChange={(maxDocs) => onChange({ maxDocs })} placeholder="1" />
              <CheckboxField label="Purge Hard Delete" checked={modal.purge} onChange={(purge) => onChange({ purge })} />
            </>
          ) : (
            <>
              {modal.defaultNamespace ? (
                <CheckboxField
                  label="Use Different Namespace"
                  checked={modal.useCustomNamespace}
                  onChange={(useCustomNamespace) => onChange({ useCustomNamespace, namespace: useCustomNamespace ? modal.namespace : modal.defaultNamespace })}
                />
              ) : null}
              <Field label="_user_id" value={modal.userId || ''} onChange={(userId) => onChange({ userId })} placeholder="Optional identity user ID" />
              <Field label="TTL Seconds" value={modal.ttlSeconds} onChange={(ttlSeconds) => onChange({ ttlSeconds })} placeholder="Optional" />
              <label className="block">
                <span className="field-label">Expiry Behavior</span>
                <select value={modal.expiryBehavior} onChange={(event) => onChange({ expiryBehavior: event.target.value })} className="field-input">
                  <option value="archive">Archive</option>
                  <option value="delete">Delete</option>
                </select>
              </label>
              <Field label="Unique Fields" value={modal.uniqueFields} onChange={(uniqueFields) => onChange({ uniqueFields })} placeholder="email, profile.account_id" />
              <label className="block">
                <span className="field-label">On Conflict</span>
                <select value={modal.onConflict} onChange={(event) => onChange({ onConflict: event.target.value })} className="field-input">
                  <option value="">Default</option>
                  <option value="skip">Skip</option>
                  <option value="error">Error</option>
                </select>
              </label>
            </>
          )}
          <CheckboxField label="Dry Run" checked={modal.dryRun} onChange={(dryRun) => onChange({ dryRun })} />
        </div>
      </section>
      {!deleting ? (
        <StructuredEditor
          label="Document"
          description="Enter one object or an array of objects."
          format={modal.dataFormat}
          value={modal.dataText}
          onChange={(dataText, dataFormat) => onChange({ dataText, dataFormat })}
          minHeight="200px"
        />
      ) : null}
    </WorkspaceDialog>
  );
}

function BatchActionModal({ modal, onChange, onClose, onSubmit }) {
  const setTtl = modal.action === 'set_ttl';
  const purge = modal.action === 'purge';
  const title = setTtl ? 'Set Document TTL' : purge ? 'Purge Selected Documents' : 'Delete Selected Documents';
  return (
    <WorkspaceDialog
      icon="data"
      title={title}
      subtitle={`${modal.ids.length} selected ${modal.ids.length === 1 ? 'document' : 'documents'}`}
      submitLabel={modal.dryRun ? 'Run Preview' : setTtl ? 'Set TTL' : purge ? 'Purge Documents' : 'Delete Documents'}
      busyLabel={modal.dryRun ? 'Running...' : setTtl ? 'Updating...' : 'Deleting...'}
      onClose={onClose}
      onSubmit={onSubmit}
      destructive={!setTtl && !modal.dryRun}
    >
      <div className="sqlite-row-keys">
        <span className="field-label mb-0">Namespace</span>
        <code className="min-w-0 break-all text-xs font-semibold">{modal.namespace}</code>
      </div>
      <div>
        <h4 className="field-label">Selected IDs</h4>
        <div className="max-h-28 overflow-auto break-all rounded border border-panel-line bg-primary-soft px-3 py-2 font-mono text-xs">{modal.ids.join(', ')}</div>
      </div>
      {setTtl ? (
        <div className="sqlite-row-fields">
          <Field label="TTL Seconds" value={modal.ttlSeconds} onChange={(ttlSeconds) => onChange({ ttlSeconds })} placeholder="3600" />
          <label className="block">
            <span className="field-label">Expiry Behavior</span>
            <select value={modal.expiryBehavior} onChange={(event) => onChange({ expiryBehavior: event.target.value })} className="field-input">
              <option value="archive">Archive</option>
              <option value="delete">Delete</option>
            </select>
          </label>
        </div>
      ) : (
        <p className="rounded border border-panel-line px-3 py-2 text-sm">{purge ? 'Purge permanently deletes these documents without archiving them.' : 'Delete moves these documents to the archive.'}</p>
      )}
      <CheckboxField label="Dry Run" checked={modal.dryRun} onChange={(dryRun) => onChange({ dryRun })} />
    </WorkspaceDialog>
  );
}

function CheckboxField({ label, checked, onChange }) {
  return (
    <label className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm font-semibold text-slate-700">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 rounded border-slate-300 text-primary focus:ring-primary" />
      {label}
    </label>
  );
}

function NamespacesPanel({ namespaces, selected, onSelect, compact = false }) {
  const [term, setTerm] = useState('');
  const filtered = namespaces.filter((item) => namespaceLabel(item).toLowerCase().includes(term.trim().toLowerCase()));
  return (
    <section className="panel">
      <div className={`flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 ${compact ? 'px-3 py-3' : 'px-4 py-3'}`}>
        <div>
          <h3 className="text-sm font-semibold text-slate-950">Namespaces</h3>
          <p className="text-xs text-slate-500">{compact ? 'Select a namespace to browse documents.' : 'Browse namespaces for the selected database. Selecting one opens Datastore with that namespace loaded and its data fetched automatically.'}</p>
        </div>
        <div className={compact ? 'w-full' : 'w-full sm:w-72'}>
          <Field label="Search namespaces" value={term} onChange={setTerm} placeholder="users, events, logs" />
        </div>
      </div>
      <NamespaceTable namespaces={filtered} selected={selected} onSelect={onSelect} compact={compact} emptyMessage={namespaces.length ? 'No namespaces match that search.' : 'No namespaces loaded yet. Use Refresh namespaces after selecting or creating a DB.'} />
    </section>
  );
}

function NamespaceTable({ namespaces, selected, onSelect, compact = false, emptyMessage = 'No namespaces loaded yet. Use Refresh namespaces after selecting or creating a DB.' }) {
  if (compact) {
    return (
      <div className="max-h-[720px] overflow-auto p-2">
        <div className="mb-2 flex items-center justify-between px-1 text-xs text-slate-500">
          <span>{namespaces.length} namespace{namespaces.length === 1 ? '' : 's'}</span>
          <span>live docs</span>
        </div>
        {namespaces.length ? (
          <div className="space-y-1">
            {namespaces.map((item, idx) => {
              const name = namespaceLabel(item);
              const active = selected === name;
              return (
                <button key={`${name}-${idx}`} onClick={() => onSelect(name)} className={`grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg border px-3 py-2 text-left transition ${active ? 'border-primary bg-primary/10 text-primary' : 'border-slate-200 bg-white text-slate-700 hover:border-primary/40 hover:bg-primary/5'}`}>
                  <span className="truncate font-mono text-xs font-semibold">{name}</span>
                  <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-500">{formatNumber(item.live_count ?? item.count ?? 0)}</span>
                </button>
              );
            })}
          </div>
        ) : <EmptyCards message={emptyMessage} />}
      </div>
    );
  }
  return (
    <div className="overflow-auto p-4">
      <div className="mb-3 flex items-center justify-between">
        <p className="text-xs text-slate-500">Select a namespace to target request presets.</p>
        <div className="text-xs text-slate-500">{namespaces.length} namespace{namespaces.length === 1 ? '' : 's'}</div>
      </div>
      {namespaces.length ? (
        <table className="w-full min-w-[720px] border-separate border-spacing-0 text-sm">
          <thead>
            <tr>
              {['name', 'live count', 'live size', 'archive count', 'archive size', ''].map((head) => <th key={head} className="border-b border-slate-300 bg-slate-100 px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-600">{head}</th>)}
            </tr>
          </thead>
          <tbody>
            {namespaces.map((item, idx) => {
              const name = namespaceLabel(item);
              return (
                <tr key={`${name}-${idx}`} className={selected === name ? 'bg-primary/15' : 'odd:bg-white even:bg-slate-50'}>
                  <td className="border-b border-slate-200 px-3 py-2 font-mono text-xs font-semibold text-slate-900">{name}</td>
                  <td className="border-b border-slate-200 px-3 py-2">{item.live_count ?? item.count ?? 0}</td>
                  <td className="border-b border-slate-200 px-3 py-2">{formatBytes(item.live_bytes ?? item.size_bytes)}</td>
                  <td className="border-b border-slate-200 px-3 py-2">{item.__kdb_archive_count ?? item.archive_count ?? 0}</td>
                  <td className="border-b border-slate-200 px-3 py-2">{formatBytes(item.__kdb_archive_bytes ?? item.archive_bytes)}</td>
                  <td className="border-b border-slate-200 px-3 py-2 text-right"><button onClick={() => onSelect(name)} className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold hover:border-primary hover:text-primary">View</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : <EmptyCards message={emptyMessage} />}
    </div>
  );
}

const IDENTITY_VIEWS = [
  { id: 'all', label: 'All Identities', icon: '◎' },
  { id: 'active', label: 'Active Users', icon: '●', status: 'active' },
  { id: 'unverified', label: 'Unverified', icon: '○', emailVerified: false },
  { id: 'suspended', label: 'Suspended', icon: '⊘', status: 'suspended' }
];

const identityStatuses = ['active', 'inactive', 'suspended', 'deleted', 'banned'];
const identityProviders = ['', 'google', 'github', 'facebook', 'apple', 'microsoft', 'linkedin', 'x', 'discord', 'amazon', 'auth0', 'okta', 'custom'];
const EMPTY_IDENTITY_QUERY = { search: '', status: '', emailVerified: '', email: '', username: '', sort: '', page: 1, perPage: 25 };
const EMPTY_IDENTITY_LOOKUP = { user_id: '', email: '', username: '', provider: '', provider_user_id: '' };

function emptyIdentityForm() {
  return {
    ...EMPTY_IDENTITY_LOOKUP,
    phone: '',
    first_name: '',
    last_name: '',
    profile_photo: '',
    status: 'active',
    status_reason: '',
    requires_password_change: false,
    dataText: '{}'
  };
}

function IdentityPanel({ db, gateway, runStatusCall, showToast }) {
  const [identityScope, setIdentityScope] = useState('all');
  const [activePanel, setActivePanel] = useState(null);
  const [draft, setDraft] = useState(EMPTY_IDENTITY_QUERY);
  const [applied, setApplied] = useState(EMPTY_IDENTITY_QUERY);
  const [lookup, setLookup] = useState(EMPTY_IDENTITY_LOOKUP);
  const [listResult, setListResult] = useState(null);
  const [selectedUserIds, setSelectedUserIds] = useState([]);
  const [selectedUserDetails, setSelectedUserDetails] = useState(null);
  const [detailTab, setDetailTab] = useState('overview');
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
    await runStatusCall(async () => {
      const started = performance.now();
      const data = await gateway(buildIdentityListRequest(db, query));
      if (requestId !== listRequestId.current) return;
      setIdentityScope(scope);
      setApplied(query);
      setListResult({ data, durationMs: performance.now() - started });
      setSelectedUserIds([]);
    });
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
      setDetailTab('overview');
      setProviderForm({ provider: 'github', provider_user_id: '', email: item.email || '', dataText: '{}' });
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

  function openIdentityForm(user) {
    const form = emptyIdentityForm();
    if (user) {
      Object.assign(form, {
        user_id: user.id,
        email: user.email ?? '',
        username: user.username ?? '',
        phone: user.phone ?? '',
        first_name: user.first_name ?? '',
        last_name: user.last_name ?? '',
        profile_photo: user.profile_photo ?? '',
        requires_password_change: !!user.requires_password_change,
        dataText: pretty(user.data ?? {})
      });
    }
    closeDetails();
    setModal({ form, editing: !!user });
  }

  async function submitIdentity() {
    const { editing, form } = modal;
    if (!editing && Boolean(form.provider) !== Boolean(form.provider_user_id.trim())) {
      return 'Provider and provider user ID must be provided together.';
    }
    const [data, error] = tryParseJson(form.dataText || '{}');
    if (error) return `Invalid application data JSON: ${error.message}`;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Application data must be a JSON object.';
    try {
      await gateway(buildIdentityProfileRequest(db, form, editing, data));
    } catch (error) {
      return error.message || 'Could not save the identity.';
    }
    setModal(null);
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
      provider_user_id: source.provider_user_id,
      email: action === 'link' ? source.email : undefined,
      data: action === 'link' ? parseJsonObjectOrEmpty(providerForm.dataText) : undefined
    });
    if (!payload.provider || !payload.provider_user_id) return showToast('Provider and provider user ID are required', true);
    const operation = action === 'unlink' ? 'user_unlink_provider' : 'user_link_provider';
    const requestId = detailRequestId.current;
    const result = await runStatusCall(() => gateway({ db, operation, payload }));
    if (!result) return;
    if (requestId === detailRequestId.current) {
      if (action === 'link') updateProvider({ provider_user_id: '', email: selectedUserDetails.item.email || '', dataText: '{}' });
      await runStatusCall(() => fetchUserDetails(userId, requestId));
    }
    showToast(action === 'link' ? 'Provider linked' : 'Provider unlinked');
    await refreshUsers();
  }

  async function updateSelectedStatus() {
    const requestId = detailRequestId.current;
    const result = await runStatusCall(() => gateway(buildIdentityStatusRequest(db, statusForm)));
    if (!result) return;
    if (requestId === detailRequestId.current) {
      await runStatusCall(() => fetchUserDetails(statusForm.user_id, requestId));
    }
    showToast('Identity status updated');
    await refreshUsers();
  }

  async function deleteSelectedIdentity(purge) {
    const userId = selectedUserDetails?.item?.id;
    if (!userId) return;
    const label = purge ? 'Purge identity and all related metadata' : 'Soft delete identity';
    if (!window.confirm(`${label}?`)) return;
    const requestId = detailRequestId.current;
    const result = await runStatusCall(() => gateway({ db, operation: 'user_delete', payload: { user_id: userId, purge } }));
    if (!result) return;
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
        showItemCount={false}
        items={IDENTITY_VIEWS.map((view) => ({ ...view, count: view.id === identityScope ? totalUsers : undefined }))}
        selected={identityScope}
        onSelect={selectIdentityScope}
        searchPlaceholder="Filter identity views..."
      >
        <section aria-label="Identity workspace" className={`data-browser-stack min-w-0 ${activePanel ? 'workspace-query-open' : ''}`}>
          <div className="shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line bg-slate-50 px-4 py-2">
              <h4 className="min-w-0 font-mono text-xs font-bold text-slate-900">{currentView.label}</h4>
              <div className="flex flex-wrap gap-2">
                <button ref={queryButton} type="button" onClick={() => changePanel('query')} aria-expanded={activePanel === 'query'} aria-controls={activePanel === 'query' ? panelId : undefined} className={activePanel === 'query' ? 'btn-primary' : 'btn-secondary'}>Query</button>
                <button ref={findButton} type="button" onClick={() => changePanel('find')} aria-expanded={activePanel === 'find'} aria-controls={activePanel === 'find' ? panelId : undefined} className={activePanel === 'find' ? 'btn-primary' : 'btn-secondary'}>Find Identity</button>
                <WorkspaceActions addLabel="Add Identity" refreshLabel="Refresh Identities" onAdd={() => openIdentityForm()} onRefresh={() => refreshUsers()} />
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
              >
                <IdentityQueryFields form={draft} onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))} />
              </WorkspaceQuery>
            ) : null}
            {activePanel === 'find' ? (
              <WorkspaceQuery id={panelId} title="Exact Identity Lookup" runLabel="Find Identity" resetLabel="Reset" request={lookupRequest} onClose={closePanel} onRun={findIdentity} onReset={() => setLookup(EMPTY_IDENTITY_LOOKUP)} showToast={showToast}>
                <IdentityLookupForm form={lookup} onChange={setLookup} />
              </WorkspaceQuery>
            ) : null}
          </div>
          <IdentityUsersTable
            title="Identities"
            users={users}
            response={listResult?.data}
            durationMs={listResult?.durationMs}
            selectedIds={selectedUserIds}
            onSelectedIds={setSelectedUserIds}
            onPage={(page) => refreshUsers({ ...applied, page })}
            onPageSize={(perPage) => refreshUsers({ ...applied, page: 1, perPage })}
            onView={loadUserDetails}
            onEdit={openIdentityForm}
            onBulk={(action) => setBulkModal({ action, status: 'active', status_reason: '', purge: false })}
          />
        </section>
      </DataBrowserFrame>

      {modal ? (
        <WorkspaceDialog
          icon="identity"
          title={modal.editing ? 'Edit Identity' : 'Add Identity'}
          subtitle={modal.editing ? <code className="min-w-0 break-all">{modal.form.email || modal.form.username || modal.form.user_id}</code> : 'Store an identity profile and optionally link its first provider.'}
          submitLabel={modal.editing ? 'Save Changes' : 'Add Identity'}
          busyLabel={modal.editing ? 'Saving...' : 'Adding...'}
          onClose={() => setModal(null)}
          onSubmit={submitIdentity}
        >
          <IdentityUserForm form={modal.form} onChange={(patch) => setModal((current) => ({ ...current, form: { ...current.form, ...patch } }))} editing={modal.editing} />
        </WorkspaceDialog>
      ) : null}

      {selectedUserDetails ? (
        <IdentityUserDetailPanel
          details={selectedUserDetails}
          tab={detailTab}
          onTab={setDetailTab}
          onClose={closeDetails}
          onEdit={() => openIdentityForm(selectedUserDetails.item)}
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

function IdentityUsersTable({ title, users, response, durationMs, selectedIds, onSelectedIds, onPage, onPageSize, onView, onEdit, onBulk }) {
  const pagination = response?.data?.pagination || {};
  const allSelected = users.length > 0 && users.every((user) => selectedIds.includes(user.id));

  function toggleAll(checked) {
    onSelectedIds(checked ? users.map((user) => user.id).filter(Boolean) : []);
  }

  function toggleOne(id, checked) {
    onSelectedIds(checked ? [...new Set([...selectedIds, id])] : selectedIds.filter((item) => item !== id));
  }

  return (
    <section className="panel data-browser-table-panel">
      <div className="panel-header-row">
        <div>
          <h3 className="text-sm font-semibold text-slate-950">{title}</h3>
          <p className="text-xs text-slate-500">
            {formatNumber(response?.data?.total_items || 0)} total user{response?.data?.total_items === 1 ? '' : 's'}
            {durationMs !== null && durationMs !== undefined ? <span className="ml-2 font-mono text-primary">Completed in {formatDuration(durationMs)}</span> : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Bulk Actions" value="" onChange={(event) => event.target.value && onBulk(event.target.value)} disabled={!selectedIds.length} className="field-input h-9 w-48 py-1 text-xs">
            <option value="">Bulk Actions</option>
            <option value="status">Update Status</option>
            <option value="delete">Delete Selected</option>
          </select>
        </div>
      </div>
      <div className="data-browser-table-scroll p-4">
        {users.length ? (
          <table className="data-grid min-w-[1240px]">
            <thead>
              <tr>
                <th className="data-grid-head w-10"><input type="checkbox" aria-label="Select all users on this page" checked={allSelected} onChange={(event) => toggleAll(event.target.checked)} /></th>
                <th className="data-grid-head">#</th>
                <th className="data-grid-head">Id</th>
                <th className="data-grid-head">Email</th>
                <th className="data-grid-head">Name</th>
                <th className="data-grid-head">Username</th>
                <th className="data-grid-head">Phone</th>
                <th className="data-grid-head">Login Methods</th>
                <th className="data-grid-head">Status</th>
                <th className="data-grid-head">Password Change</th>
                <th className="data-grid-head">Last Login</th>
                <th className="data-grid-head">Created</th>
                <th className="data-grid-head sticky right-0 z-30 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user, index) => (
                <tr key={user.id || index} className="odd:bg-white even:bg-slate-50">
                  <td className="data-grid-cell"><input type="checkbox" aria-label={`Select ${identityDisplayName(user)}`} checked={selectedIds.includes(user.id)} onChange={(event) => toggleOne(user.id, event.target.checked)} /></td>
                  <td className="data-grid-cell">{Number(response?.data?.offset || 0) + index + 1}</td>
                  <td className="data-grid-cell font-mono" title={user.id}>{truncateMiddle(user.id, 10, 8)}</td>
                  <td className="data-grid-cell">{user.email || '-'}</td>
                  <td className="data-grid-cell">{[user.first_name, user.last_name].filter(Boolean).join(' ') || '-'}</td>
                  <td className="data-grid-cell">{user.username || '-'}</td>
                  <td className="data-grid-cell">{user.phone || '-'}</td>
                  <td className="data-grid-cell"><LoginMethods methods={user.login_methods || []} /></td>
                  <td className="data-grid-cell"><IdentityStatusPill status={user.status} /></td>
                  <td className="data-grid-cell">
                    {user.requires_password_change
                      ? <span className="inline-flex rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-700">Required</span>
                      : <span className="text-xs text-slate-400">No</span>}
                  </td>
                  <td className="data-grid-cell">{user.last_login_at || '-'}</td>
                  <td className="data-grid-cell">{user.created_at || '-'}</td>
                  <td className="sticky right-0 z-10 w-px border-b border-l border-slate-200 bg-inherit px-3 py-2">
                    <div className="flex justify-end gap-2">
                      <button type="button" onClick={() => onView(user)} className="btn-label-secondary">View</button>
                      <button type="button" onClick={() => onEdit(user)} className="btn-label">Edit</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <EmptyCards message="No users match this query." />}
      </div>
      <PaginationBar
        page={pagination.page || 1}
        perPage={pagination.per_page || response?.data?.limit || 25}
        totalPages={pagination.total_pages || 0}
        count={response?.data?.count || 0}
        totalItems={response?.data?.total_items || 0}
        onPage={onPage}
        onPageSize={onPageSize}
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

function IdentityUserDetailPanel({ details, tab, onTab, onClose, onEdit, providerForm, onProviderChange, onLinkProvider, onUnlinkProvider, statusForm, onStatusChange, onSaveStatus, onDelete, onPurge }) {
  const user = details.item || {};
  const providers = details.providers || [];
  const events = details.events || [];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4">
      <section role="dialog" aria-modal="true" aria-label="Identity Details" className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-md border border-slate-300 bg-white">
        <div className="border-b border-slate-200 px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="truncate text-lg font-semibold text-slate-950">{identityDisplayName(user)}</h3>
                <IdentityStatusPill status={user.status} />
              </div>
              <p className="mt-1 truncate text-sm text-slate-500">{user.email || user.username || 'No email or username'}</p>
              <p className="mt-1 truncate font-mono text-[11px] text-slate-400" title={user.id}>{user.id}</p>
            </div>
            <button type="button" onClick={onClose} className="modal-close" aria-label="Close Identity Details" title="Close"><span aria-hidden="true">&times;</span></button>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {['overview', 'providers', 'lifecycle'].map((item) => (
              <button key={item} type="button" onClick={() => onTab(item)} className={`btn-tab ${tab === item ? 'btn-tab-active' : 'btn-tab-idle'}`}>{formatIdentityLabel(item)}</button>
            ))}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          {tab === 'overview' ? (
            <div className="space-y-5 p-5">
              <div className="flex justify-end"><button type="button" onClick={onEdit} className="btn-primary">Edit Identity</button></div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <IdentitySummaryRow label="Email" value={user.email} />
                <IdentitySummaryRow label="Username" value={user.username} />
                <IdentitySummaryRow label="Phone" value={user.phone} />
                <IdentitySummaryRow label="First Name" value={user.first_name} />
                <IdentitySummaryRow label="Last Name" value={user.last_name} />
                <IdentitySummaryRow label="Email Verified" value={user.email_verified ? 'Yes' : 'No'} />
                <IdentitySummaryRow label="Password Change" value={user.requires_password_change ? 'Required' : 'Not Required'} />
                <IdentitySummaryRow label="Last Login" value={user.last_login_at} />
                <IdentitySummaryRow label="Created" value={user.created_at} />
                <IdentitySummaryRow label="Updated" value={user.updated_at} />
              </div>
              <div><div className="field-label">Login Methods</div><LoginMethods methods={user.login_methods || []} /></div>
              {user.profile_photo ? <div><div className="field-label">Profile Photo</div><div className="mt-1 break-all rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">{user.profile_photo}</div></div> : null}
              <div><div className="field-label">Application Data</div><pre className="mt-1 max-h-64 overflow-auto rounded-md bg-slate-950 p-3 text-xs text-slate-100">{pretty(user.data || {})}</pre></div>
            </div>
          ) : null}

          {tab === 'providers' ? (
            <div className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.8fr)]">
              <div>
                <div className="mb-3"><h4 className="text-sm font-semibold text-slate-950">Linked Providers</h4><p className="mt-1 text-xs text-slate-500">External identities attached to this user.</p></div>
                <div className="space-y-2">
                  {providers.length ? providers.map((provider) => (
                    <div key={provider.id || `${provider.provider}:${provider.provider_user_id}`} className="rounded-md border border-slate-200 bg-slate-50 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-950">{formatIdentityLabel(provider.provider)}</div>
                          <div className="mt-1 truncate font-mono text-xs text-slate-600" title={provider.provider_user_id}>{provider.provider_user_id}</div>
                          <div className="mt-1 truncate text-xs text-slate-500">{provider.email || 'No provider email'}</div>
                        </div>
                        <button type="button" onClick={() => onUnlinkProvider(provider)} className="btn-danger">Unlink</button>
                      </div>
                    </div>
                  )) : <EmptyCards message="No linked providers." />}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white p-4">
                <h4 className="text-sm font-semibold text-slate-950">Link Provider</h4>
                <p className="mt-1 text-xs text-slate-500">Attach an OAuth or external identity directly to this user.</p>
                <div className="mt-4 space-y-3">
                  <IdentityProviderSelect value={providerForm.provider} onChange={(provider) => onProviderChange({ provider })} label="Provider" />
                  <Field label="Provider User Id" value={providerForm.provider_user_id} onChange={(provider_user_id) => onProviderChange({ provider_user_id })} placeholder="External stable id" />
                  <Field label="Provider Email" value={providerForm.email} onChange={(email) => onProviderChange({ email })} placeholder="provider@example.com" />
                  <div><div className="field-label">Provider Data JSON</div><JsonEditor value={providerForm.dataText} onChange={(dataText) => onProviderChange({ dataText })} minHeight="120px" /></div>
                  <button type="button" onClick={onLinkProvider} className="btn-primary w-full">Link Provider</button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === 'lifecycle' ? (
            <div className="grid gap-5 p-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.85fr)]">
              <div className="space-y-4">
                <div><h4 className="text-sm font-semibold text-slate-950">Status Lifecycle</h4><p className="mt-1 text-xs text-slate-500">Change status now or schedule a transition back to another status.</p></div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <IdentityStatusSelect value={statusForm.status} onChange={(status) => onStatusChange({ status })} label="Status" />
                  <Field label="Reason" value={statusForm.status_reason} onChange={(status_reason) => onStatusChange({ status_reason })} placeholder="Optional reason" />
                  <Field label="Expires In Seconds" value={statusForm.status_expires_in} onChange={(status_expires_in) => onStatusChange({ status_expires_in, status_expires_at: '' })} placeholder="172800" />
                  <Field label="Expires At" value={statusForm.status_expires_at} onChange={(status_expires_at) => onStatusChange({ status_expires_at, status_expires_in: '' })} placeholder="2026-07-20T00:00:00Z" />
                  <IdentityStatusSelect value={statusForm.status_next} onChange={(status_next) => onStatusChange({ status_next })} label="Next Status" allowEmpty />
                  <Field label="Next Status Reason" value={statusForm.status_next_reason} onChange={(status_next_reason) => onStatusChange({ status_next_reason })} placeholder="Temporary status expired" />
                  <Field label="Changed By" value={statusForm.changed_by} onChange={(changed_by) => onStatusChange({ changed_by })} placeholder="admin:42" />
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={onSaveStatus} className="btn-primary">Save Status</button>
                  <button type="button" onClick={onDelete} className="btn-danger">Soft Delete</button>
                  <button type="button" onClick={onPurge} className="btn-danger">Purge Identity</button>
                </div>
                <p className="text-xs text-slate-500">Soft delete preserves the identity and reserves its email/provider mappings. Purge permanently removes related identity records.</p>
              </div>
              <div>
                <div className="mb-3"><h4 className="text-sm font-semibold text-slate-950">Lifecycle Events</h4><p className="mt-1 text-xs text-slate-500">Recent status and identity events.</p></div>
                <div className="max-h-[420px] space-y-2 overflow-auto">
                  {events.length ? events.map((event) => (
                    <div key={event.id} className="rounded-md border border-slate-200 bg-white p-3">
                      <div className="flex items-center justify-between gap-2"><span className="font-mono text-xs font-semibold text-slate-950">{event.event}</span><span className="text-[11px] text-slate-500">{event.created_at}</span></div>
                      <pre className="mt-2 overflow-auto rounded-lg bg-slate-950 p-2 text-[11px] text-slate-100">{pretty(event.data || {})}</pre>
                    </div>
                  )) : <EmptyCards message="No identity events." />}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

function IdentityProviderSelect({ value, onChange, label = 'Provider', allowEmpty = false, emptyLabel = 'Any Provider' }) {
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

function IdentityStatusSelect({ value, onChange, label = 'Status', allowEmpty = false }) {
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

function identityDisplayName(user) {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return fullName || user.username || user.email || user.id || 'Identity';
}

function formatIdentityLabel(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function IdentityStatusPill({ status }) {
  const value = String(status || 'unknown');
  const tone = value === 'active' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : value === 'deleted' || value === 'banned' ? 'bg-rose-50 text-rose-700 border-rose-200' : 'bg-amber-50 text-amber-700 border-amber-200';
  return <span className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{value}</span>;
}

function LoginMethods({ methods }) {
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

function PaginationBar({ page, perPage, totalPages, count, totalItems, onPage, onPageSize }) {
  const currentPage = Number(page || 1);
  const pages = Number(totalPages || 0);
  const canPrev = currentPage > 1;
  const canNext = pages ? currentPage < pages : count >= perPage;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 text-xs text-slate-600">
      <div>
        Showing page <span className="font-mono font-semibold text-slate-900">{currentPage}</span>
        {pages ? <> of <span className="font-mono font-semibold text-slate-900">{pages}</span></> : null}
        <span className="ml-2">Total {formatNumber(totalItems || 0)}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={perPage || 25} onChange={(event) => onPageSize(Number(event.target.value))} className="rounded-md border border-slate-300 bg-white px-2 py-1.5 font-semibold text-slate-700">
          {[10, 25, 50, 100, 200].map((value) => <option key={value} value={value}>{value} / page</option>)}
        </select>
        <button onClick={() => canPrev ? onPage(currentPage - 1) : null} disabled={!canPrev} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50">Prev</button>
        <button onClick={() => canNext ? onPage(currentPage + 1) : null} disabled={!canNext} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 font-semibold text-slate-700 disabled:cursor-not-allowed disabled:opacity-50">Next</button>
      </div>
    </div>
  );
}

function IdentityUserForm({ form, onChange, editing }) {
  const dataId = useId();

  return (
    <>
      {editing ? <div className="sqlite-row-keys"><span className="field-label mb-0">Identity ID</span><code className="min-w-0 break-all text-xs font-semibold">{form.user_id}</code></div> : null}
      <section className="space-y-2.5">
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

      <section className="space-y-2.5 border-t border-panel-line pt-3">
        <label htmlFor={dataId} className="field-label">Application Data JSON</label>
        <JsonEditor id={dataId} value={form.dataText} onChange={(dataText) => onChange({ dataText })} minHeight="100px" className="sqlite-query-textarea" />
      </section>
    </>
  );
}

function IdentitySummaryRow({ label, value }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2">
      <span className="font-semibold text-slate-500">{label}</span>
      <span className="max-w-[180px] truncate text-right font-mono text-slate-900" title={String(value || '')}>{value || '-'}</span>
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

function parseJsonObjectOrEmpty(text) {
  const [value, error] = tryParseJson(text || '{}');
  if (error || !value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value;
}

function userFormValue(value) {
  const text = String(value || '').trim();
  return text || undefined;
}

function SQLiteDbPanel({ db, gateway, runStatusCall, showToast }) {
  const [tables, setTables] = useState([]);
  const [activeTable, setActiveTable] = useState('');
  const [sql, setSql] = useState('SELECT name FROM sqlite_master WHERE type = "table" ORDER BY name;');
  const [paramsText, setParamsText] = useState('[]');
  const [response, setResponse] = useState(null);
  const [durationMs, setDurationMs] = useState(null);
  const [tableResult, setTableResult] = useState(null);
  const [structure, setStructure] = useState(null);
  const structureId = useId();
  const [rowModal, setRowModal] = useState(null);
  const [insertModal, setInsertModal] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [activePanel, setActivePanel] = useState(null);
  const sqlQueryId = useId();
  const queryButtonRef = useRef(null);
  const [queryWizard, setQueryWizard] = useState({
    table: '',
    columns: '*',
    where: '',
    orderBy: '',
    limit: '100'
  });
  const rows = bestRows(response);
  const queryOpen = activePanel === 'query';
  const structureOpen = activePanel === 'structure' && Boolean(activeTable && structure?.table === activeTable);
  const activeTableResult = tableResult?.table === activeTable ? tableResult : null;

  useEffect(() => {
    if (db) void refreshTables('initial');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db]);

  async function timed(request) {
    const startedAt = performance.now();
    const data = await gateway(request);
    return { data, durationMs: performance.now() - startedAt };
  }

  async function refreshTables(mode = 'refresh') {
    if (!db) return;
    const result = await runStatusCall(() => timed({ db, operation: 'sql_list_tables', payload: {} }));
    if (!result) return;
    const items = extractArray(result.data, ['data.items', 'items']);
    setTables(items);
    if (mode === 'initial' && items[0]?.name) {
      await browseTable(items[0].name);
    } else if (mode === 'all' || !items.some((item) => item.name === activeTable)) {
      setActiveTable('');
      setResponse(result.data);
      setDurationMs(result.durationMs);
      setTableResult(null);
    }
  }

  async function executeSql(nextSql = sql, nextParamsText = paramsText, resultSource = null, confirmation) {
    if (!db) return showToast('Select a DB first', true);
    const warning = confirmation || (isDangerousSql(nextSql) ? 'This SQL may delete data or drop a table. Continue?' : '');
    if (warning && !window.confirm(warning)) return;
    const [params, error] = tryParseJson(nextParamsText || '[]', []);
    if (error || !Array.isArray(params)) return showToast('Params must be a JSON array', true);
    setSql(nextSql);
    setParamsText(pretty(params));
    return runStatusCall(async () => {
      const { data, durationMs: ms } = await timed({ db, operation: 'sql_execute', payload: { sql: nextSql, params, commit: true } });
      setResponse(data);
      setDurationMs(ms);
      setTableResult(resultSource);
      return data;
    });
  }

  async function browseTable(table, dump = false) {
    const name = table || activeTable;
    if (!name) return;
    setActiveTable(name);
    setQueryWizard((prev) => ({ ...prev, table: name }));
    const schema = await runStatusCall(() => loadTableSchema(name));
    if (!schema) return;
    const source = sqlTableResultSource(name, schema);
    const columns = source.rowIdAlias ? `*, ${quoteIdent(source.rowIdColumn)} AS ${quoteIdent(source.rowIdAlias)}` : '*';
    await executeSql(`SELECT ${columns} FROM ${quoteIdent(name)}${dump ? '' : ' LIMIT 100'};`, '[]', source);
  }

  async function selectSqlObject(value) {
    setStructure(null);
    setActivePanel((panel) => panel === 'structure' ? null : panel);
    if (value === '__all') {
      setActiveTable('');
      await refreshTables('all');
      return;
    }
    await browseTable(value);
  }

  async function dumpTable(table) {
    await browseTable(table, true);
  }

  async function toggleStructure() {
    if (!activeTable) return;
    if (structureOpen) {
      setActivePanel(null);
      setStructure(null);
      return;
    }
    const request = { table: activeTable };
    setStructure(request);
    setActivePanel('structure');
    const result = await runStatusCall(() => timed({
      db, operation: 'sql_get_table_schema', payload: { table: request.table }
    }));
    setStructure((current) => current === request
      ? { table: request.table, result, loaded: true }
      : current);
  }

  function toggleQuery() {
    setActivePanel((panel) => panel === 'query' ? null : 'query');
    setStructure(null);
  }

  async function deleteAllRows(table) {
    const name = table || activeTable;
    if (!name) return;
    const result = await executeSql(`DELETE FROM ${quoteIdent(name)};`, '[]', null, `Delete all rows from ${name}? This cannot be undone.`);
    if (result) await browseTable(name);
  }

  async function loadTableSchema(table) {
    const name = table || activeTable;
    if (!name) return [];
    const { data } = await timed({ db, operation: 'sql_get_table_schema', payload: { table: name } });
    return normalizeTableSchema(extractArray(data, ['data.columns', 'data.items', 'columns', 'items']));
  }

  async function openInsertRow(table) {
    const name = table || activeTable;
    if (!name) return showToast('Choose a table first', true);
    await runStatusCall(async () => {
      const schema = await loadTableSchema(name);
      setActiveTable(name);
      setInsertModal({ table: name, schema, values: defaultInsertValues(schema) });
      return { ok: true };
    });
  }

  async function createTable(statement) {
    if (!/^CREATE\s+TABLE\b/i.test(statement.trim())) return 'Enter a CREATE TABLE statement.';
    const result = await executeSql(statement, '[]');
    if (!result) return 'The table could not be created. Check the SQL or choose a different table name.';
    setCreateOpen(false);
    await refreshTables();
  }

  async function saveRowEdit() {
    if (!rowModal) return;
    const changed = rowModal.schema.filter((column) => !column.isPrimaryKey
      && rowModal.values[column.name] !== rowModal.originalValues[column.name]);
    if (!changed.length) return 'Change at least one value before saving.';
    const missing = changed.find((column) => column.required && rowModal.values[column.name] === '');
    if (missing) return `${missing.name} cannot be cleared.`;
    const entries = changed.map((column) => [column.name, coerceSqlFormValue(rowModal.values[column.name], column) ?? null]);
    const assignments = entries.map(([key]) => `${quoteIdent(key)} = ?`).join(', ');
    const params = [...entries.map(([, value]) => value), ...rowModal.target.params];
    const updateSql = `UPDATE ${quoteIdent(rowModal.table)} SET ${assignments} WHERE ${rowModal.target.where};`;
    const result = await executeSql(updateSql, pretty(params));
    if (!result) return 'The changes could not be saved. Check the values and table constraints.';
    if (result.data?.rows_affected === 0) return 'This row no longer exists. Close the editor and reload the table.';
    setRowModal(null);
    await browseTable(rowModal.table);
  }

  async function deleteRow() {
    if (!rowModal) return;
    const statement = `DELETE FROM ${quoteIdent(rowModal.table)} WHERE ${rowModal.target.where};`;
    const result = await executeSql(statement, pretty(rowModal.target.params));
    if (!result) return 'The row could not be deleted. Check whether other rows reference it.';
    if (result.data?.rows_affected === 0) return 'This row no longer exists. Close the editor and reload the table.';
    setRowModal(null);
    await browseTable(rowModal.table);
  }

  async function saveInsertRow() {
    if (!insertModal?.table) return;
    const columns = insertModal.schema.filter((column) => !column.isPrimaryKey);
    const entries = columns
      .map((column) => [column.name, coerceSqlFormValue(insertModal.values[column.name], column)])
      .filter(([, value]) => value !== undefined);
    if (!entries.length) return 'Add at least one value to insert.';
    const insertSql = `INSERT INTO ${quoteIdent(insertModal.table)} (${entries.map(([key]) => quoteIdent(key)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')});`;
    const result = await executeSql(insertSql, pretty(entries.map(([, value]) => value)));
    if (!result) return 'The row could not be inserted. Check the values and table constraints, then try again.';
    const table = insertModal.table;
    setInsertModal(null);
    await browseTable(table);
  }

  async function copyResultRows() {
    await navigator.clipboard.writeText(pretty(rows));
    showToast('Table rows copied');
  }

  function updateQueryWizard(patch) {
    const next = { ...queryWizard, ...patch };
    setQueryWizard(next);
    const statement = buildSelectSql({ ...next, table: next.table || activeTable || tables[0]?.name });
    if (statement) setSql(statement);
  }

  function openEditRow(row) {
    const target = sqlRowTarget(activeTableResult, row);
    if (!target) return;
    const { table, schema } = activeTableResult;
    const values = Object.fromEntries(schema.map((column) => [column.name, stringifySqlFormValue(row[column.name], column)]));
    setRowModal({ table, schema, target, values, originalValues: values });
  }

  return (
    <section className="space-y-4">
      <DataBrowserFrame
        label="SQLiteDB"
        showItemCount={false}
        actions={(
          <>
            <button type="button" onClick={() => setCreateOpen(true)} className="btn-primary">Create Table</button>
            <button type="button" onClick={() => refreshTables()} className="btn-secondary inline-flex h-7 w-7 items-center justify-center p-0" aria-label="Refresh Tables" title="Refresh Tables">
              <KokoaIcon name="refresh" />
            </button>
          </>
        )}
        items={[
          { id: '__all', label: 'All Tables', count: tables.length, icon: '▦' },
          ...tables.map((table) => {
            const name = table.name || String(table);
            return { id: name, label: name, count: table.row_count ?? table.rows, icon: '▤' };
          })
        ]}
        selected={activeTable || '__all'}
        onSelect={selectSqlObject}
        searchPlaceholder="Filter tables..."
        emptyMessage="No user tables found."
      >
        <section aria-label={activeTable ? `${activeTable} table workspace` : 'SQL workspace'} className="data-browser-stack min-w-0">
          <div className="shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-panel-line bg-slate-50 px-4 py-2">
              <h4 className="min-w-0 break-all font-mono text-xs font-bold text-slate-900">{activeTable || 'All Tables'}</h4>
              <div className="flex flex-wrap gap-2">
                {activeTable ? <button type="button" onClick={() => openInsertRow(activeTable)} className="btn-secondary">Insert Row</button> : null}
                <button ref={queryButtonRef} type="button" onClick={toggleQuery} aria-expanded={queryOpen} aria-controls={queryOpen ? sqlQueryId : undefined} className={queryOpen ? 'btn-primary' : 'btn-secondary'}>Query</button>
                {activeTable ? (
                  <>
                    <button type="button" onClick={() => dumpTable(activeTable)} className="btn-secondary">Dump Table</button>
                    <button type="button" onClick={toggleStructure} aria-expanded={structureOpen} aria-controls={structureId} className={structureOpen ? 'btn-primary' : 'btn-secondary'}>Structure</button>
                    <TableDangerActions onDeleteAll={() => deleteAllRows(activeTable)} />
                  </>
                ) : null}
              </div>
            </div>
            <div id={structureId} hidden={!structureOpen} className="p-3">
              {structureOpen && (structure.result ? (
                <ResponsePanel title={`${activeTable} Structure`} data={structure.result.data} durationMs={structure.result.durationMs} />
              ) : (
                <p role="status" className="text-sm text-muted">{structure.loaded ? 'Could not load the table structure.' : 'Loading table structure...'}</p>
              ))}
            </div>
            {queryOpen ? (
              <section id={sqlQueryId} aria-label="SQL Query" className="sqlite-query-panel">
                <div className="sqlite-query-request">
                  <h4 className="text-sm font-semibold text-slate-950">SQL Query</h4>
                  <SqlQueryWizard
                    value={queryWizard}
                    tables={tables}
                    activeTable={activeTable}
                    onChange={updateQueryWizard}
                  />
                  <div className="sqlite-query-editors">
                    <label className="min-w-0">
                      <span className="field-label">SQL</span>
                      <textarea value={sql} onChange={(event) => setSql(event.target.value)} spellCheck={false} className="sqlite-query-textarea" />
                    </label>
                    <label className="min-w-0">
                      <span className="field-label">Params (JSON Array)</span>
                      <JsonEditor value={paramsText} onChange={setParamsText} minHeight="0" className="sqlite-query-textarea sqlite-query-params" />
                    </label>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => { toggleQuery(); queryButtonRef.current?.focus(); }} className="btn-secondary">Close</button>
                    <button type="button" onClick={() => executeSql()} className="btn-primary">Run SQL</button>
                  </div>
                </div>
              </section>
            ) : null}
          </div>
          <SqlRowsPanel rows={rows} response={response} durationMs={durationMs} tableResult={activeTableResult} onEdit={openEditRow} onCopyRows={copyResultRows} />
        </section>
      </DataBrowserFrame>

      {createOpen ? <CreateSqlTableModal onClose={() => setCreateOpen(false)} onSubmit={createTable} /> : null}
      {insertModal ? (
        <SqlRowDialog
          modal={insertModal}
          onChange={(name, value) => setInsertModal((prev) => ({ ...prev, values: { ...prev.values, [name]: value } }))}
          onClose={() => setInsertModal(null)}
          onSubmit={saveInsertRow}
        />
      ) : null}
      {rowModal ? (
        <SqlRowDialog
          modal={rowModal}
          onChange={(name, value) => setRowModal((prev) => ({ ...prev, values: { ...prev.values, [name]: value } }))}
          onClose={() => setRowModal(null)}
          onSubmit={saveRowEdit}
          onDelete={deleteRow}
        />
      ) : null}
    </section>
  );
}

function sqlTableResultSource(table, schema) {
  const primaryKeys = schema.filter((column) => column.isPrimaryKey).sort((a, b) => a.pk - b.pk);
  const names = new Set(schema.map((column) => column.name.toLowerCase()));
  const rowIdColumn = primaryKeys.length ? null : ['_rowid_', 'rowid', 'oid'].find((name) => !names.has(name));
  let rowIdAlias = rowIdColumn ? '__rowid' : null;
  while (rowIdAlias && names.has(rowIdAlias)) rowIdAlias += '_';
  return { table, schema, primaryKeys, rowIdColumn, rowIdAlias };
}

function sqlRowTarget(source, row) {
  if (!source) return null;
  if (source.primaryKeys.length) {
    const params = source.primaryKeys.map((column) => row[column.name]);
    if (source.primaryKeys.some((column, index) => column.kind === 'blob' || params[index] == null
      || (typeof params[index] === 'number' && Number.isInteger(params[index]) && !Number.isSafeInteger(params[index])))) return null;
    return { where: source.primaryKeys.map((column) => `${quoteIdent(column.name)} = ?`).join(' AND '), params };
  }
  const rowId = row[source.rowIdAlias];
  return source.rowIdColumn && Number.isSafeInteger(rowId)
    ? { where: `${quoteIdent(source.rowIdColumn)} = ?`, params: [rowId], rowId }
    : null;
}

function SqlRowsPanel({ rows, response, durationMs, tableResult, onEdit, onCopyRows }) {
  const { rows: flattened, keys } = rowColumns(rows.map((row) => flattenRow(row)));
  const columns = keys.filter((key) => key !== tableResult?.rowIdAlias);
  const targets = rows.map((row) => sqlRowTarget(tableResult, row));
  const editable = targets.some(Boolean);
  const hasRowSet = Array.isArray(response?.data?.items);
  return (
    <section className="data-browser-table-panel min-h-56 border-t border-panel-line">
      <div className="panel-header-row">
        <div>
          <h3 className="text-sm font-semibold text-slate-950">Results</h3>
          <p className="text-xs text-slate-500">
            {hasRowSet || rows.length ? `${rows.length} row${rows.length === 1 ? '' : 's'}` : 'No row set returned'}
            {durationMs !== null && durationMs !== undefined ? <span className="ml-2 font-mono text-primary">Completed in {formatDuration(durationMs)}</span> : null}
          </p>
        </div>
        <button type="button" onClick={onCopyRows} disabled={!rows.length} className="btn-secondary shrink-0">Copy Rows</button>
      </div>
      <div className="data-browser-table-scroll p-4">
        {rows.length ? (
          <table className="data-grid">
            <thead>
              <tr>
                {columns.map((key) => <th key={key} className="data-grid-head">{key}</th>)}
                {editable ? <th className="data-grid-head sticky right-0 text-right">Action</th> : null}
              </tr>
            </thead>
            <tbody>
              {flattened.map((row, index) => (
                <tr key={index} className="odd:bg-white even:bg-slate-50">
                  {columns.map((key) => {
                    const value = formatCell(row[key]);
                    return <td key={key} className="data-grid-cell"><span title={value} className="block max-w-64 truncate">{value}</span></td>;
                  })}
                  {editable ? (
                    <td className="sticky right-0 border-b border-l border-panel-line bg-inherit px-3 py-2 text-right">
                      <button type="button" onClick={() => onEdit(rows[index])} disabled={!targets[index]} className="btn-label">Edit</button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        ) : hasRowSet ? (
          <p className="px-3 py-6 text-center text-sm text-muted">No rows to display.</p>
        ) : (
          <ResponsePanel title="SQL Response" data={response} durationMs={durationMs} />
        )}
      </div>
    </section>
  );
}

function TableDangerActions({ onDeleteAll }) {
  const [open, setOpen] = useState(false);
  const menuId = useMemo(() => `table-danger-${Math.random().toString(16).slice(2)}`, []);
  const buttonRef = useRef(null);
  const firstItemRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    function onDocumentClick(event) {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(`[data-menu-id="${menuId}"]`)) setOpen(false);
    }
    function onKey(event) {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', onDocumentClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocumentClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuId, open]);

  useEffect(() => {
    if (open) firstItemRef.current?.focus();
  }, [open]);

  function run(action) {
    setOpen(false);
    action();
  }

  return (
    <span className="relative inline-flex" data-menu-id={menuId}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label="Open dangerous table actions"
        className="btn-label border-rose-200 text-rose-700 focus:outline-none focus:ring-2 focus:ring-rose-300"
        title="Danger Actions"
      >
        !
      </button>
      {open ? (
        <div id={menuId} role="menu" className="absolute right-0 top-full z-20 mt-1 min-w-48 rounded-md border border-rose-300 bg-white p-2">
          <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-rose-500">Danger Actions</div>
          <button ref={firstItemRef} type="button" role="menuitem" onClick={() => run(onDeleteAll)} className="btn-danger block w-full text-left">Delete All Rows</button>
        </div>
      ) : null}
    </span>
  );
}

function CollapsiblePanel({ title, description, open, onToggle, children }) {
  const id = useMemo(() => `panel-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.random().toString(16).slice(2)}`, [title]);
  return (
    <section className="border-t border-slate-200">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary/30"
      >
        <span>
          <span className="block text-sm font-semibold text-slate-950">{title}</span>
          {description ? <span className="mt-0.5 block text-xs text-slate-500">{description}</span> : null}
        </span>
        <span className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-600">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open ? <div id={id}>{children}</div> : null}
    </section>
  );
}

function SqlQueryWizard({ value, tables, activeTable, onChange }) {
  const tableNames = tables.map((item) => item.name || String(item)).filter(Boolean);
  const selectedTable = value.table || activeTable || tableNames[0] || '';
  return (
    <section className="sqlite-query-builder" aria-label="Query Builder">
      <div className="sqlite-query-fields">
        <label className="block min-w-0">
          <span className="field-label">Table</span>
          <select value={selectedTable} onChange={(event) => onChange({ table: event.target.value })} className="field-input">
            <option value="">Choose table</option>
            {tableNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <Field label="Columns" value={value.columns} onChange={(columns) => onChange({ columns })} placeholder="*, id, name" />
        <Field label="Where" value={value.where} onChange={(where) => onChange({ where })} placeholder="status = 'active'" />
        <Field label="Order By" value={value.orderBy} onChange={(orderBy) => onChange({ orderBy })} placeholder="created_at DESC" />
        <Field label="Limit" value={value.limit} onChange={(limit) => onChange({ limit })} placeholder="100" />
      </div>
    </section>
  );
}

function CreateSqlTableModal({ onClose, onSubmit }) {
  const [mode, setMode] = useState('wizard');
  const [tableName, setTableName] = useState('example_table');
  const [columns, setColumns] = useState([
    { name: 'name', type: 'TEXT', notNull: true, unique: false, defaultValue: '' },
    { name: 'created_at', type: 'DATETIME', notNull: false, unique: false, defaultValue: '' },
    { name: 'metadata', type: 'JSON', notNull: false, unique: false, defaultValue: '' }
  ]);
  const wizardSql = buildCreateTableSql(tableName, columns);
  const [text, setText] = useState(null);

  function updateColumn(index, patch) {
    setColumns((prev) => prev.map((column, idx) => idx === index ? { ...column, ...patch } : column));
  }

  function addColumn() {
    setColumns((prev) => [...prev, { name: '', type: 'TEXT', notNull: false, unique: false, defaultValue: '' }]);
  }

  function removeColumn(index) {
    setColumns((prev) => prev.filter((_, idx) => idx !== index));
  }

  function runCreate() {
    if (mode === 'raw') return onSubmit(text ?? wizardSql);
    const names = ['id', ...columns.map((column) => column.name.trim().toLowerCase())];
    if (names.includes('')) return 'Give each column a name, or remove it.';
    if (new Set(names).size !== names.length) return 'Column names must be unique. The id column is already included.';
    return onSubmit(wizardSql);
  }

  return (
    <WorkspaceDialog title="Create Table" subtitle="Define columns or write a CREATE TABLE statement." submitLabel="Create Table" busyLabel="Creating..." onClose={onClose} onSubmit={runCreate} wide>
        <div className="flex flex-wrap gap-2" aria-label="Table creation mode">
          <button type="button" aria-pressed={mode === 'wizard'} onClick={() => setMode('wizard')} className={`btn-tab ${mode === 'wizard' ? 'btn-tab-active' : 'btn-tab-idle'}`}>Wizard</button>
          <button type="button" aria-pressed={mode === 'raw'} onClick={() => setMode('raw')} className={`btn-tab ${mode === 'raw' ? 'btn-tab-active' : 'btn-tab-idle'}`}>Raw SQL</button>
        </div>
          {mode === 'wizard' ? (
            <div className="space-y-4">
              <Field label="Table Name" value={tableName} onChange={setTableName} placeholder="customers" />
              <div className="rounded-md border border-panel-line">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-panel-line px-3 py-2">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-950">Columns</h4>
                    <p className="text-xs text-slate-500">Add fields, choose SQLite types, and mark constraints.</p>
                  </div>
                  <button type="button" onClick={addColumn} className="btn-secondary">Add Column</button>
                </div>
                <div className="space-y-2 p-3">
                  <div className="sqlite-row-keys">
                    <code className="text-xs font-semibold text-slate-900">id</code>
                    <SqlTypeBadge column={{ type: 'TEXT' }} />
                    <span className="text-xs text-muted">Generated primary key</span>
                  </div>
                  {columns.map((column, index) => (
                    <div key={index} className="sqlite-create-column">
                      <label className="min-w-0"><span className="field-label">Name</span><input aria-label={`Column ${index + 1} Name`} value={column.name} onChange={(event) => updateColumn(index, { name: event.target.value })} placeholder="column_name" className="mini-input" /></label>
                      <label className="min-w-0"><span className="field-label">Type</span><select value={column.type} onChange={(event) => updateColumn(index, { type: event.target.value })} className="mini-select">
                        {sqliteColumnTypes.map((type) => <option key={type} value={type}>{type}</option>)}
                      </select></label>
                      <label className="min-w-0"><span className="field-label">Default</span><input value={column.defaultValue} onChange={(event) => updateColumn(index, { defaultValue: event.target.value })} placeholder="SQL expression" className="mini-input" /></label>
                      <div className="flex flex-wrap items-center gap-2">
                        <CheckPill label="Not Null" checked={column.notNull} onChange={(notNull) => updateColumn(index, { notNull })} />
                        <CheckPill label="Unique" checked={column.unique} onChange={(unique) => updateColumn(index, { unique })} />
                        <button type="button" onClick={() => removeColumn(index)} disabled={columns.length <= 1} className="btn-label" aria-label={`Remove column ${index + 1}`} title="Remove Column">&times;</button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <div className="field-label">Generated SQL</div>
                <pre className="sqlite-create-preview">{wizardSql || '-- Enter a table name'}</pre>
              </div>
            </div>
          ) : (
            <label className="block"><span className="field-label">SQL</span><textarea value={text ?? wizardSql} onChange={(event) => setText(event.target.value)} className="sqlite-query-textarea h-64" spellCheck={false} /></label>
          )}
    </WorkspaceDialog>
  );
}

function CheckPill({ label, checked, onChange }) {
  return (
    <label className={`flex cursor-pointer items-center justify-center rounded border px-2 py-1.5 text-[11px] font-semibold focus-within:ring-2 focus-within:ring-primary/30 ${checked ? 'border-primary bg-primary text-white' : 'border-panel-line bg-white text-slate-600'}`}>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="sr-only" />
      {label}
    </label>
  );
}

function SqlRowDialog({ modal, onChange, onClose, onSubmit, onDelete }) {
  const primaryKeys = modal.schema.filter((column) => column.isPrimaryKey);
  const columns = modal.schema.filter((column) => !column.isPrimaryKey);
  return (
    <WorkspaceDialog
      title={onDelete ? 'Edit Row' : 'Insert Row'}
      subtitle={<><span>Table</span><code className="min-w-0 break-all font-semibold text-primary-deep">{modal.table}</code>
        {modal.target?.rowId != null ? <span>· Row ID <code>{modal.target.rowId}</code></span> : null}</>}
      submitLabel={onDelete ? 'Save Row' : 'Insert Row'}
      busyLabel={onDelete ? 'Saving...' : 'Inserting...'}
      onClose={onClose}
      onSubmit={onSubmit}
      onDelete={onDelete}
      canSubmit={columns.length > 0}
    >
          {primaryKeys.length ? (
            <section className="sqlite-row-keys" aria-label="Primary keys">
              <h4 className="text-xs font-semibold text-primary-deep">Primary Key{primaryKeys.length === 1 ? '' : 's'}</h4>
              <dl className="grid min-w-0 gap-2">
                {primaryKeys.map((column) => (
                  <div key={column.name} className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
                    <dt className="flex min-w-0 flex-wrap items-center gap-2">
                      <code className="break-all text-xs font-semibold text-slate-950">{column.name}</code>
                      <SqlTypeBadge column={column} />
                    </dt>
                    <dd className="min-w-0 break-all text-xs leading-5 text-muted">
                      {onDelete ? <code>{modal.values[column.name]}</code>
                        : column.defaultValue ? <>Default: <code>{column.defaultValue}</code></> : 'Not editable in this form'}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ) : null}
          <section className="min-w-0">
            <h4 className="mb-3 text-sm font-semibold text-slate-950">
              Column Values
              {columns.some((column) => column.required && !column.defaultValue) ? (
                <span className="ml-2 text-xs font-normal text-muted">* Required</span>
              ) : null}
            </h4>
            {columns.length ? (
              <div className="sqlite-row-fields">
                {columns.map((column) => (
                  <SqlRowField
                    key={column.name}
                    column={column}
                    value={modal.values[column.name] ?? ''}
                    onChange={(value) => onChange(column.name, value)}
                  />
                ))}
              </div>
            ) : <EmptyCards message="This table has no editable columns." />}
            {onDelete && columns.some((column) => !column.required) ? <p className="mt-2 text-xs text-muted">Clearing an optional value saves NULL.</p> : null}
          </section>
    </WorkspaceDialog>
  );
}

function SqlRowField({ column, value, onChange }) {
  const label = `${column.name}${column.required && !column.defaultValue ? ' *' : ''}`;
  const hint = column.defaultValue ? `Default: ${column.defaultValue}` : '';
  const header = <SqlFieldHeader label={label} column={column} hint={hint} />;
  if (column.kind === 'json') {
    return (
      <label className="sqlite-row-field col-span-full block">
        {header}
        <JsonEditor value={value} onChange={onChange} minHeight="100px" className="sqlite-query-textarea" />
      </label>
    );
  }
  if (column.kind === 'boolean') {
    return (
      <label className="sqlite-row-field flex items-center justify-between gap-3">
        {header}
        <input type="checkbox" checked={value === true || value === 'true' || value === '1'} onChange={(event) => onChange(event.target.checked ? 'true' : 'false')} className="h-4 w-4 shrink-0 accent-primary" />
      </label>
    );
  }
  if (column.kind === 'text_long') {
    return (
      <label className="sqlite-row-field col-span-full block">
        {header}
        <textarea value={value} onChange={(event) => onChange(event.target.value)} className="field-input min-h-24" />
      </label>
    );
  }
  const inputType = column.kind === 'number' ? 'number' : column.kind === 'datetime' ? 'datetime-local' : column.kind === 'date' ? 'date' : 'text';
  return (
    <label className="sqlite-row-field block">
      {header}
      <input type={inputType} step={inputType === 'number' ? 'any' : undefined} value={value} onChange={(event) => onChange(event.target.value)} className="field-input" />
    </label>
  );
}

function SqlFieldHeader({ label, column, hint }) {
  return (
    <div className="mb-2 flex items-start justify-between gap-2">
      <div className="min-w-0">
        <div className="field-label mb-0 break-all">{label}</div>
        {hint ? <div className="break-all text-[11px] text-slate-500">{hint}</div> : null}
      </div>
      <SqlTypeBadge column={column} />
    </div>
  );
}

function SqlTypeBadge({ column }) {
  return <span className="max-w-full break-all rounded border border-panel-line bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-slate-600">{column.type || 'TEXT'}</span>;
}

function EmptyCards({ message }) {
  return <div className="col-span-full rounded-lg border border-dashed border-slate-300 bg-slate-50 p-8 text-center text-sm text-slate-500">{message}</div>;
}

function dbInventoryCacheKey(storageKey) {
  return connectionScopedKey(storageKey, 'db_inventory');
}

function requestHistoryKey(storageKey) {
  return connectionScopedKey(storageKey, 'request_history');
}

function loadDbInventoryCache(storageKey) {
  try {
    const raw = localStorage.getItem(dbInventoryCacheKey(storageKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.items)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function saveDbInventoryCache(storageKey, items) {
  const payload = {
    host_key: storageKey,
    cached_at: new Date().toISOString(),
    items: Array.isArray(items) ? items : []
  };
  try {
    localStorage.setItem(dbInventoryCacheKey(storageKey), JSON.stringify(payload));
  } catch (_) {
    // Browser storage may be disabled or full; the in-memory inventory still works.
  }
  return payload;
}

function selectedPathAncestors(path) {
  const parts = inventoryFolderParts(path);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

function searchDbInventory(dbs, term) {
  const query = term.replace(/^\/+|\/+$/g, '');
  if (!query) return dbs;
  const terms = query.split(/\s+/).map((part) => /^[0-9a-f-]+$/i.test(part) ? part.replaceAll('-', '') || part : part);
  const matches = [];
  for (const db of dbs) {
    const path = dbLabel(db).toLowerCase();
    const name = path.split('/').pop();
    const dashedUuid = name.match(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\.|$)/)?.[0];
    const uuid = dashedUuid?.replaceAll('-', '') || name;
    if (!terms.every((part) => path.includes(part) || uuid.includes(part))) continue;
    const score = query === path || query === name ? 0
      : terms.every((part) => uuid.startsWith(part)) ? 1
      : terms.every((part) => uuid.includes(part)) ? 2 : 3;
    matches.push({ db, path, score });
  }
  return matches.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path)).map(({ db }) => db);
}

function parentDbFolder(folderPath) {
  const parts = inventoryFolderParts(folderPath);
  parts.pop();
  return parts.join('/');
}

function dbMatchesFilter(db, filter) {
  if (filter === 'loaded') return isLoadedDb(db);
  if (filter === 'not_loaded') return !isLoadedDb(db);
  if (filter === 'local') return truthy(db.on_local);
  if (filter === 's3') return truthy(db.on_s3);
  return true;
}

function dbFilterLabel(filter) {
  if (filter === 'not_loaded') return 'Not Loaded';
  if (filter === 's3') return 'S3';
  return filter.charAt(0).toUpperCase() + filter.slice(1);
}

function namespaceLabel(item) {
  return String(item?.namespace || item?.name || item || '');
}

function quoteIdent(value) {
  return `"${String(value || '').replaceAll('"', '""')}"`;
}

function buildSelectSql({ table, columns, where, orderBy, limit }) {
  const tableName = String(table || '').trim();
  if (!tableName) return '';
  const selectColumns = String(columns || '*').trim() || '*';
  const parts = [`SELECT ${selectColumns}`, `FROM ${quoteIdent(tableName)}`];
  const whereText = String(where || '').trim();
  if (whereText) parts.push(`WHERE ${whereText}`);
  const orderText = String(orderBy || '').trim();
  if (orderText) parts.push(`ORDER BY ${orderText}`);
  const limitText = String(limit || '').trim();
  if (limitText) parts.push(`LIMIT ${limitText}`);
  return `${parts.join('\n')};`;
}

function buildCreateTableSql(tableName, columns) {
  const name = String(tableName || '').trim();
  const validColumns = (columns || []).filter((column) => String(column.name || '').trim());
  if (!name) return '';
  const idLine = `  ${quoteIdent('id')} TEXT PRIMARY KEY UNIQUE DEFAULT (lower(hex(randomblob(16))))`;
  const lines = validColumns.map((column) => {
    const pieces = [quoteIdent(column.name), sqliteStorageType(column.type)];
    if (column.notNull) pieces.push('NOT NULL');
    if (column.unique) pieces.push('UNIQUE');
    const defaultValue = String(column.defaultValue || '').trim();
    if (defaultValue) pieces.push(`DEFAULT ${defaultValue}`);
    return `  ${pieces.join(' ')}`;
  });
  return `CREATE TABLE ${quoteIdent(name)} (\n${[idLine, ...lines].join(',\n')}\n);`;
}

function sqliteStorageType(type) {
  const normalized = String(type || 'TEXT').toUpperCase();
  return sqliteColumnTypes.includes(normalized) ? normalized : 'TEXT';
}

function normalizeTableSchema(schema) {
  return (schema || [])
    .map((column) => {
      const type = String(column.type || column.data_type || 'TEXT').trim().toUpperCase() || 'TEXT';
      const pk = Number(column.pk || column.primary_key || 0);
      const required = column.notnull === true || column.not_null === true || column.notnull === 1 || column.notnull === '1';
      return {
        cid: Number(column.cid || 0),
        name: String(column.name || ''),
        type,
        kind: sqlColumnKind(type),
        required,
        isPrimaryKey: pk > 0,
        pk,
        defaultValue: normalizeSqlDefault(column.dflt_value ?? column.default_value)
      };
    })
    .filter((column) => column.name)
    .sort((a, b) => a.cid - b.cid);
}

function sqlColumnKind(type) {
  const normalized = String(type || '').toUpperCase();
  if (normalized.includes('JSON')) return 'json';
  if (normalized.includes('BOOL')) return 'boolean';
  if (normalized.includes('DATE') && !normalized.includes('TIME')) return 'date';
  if (normalized.includes('DATE') || normalized.includes('TIME')) return 'datetime';
  if (normalized.includes('INT') || normalized.includes('REAL') || normalized.includes('NUM') || normalized.includes('DOUBLE') || normalized.includes('FLOAT') || normalized.includes('DECIMAL')) return 'number';
  if (normalized.includes('TEXT') || normalized.includes('CHAR') || normalized.includes('CLOB')) return 'text';
  if (normalized.includes('BLOB')) return 'blob';
  return 'text';
}

function normalizeSqlDefault(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function defaultInsertValues(schema) {
  return Object.fromEntries((schema || [])
    .filter((column) => !column.isPrimaryKey)
    .map((column) => [column.name, defaultFormValueForSqlType(column.type)]));
}

function defaultFormValueForSqlType(type) {
  const normalized = String(type || '').toUpperCase();
  if (normalized.includes('JSON')) return '{}';
  return '';
}

function coerceSqlFormValue(value, column) {
  if (value === '' || value === undefined || value === null) return undefined;
  if (column.kind === 'json') {
    const [parsed, error] = tryParseJson(value);
    if (error) return String(value);
    return JSON.stringify(parsed);
  }
  if (column.kind === 'number' && String(column.type || '').includes('INT')) {
    const num = Number(value);
    return Number.isFinite(num) ? Math.trunc(num) : value;
  }
  if (column.kind === 'number') {
    const num = Number(value);
    return Number.isFinite(num) ? num : value;
  }
  if (column.kind === 'boolean') return value === true || value === 'true' || value === '1' ? 'true' : 'false';
  return String(value);
}

function stringifySqlFormValue(value, column) {
  if (value === undefined || value === null) return '';
  if (column.kind === 'json') {
    const [parsed, error] = typeof value === 'string' ? tryParseJson(value) : [value, null];
    return error ? String(value) : pretty(parsed);
  }
  if (column.kind === 'boolean') return value === true || value === 'true' || value === '1' ? 'true' : 'false';
  return String(value);
}

function isDangerousSql(statement) {
  const sql = String(statement || '').replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase();
  return /\bdrop\s+table\b/.test(sql)
    || /\btruncate\s+table\b/.test(sql)
    || /\bdelete\s+from\b(?![\s\S]*\bwhere\b)/.test(sql);
}

function truncateMiddle(value, head = 8, tail = 6) {
  const text = String(value ?? '');
  if (text.length <= head + tail + 3) return text;
  return `${text.slice(0, head)}...${text.slice(-tail)}`;
}

function stripRowid(row) {
  const out = { ...(row || {}) };
  delete out.__rowid;
  return out;
}

function truthy(value) {
  if (value === true || value === 1) return true;
  const text = String(value || '').trim().toLowerCase();
  return text === 'true' || text === 'yes' || text === '1';
}

function isLoadedDb(db) {
  return db?.loaded === true || db?.is_loaded === true || db?.active === true;
}

function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return 'n/a';
  if (value < 1000) return `${Math.max(0, value).toFixed(value < 10 ? 1 : 0)}ms`;
  return `${(value / 1000).toFixed(value < 10000 ? 2 : 1)}s`;
}

function compileFilterRules(rules) {
  return rules.reduce((filter, rule) => {
    const field = String(rule.field || '').trim();
    if (!field) return filter;
    const value = parseFilterRuleValue(rule.value, rule.op);
    if (rule.op === '=') {
      filter[field] = value;
      return filter;
    }
    const operator = filterOperatorKey(rule.op);
    if (!operator) return filter;
    const current = filter[field] && typeof filter[field] === 'object' && !Array.isArray(filter[field]) ? filter[field] : {};
    filter[field] = { ...current, [operator]: value };
    return filter;
  }, {});
}

function filterOperatorKey(op) {
  if (op === '!=') return '$ne';
  if (op === '>') return '$gt';
  if (op === '>=') return '$gte';
  if (op === '<') return '$lt';
  if (op === '<=') return '$lte';
  if (op === 'in') return '$in';
  if (op === 'nin') return '$nin';
  if (op === 'contains') return '$contains';
  if (op === 'exists') return '$exists';
  return '';
}

function parseFilterRuleValue(raw, op) {
  const value = String(raw ?? '').trim();
  if (op === 'exists') return value.toLowerCase() === 'false' ? false : true;
  if (!value) return op === 'in' || op === 'nin' ? [] : null;
  const [parsed, error] = tryParseJson(value);
  const resolved = error ? value : parsed;
  if (op === 'in' || op === 'nin') {
    if (Array.isArray(resolved)) return resolved;
    return String(value).split(',').map((item) => item.trim()).filter(Boolean);
  }
  return resolved;
}

function parseOptionalInt(value) {
  const raw = String(value || '').trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.trunc(num) : undefined;
}

function splitCsv(value) {
  const items = String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

function documentId(row) {
  return String(row?._id || row?.id || row?.data?._id || row?.data?.id || '');
}

function documentUserId(row) {
  return String(row?._user_id || row?.data?._user_id || '');
}

function namespaceFromRow(row) {
  return String(row?._namespace || row?.namespace || '');
}

function isConcreteNamespace(value) {
  return typeof value === 'string' && value.trim() !== '' && value.trim() !== '*';
}

function namespaceSummary(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean).join(', ');
  return typeof value === 'string' ? value : '';
}

function normalizeDocumentForDisplay(row) {
  const out = { ...normalizeDocumentForEdit(row) };
  const id = documentId(row);
  const userId = documentUserId(row);
  const namespace = namespaceFromRow(row);
  if (id && !out._id) out._id = id;
  if (userId && !out._user_id) out._user_id = userId;
  if (namespace && !out._namespace) out._namespace = namespace;
  if (Object.prototype.hasOwnProperty.call(row || {}, '_metadata')) out._metadata = row._metadata;
  return out;
}

function normalizeDocumentForEdit(row) {
  // Query and write responses already return the document as a flat object. A
  // field named `data` belongs to the document and must never be unwrapped.
  const out = { ...(row || {}) };
  const id = documentId(row);
  if (id && !out._id) out._id = id;
  delete out._namespace;
  delete out.namespace;
  delete out._user_id;
  delete out._metadata;
  return out;
}

function documentDrawerInfo(row, namespace) {
  const { _created_at: createdAt, _modified_at: modifiedAt, ...body } = normalizeDocumentForEdit(row);
  return {
    id: documentId(row),
    namespace: namespaceFromRow(row) || namespace,
    userId: documentUserId(row),
    body,
    metadata: row._metadata ?? {},
    createdAt,
    modifiedAt,
    expiresAt: row._expires_at || row.data?._expires_at,
    expiryBehavior: row._expiry_behavior || row.data?._expiry_behavior || 'archive'
  };
}

function flattenDocumentForTable(value, prefix = '', out = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    out[prefix || 'value'] = value;
    return out;
  }
  Object.entries(value).forEach(([key, child]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) flattenDocumentForTable(child, path, out);
    else out[path] = child;
  });
  return out;
}

function documentTablePreferenceId(namespace) {
  return `admin_ui:document_table:${String(namespace || '').trim()}`;
}

function normalizeDocumentTablePreferences(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    columnOrder: Array.isArray(source.columnOrder) ? source.columnOrder.map(String) : [],
    hiddenColumns: Array.isArray(source.hiddenColumns) ? source.hiddenColumns.map(String).filter((key) => !key.startsWith('_')) : [],
    topLevelOnly: Object.prototype.hasOwnProperty.call(source, 'topLevelOnly') ? source.topLevelOnly === true : true,
    defaultSort: String(source.defaultSort || '_created_at desc').trim() || '_created_at desc'
  };
}

function orderDocumentColumns(keys, preferredOrder) {
  const prioritized = prioritizeDocumentColumns(keys);
  const available = new Set(prioritized);
  const saved = (preferredOrder || []).filter((key) => available.has(key));
  return [...saved, ...prioritized.filter((key) => !saved.includes(key))];
}

function prioritizeDocumentColumns(keys) {
  const first = ['_id', '_user_id', 'id', '_namespace'];
  return [
    ...first.filter((key) => keys.includes(key)),
    ...keys.filter((key) => !first.includes(key))
  ];
}

function summarizeRequestFilter(requestText) {
  const [request, error] = tryParseJson(requestText);
  if (error) return '';
  const filter = request?.payload?.filter;
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return '';
  const keys = Object.keys(filter);
  if (!keys.length) return '';
  if (keys.length <= 3) return keys.join(', ');
  return `${keys.slice(0, 3).join(', ')} +${keys.length - 3}`;
}

function summarizeRequestUserId(requestText) {
  const [request, error] = tryParseJson(requestText);
  if (error) return '';
  return String(request?.payload?._user_id || '').trim();
}

function loadRequestHistory(storageKey) {
  const raw = localStorage.getItem(requestHistoryKey(storageKey));
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.slice(0, 20) : [];
  } catch (_) {
    return [];
  }
}

function formatRelativeTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'previously';
  const diffMs = Date.now() - date.getTime();
  if (diffMs < 10_000) return 'just now';
  const diffSecs = Math.max(1, Math.floor(diffMs / 1000));
  if (diffSecs < 60) return `${diffSecs}s ago`;
  const diffMins = Math.floor(diffSecs / 60);
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

function parseCrudHash(hash) {
  const clean = String(hash || '').replace(/^#/, '');
  const [page, mode, ...rest] = clean.split('/');
  if (page !== 'crud') return { mode: 'home', db: '', tab: 'overview' };
  if (mode === 'db' && rest.length) {
    const maybeTab = rest[rest.length - 1];
    const tab = dbTabs.some((item) => item.id === maybeTab) ? maybeTab : 'overview';
    const dbParts = tab === maybeTab ? rest.slice(0, -1) : rest;
    return { mode: 'db', db: decodeURIComponent(dbParts.join('/')), tab };
  }
  if (mode === 'home') {
    return { mode: 'home', db: '', tab: 'overview', folder: inventoryFolderParts(decodeURIComponent(rest.join('/'))).join('/') };
  }
  return { mode: 'home', db: '', tab: 'overview', folder: '' };
}

function encodeDbForHash(db) {
  return String(db || '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}
