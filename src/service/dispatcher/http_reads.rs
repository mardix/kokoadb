// HTTP readers own their SQLite connection until the blocking worker exits.

const HTTP_RESULT_BYTES: u64 = 8 * 1024 * 1024;
const HTTP_READ_WORK_BYTES: u64 = 16 * 1024 * 1024;
const HTTP_READ_WORK_ITEMS: usize = 20_000;

struct HttpReadBudget {
    remaining: std::cell::Cell<u64>,
    remaining_items: std::cell::Cell<usize>,
    cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    db: String,
    epochs: (u64, u64),
}

tokio::task_local! {
    static HTTP_READ_BUDGET: HttpReadBudget;
    static LOOKUP_DB_LEASE: std::sync::Arc<crate::storage::access::DbLease>;
}

fn isolated_http_read() -> bool {
    HTTP_READ_BUDGET.try_with(|_| ()).is_ok()
}

fn read_cache_is_current(state: &AppState) -> bool {
    HTTP_READ_BUDGET
        .try_with(|budget| {
            budget.epochs
                == (
                    state.current_broadcast_epoch(&budget.db),
                    state.current_any_scope_epoch(&budget.db),
                )
        })
        .unwrap_or(true)
}

fn track_read_value(value: &Value) -> AppResult<()> {
    HTTP_READ_BUDGET
        .try_with(|budget| {
            if budget.cancelled.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(AppError::Timeout("HTTP read cancelled".to_string()));
            }
            let bytes = crate::diagnostics::serialized_bytes(value).saturating_add(1);
            let remaining = budget
                .remaining
                .get()
                .checked_sub(bytes)
                .ok_or_else(read_size_error)?;
            let items = budget
                .remaining_items
                .get()
                .checked_sub(1)
                .ok_or_else(read_size_error)?;
            budget.remaining.set(remaining);
            budget.remaining_items.set(items);
            Ok(())
        })
        .unwrap_or(Ok(()))
}

fn check_read_cell(bytes: usize) -> AppResult<()> {
    if isolated_http_read() && bytes as u64 > HTTP_RESULT_BYTES {
        return Err(read_size_error());
    }
    Ok(())
}

fn check_read_result<T: serde::Serialize>(value: &T) -> AppResult<()> {
    if isolated_http_read() && crate::diagnostics::serialized_bytes(value) > HTTP_RESULT_BYTES {
        return Err(read_size_error());
    }
    Ok(())
}

fn read_size_error() -> AppError {
    AppError::BadRequest(
        "HTTP read exceeded its data budget; narrow the filter, fields, or limit".to_string(),
    )
}

fn supports_http_reader(req: &GatewayRequest) -> bool {
    match req.operation.as_str() {
        "sql_execute" => req
            .payload
            .sql
            .as_deref()
            .and_then(|sql| classify_sql_execute(sql).ok())
            .is_some_and(|(_, mode)| matches!(mode, SqlExecuteMode::Read)),
        "query"
        | "multi_query"
        | "count"
        | "aggregate"
        | "metrics_query"
        | "metrics_catalog"
        | "user_get"
        | "user_query"
        | "user_get_details"
        | "user_get_token"
        | "file_get"
        | "file_query"
        | "get_namespace_stats"
        | "get_data_count"
        | "list_namespaces"
        | "get_system_config"
        | "query_db_stats"
        | "list_indexes"
        | "list_backups"
        | "get_job"
        | "list_jobs"
        | "get_transition"
        | "list_transitions"
        | "sql_list_tables"
        | "sql_get_table_schema" => true,
        _ => false,
    }
}

async fn observe_read_paths(
    state: &AppState,
    db: &str,
    conn: &libsql::Connection,
    paths: &[String],
) {
    if paths.is_empty() {
        return;
    }
    if isolated_http_read() {
        state.db_manager.observe_read_query(db, paths);
    } else {
        let _ = bump_query_heatmap(conn, paths).await;
    }
}

pub async fn dispatch_http(
    state: &AppState,
    db: &str,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let timeout = std::time::Duration::from_millis(state.operation_timeout_ms);
    // Stream reads always need one snapshot across stream metadata, rows, and chunks.
    if !is_stream_read(&req.operation)
        && (!state.db_manager.http_readers_enabled() || !supports_http_reader(&req))
    {
        return tokio::time::timeout(timeout, dispatch(state, db, req))
            .await
            .map_err(|_| {
                AppError::Timeout(format!(
                    "operation timed out after {} ms",
                    state.operation_timeout_ms
                ))
            })?;
    }
    let result = tokio::time::timeout(timeout, run_http_read(state, db, req)).await;
    match result {
        Ok(result) => result,
        Err(_) => {
            state.db_manager.record_http_reader_timeout();
            Err(AppError::Timeout(format!(
                "HTTP read timed out after {} ms",
                state.operation_timeout_ms
            )))
        }
    }
}

async fn run_http_read(
    state: &AppState,
    db: &str,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    struct Reader {
        conn: crate::storage::access::DbConnection,
        _slots: crate::storage::access::ReaderSlots,
    }
    struct CancelRead {
        flag: Arc<AtomicBool>,
        reader: Option<Arc<Reader>>,
    }
    impl Drop for CancelRead {
        fn drop(&mut self) {
            if let Some(reader) = &self.reader {
                self.flag.store(true, Ordering::Relaxed);
                let _ = reader.conn.interrupt();
            }
        }
    }

    let slots = state.db_manager.http_reader_slots(db).await?;
    let reader = Arc::new(Reader {
        conn: state.db_manager.open_http_reader(db).await?,
        _slots: slots,
    });
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut cancel = CancelRead {
        flag: cancelled.clone(),
        reader: Some(reader.clone()),
    };
    let runtime = tokio::runtime::Handle::current();
    let state = state.clone();
    let db = db.to_string();
    let worker = tokio::task::spawn_blocking(move || {
        if cancelled.load(Ordering::Relaxed) {
            return Err(AppError::Timeout(
                "HTTP read cancelled before execution".into(),
            ));
        }
        let budget = HttpReadBudget {
            remaining: std::cell::Cell::new(HTTP_READ_WORK_BYTES),
            remaining_items: std::cell::Cell::new(HTTP_READ_WORK_ITEMS),
            cancelled,
            db: db.clone(),
            epochs: (
                state.current_broadcast_epoch(&db),
                state.current_any_scope_epoch(&db),
            ),
        };
        runtime.block_on(HTTP_READ_BUDGET.scope(budget, async {
            // All reads (including counts, pagination and lookups) see the same committed snapshot.
            let tx = reader
                .conn
                .transaction_with_behavior(libsql::TransactionBehavior::Deferred)
                .await
                .map_err(|err| AppError::Internal(format!("open SQLite read snapshot: {err}")))?;
            let output = heap_future(dispatch_inner(&state, &db, req, false, Some(&tx))).await?;
            check_read_result(&output)?;
            tx.commit()
                .await
                .map_err(|err| AppError::Internal(format!("close SQLite read snapshot: {err}")))?;
            Ok(output)
        }))
    });
    let result = worker
        .await
        .map_err(|err| AppError::Internal(format!("HTTP read worker failed: {err}")));
    cancel.reader = None;
    result?
}
