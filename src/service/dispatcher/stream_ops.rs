// Gateway integration and bounded maintenance scheduling for database-local streams.

fn is_stream_read(op: &str) -> bool {
    matches!(op, "stream_read" | "stream_list" | "stream_aggregate")
}

fn is_stream_write(op: &str) -> bool {
    matches!(
        op,
        "stream_append" | "stream_delete" | "stream_drop" | "stream_update_metadata"
    )
}

async fn run_stream_operation(
    state: &AppState,
    db: &str,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let op = req.operation;
    let key = req.payload.stream.clone();
    let data =
        crate::storage::streams::execute(conn, &op, req.payload, state.stream_policy).await?;
    if state.storage_mode_is_s3
        && is_stream_write(&op)
        && !(op == "stream_delete" && data["deleted"] == false)
    {
        state
            .db_manager
            .append_wal_record(
                db,
                &op.to_ascii_uppercase(),
                &json!({"stream":key}).to_string(),
            )
            .await?;
    }
    Ok(GatewayResponse::ok(Some(data)))
}

async fn compact_streams(state: &AppState, db: &str) -> AppResult<GatewayResponse> {
    let writer = state.db_manager.open_stream_writer(db, false).await?;
    let count =
        crate::storage::streams::compact_due(&writer, state.stream_policy, Utc::now().timestamp())
            .await?;
    Ok(GatewayResponse::ok(Some(json!({"compacted_items": count}))))
}

pub(crate) async fn compact_streams_tick(state: &AppState, cursor: &mut String) -> AppResult<()> {
    let paths = state.db_manager.local_stream_candidates().await?;
    if paths.is_empty() {
        cursor.clear();
        return Ok(());
    }
    let now = Utc::now().timestamp();
    let start = paths.partition_point(|db| db.as_str() <= cursor.as_str());
    // Round-robin over local files, including cold files, without loading remote DBs.
    for db in paths.iter().cycle().skip(start).take(paths.len().min(32)) {
        cursor.clone_from(db);
        let report = async {
            if !state.db_manager.streams_due(db, now).await? {
                return Ok(());
            }
            let request = GatewayRequest {
                db: Some(db.clone()),
                operation: "__compact_streams".into(),
                namespace: None,
                payload: OperationPayload::default(),
            };
            match state.enqueue_committed_write(db, request).await? {
                crate::state::WriteEnqueueResult::Committed(result) => {
                    result?;
                }
                crate::state::WriteEnqueueResult::Fallback(_) => {
                    compact_streams(state, db).await?;
                }
                crate::state::WriteEnqueueResult::Enqueued => {}
            }
            Ok::<(), AppError>(())
        };
        let timeout = std::time::Duration::from_millis(state.operation_timeout_ms);
        match tokio::time::timeout(timeout, report).await {
            Ok(Ok(()) | Err(AppError::Conflict(_))) => {}
            Ok(Err(err)) => {
                crate::system_log::error(
                    state.system_catalog.as_ref(),
                    "stream_compaction.failed",
                    Some(db),
                    err,
                )
                .await
            }
            Err(_) => {
                crate::system_log::error(
                    state.system_catalog.as_ref(),
                    "stream_compaction.timed_out",
                    Some(db),
                    "compaction timed out",
                )
                .await
            }
        }
    }
    Ok(())
}
