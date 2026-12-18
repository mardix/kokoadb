//! SQL schema and trigger bootstrap script executed when opening a new database file.

use libsql::Connection;
use tokio::time::{Duration, sleep};

use crate::error::{AppError, AppResult};

pub const LATEST_SCHEMA_VERSION: i64 = 2;

pub const INIT_SQL: &str = r#"
PRAGMA auto_vacuum = INCREMENTAL;

CREATE TABLE IF NOT EXISTS __kdb_documents (
    id TEXT PRIMARY KEY,
    collection TEXT NOT NULL,
    _user_id TEXT,
    _metadata ANY,
    data ANY NOT NULL,
    _size_bytes INTEGER,
    _expires_at INTEGER,
    _expiry_behavior TEXT NOT NULL DEFAULT 'archive' CHECK (_expiry_behavior IN ('archive', 'delete')),
    _created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    _modified_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_archive (
    id TEXT,
    collection TEXT,
    _user_id TEXT,
    _metadata ANY,
    data ANY,
    _size_bytes INTEGER,
    _created_at TEXT,
    _modified_at TEXT,
    _archived_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    _txn_id TEXT NOT NULL,
    _expires_at INTEGER,
    _restore_failed INTEGER DEFAULT 0,
    _restore_reason TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_system_stats (
    collection TEXT PRIMARY KEY,
    total_count INTEGER DEFAULT 0,
    total_bytes INTEGER DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_query_heatmap (
    path TEXT PRIMARY KEY,
    hit_count INTEGER DEFAULT 0,
    last_hit TEXT,
    is_indexed INTEGER DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_system_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    created_by_version TEXT NOT NULL,
    last_migrated_at TEXT NOT NULL,
    last_migrated_by_version TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_document_transitions (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    collection TEXT NOT NULL,
    name TEXT NOT NULL,
    execute_at TEXT NOT NULL,
    condition_json ANY NOT NULL,
    update_json ANY NOT NULL,
    ttl_seconds INTEGER,
    expiry_behavior TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'skipped', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    skipped_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    started_at TEXT,
    completed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(document_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_db_stats_rollups (
    ts TEXT PRIMARY KEY,
    requests_total INTEGER NOT NULL DEFAULT 0,
    reads_total INTEGER NOT NULL DEFAULT 0,
    writes_total INTEGER NOT NULL DEFAULT 0,
    errors_total INTEGER NOT NULL DEFAULT 0,
    in_flight INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_backup_catalog (
    backup_id TEXT PRIMARY KEY,
    backup_db_path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    backup_tag TEXT,
    source TEXT NOT NULL DEFAULT 'manual'
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_replication_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sql TEXT NOT NULL,
    args_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_metric_events (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    ts TEXT NOT NULL,
    tenant_id TEXT,
    user_id TEXT,
    value REAL NOT NULL DEFAULT 1,
    dimensions ANY,
    metadata ANY,
    _created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    _size_bytes INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_streams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_key TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    tenant_id TEXT,
    user_id TEXT,
    metadata BLOB NOT NULL,
    next_seq INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_append_at INTEGER NOT NULL,
    compact_at INTEGER,
    total_items INTEGER NOT NULL DEFAULT 0,
    recent_items INTEGER NOT NULL DEFAULT 0,
    chunks INTEGER NOT NULL DEFAULT 0,
    CHECK (recent_items >= 0 AND total_items >= recent_items AND chunks >= 0)
) STRICT;
CREATE INDEX IF NOT EXISTS idx__kdb_streams_due ON __kdb_streams(compact_at, id)
    WHERE compact_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_streams_type ON __kdb_streams(type, stream_key);

CREATE TABLE IF NOT EXISTS __kdb_stream_messages (
    stream_id INTEGER NOT NULL REFERENCES __kdb_streams(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    ts TEXT NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (stream_id, seq)
) WITHOUT ROWID, STRICT;

CREATE TABLE IF NOT EXISTS __kdb_stream_chunks (
    stream_id INTEGER NOT NULL REFERENCES __kdb_streams(id) ON DELETE CASCADE,
    first_seq INTEGER NOT NULL,
    last_seq INTEGER NOT NULL,
    message_count INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (stream_id, first_seq),
    CHECK (last_seq >= first_seq AND message_count > 0 AND raw_bytes > 0)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS idx__kdb_stream_chunks_end ON __kdb_stream_chunks(stream_id, last_seq);

CREATE TABLE IF NOT EXISTS __kdb_metric_rollups (
    kind TEXT NOT NULL,
    bucket TEXT NOT NULL,
    event TEXT NOT NULL,
    tenant TEXT NOT NULL,
    hits INTEGER NOT NULL,
    sum_value REAL NOT NULL,
    min_value REAL NOT NULL,
    max_value REAL NOT NULL,
    PRIMARY KEY (kind, bucket, event, tenant)
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_metric_rollup_dirty (
    day TEXT PRIMARY KEY
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_metric_rollup_progress (
    key TEXT PRIMARY KEY,
    day TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_metric_rollup_dirty AFTER INSERT ON __kdb_metric_events
BEGIN
    INSERT OR IGNORE INTO __kdb_metric_rollup_dirty(day) VALUES (substr(NEW.ts, 1, 10));
END;

CREATE INDEX IF NOT EXISTS idx__kdb_metric_events_ts ON __kdb_metric_events(ts);

CREATE TABLE IF NOT EXISTS __kdb_metrics_catalog (
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (type, name, value)
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_identity_users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    username TEXT UNIQUE,
    phone TEXT,
    first_name TEXT,
    last_name TEXT,
    profile_photo TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    status_reason TEXT,
    status_changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    status_expires_at TEXT,
    status_next TEXT,
    status_next_reason TEXT,
    status_changed_by TEXT,
    password_hash TEXT,
    password_algo TEXT,
    password_updated_at TEXT,
    requires_password_change INTEGER NOT NULL DEFAULT 0 CHECK (requires_password_change IN (0, 1)),
    email_verified_at TEXT,
    phone_verified_at TEXT,
    last_login_at TEXT,
    data ANY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_identity_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    expires_at TEXT,
    used_at TEXT,
    revoked_at TEXT,
    data ANY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY(user_id) REFERENCES __kdb_identity_users(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_identity_providers (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    email TEXT,
    data ANY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(provider, provider_user_id),
    FOREIGN KEY(user_id) REFERENCES __kdb_identity_users(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_identity_events (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    event TEXT NOT NULL,
    data ANY,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE IF NOT EXISTS __kdb_files (
    id TEXT PRIMARY KEY,
    bucket TEXT NOT NULL DEFAULT 'default',
    storage_backend TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    filename TEXT,
    content_type TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    owner_type TEXT,
    owner_id TEXT,
    metadata ANY,
    uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    deleted_at TEXT,
    expires_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx__kdb_backup_catalog_created_at
    ON __kdb_backup_catalog(created_at DESC);
CREATE INDEX IF NOT EXISTS idx__kdb_backup_catalog_backup_tag
    ON __kdb_backup_catalog(backup_tag, created_at DESC)
    WHERE backup_tag IS NOT NULL;

CREATE TABLE IF NOT EXISTS __kdb_jobs (
    job_id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    collection TEXT,
    source_path TEXT,
    source_hash TEXT,
    drop_keys_json TEXT,
    on_conflict TEXT,
    ignore_input_id INTEGER NOT NULL DEFAULT 0,
    allow_system_timestamps INTEGER NOT NULL DEFAULT 0,
    batch_size INTEGER,
    payload_json TEXT,
    target_path TEXT,
    compress INTEGER NOT NULL DEFAULT 1,
    requested_backup_db_path TEXT,
    backup_tag TEXT,
    backup_id TEXT,
    backup_db_path TEXT,
    size_bytes INTEGER,
    sha256 TEXT,
    status TEXT NOT NULL,
    resumable INTEGER NOT NULL DEFAULT 0,
    last_error_code TEXT,
    last_error_message TEXT,
    read_count INTEGER NOT NULL DEFAULT 0,
    inserted_count INTEGER NOT NULL DEFAULT 0,
    updated_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    last_line_no INTEGER NOT NULL DEFAULT 0,
    last_byte_offset INTEGER NOT NULL DEFAULT 0,
    exported_count INTEGER NOT NULL DEFAULT 0,
    bytes_written INTEGER NOT NULL DEFAULT 0,
    part_count INTEGER NOT NULL DEFAULT 0,
    worker_id TEXT,
    lease_expires_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx__kdb_jobs_type_status_created
    ON __kdb_jobs(job_type, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx__kdb_jobs_status_created
    ON __kdb_jobs(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx__kdb_replication_jobs_status_id
    ON __kdb_replication_jobs(status, id);

CREATE INDEX IF NOT EXISTS idx__kdb_metric_events_event_ts
    ON __kdb_metric_events(event, ts);
CREATE INDEX IF NOT EXISTS idx__kdb_metric_events_tenant_event_ts
    ON __kdb_metric_events(tenant_id, event, ts)
    WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_metric_events_user_event_ts
    ON __kdb_metric_events(user_id, event, ts)
    WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_metrics_catalog_type_name
    ON __kdb_metrics_catalog(type, name, value);
CREATE INDEX IF NOT EXISTS idx__kdb_identity_users_status_expires
    ON __kdb_identity_users(status_expires_at)
    WHERE status_expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_identity_tokens_user_kind_active
    ON __kdb_identity_tokens(user_id, kind, revoked_at, used_at, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx__kdb_identity_tokens_hash
    ON __kdb_identity_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx__kdb_identity_tokens_expires
    ON __kdb_identity_tokens(expires_at)
    WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_identity_providers_user
    ON __kdb_identity_providers(user_id);
CREATE INDEX IF NOT EXISTS idx__kdb_identity_events_user_created
    ON __kdb_identity_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx__kdb_files_owner
    ON __kdb_files(owner_type, owner_id, status, uploaded_at DESC)
    WHERE owner_type IS NOT NULL AND owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_files_bucket_status_uploaded
    ON __kdb_files(bucket, status, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx__kdb_files_expires
    ON __kdb_files(expires_at)
    WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx__kdb_document_transitions_due
    ON __kdb_document_transitions(status, execute_at);
CREATE INDEX IF NOT EXISTS idx__kdb_document_transitions_document
    ON __kdb_document_transitions(document_id, status);

CREATE INDEX IF NOT EXISTS idx___kdb_documents_expires_at
    ON __kdb_documents(_expires_at) WHERE _expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx___kdb_documents_collection_user
    ON __kdb_documents(collection, _user_id)
    WHERE _user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx___kdb_archive_expires_at
    ON __kdb_archive(_expires_at) WHERE _expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx___kdb_archive_collection_user
    ON __kdb_archive(collection, _user_id)
    WHERE _user_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_insert;
CREATE TRIGGER trg_insert AFTER INSERT ON __kdb_documents BEGIN
    INSERT INTO __kdb_system_stats (collection, total_count, total_bytes)
    VALUES (NEW.collection, 1, NEW._size_bytes)
    ON CONFLICT(collection) DO UPDATE SET
        total_count = total_count + 1,
        total_bytes = total_bytes + NEW._size_bytes;
END;

DROP TRIGGER IF EXISTS trg_delete;
CREATE TRIGGER trg_delete AFTER DELETE ON __kdb_documents BEGIN
    UPDATE __kdb_system_stats
    SET total_count = total_count - 1,
        total_bytes = total_bytes - OLD._size_bytes
    WHERE collection = OLD.collection;
END;

DROP TRIGGER IF EXISTS trg_update;
CREATE TRIGGER trg_update AFTER UPDATE OF data, _size_bytes ON __kdb_documents BEGIN
    UPDATE __kdb_system_stats
    SET total_bytes = total_bytes - OLD._size_bytes + NEW._size_bytes
    WHERE collection = NEW.collection;
END;
"#;

/// Ensures the single-row internal metadata record exists for this database.
async fn ensure_system_meta(conn: &Connection, initialize_fts: bool) -> AppResult<()> {
    let version = env!("CARGO_PKG_VERSION");
    let tx = conn
        .transaction()
        .await
        .map_err(|e| AppError::Internal(format!("system meta init begin failed: {e}")))?;
    tx.execute(
        "INSERT OR IGNORE INTO __kdb_system_meta (
            id, schema_version, created_at, created_by_version, last_migrated_at, last_migrated_by_version
         ) VALUES (
            1, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?
         )",
        libsql::params![LATEST_SCHEMA_VERSION, version, version],
    )
    .await
    .map_err(|e| AppError::Internal(format!("system meta init failed: {e}")))?;

    let inserted = tx.execute(
        "INSERT OR IGNORE INTO __kdb_system_config (key, value, updated_at)
         VALUES ('fts_enabled', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        libsql::params![if initialize_fts { "1" } else { "0" }],
    )
    .await
    .map_err(|e| AppError::Internal(format!("system config init failed: {e}")))?;

    if initialize_fts && inserted > 0 {
        set_fts_index_enabled(&tx, true).await?;
    }

    tx.commit()
        .await
        .map_err(|e| AppError::Internal(format!("system meta init commit failed: {e}")))
}

/// Adds identity columns introduced during the current pre-1.0 schema version.
async fn ensure_identity_schema(conn: &Connection) -> AppResult<()> {
    let mut rows = conn
        .query("PRAGMA table_info('__kdb_identity_users')", ())
        .await
        .map_err(|e| AppError::Internal(format!("identity schema inspect failed: {e}")))?;
    let mut has_requires_password_change = false;
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity schema row read failed: {e}")))?
    {
        let name: String = row.get(1).map_err(|e| {
            AppError::Internal(format!("identity schema column decode failed: {e}"))
        })?;
        if name == "requires_password_change" {
            has_requires_password_change = true;
            break;
        }
    }
    drop(rows);
    if !has_requires_password_change {
        conn.execute(
            "ALTER TABLE __kdb_identity_users
             ADD COLUMN requires_password_change INTEGER NOT NULL DEFAULT 0
             CHECK (requires_password_change IN (0, 1))",
            (),
        )
        .await
        .map_err(|e| AppError::Internal(format!("identity schema update failed: {e}")))?;
    }
    Ok(())
}

/// Adds document metadata columns to databases created before schema version 2.
async fn ensure_document_metadata_schema(conn: &Connection) -> AppResult<()> {
    let mut rows = conn
        .query("PRAGMA table_info('__kdb_documents')", ())
        .await
        .map_err(|e| AppError::Internal(format!("document schema inspect failed: {e}")))?;
    let mut has_documents_metadata = false;
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("document schema row read failed: {e}")))?
    {
        let name: String = row.get(1).map_err(|e| {
            AppError::Internal(format!("document schema column decode failed: {e}"))
        })?;
        if name == "_metadata" {
            has_documents_metadata = true;
            break;
        }
    }
    drop(rows);
    if !has_documents_metadata {
        conn.execute("ALTER TABLE __kdb_documents ADD COLUMN _metadata ANY", ())
            .await
            .map_err(|e| {
                AppError::Internal(format!("document metadata schema update failed: {e}"))
            })?;
    }

    let mut rows = conn
        .query("PRAGMA table_info('__kdb_archive')", ())
        .await
        .map_err(|e| AppError::Internal(format!("archive schema inspect failed: {e}")))?;
    let mut has_archive_metadata = false;
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("archive schema row read failed: {e}")))?
    {
        let name: String = row
            .get(1)
            .map_err(|e| AppError::Internal(format!("archive schema column decode failed: {e}")))?;
        if name == "_metadata" {
            has_archive_metadata = true;
            break;
        }
    }
    drop(rows);
    if !has_archive_metadata {
        conn.execute("ALTER TABLE __kdb_archive ADD COLUMN _metadata ANY", ())
            .await
            .map_err(|e| {
                AppError::Internal(format!("archive metadata schema update failed: {e}"))
            })?;
    }
    Ok(())
}

/// Adds stream scope columns to existing databases without modifying their messages.
pub(super) async fn ensure_stream_scope_schema(conn: &Connection) -> AppResult<()> {
    fn err(e: libsql::Error) -> AppError {
        AppError::Internal(format!("stream scope schema update failed: {e}"))
    }

    let sql = "SELECT COUNT(*) FROM sqlite_schema WHERE type='index'
               AND name IN ('idx__kdb_streams_tenant', 'idx__kdb_streams_user')";
    let mut rows = conn.query(sql, ()).await.map_err(err)?;
    let ready = match rows.next().await.map_err(err)? {
        Some(row) => row.get::<i64>(0).map_err(err)? == 2,
        None => false,
    };
    drop(rows);
    if ready {
        return Ok(());
    }

    let tx = conn
        .transaction_with_behavior(libsql::TransactionBehavior::Immediate)
        .await
        .map_err(err)?;
    let mut rows = tx
        .query(
            "SELECT name FROM pragma_table_info('__kdb_streams')
             WHERE name IN ('tenant_id', 'user_id')",
            (),
        )
        .await
        .map_err(err)?;
    let (mut tenant, mut user) = (false, false);
    while let Some(row) = rows.next().await.map_err(err)? {
        match row.get::<String>(0).map_err(err)?.as_str() {
            "tenant_id" => tenant = true,
            "user_id" => user = true,
            _ => {}
        }
    }
    drop(rows);
    if !tenant {
        tx.execute("ALTER TABLE __kdb_streams ADD COLUMN tenant_id TEXT", ())
            .await
            .map_err(err)?;
    }
    if !user {
        tx.execute("ALTER TABLE __kdb_streams ADD COLUMN user_id TEXT", ())
            .await
            .map_err(err)?;
    }
    tx.execute(
        "CREATE INDEX IF NOT EXISTS idx__kdb_streams_tenant
         ON __kdb_streams(tenant_id, stream_key) WHERE tenant_id IS NOT NULL",
        (),
    )
    .await
    .map_err(err)?;
    tx.execute(
        "CREATE INDEX IF NOT EXISTS idx__kdb_streams_user
         ON __kdb_streams(user_id, stream_key) WHERE user_id IS NOT NULL",
        (),
    )
    .await
    .map_err(err)?;
    tx.commit().await.map_err(err)
}

/// Initializes schema and system metadata with retry/backoff for transient sqlite lock contention.
pub async fn init_schema_with_retry(conn: &Connection, initialize_fts: bool) -> AppResult<()> {
    const MAX_ATTEMPTS: usize = 8;
    const BASE_BACKOFF_MS: u64 = 25;

    // Keep lock waits bounded for this connection while still allowing brief contention to settle.
    conn.execute_batch("PRAGMA busy_timeout = 5000;")
        .await
        .map_err(|e| AppError::Internal(format!("pragma busy_timeout failed: {e}")))?;

    for attempt in 0..MAX_ATTEMPTS {
        let init_res = conn.execute_batch(INIT_SQL).await;
        match init_res {
            Ok(_) => match async {
                ensure_identity_schema(conn).await?;
                ensure_document_metadata_schema(conn).await?;
                ensure_stream_scope_schema(conn).await?;
                ensure_system_meta(conn, initialize_fts).await
            }
            .await
            {
                Ok(_) => return Ok(()),
                Err(e) => {
                    let msg = e.to_string();
                    if !is_lock_or_busy_msg(msg.as_str()) || attempt + 1 == MAX_ATTEMPTS {
                        return Err(e);
                    }
                }
            },
            Err(e) => {
                let msg = e.to_string();
                if !is_lock_or_busy_msg(msg.as_str()) || attempt + 1 == MAX_ATTEMPTS {
                    return Err(AppError::Internal(format!("schema init failed: {e}")));
                }
            }
        }
        let backoff = BASE_BACKOFF_MS.saturating_mul(1u64 << attempt.min(6));
        sleep(Duration::from_millis(backoff)).await;
    }

    Err(AppError::Internal(
        "schema init failed: database remained locked/busy".to_string(),
    ))
}

fn is_lock_or_busy_msg(msg: &str) -> bool {
    let s = msg.to_ascii_lowercase();
    s.contains("database is locked") || s.contains("database is busy") || s.contains("sqlite_busy")
}

#[cfg(test)]
mod tests {
    use super::*;
    use libsql::Builder;
    use uuid::Uuid;

    #[tokio::test]
    async fn stream_scope_schema_preserves_existing_streams() {
        let db = Builder::new_local(":memory:").build().await.unwrap();
        let conn = db.connect().unwrap();
        init_schema_with_retry(&conn, false).await.unwrap();
        conn.execute_batch(
            r#"DROP INDEX idx__kdb_streams_tenant;
             DROP INDEX idx__kdb_streams_user;
             ALTER TABLE __kdb_streams DROP COLUMN tenant_id;
             ALTER TABLE __kdb_streams DROP COLUMN user_id;
             INSERT INTO __kdb_streams
                 (stream_key, type, metadata, next_seq, created_at, last_append_at, total_items, recent_items)
                 VALUES ('old', 'chat', jsonb('{}'), 2, 1, 1, 1, 1);
             INSERT INTO __kdb_stream_messages (stream_id, seq, ts, data)
                 VALUES (1, 1, '1970-01-01T00:00:01Z', jsonb('{"text":"preserved"}'));"#,
        )
        .await
        .unwrap();
        for _ in 0..2 {
            init_schema_with_retry(&conn, false).await.unwrap();
        }
        let page = crate::storage::streams::execute(
            &conn,
            "stream_read",
            crate::api::dto::OperationPayload {
                stream: Some("old".into()),
                ..Default::default()
            },
            Default::default(),
        )
        .await
        .unwrap();
        assert_eq!(page.get("tenant_id"), Some(&serde_json::Value::Null));
        assert_eq!(page.get("user_id"), Some(&serde_json::Value::Null));
        assert_eq!(page["items"][0]["data"]["text"], "preserved");
    }

    #[tokio::test]
    async fn document_metadata_schema_migrates_existing_tables() {
        let path = std::env::temp_dir().join(format!(
            "kongodb_document_metadata_schema_{}.db",
            Uuid::new_v4().simple()
        ));
        let db = Builder::new_local(&path).build().await.unwrap();
        let conn = db.connect().unwrap();
        conn.execute_batch(
            "CREATE TABLE __kdb_documents (id TEXT PRIMARY KEY, collection TEXT NOT NULL, data ANY NOT NULL) STRICT;
             CREATE TABLE __kdb_archive (id TEXT) STRICT;",
        )
        .await
        .unwrap();

        ensure_document_metadata_schema(&conn).await.unwrap();
        ensure_document_metadata_schema(&conn).await.unwrap();
        let mut rows = conn
            .query(
                "SELECT COUNT(*) FROM pragma_table_info('__kdb_documents') WHERE name = '_metadata'
                 UNION ALL
                 SELECT COUNT(*) FROM pragma_table_info('__kdb_archive') WHERE name = '_metadata'",
                (),
            )
            .await
            .unwrap();
        assert_eq!(
            rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(),
            1
        );
        assert_eq!(
            rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(),
            1
        );
        drop(rows);
        drop(conn);
        drop(db);
        let _ = tokio::fs::remove_file(path).await;
    }

    #[tokio::test]
    async fn identity_schema_adds_password_change_flag_to_existing_table() {
        let path = std::env::temp_dir().join(format!(
            "kongodb_identity_schema_{}.db",
            Uuid::new_v4().simple()
        ));
        let db = Builder::new_local(&path).build().await.unwrap();
        let conn = db.connect().unwrap();
        conn.execute_batch(
            "CREATE TABLE __kdb_identity_users (
                id TEXT PRIMARY KEY
             ) STRICT;",
        )
        .await
        .unwrap();

        ensure_identity_schema(&conn).await.unwrap();
        ensure_identity_schema(&conn).await.unwrap();
        conn.execute(
            "INSERT INTO __kdb_identity_users (id) VALUES ('user-1')",
            (),
        )
        .await
        .unwrap();
        let mut rows = conn
            .query(
                "SELECT requires_password_change FROM __kdb_identity_users WHERE id = 'user-1'",
                (),
            )
            .await
            .unwrap();
        let row = rows.next().await.unwrap().unwrap();
        assert_eq!(row.get::<i64>(0).unwrap(), 0);

        drop(rows);
        drop(conn);
        drop(db);
        let _ = tokio::fs::remove_file(path).await;
    }

    #[tokio::test]
    async fn fts_default_only_applies_when_creating_a_database() {
        let root = std::env::temp_dir().join(format!("kokoa_fts_{}", Uuid::new_v4().simple()));
        let path = root.to_string_lossy().into_owned();
        let engine = crate::storage::local::LocalEngine::new(path.clone(), false, 1, true);
        let conn = engine.get_conn("manual", true).await.unwrap();
        assert_eq!(get_bool_config(&conn, "fts_enabled").await.unwrap(), Some(false));
        assert!(conn.query("SELECT id FROM __kdb_documents_fts", ()).await.is_err());
        conn.execute(
            r#"INSERT INTO __kdb_documents (id, collection, data)
               VALUES ('old', 'docs', '{"title":"backfill"}')"#,
            (),
        )
        .await
        .unwrap();
        drop(conn);
        drop(engine);

        let engine = crate::storage::local::LocalEngine::new(path.clone(), true, 1, true);
        let conn = engine.get_conn("manual", false).await.unwrap();
        assert_eq!(get_bool_config(&conn, "fts_enabled").await.unwrap(), Some(false));
        assert!(conn.query("SELECT id FROM __kdb_documents_fts", ()).await.is_err());
        assert_eq!(reindex_fts(&conn).await.unwrap(), 1);
        set_bool_config(&conn, "fts_enabled", false).await.unwrap();
        drop(conn);
        drop(engine);

        let engine = crate::storage::local::LocalEngine::new(path, true, 1, true);
        let conn = engine.get_conn("manual", false).await.unwrap();
        assert_eq!(get_bool_config(&conn, "fts_enabled").await.unwrap(), Some(false));
        let mut rows = conn
            .query("SELECT id FROM __kdb_documents_fts WHERE content MATCH 'backfill'", ())
            .await
            .unwrap();
        assert_eq!(rows.next().await.unwrap().unwrap().get::<String>(0).unwrap(), "old");
        drop(rows);
        drop(conn);
        drop(engine);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn blank_database_initializes_document_lifecycle_schema() {
        let path = std::env::temp_dir().join(format!(
            "kongodb_lifecycle_schema_{}.db",
            Uuid::new_v4().simple()
        ));
        let db = Builder::new_local(&path).build().await.unwrap();
        let conn = db.connect().unwrap();

        init_schema_with_retry(&conn, false).await.unwrap();
        let mut rows = conn
            .query(
                "SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name = '__kdb_document_transitions'",
                (),
            )
            .await
            .unwrap();
        assert_eq!(
            rows.next()
                .await
                .unwrap()
                .unwrap()
                .get::<String>(0)
                .unwrap(),
            "__kdb_document_transitions"
        );
        drop(rows);

        let mut index_rows = conn
            .query(
                "SELECT COUNT(*) FROM sqlite_master
                 WHERE type = 'index' AND name IN (
                   'idx__kdb_document_transitions_due',
                   'idx__kdb_document_transitions_document'
                 )",
                (),
            )
            .await
            .unwrap();
        assert_eq!(
            index_rows
                .next()
                .await
                .unwrap()
                .unwrap()
                .get::<i64>(0)
                .unwrap(),
            2
        );

        drop(index_rows);
        drop(conn);
        drop(db);
        let _ = tokio::fs::remove_file(path).await;
    }
}

pub async fn get_bool_config(conn: &Connection, key: &str) -> AppResult<Option<bool>> {
    let mut rows = conn
        .query(
            "SELECT value FROM __kdb_system_config WHERE key = ? LIMIT 1",
            libsql::params![key],
        )
        .await
        .map_err(|e| AppError::Internal(format!("system config read failed: {e}")))?;
    if let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("system config row read failed: {e}")))?
    {
        let raw: String = row
            .get(0)
            .map_err(|e| AppError::Internal(format!("system config row decode failed: {e}")))?;
        let normalized = raw.trim().to_ascii_lowercase();
        let enabled = normalized == "1" || normalized == "true";
        return Ok(Some(enabled));
    }
    Ok(None)
}

pub async fn set_bool_config(conn: &Connection, key: &str, value: bool) -> AppResult<()> {
    conn.execute(
        "INSERT INTO __kdb_system_config (key, value, updated_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        libsql::params![key, if value { "1" } else { "0" }],
    )
    .await
    .map_err(|e| AppError::Internal(format!("system config write failed: {e}")))?;
    Ok(())
}

pub async fn set_fts_index_enabled(conn: &Connection, enabled: bool) -> AppResult<()> {
    if enabled {
        conn.execute_batch(
            "CREATE VIRTUAL TABLE IF NOT EXISTS __kdb_documents_fts USING fts5(id UNINDEXED, content);
             CREATE TRIGGER IF NOT EXISTS trg_fts_insert AFTER INSERT ON __kdb_documents BEGIN
               INSERT INTO __kdb_documents_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, json(NEW.data));
             END;
             CREATE TRIGGER IF NOT EXISTS trg_fts_delete AFTER DELETE ON __kdb_documents BEGIN
               DELETE FROM __kdb_documents_fts WHERE rowid = OLD.rowid;
             END;
             CREATE TRIGGER IF NOT EXISTS trg_fts_update AFTER UPDATE OF data, id ON __kdb_documents BEGIN
               DELETE FROM __kdb_documents_fts WHERE rowid = OLD.rowid;
               INSERT INTO __kdb_documents_fts(rowid, id, content) VALUES (NEW.rowid, NEW.id, json(NEW.data));
             END;",
        )
        .await
        .map_err(|e| AppError::Internal(format!("enable fts index failed: {e}")))?;
    } else {
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS trg_fts_insert;
             DROP TRIGGER IF EXISTS trg_fts_delete;
             DROP TRIGGER IF EXISTS trg_fts_update;
             DROP TABLE IF EXISTS __kdb_documents_fts;",
        )
        .await
        .map_err(|e| AppError::Internal(format!("disable fts index failed: {e}")))?;
    }
    Ok(())
}

pub async fn reindex_fts(conn: &Connection) -> AppResult<u64> {
    let tx = conn.transaction().await
        .map_err(|e| AppError::Internal(format!("fts reindex begin failed: {e}")))?;
    set_fts_index_enabled(&tx, true).await?;
    tx.execute("DELETE FROM __kdb_documents_fts", ())
        .await
        .map_err(|e| AppError::Internal(format!("fts clear failed: {e}")))?;
    let indexed = tx.execute(
        "INSERT INTO __kdb_documents_fts(rowid, id, content)
         SELECT rowid, id, json(data) FROM __kdb_documents",
        (),
    )
    .await
    .map_err(|e| AppError::Internal(format!("fts reindex failed: {e}")))?;
    tx.commit().await
        .map_err(|e| AppError::Internal(format!("fts reindex commit failed: {e}")))?;
    Ok(indexed)
}
