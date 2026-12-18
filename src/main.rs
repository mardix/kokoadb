//! Binary entrypoint: loads config, starts background tasks, and serves HTTP routes.

mod api;
mod config;
mod diagnostics;
mod error;
mod query;
mod service;
mod sql_wire;
mod state;
mod storage;
mod system_log;

use std::net::SocketAddr;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use crate::api::router::build_router;
use crate::config::{
    BackupMode, JsonStorageFormat, KongodbConfig, ReplicationMode, S3Topology, StorageMode,
    WriteAckMode, env_value,
};
use crate::state::AppState;
use crate::storage::manager::MultiDbManager;
use crate::storage::system_catalog::SystemCatalog;

#[tokio::main]
async fn main() {
    system_log::install_panic_hook();
    if let Some(raw) = env_value("KOKOADB_S3_TOPOLOGY") {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized != "single" && normalized != "multi" {
            eprintln!(
                "startup error: KOKOADB_S3_TOPOLOGY must be single|multi, got: {}",
                raw.trim()
            );
            std::process::exit(2);
        }
    }
    let cfg = KongodbConfig::from_env();
    let runtime_access_key = match cfg.auth.mode.as_str() {
        "access_key" => match cfg.auth.access_key.clone() {
            Some(key) => Some(key),
            None => {
                eprintln!(
                    "startup error: KOKOADB_ACCESS_KEY is required when KOKOADB_AUTH_MODE=access_key"
                );
                std::process::exit(2);
            }
        },
        "none" => None,
        other => {
            eprintln!("startup error: KOKOADB_AUTH_MODE must be access_key|none, got: {other}");
            std::process::exit(2);
        }
    };
    if matches!(cfg.backup.mode, BackupMode::S3) && !matches!(cfg.storage.mode, StorageMode::S3) {
        eprintln!("startup error: an s3:// KOKOADB_BACKUP_PATH requires KOKOADB_STORAGE_MODE=s3");
        std::process::exit(2);
    }
    let mode = cfg.storage.mode.clone();
    let preload_dbs = cfg
        .storage
        .s3
        .as_ref()
        .map(|c| c.preload_dbs.clone())
        .unwrap_or_default();
    let manager = MultiDbManager::new(
        cfg.storage.clone(),
        cfg.fts_default_enabled,
        cfg.runtime.max_active_dbs,
    );
    let system_catalog = Some(SystemCatalog::new(cfg.storage.data_dir.clone()));
    let mut app_state = AppState::new(
        manager,
        cfg.server.base_path.clone(),
        cfg.server.admin_ui_enabled,
        cfg.server.admin_ui_dir.clone(),
        cfg.server.docs_enabled,
        cfg.server.docs_file.clone(),
        cfg.server.cors_allowed_origins.clone(),
        runtime_access_key,
        cfg.delete.default_ttl_secs.map(|v| v as i64),
        cfg.reaper.__kdb_archive_ttl_secs,
        matches!(mode, StorageMode::S3),
        matches!(cfg.backup.mode, BackupMode::S3),
        cfg.storage
            .s3
            .as_ref()
            .map(|s| s.bucket.trim().to_string())
            .filter(|v| !v.is_empty()),
        cfg.backup.local_path.clone(),
        cfg.backup.s3_path.clone(),
        cfg.export.local_path.clone(),
        cfg.cache.enabled,
        cfg.cache.ttl_secs,
        cfg.cache.max_entries,
        cfg.response.include_system_timestamps,
        cfg.response.include_namespace,
        matches!(cfg.json_storage.format, JsonStorageFormat::Jsonb),
        cfg.query.default_limit,
        cfg.query.multi_max_queries,
        cfg.query_lookup.max_depth,
        cfg.query_lookup.uncapped_override_enabled,
        cfg.query_lookup.max_concurrency,
        cfg.query_lookup.default_limit,
        cfg.server.operation_timeout_ms,
        cfg.import.job_retention_days,
        cfg.export.job_retention_days,
        cfg.export.batch_size,
        cfg.metric_events.cache_enabled,
        cfg.metric_events.cache_ttl_secs,
        cfg.metric_events.insert_batch_size,
        cfg.metric_events.rollups,
        cfg.metric_events.query_default_limit,
        cfg.metric_events.query_max_limit,
        cfg.mutation.strict_mutation_operators,
        cfg.write_queue.enabled,
        match cfg.write_queue.ack_mode {
            WriteAckMode::Accepted => "accepted".to_string(),
            WriteAckMode::Committed => "committed".to_string(),
        },
        cfg.write_queue.capacity,
        cfg.write_queue.idle_secs,
        cfg.runtime.db_idle_close_secs,
        cfg.runtime.job_worker_concurrency,
        cfg.runtime.sync_concurrency,
        cfg.system_catalog.retention_days,
        system_catalog,
        cfg.identity_create_max_batch,
    );
    app_state.stream_policy = crate::config::stream_policy_from_env();
    let reaper_manager = app_state.db_manager.clone();
    let reaper_state = app_state.clone();
    let reaper_interval_secs = cfg.reaper.interval_secs.max(1);
    let reaper_concurrency = cfg.reaper.max_concurrency.max(1);
    let __kdb_archive_ttl_secs = cfg.reaper.__kdb_archive_ttl_secs;
    let metric_rollups = cfg.metric_events.rollups;
    let temp_cleanup_interval_secs = cfg.reaper.temp_cleanup_interval_secs.max(1);
    let temp_cleanup_older_than_secs = cfg.reaper.temp_cleanup_older_than_secs.max(1);
    let db_idle_close_secs = cfg.runtime.db_idle_close_secs;
    let auto_index_cfg = cfg.auto_index.clone();
    let backup_cfg = cfg.backup.clone();
    let import_cfg = cfg.import.clone();
    let export_cfg = cfg.export.clone();
    let replication_async = cfg
        .storage
        .s3
        .as_ref()
        .map(|s| matches!(s.replication_mode, ReplicationMode::Async))
        .unwrap_or(false);
    let replication_flush_secs = cfg
        .storage
        .s3
        .as_ref()
        .map(|s| s.flush_interval_secs.max(1))
        .unwrap_or(2);
    let remote_sync_enabled = cfg
        .storage
        .s3
        .as_ref()
        .map(|s| s.remote_sync_enabled)
        .unwrap_or(false);
    let s3_topology = cfg
        .storage
        .s3
        .as_ref()
        .map(|s| s.topology.clone())
        .unwrap_or(S3Topology::Single);
    let remote_sync_interval_secs = cfg
        .storage
        .s3
        .as_ref()
        .map(|s| s.remote_sync_interval_secs.max(1))
        .unwrap_or(10);
    let sync_concurrency = cfg.runtime.sync_concurrency.max(1);
    if matches!(mode, StorageMode::S3) {
        eprintln!(
            "s3 topology={} remote_sync={} interval_secs={}",
            match s3_topology {
                S3Topology::Single => "single",
                S3Topology::Multi => "multi",
            },
            remote_sync_enabled,
            remote_sync_interval_secs
        );
    }
    let backup_target = if matches!(cfg.backup.mode, BackupMode::S3) {
        let raw = backup_cfg
            .s3_path
            .clone()
            .unwrap_or_else(|| "data/kongodb/backups".to_string());
        if raw.starts_with("s3://") {
            raw
        } else {
            let maybe_bucket = cfg
                .storage
                .s3
                .as_ref()
                .map(|s| s.bucket.trim().to_string())
                .filter(|b| !b.is_empty());
            if let Some(bucket) = maybe_bucket {
                format!("s3://{}/{}", bucket, raw.trim_matches('/'))
            } else {
                raw
            }
        }
    } else {
        backup_cfg.local_path.clone()
    };

    match app_state
        .db_manager
        .cleanup_temp_artifacts(temp_cleanup_older_than_secs)
        .await
    {
        Ok(removed) if removed > 0 => {
            eprintln!("startup temp-cleanup removed_files={removed}");
        }
        Ok(_) => {}
        Err(err) => system_log::error(app_state.system_catalog.as_ref(), "startup.temp_cleanup_failed", None, err).await,
    }

    tokio::spawn(async move {
        let running = Arc::new(AtomicBool::new(false));
        let mut error_streak = 0u32;
        let mut last_temp_cleanup_at = unix_now_secs();
        let mut stream_scan_cursor = String::new();
        loop {
            tokio::time::sleep(next_worker_sleep(reaper_interval_secs, error_streak)).await;
            if running.swap(true, Ordering::SeqCst) {
                continue;
            }
            match reaper_manager
                .run_ttl_reaper(
                    __kdb_archive_ttl_secs,
                    metric_rollups,
                    reaper_concurrency,
                )
                .await
            {
                Ok(_) => error_streak = 0,
                Err(err) => {
                    error_streak = (error_streak + 1).min(6);
                    system_log::error(reaper_state.system_catalog.as_ref(), "reaper.failed", None, err).await;
                }
            }
            match crate::service::dispatcher::process_document_transitions_tick(&reaper_state).await
            {
                Ok(processed) if processed > 0 => {
                    eprintln!("document-lifecycle processed={processed}")
                }
                Ok(_) => {}
                Err(err) => system_log::error(reaper_state.system_catalog.as_ref(), "document_lifecycle.failed", None, err).await,
            }
            if let Err(err) = crate::service::dispatcher::compact_streams_tick(&reaper_state, &mut stream_scan_cursor).await {
                system_log::error(reaper_state.system_catalog.as_ref(), "stream_compaction.scan_failed", None, err).await;
            }
            if unix_now_secs().saturating_sub(last_temp_cleanup_at) >= temp_cleanup_interval_secs {
                match reaper_manager
                    .cleanup_temp_artifacts(temp_cleanup_older_than_secs)
                    .await
                {
                    Ok(removed) if removed > 0 => {
                        eprintln!("temp-cleanup removed_files={removed}");
                    }
                    Ok(_) => {}
                    Err(err) => system_log::error(reaper_state.system_catalog.as_ref(), "temp_cleanup.failed", None, err).await,
                }
                last_temp_cleanup_at = unix_now_secs();
            }
            reaper_state.maintain_read_cache().await;
            if db_idle_close_secs > 0 {
                match reaper_manager.close_idle_dbs(db_idle_close_secs).await {
                    Ok(closed) if closed > 0 => eprintln!("idle-db-close closed={closed}"),
                    Ok(_) => {}
                    Err(err) => system_log::error(reaper_state.system_catalog.as_ref(), "idle_db_close.failed", None, err).await,
                }
            }
            match crate::service::dispatcher::snapshot_system_catalog_tick(&reaper_state).await {
                Ok(count) if count > 0 => eprintln!("system-catalog snapshots={count}"),
                Ok(_) => {}
                Err(err) => system_log::error(reaper_state.system_catalog.as_ref(), "system_catalog.snapshot_failed", None, err).await,
            }
            running.store(false, Ordering::SeqCst);
        }
    });

    {
        let auto_index_manager = app_state.db_manager.clone();
        let auto_index_log = app_state.system_catalog.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(
                    auto_index_cfg.interval_secs.max(1),
                    error_streak,
                ))
                .await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match auto_index_manager
                    .run_auto_indexing(
                        auto_index_cfg.min_hits,
                        auto_index_cfg.max_indexes_per_db,
                        auto_index_cfg.max_new_per_run,
                    )
                    .await
                {
                    Ok(reports) => {
                        error_streak = 0;
                        for r in reports {
                            if !r.created_indexes.is_empty() {
                                eprintln!(
                                    "auto-index created for {}: {}",
                                    r.db_path,
                                    r.created_indexes.join(", ")
                                );
                            }
                        }
                    }
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(auto_index_log.as_ref(), "auto_index.failed", None, err).await
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    if backup_cfg.enabled {
        let backup_manager = app_state.db_manager.clone();
        let backup_log = app_state.system_catalog.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(
                    backup_cfg.interval_secs.max(1),
                    error_streak,
                ))
                .await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match backup_manager
                    .run_auto_backup_cycle(
                        &backup_target,
                        backup_cfg.max_concurrency,
                        backup_cfg.min_interval_per_db_secs,
                        backup_cfg.min_writes_since_backup,
                        backup_cfg.max_staleness_secs,
                        backup_cfg.max_count,
                        backup_cfg.max_age_days,
                    )
                    .await
                {
                    Ok(report) => {
                        error_streak = 0;
                        if report.skipped_lease {
                            eprintln!("auto-backup skipped: lease held by another instance");
                            running.store(false, Ordering::SeqCst);
                            continue;
                        }
                        eprintln!(
                            "auto-backup cycle: discovered={} scheduled={} ok={} failed={} skipped_recent={}",
                            report.discovered,
                            report.scheduled,
                            report.succeeded,
                            report.failed,
                            report.skipped_recent
                        );
                        if report.skipped_unchanged > 0 {
                            eprintln!("auto-backup skipped unchanged={}", report.skipped_unchanged);
                        }
                        if !report.error_samples.is_empty() {
                            system_log::error(backup_log.as_ref(), "auto_backup.failed", None, report.error_samples.join(" | ")).await;
                        }
                    }
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(backup_log.as_ref(), "auto_backup.failed", None, err).await
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    if matches!(mode, StorageMode::S3) && remote_sync_enabled {
        let remote_sync_manager = app_state.db_manager.clone();
        let remote_sync_log = app_state.system_catalog.clone();
        let remote_sync_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(remote_sync_interval_secs, error_streak))
                    .await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                let state = remote_sync_state.clone();
                match remote_sync_manager
                    .sync_loaded_dbs_from_remote(sync_concurrency, move |db| {
                        state.bump_broadcast_epoch(db);
                        state.bump_any_scope_epoch(db);
                    })
                    .await
                {
                    Ok(report) => {
                        error_streak = 0;
                        if report.refreshed > 0 {
                            eprintln!(
                                "remote-sync refreshed={} checked={} failed={} skipped_no_snapshot={}",
                                report.refreshed,
                                report.checked,
                                report.failed,
                                report.skipped_no_snapshot
                            );
                        }
                        if !report.error_samples.is_empty() {
                            system_log::error(remote_sync_log.as_ref(), "remote_sync.failed", None, report.error_samples.join(" | ")).await;
                        }
                    }
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(remote_sync_log.as_ref(), "remote_sync.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    if matches!(mode, StorageMode::S3) && replication_async {
        let replication_manager = app_state.db_manager.clone();
        let replication_log = app_state.system_catalog.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(replication_flush_secs, error_streak)).await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match replication_manager.flush_replication_queue().await {
                    Ok(report) => {
                        error_streak = 0;
                        if report.queued > 0 {
                            eprintln!(
                                "replication-flush queued={} flushed={} dbs={} failed={}",
                                report.queued,
                                report.flushed_records,
                                report.dbs_flushed,
                                report.failed_records
                            );
                        }
                        if !report.error_samples.is_empty() {
                            system_log::error(replication_log.as_ref(), "replication_flush.failed", None, report.error_samples.join(" | ")).await;
                        }
                    }
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(replication_log.as_ref(), "replication_flush.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    {
        let import_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(
                    import_cfg.worker_interval_secs.max(1),
                    error_streak,
                ))
                .await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match crate::service::dispatcher::process_import_jobs_tick(&import_state).await {
                    Ok(_) => error_streak = 0,
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(import_state.system_catalog.as_ref(), "import_worker.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    {
        let export_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(
                    export_cfg.worker_interval_secs.max(1),
                    error_streak,
                ))
                .await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match crate::service::dispatcher::process_export_jobs_tick(&export_state).await {
                    Ok(_) => error_streak = 0,
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(export_state.system_catalog.as_ref(), "export_worker.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    {
        let backup_jobs_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(2, error_streak)).await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match crate::service::dispatcher::process_backup_jobs_tick(&backup_jobs_state).await
                {
                    Ok(_) => error_streak = 0,
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(backup_jobs_state.system_catalog.as_ref(), "backup_jobs.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    {
        let fts_jobs_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(2, error_streak)).await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match crate::service::dispatcher::process_fts_jobs_tick(&fts_jobs_state).await {
                    Ok(_) => error_streak = 0,
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(fts_jobs_state.system_catalog.as_ref(), "fts_jobs.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    {
        let admin_jobs_state = app_state.clone();
        tokio::spawn(async move {
            let running = Arc::new(AtomicBool::new(false));
            let mut error_streak = 0u32;
            loop {
                tokio::time::sleep(next_worker_sleep(2, error_streak)).await;
                if running.swap(true, Ordering::SeqCst) {
                    continue;
                }
                match crate::service::dispatcher::process_admin_jobs_tick(&admin_jobs_state).await {
                    Ok(_) => error_streak = 0,
                    Err(err) => {
                        error_streak = (error_streak + 1).min(6);
                        system_log::error(admin_jobs_state.system_catalog.as_ref(), "admin_jobs.failed", None, err).await;
                    }
                }
                running.store(false, Ordering::SeqCst);
            }
        });
    }

    if matches!(mode, StorageMode::S3) {
        for db_path in preload_dbs {
            if let Err(err) = app_state.db_manager.load_db(&db_path).await {
                system_log::error(app_state.system_catalog.as_ref(), "preload.failed", Some(&db_path), err).await;
            }
        }
    }

    app_state.sql_connection = match sql_wire::start(&app_state, &cfg.storage.data_dir).await {
        Ok(info) => info,
        Err(err) => {
            system_log::error(app_state.system_catalog.as_ref(), "sql_wire.start_failed", None, err).await;
            std::process::exit(1);
        }
    };

    let addr = SocketAddr::from((cfg.server.host, cfg.server.port));

    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            system_log::error(app_state.system_catalog.as_ref(), "service.bind_failed", None, err).await;
            std::process::exit(1);
        }
    };

    system_log::record(app_state.system_catalog.as_ref(), "service.started", "info", None,
        format!("Kokoadb {} listening on {addr}", env!("CARGO_PKG_VERSION"))).await;
    let server_catalog = app_state.system_catalog.clone();
    let app = build_router(app_state, cfg.server.max_request_bytes);
    if let Err(err) = axum::serve(listener, app).await {
        system_log::error(server_catalog.as_ref(), "service.serve_failed", None, err).await;
        std::process::exit(1);
    }
}

#[cfg(test)]
mod write_coordinator_repro_tests {
    use super::*;
    use crate::api::dto::{GatewayRequest, NamespaceSelector, OperationPayload};
    use serde_json::{Value, json};

    #[tokio::test]
    async fn document_and_file_writes_through_committed_coordinator() {
        let root = std::env::temp_dir().join(format!(
            "kongo_metadata_update_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let data_dir = root.to_string_lossy().to_string();
        let manager = MultiDbManager::new(
            crate::config::StorageConfig {
                mode: StorageMode::Local,
                data_dir: data_dir.clone(),
                s3: None,
                sqlite_wal_enabled: true,
            },
            true,
            10,
        );
        let db_path = "tenant/app.main";
        let conn = manager.get_conn_with_create(db_path, true).await.unwrap();
        conn.execute(
            "INSERT INTO __kdb_documents (id, collection, data) VALUES (?, ?, json(?))",
            libsql::params![
                "48808c9d496a45f18fe60b9604726a89",
                "users",
                "{\"name\":\"Mike Jones\"}"
            ],
        )
        .await
        .unwrap();
        let state = AppState::new(
            manager,
            data_dir.clone(),
            false,
            String::new(),
            false,
            String::new(),
            vec![],
            None,
            None,
            None,
            false,
            false,
            None,
            data_dir.clone(),
            None,
            data_dir.clone(),
            false,
            60,
            100,
            true,
            false,
            true,
            50,
            20,
            3,
            false,
            4,
            50,
            30_000,
            30,
            30,
            500,
            false,
            60,
            500,
            Default::default(),
            50,
            1000,
            false,
            true,
            "committed".to_string(),
            1024,
            30,
            0,
            1,
            1,
            14,
            Some(SystemCatalog::new(data_dir)),
            500,
        );
        let insert_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "insert".to_string(),
            namespace: Some(NamespaceSelector::One("users".to_string())),
            payload: OperationPayload {
                collection: Some("users".to_string()),
                data: Some(json!({"_id": "http-repro-1", "name": "Inserted"})),
                commit: Some(true),
                ..Default::default()
            },
        };
        let insert_response = crate::service::dispatcher::dispatch(&state, db_path, insert_request)
            .await
            .unwrap();
        assert_eq!(insert_response.status, "success");

        let request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "update".to_string(),
            namespace: Some(NamespaceSelector::One("users".to_string())),
            payload: OperationPayload {
                collection: Some("users".to_string()),
                data: Some(json!({"_id": "http-repro-1"})),
                user_id: Some(json!("identity-1")),
                metadata: Some(json!({"hello": "world"})),
                commit: Some(true),
                ..Default::default()
            },
        };
        let response = crate::service::dispatcher::dispatch(&state, db_path, request)
            .await
            .unwrap();
        assert_eq!(response.status, "success");
        let item = response
            .data
            .as_ref()
            .and_then(|data| data.get("items"))
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .expect("updated ownership/metadata item");
        assert_eq!(
            item.get("_user_id").and_then(Value::as_str),
            Some("identity-1")
        );
        assert_eq!(item.get("_metadata"), Some(&json!({"hello": "world"})));

        let reserved_timestamp_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "update".to_string(),
            namespace: Some(NamespaceSelector::One("users".to_string())),
            payload: OperationPayload {
                collection: Some("users".to_string()),
                data: Some(json!({
                    "_created_at": "2026-07-17T01:38:57.632Z",
                    "_id": "http-repro-1",
                    "_modified_at": "2026-07-17T01:38:57.632Z",
                    "name": "Mike Jones"
                })),
                max_docs: Some(1),
                commit: Some(true),
                ..Default::default()
            },
        };
        let error =
            crate::service::dispatcher::dispatch(&state, db_path, reserved_timestamp_request)
                .await
                .expect_err("reserved update timestamps must be rejected");
        assert!(error.to_string().contains("allow_system_timestamps=true"));

        let allowed_timestamp_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "update".to_string(),
            namespace: Some(NamespaceSelector::One("users".to_string())),
            payload: OperationPayload {
                collection: Some("users".to_string()),
                data: Some(json!({
                    "_id": "http-repro-1",
                    "_namespace": "discard-me",
                    "_created_at": "2026-07-17T01:38:57.632Z",
                    "_modified_at": "2026-07-18T02:39:58.123+00:00"
                })),
                allow_system_timestamps: Some(true),
                commit: Some(true),
                ..Default::default()
            },
        };
        let response =
            crate::service::dispatcher::dispatch(&state, db_path, allowed_timestamp_request)
                .await
                .expect("opted-in timestamp update must succeed");
        let item = response
            .data
            .as_ref()
            .and_then(|data| data.get("items"))
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .expect("updated item");
        assert!(item.get("_namespace").is_none());
        assert_eq!(
            item.get("_created_at").and_then(Value::as_str),
            Some("2026-07-17T01:38:57.632Z")
        );
        assert_eq!(
            item.get("_modified_at").and_then(Value::as_str),
            Some("2026-07-18T02:39:58.123Z")
        );

        let file_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_create".to_string(),
            namespace: None,
            payload: OperationPayload {
                id: Some("9943b6fc1f8e44a182a2db32bb93efea".to_string()),
                bucket: Some("default".to_string()),
                content_type: Some("image/jpeg".to_string()),
                filename: Some("71urTQjbwZL".to_string()),
                owner_id: Some("116a86086ae142aabb706240c3d7998e".to_string()),
                owner_type: Some("user".to_string()),
                size_bytes: Some(259_923),
                status: Some("completed".to_string()),
                storage_backend: Some("s3".to_string()),
                storage_path: Some(
                    "s3://dev-singlebasestorage/c2c7d316d6414da080625744152344e4/9943b6fc1f8e44a182a2db32bb93efea.jpg"
                        .to_string(),
                ),
                commit: Some(false),
                ..Default::default()
            },
        };
        let file_response = crate::service::dispatcher::dispatch(&state, db_path, file_request)
            .await
            .expect("file_create must return through the committed coordinator");
        let file_item = file_response
            .data
            .as_ref()
            .and_then(|data| data.get("item"))
            .expect("created file item");
        assert_eq!(
            file_item.get("id").and_then(Value::as_str),
            Some("9943b6fc1f8e44a182a2db32bb93efea")
        );
        assert_eq!(
            file_item.get("storage_backend").and_then(Value::as_str),
            Some("s3")
        );

        let file_query_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_query".to_string(),
            namespace: None,
            payload: OperationPayload {
                owner_id: Some("116a86086ae142aabb706240c3d7998e".to_string()),
                ..Default::default()
            },
        };
        let file_query_response =
            crate::service::dispatcher::dispatch(&state, db_path, file_query_request)
                .await
                .expect("file_query must decode JSONB metadata without closing the request");
        let queried_file = file_query_response
            .data
            .as_ref()
            .and_then(|data| data.get("items"))
            .and_then(Value::as_array)
            .and_then(|items| items.first())
            .expect("queried file item");
        assert_eq!(
            queried_file.get("id").and_then(Value::as_str),
            Some("9943b6fc1f8e44a182a2db32bb93efea")
        );

        let file_delete_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_delete".to_string(),
            namespace: None,
            payload: OperationPayload {
                id: Some("9943b6fc1f8e44a182a2db32bb93efea".to_string()),
                purge: Some(false),
                commit: Some(true),
                ..Default::default()
            },
        };
        crate::service::dispatcher::dispatch(&state, db_path, file_delete_request)
            .await
            .expect("file_delete soft delete must succeed");

        let file_get_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_get".to_string(),
            namespace: None,
            payload: OperationPayload {
                id: Some("9943b6fc1f8e44a182a2db32bb93efea".to_string()),
                ..Default::default()
            },
        };
        let file_get_response =
            crate::service::dispatcher::dispatch(&state, db_path, file_get_request)
                .await
                .expect("file_get must hide soft-deleted files");
        assert_eq!(
            file_get_response
                .data
                .as_ref()
                .and_then(|data| data.get("item")),
            Some(&Value::Null)
        );

        let file_query_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_query".to_string(),
            namespace: None,
            payload: OperationPayload::default(),
        };
        let file_query_response =
            crate::service::dispatcher::dispatch(&state, db_path, file_query_request)
                .await
                .expect("file_query must hide soft-deleted files");
        assert_eq!(
            file_query_response
                .data
                .as_ref()
                .and_then(|data| data.get("total_items"))
                .and_then(Value::as_i64),
            Some(0)
        );

        let count_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "get_data_count".to_string(),
            namespace: None,
            payload: OperationPayload::default(),
        };
        let count_response = crate::service::dispatcher::dispatch(&state, db_path, count_request)
            .await
            .expect("get_data_count must exclude soft-deleted files");
        let files = count_response
            .data
            .as_ref()
            .and_then(|data| data.get("files"))
            .expect("files count block");
        assert_eq!(files.get("total").and_then(Value::as_i64), Some(0));
        assert_eq!(files.get("size_bytes").and_then(Value::as_i64), Some(0));

        let file_purge_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "file_delete".to_string(),
            namespace: None,
            payload: OperationPayload {
                id: Some("9943b6fc1f8e44a182a2db32bb93efea".to_string()),
                purge: Some(true),
                commit: Some(true),
                ..Default::default()
            },
        };
        let purge_response =
            crate::service::dispatcher::dispatch(&state, db_path, file_purge_request)
                .await
                .expect("file_delete purge must remove a previously hidden row");
        assert_eq!(
            purge_response
                .data
                .as_ref()
                .and_then(|data| data.get("deleted"))
                .and_then(Value::as_bool),
            Some(true)
        );

        let cached_response = json!({"items": [{"text": "diagnostic payload"}]});
        let cached_bytes = crate::diagnostics::serialized_bytes(&cached_response);
        state.put_default_read_cache("memory-test".to_string(), cached_response.clone()).await;
        state.read_cache.run_pending_tasks().await;
        state.put_ttl_override_cache("memory-test-ttl".to_string(), cached_response, 60);
        let revision = state.put_pending_document(db_path, "memory-test-pending", Some("users".to_string()), json!({"_id": "memory-test-pending", "hello": "world"}));
        let memory = crate::service::dispatcher::dispatch(&state, "", GatewayRequest {
            db: None,
            operation: "system_memory".to_string(),
            namespace: None,
            payload: Default::default(),
        }).await.unwrap().data.unwrap();
        let breakdown = &memory["memory_breakdown"];
        assert!(breakdown["sqlite"]["allocated_bytes"]["current"].as_i64().unwrap() > 0);
        assert!(breakdown["response_cache"]["estimated_serialized_bytes"].as_u64().unwrap() >= cached_bytes);
        assert!(breakdown["response_cache"]["ttl_override_estimated_serialized_bytes"].as_u64().unwrap() >= cached_bytes);
        assert!(breakdown["pending_documents"]["estimated_serialized_bytes"].as_u64().unwrap() > 0);
        assert!(breakdown["replication_backlog"].is_null());
        let oversized = Value::String("x".repeat(2 * 1024 * 1024));
        state.put_default_read_cache("oversized".into(), oversized.clone()).await;
        state.put_ttl_override_cache("oversized".into(), oversized, 60);
        assert!(state.read_cache.get("oversized").await.is_none());
        assert!(state.get_ttl_override_cache("oversized").is_none());
        state.read_cache_ttl_overrides.get_mut("memory-test-ttl").unwrap().0 = 0;
        state.maintain_read_cache().await;
        assert_eq!(state.memory_breakdown()["response_cache"]["ttl_override_entries"], 0);
        state.clear_pending_if_current(db_path, &[crate::state::PendingWriteRevision { id: "memory-test-pending".to_string(), revision }]);
        state.read_cache.invalidate_all();
        state.read_cache.run_pending_tasks().await;
        assert_eq!(state.memory_breakdown()["response_cache"]["entries"], 0);
        assert_eq!(state.memory_breakdown()["pending_documents"]["entries"], 0);

        let mut search_state = state.clone();
        search_state.response_include_system_timestamps = false;
        for (id, collection, status) in [
            ("fts-a", "articles", "published"),
            ("fts-b", "articles", "published"),
            ("fts-draft", "articles", "draft"),
            ("fts-other", "notes", "published"),
        ] {
            conn.execute(
                "INSERT INTO __kdb_documents (id, collection, data, _metadata)
                 VALUES (?, ?, json(?), json(?))",
                libsql::params![
                    id, collection,
                    json!({"_id": id, "title": "release-note", "status": status}).to_string(),
                    r#"{"source":"fts-test"}"#
                ],
            ).await.unwrap();
        }
        let search_request = |term: &str, sort: Option<Value>| GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "query".to_string(),
            namespace: Some(NamespaceSelector::One("articles".to_string())),
            payload: OperationPayload {
                collection: Some("articles".into()),
                search: Some(term.into()),
                filter: Some(json!({"status": "published"})),
                sort,
                limit: Some(1),
                include_metadata: Some(true),
                cache: Some(crate::api::dto::CacheHint::Bool(false)),
                ..Default::default()
            },
        };
        for (term, sort, expected_id) in [
            ("release AND note", None, None),
            ("release-note", Some(json!("_namespace asc, _created_at desc, _id desc")), Some("fts-b")),
            ("release \"note", Some(json!("_id asc, _size_bytes asc")), Some("fts-a")),
        ] {
            let data = crate::service::dispatcher::dispatch(
                &search_state, db_path, search_request(term, sort),
            ).await.unwrap().data.unwrap();
            assert_eq!(data["total_items"], 2);
            assert_eq!(data["count"], 1);
            let item = &data["items"][0];
            if let Some(expected_id) = expected_id {
                assert_eq!(item["_id"], expected_id);
            }
            assert!(item.get("_created_at").is_none());
            assert!(item.get("_namespace").is_none());
            assert_eq!(item["_metadata"]["source"], "fts-test");
        }

        let delete_db_request = GatewayRequest {
            db: Some(db_path.to_string()),
            operation: "delete_db".to_string(),
            namespace: None,
            payload: OperationPayload {
                commit: Some(true),
                ..Default::default()
            },
        };
        let busy = crate::service::dispatcher::dispatch(&state, db_path, delete_db_request.clone())
            .await;
        assert!(matches!(busy, Err(crate::error::AppError::Conflict(_))));
        drop(conn);
        let delete_db_response =
            crate::service::dispatcher::dispatch(&state, db_path, delete_db_request)
                .await
                .expect("delete_db must archive a backup before deleting the database");
        let delete_data = delete_db_response.data.as_ref().expect("delete_db data");
        let backup_path = delete_data
            .get("backup_path")
            .and_then(Value::as_str)
            .expect("archive backup path");
        assert!(backup_path.contains("-archive-"));
        assert!(backup_path.ends_with(".db.zst"));
        assert!(tokio::fs::try_exists(backup_path).await.unwrap());
        assert!(!state.db_manager.db_exists(db_path).await.unwrap());

        tokio::fs::remove_dir_all(root).await.ok();
    }
}

fn next_worker_sleep(base_secs: u64, error_streak: u32) -> Duration {
    let base = base_secs.max(1);
    let backoff = 1u64 << error_streak.min(3);
    let scaled = base.saturating_mul(backoff).max(1);
    let jitter = (scaled / 5).max(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let span = jitter.saturating_mul(2).saturating_add(1);
    let delta = (nanos % span) as i64 - jitter as i64;
    let secs = (scaled as i64 + delta).max(1) as u64;
    Duration::from_secs(secs)
}

fn unix_now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
