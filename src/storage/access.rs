//! Per-file connection leases and bounded, on-demand HTTP readers.

use libsql::{Builder, Connection, OpenFlags};
use std::{
    collections::HashMap,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicU64, Ordering},
    },
};
use tokio::{
    io::AsyncWriteExt,
    sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, OwnedSemaphorePermit, RwLock, Semaphore},
};

use super::auto_index::{is_valid_index_path, record_query_heatmap_hits};
use crate::error::{AppError, AppResult};

const READERS_PER_DB: usize = 2;
const HTTP_READERS: usize = 8;
const READER_CACHE_KIB: i32 = 2048;

#[derive(Clone)]
pub(super) struct DbAccess(Arc<AccessInner>);

struct AccessInner {
    gates: Mutex<HashMap<String, Weak<DbGate>>>,
    lookups: AtomicU64,
    readers: Arc<Semaphore>,
    waiting: AtomicU64,
    timed_out: AtomicU64,
    heatmap: Mutex<HashMap<(String, String), i64>>,
}

struct DbGate {
    access: Arc<RwLock<()>>,
    readers: Arc<Semaphore>,
}

pub(crate) struct DbLease {
    _guard: OwnedRwLockReadGuard<()>,
    _gate: Arc<DbGate>,
}

pub(super) struct MaintenanceLease {
    _guard: OwnedRwLockWriteGuard<()>,
    _gate: Arc<DbGate>,
}

pub(crate) struct ReaderSlots {
    _db: OwnedSemaphorePermit,
    _instance: OwnedSemaphorePermit,
    _gate: Arc<DbGate>,
}

#[derive(Clone)]
pub(crate) struct DbConnection {
    conn: Connection,
    _lease: Arc<DbLease>,
}

impl DbConnection {
    pub(super) fn new(conn: Connection, lease: DbLease) -> Self {
        Self {
            conn,
            _lease: Arc::new(lease),
        }
    }
}

impl Deref for DbConnection {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.conn
    }
}

impl Default for DbAccess {
    fn default() -> Self {
        Self(Arc::new(AccessInner {
            gates: Mutex::new(HashMap::new()),
            lookups: AtomicU64::new(0),
            readers: Arc::new(Semaphore::new(HTTP_READERS)),
            waiting: AtomicU64::new(0),
            timed_out: AtomicU64::new(0),
            heatmap: Mutex::new(HashMap::new()),
        }))
    }
}

impl DbAccess {
    fn gate(&self, key: &str) -> Arc<DbGate> {
        let mut gates = self.0.gates.lock().unwrap_or_else(|e| e.into_inner());
        if self.0.lookups.fetch_add(1, Ordering::Relaxed) % 128 == 0 {
            gates.retain(|_, gate| gate.strong_count() != 0);
        }
        let entry = gates.entry(key.to_string()).or_default();
        if let Some(gate) = entry.upgrade() {
            return gate;
        }
        let gate = Arc::new(DbGate {
            access: Arc::new(RwLock::new(())),
            readers: Arc::new(Semaphore::new(READERS_PER_DB)),
        });
        *entry = Arc::downgrade(&gate);
        gate
    }

    pub(super) fn share(&self, key: &str) -> AppResult<DbLease> {
        let gate = self.gate(key);
        let guard = gate.access.clone().try_read_owned().map_err(|_| {
            AppError::Conflict(format!(
                "database maintenance in progress: {key}; retry the operation"
            ))
        })?;
        Ok(DbLease {
            _guard: guard,
            _gate: gate,
        })
    }

    pub(super) fn exclusive(&self, key: &str) -> AppResult<MaintenanceLease> {
        let gate = self.gate(key);
        let guard = gate.access.clone().try_write_owned().map_err(|_| {
            AppError::Conflict(format!(
                "database is in use: {key}; retry maintenance when idle"
            ))
        })?;
        Ok(MaintenanceLease {
            _guard: guard,
            _gate: gate,
        })
    }

    pub(super) async fn reader_slots(&self, key: &str) -> AppResult<ReaderSlots> {
        struct Waiting<'a>(&'a AtomicU64);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::Relaxed);
            }
        }
        self.0.waiting.fetch_add(1, Ordering::Relaxed);
        let _waiting = Waiting(&self.0.waiting);
        let gate = self.gate(key);
        // Requests for a saturated database do not occupy instance-wide slots.
        let db = gate
            .readers
            .clone()
            .acquire_owned()
            .await
            .map_err(reader_unavailable)?;
        let instance = self
            .0
            .readers
            .clone()
            .acquire_owned()
            .await
            .map_err(reader_unavailable)?;
        Ok(ReaderSlots {
            _db: db,
            _instance: instance,
            _gate: gate,
        })
    }

    pub(super) fn record_reader_timeout(&self) {
        self.0.timed_out.fetch_add(1, Ordering::Relaxed);
    }

    pub(super) fn reader_stats(&self, enabled: bool) -> serde_json::Value {
        serde_json::json!({
            "enabled": enabled,
            "max_per_database": READERS_PER_DB,
            "max_per_instance": HTTP_READERS,
            "page_cache_kib_per_reader": READER_CACHE_KIB,
            "in_use": HTTP_READERS - self.0.readers.available_permits(),
            "waiting": self.0.waiting.load(Ordering::Relaxed),
            "timed_out": self.0.timed_out.load(Ordering::Relaxed),
        })
    }

    pub(super) fn observe_query(&self, db: &str, paths: &[String]) {
        let mut pending = self.0.heatmap.lock().unwrap_or_else(|e| e.into_inner());
        for path in paths.iter().collect::<std::collections::HashSet<_>>() {
            if path.len() > 256 || !is_valid_index_path(path) {
                continue;
            }
            let key = (db.to_string(), path.clone());
            if pending.len() < 4096 || pending.contains_key(&key) {
                let count = pending.entry(key).or_default();
                *count = count.saturating_add(1);
            }
        }
    }

    pub(super) async fn flush_heatmap(&self, db: &str, conn: &Connection) {
        let paths = {
            let mut pending = self.0.heatmap.lock().unwrap_or_else(|e| e.into_inner());
            let mut paths = Vec::new();
            pending.retain(|(key, path), hits| {
                if key != db {
                    return true;
                }
                paths.push((path.clone(), *hits));
                false
            });
            paths
        };
        for (path, hits) in paths {
            // Index observations are advisory; never make a query depend on this write.
            let _ = record_query_heatmap_hits(conn, &path, hits).await;
        }
    }
}

fn reader_unavailable(_: tokio::sync::AcquireError) -> AppError {
    AppError::Internal("HTTP read connections unavailable".to_string())
}

pub(super) async fn open_http_reader(path: &Path) -> AppResult<Connection> {
    let conn = Builder::new_local(path)
        .flags(OpenFlags::SQLITE_OPEN_READ_ONLY)
        .build()
        .await
        .map_err(sqlite_error)?
        .connect()
        .map_err(sqlite_error)?;
    conn.execute_batch(&format!(
        "PRAGMA query_only=ON; PRAGMA busy_timeout=1000; PRAGMA cache_size=-{READER_CACHE_KIB}; PRAGMA temp_store=FILE;"
    )).await.map_err(sqlite_error)?;
    Ok(conn)
}

pub(super) async fn enable_wal(conn: &Connection) -> AppResult<()> {
    let mut rows = conn
        .query("PRAGMA journal_mode=WAL", ())
        .await
        .map_err(sqlite_error)?;
    let mode = match rows.next().await.map_err(sqlite_error)? {
        Some(row) => row.get::<String>(0).map_err(sqlite_error)?,
        None => {
            return Err(AppError::Internal(
                "SQLite did not report its journal mode".into(),
            ));
        }
    };
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(AppError::Conflict(format!(
            "could not enable SQLite WAL; journal mode is {mode}"
        )));
    }
    Ok(())
}

// Only a passive checkpoint is needed on eviction; SQLite recovers a retained WAL on reopen.
pub(super) async fn passive_checkpoint(conn: &Connection) {
    if let Ok(mut rows) = conn.query("PRAGMA wal_checkpoint(PASSIVE)", ()).await {
        let _ = rows.next().await;
    }
}

// A file can only be replaced after the old WAL has been checkpointed and closed.
pub(super) async fn checkpoint_before_replace(conn: &Connection) -> AppResult<()> {
    let mut rows = conn
        .query("PRAGMA wal_checkpoint(TRUNCATE)", ())
        .await
        .map_err(sqlite_error)?;
    let row = rows
        .next()
        .await
        .map_err(sqlite_error)?
        .ok_or_else(|| AppError::Internal("SQLite did not report checkpoint status".into()))?;
    if row.get::<i64>(0).map_err(sqlite_error)? != 0 {
        return Err(AppError::Conflict(
            "SQLite checkpoint is busy; retry maintenance".into(),
        ));
    }
    Ok(())
}

pub(super) fn wal_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push("-wal");
    name.into()
}

pub(super) async fn prepare_replace(path: &Path, cached: Option<Connection>) -> AppResult<()> {
    if let Some(conn) = cached {
        return checkpoint_before_replace(&conn).await;
    }
    if tokio::fs::try_exists(wal_path(path))
        .await
        .map_err(file_error)?
    {
        let conn = Builder::new_local(path)
            .flags(OpenFlags::SQLITE_OPEN_READ_WRITE)
            .build()
            .await
            .map_err(sqlite_error)?
            .connect()
            .map_err(sqlite_error)?;
        checkpoint_before_replace(&conn).await?;
    }
    Ok(())
}

pub(super) async fn install_backup(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if bytes.len() < 100 || !bytes.starts_with(b"SQLite format 3\0") {
        return Err(AppError::BadRequest(
            "backup is not a SQLite database file".into(),
        ));
    }
    struct Staged(PathBuf);
    impl Drop for Staged {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let staged = Staged(path.with_file_name(format!(
        "._tmp_hydrate_{}.db",
        uuid::Uuid::new_v4().simple()
    )));
    let mut file = tokio::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&staged.0)
        .await
        .map_err(file_error)?;
    file.write_all(bytes).await.map_err(file_error)?;
    file.sync_all().await.map_err(file_error)?;
    drop(file);
    remove_sidecars(path)?;
    // The rename itself must not outlive the maintenance lease on request cancellation.
    std::fs::rename(&staged.0, path).map_err(file_error)?;
    Ok(())
}

pub(super) fn remove_sidecars(path: &Path) -> AppResult<()> {
    for suffix in ["-wal", "-shm"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        remove_db_file(Path::new(&name))?;
    }
    Ok(())
}

pub(super) fn remove_db_file(path: &Path) -> AppResult<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(file_error(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{StorageConfig, StorageMode};
    use crate::storage::manager::MultiDbManager;
    use std::time::Duration;

    struct TempRoot(PathBuf);
    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn new_manager(wal: bool) -> (TempRoot, MultiDbManager) {
        let root = TempRoot(std::env::temp_dir().join(format!("kdb-wal-{}", uuid::Uuid::new_v4())));
        let manager = MultiDbManager::new(
            StorageConfig {
                mode: StorageMode::Local,
                data_dir: root.0.join("data").to_string_lossy().into_owned(),
                sqlite_wal_enabled: wal,
                s3: None,
            },
            false,
            2,
        );
        (root, manager)
    }

    async fn scalar(conn: &Connection, sql: &str) -> libsql::Value {
        conn.query(sql, ())
            .await
            .unwrap()
            .next()
            .await
            .unwrap()
            .unwrap()
            .get_value(0)
            .unwrap()
    }

    #[tokio::test]
    async fn wal_readers_keep_a_snapshot_without_blocking_writes_and_backups() {
        let (root, manager) = new_manager(true);
        let writer = manager
            .get_conn_with_create("tenant/main", true)
            .await
            .unwrap();
        assert_eq!(scalar(&writer, "PRAGMA journal_mode").await, "wal".into());
        writer
            .execute_batch("CREATE TABLE events (id INT); INSERT INTO events VALUES (1);")
            .await
            .unwrap();
        let reader = manager.open_http_reader("tenant/main").await.unwrap();
        assert_eq!(scalar(&reader, "PRAGMA cache_size").await, (-2048).into());
        assert_eq!(scalar(&reader, "PRAGMA query_only").await, 1.into());
        let snapshot = reader.transaction().await.unwrap();
        assert_eq!(
            scalar(&snapshot, "SELECT count(*) FROM events").await,
            1.into()
        );
        writer
            .execute("INSERT INTO events VALUES (2)", ())
            .await
            .unwrap();
        let fresh = manager.open_http_reader("tenant/main").await.unwrap();
        assert_eq!(
            scalar(&fresh, "SELECT count(*) FROM events").await,
            2.into()
        );
        assert_eq!(
            scalar(&snapshot, "SELECT count(*) FROM events").await,
            1.into()
        );
        assert!(
            tokio::fs::metadata(root.0.join("data/tenant/main.db-wal"))
                .await
                .unwrap()
                .len()
                > 0
        );

        let backup = root.0.join("outside.db");
        let target = backup.to_str().unwrap();
        manager
            .backup_db_with_result("tenant/main", target)
            .await
            .unwrap();
        let portable = open_http_reader(&backup).await.unwrap();
        assert_eq!(
            scalar(&portable, "SELECT count(*) FROM events").await,
            2.into()
        );
        assert!(matches!(
            manager.restore_from_backup("tenant/main", target).await,
            Err(AppError::Conflict(_))
        ));

        snapshot.commit().await.unwrap();
        drop((reader, fresh, writer));
        let invalid = root.0.join("invalid.db");
        tokio::fs::write(&invalid, b"not a SQLite database")
            .await
            .unwrap();
        assert!(matches!(
            manager
                .restore_from_backup("tenant/main", invalid.to_str().unwrap())
                .await,
            Err(AppError::BadRequest(_))
        ));
        let unchanged = manager.open_http_reader("tenant/main").await.unwrap();
        assert_eq!(
            scalar(&unchanged, "SELECT count(*) FROM events").await,
            2.into()
        );
        drop(unchanged);
        manager
            .restore_from_backup("tenant/main", target)
            .await
            .unwrap();
        let restored = manager.open_http_reader("tenant/main").await.unwrap();
        assert_eq!(
            scalar(&restored, "SELECT count(*) FROM events").await,
            2.into()
        );
    }

    #[tokio::test]
    async fn wal_is_optional_and_reads_do_not_create_databases() {
        let (_root, manager) = new_manager(false);
        assert!(!manager.http_readers_enabled());
        assert!(matches!(
            manager.open_http_reader("missing").await,
            Err(AppError::NotFound(_))
        ));
        assert!(!manager.db_exists("missing").await.unwrap());
        let writer = manager
            .get_conn_with_create("tenant/main", true)
            .await
            .unwrap();
        assert_eq!(
            scalar(&writer, "PRAGMA journal_mode").await,
            "delete".into()
        );
    }

    #[tokio::test]
    async fn auto_backup_detects_changes_that_only_touch_the_wal() {
        let (root, manager) = new_manager(true);
        let writer = manager
            .get_conn_with_create("tenant/main", true)
            .await
            .unwrap();
        writer
            .execute_batch("CREATE TABLE events (id INT); PRAGMA wal_autocheckpoint=0;")
            .await
            .unwrap();
        let first = root.0.join("backups/first.db");
        let second = root.0.join("backups/second.db");
        let run = |path: &str| {
            let target = path.to_string();
            let manager = &manager;
            async move {
                manager
                    .run_auto_backup_cycle(&target, 1, 0, 0, 0, 10, 30)
                    .await
                    .unwrap()
            }
        };
        assert_eq!(run(first.to_str().unwrap()).await.succeeded, 1);
        assert_eq!(run(second.to_str().unwrap()).await.skipped_unchanged, 1);
        let db = root.0.join("data/tenant/main.db");
        let before = std::fs::metadata(&db).unwrap().modified().unwrap();
        writer
            .execute("INSERT INTO events VALUES (1)", ())
            .await
            .unwrap();
        assert_eq!(std::fs::metadata(&db).unwrap().modified().unwrap(), before);
        assert_eq!(run(second.to_str().unwrap()).await.succeeded, 1);
    }

    #[tokio::test]
    async fn reader_slots_are_bounded_per_database_and_instance() {
        let access = DbAccess::default();
        let first = access.reader_slots("a").await.unwrap();
        let second = access.reader_slots("a").await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(10), access.reader_slots("a"))
                .await
                .is_err()
        );
        let mut rest = Vec::new();
        for key in ["b", "c", "d", "e", "f", "g"] {
            rest.push(access.reader_slots(key).await.unwrap());
        }
        assert_eq!(access.reader_stats(true)["in_use"], 8);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), access.reader_slots("h"))
                .await
                .is_err()
        );
        drop((first, second, rest));
        assert_eq!(access.reader_stats(true)["in_use"], 0);
        assert_eq!(access.reader_stats(true)["waiting"], 0);
    }
}

fn file_error(err: std::io::Error) -> AppError {
    AppError::Internal(format!("SQLite file maintenance failed: {err}"))
}

fn sqlite_error(err: libsql::Error) -> AppError {
    AppError::Internal(format!("SQLite connection setup failed: {err}"))
}
