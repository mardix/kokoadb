// File catalog operations: stores file/object metadata without moving bytes.

async fn file_create(
    state: &AppState,
    db_path: &str,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let file_id = normalize_optional_file_id(payload.id)?.unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    let bucket = non_empty_or(payload.bucket, "bucket", "default")?;
    let storage_backend = required_text(payload.storage_backend, "storage_backend")?;
    let storage_path = required_text(payload.storage_path, "storage_path")?;
    let filename = clean_optional(payload.filename);
    let content_type = clean_optional(payload.content_type);
    let sha256 = clean_optional(payload.sha256);
    let status = non_empty_or(payload.status, "status", "active")?;
    let owner_type = clean_optional(payload.owner_type);
    let owner_id = clean_optional(payload.owner_id);
    let metadata = payload.metadata.unwrap_or_else(|| json!({}));
    if !metadata.is_object() {
        return Err(AppError::BadRequest("metadata must be an object when provided".to_string()));
    }
    let uploaded_at = match clean_optional(payload.uploaded_at) {
        Some(raw) => Some(normalize_rfc3339_utc(&raw)?),
        None => None,
    };
    let expires_at = match clean_optional(payload.expires_at) {
        Some(raw) => Some(normalize_rfc3339_utc(&raw)?),
        None => None,
    };
    let json_expr = json_input_expr(state.jsonb_enabled);
    conn.execute(
        &format!(
            "INSERT INTO __kdb_files (
                id, bucket, storage_backend, storage_path, filename, content_type, size_bytes,
                sha256, status, owner_type, owner_id, metadata, uploaded_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, {json_expr}, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ?)"
        ),
        libsql::params![
            file_id.clone(),
            bucket,
            storage_backend,
            storage_path,
            to_sql_nullable_text(filename),
            to_sql_nullable_text(content_type),
            payload.size_bytes.unwrap_or(0).max(0),
            to_sql_nullable_text(sha256),
            status,
            to_sql_nullable_text(owner_type),
            to_sql_nullable_text(owner_id),
            metadata.to_string(),
            to_sql_nullable_text(uploaded_at),
            to_sql_nullable_text(expires_at)
        ],
    )
    .await
    .map_err(|e| AppError::BadRequest(format!("file_create failed: {e}")))?;
    state
        .db_manager
        .append_wal_record(
            db_path,
            "FILE_CREATE",
            &json!({"id": file_id}).to_string(),
        )
        .await?;
    let item = fetch_file(conn, &file_id).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": item}))))
}

async fn file_get(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let file_id = required_text(req.payload.id, "id")?;
    let item = fetch_file_optional(conn, &file_id).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": item}))))
}

async fn file_query(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let order_by = file_order_by(payload.sort.as_ref())?;
    let (limit, offset, page) = resolve_pagination_args(&payload, 25)?;
    let limit = limit.clamp(1, 200);
    let requested_status = clean_optional(payload.status);
    let mut clauses = if requested_status.as_deref() == Some("deleted") {
        vec!["(deleted_at IS NOT NULL OR lower(status) = 'deleted')".to_string()]
    } else {
        vec!["deleted_at IS NULL".to_string(), "lower(status) <> 'deleted'".to_string()]
    };
    let mut binds = Vec::<libsql::Value>::new();

    if let Some(bucket) = clean_optional(payload.bucket) {
        clauses.push("bucket = ?".to_string());
        binds.push(libsql::Value::Text(bucket));
    }
    if let Some(status) = requested_status {
        clauses.push("status = ?".to_string());
        binds.push(libsql::Value::Text(status));
    }
    if let Some(owner_type) = clean_optional(payload.owner_type) {
        clauses.push("owner_type = ?".to_string());
        binds.push(libsql::Value::Text(owner_type));
    }
    if let Some(owner_id) = clean_optional(payload.owner_id) {
        clauses.push("owner_id = ?".to_string());
        binds.push(libsql::Value::Text(owner_id));
    }
    if let Some(storage_backend) = clean_optional(payload.storage_backend) {
        clauses.push("storage_backend = ?".to_string());
        binds.push(libsql::Value::Text(storage_backend));
    }
    if let Some(content_type) = clean_optional(payload.content_type) {
        clauses.push("content_type = ?".to_string());
        binds.push(libsql::Value::Text(content_type));
    }
    if let Some(category) = clean_optional(payload.file_category) {
        match category.to_ascii_lowercase().as_str() {
            "images" => clauses.push("lower(COALESCE(content_type, '')) LIKE 'image/%'".to_string()),
            "documents" => clauses.push(
                "(lower(COALESCE(content_type, '')) LIKE 'text/%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%pdf%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%document%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%word%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%spreadsheet%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%excel%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%json%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%xml%' OR \
                  lower(COALESCE(content_type, '')) LIKE '%csv%')"
                    .to_string(),
            ),
            _ => {
                return Err(AppError::BadRequest(
                    "file_category must be images or documents".to_string(),
                ));
            }
        }
    }
    if let Some(search) = clean_optional(payload.search) {
        clauses.push("(id LIKE ? OR filename LIKE ? OR storage_path LIKE ? OR owner_id LIKE ?)".to_string());
        let like = format!("%{}%", search.replace('%', "\\%").replace('_', "\\_"));
        binds.extend([
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like),
        ]);
    }
    if let Some(filter) = payload.filter {
        let filter = normalize_json_store_filter(filter, "metadata")?;
        let compiled = build_where_on_base("metadata", &filter)?;
        if compiled.sql != "1=1" {
            clauses.push(format!("({})", compiled.sql));
            binds.extend(compiled.binds);
        }
    }

    let where_clause = if clauses.is_empty() { "1=1".to_string() } else { clauses.join(" AND ") };
    let total_items = file_count(conn, &where_clause, binds.clone()).await?;
    let mut page_binds = binds;
    page_binds.push(libsql::Value::Integer(limit));
    page_binds.push(libsql::Value::Integer(offset));
    let mut rows = conn
        .query(
            &format!(
                "SELECT {} FROM __kdb_files
                 WHERE {where_clause}
                 ORDER BY {order_by}
                 LIMIT ? OFFSET ?",
                file_select()
            ),
            page_binds,
        )
        .await
        .map_err(|e| AppError::Internal(format!("file_query query failed: {e}")))?;
    let mut items = Vec::<Value>::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("file_query row read failed: {e}")))?
    {
        let item = file_from_row(&row)?;
        track_read_value(&item)?;
        items.push(item);
    }
    let (next_offset, prev_offset) = build_offsets(total_items, items.len(), limit, offset);
    Ok(GatewayResponse::ok(Some(json!({
        "items": items,
        "count": items.len(),
        "total_items": total_items,
        "limit": limit,
        "offset": offset,
        "next_offset": next_offset,
        "prev_offset": prev_offset,
        "pagination": build_pagination(total_items, items.len(), limit, page, offset)
    }))))
}

fn file_order_by(sort: Option<&Value>) -> AppResult<String> {
    let Some(sort) = sort else {
        return Ok("uploaded_at DESC, created_at DESC, id DESC".to_string());
    };
    let fields = match sort {
        Value::String(value) => parse_sort_string(value)?,
        Value::Object(values) if !values.is_empty() => values
            .iter()
            .map(|(field, direction)| Ok((field.clone(), parse_sort_dir(direction)?)))
            .collect::<AppResult<Vec<_>>>()?,
        _ => {
            return Err(AppError::BadRequest(
                "file_query sort must be a non-empty string or object".to_string(),
            ));
        }
    };
    let mut parts = Vec::new();
    let mut has_id = false;
    for (field, direction) in fields {
        let expression = if let Some(path) = field.strip_prefix("metadata.") {
            validate_projection_path(path, "sort")?;
            format!("json_extract(metadata, '$.{}')", path.replace('\'', "''"))
        } else if field != "json(metadata)"
            && file_select().split(',').any(|column| column.trim() == field)
        {
            has_id |= field == "id";
            field
        } else {
            return Err(AppError::BadRequest(format!(
                "unsupported file_query sort field: {field}"
            )));
        };
        parts.push(format!("{expression} {direction}"));
    }
    if !has_id {
        parts.push("id DESC".to_string());
    }
    Ok(parts.join(", "))
}

async fn file_update(
    state: &AppState,
    db_path: &str,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let file_id = required_text(payload.id, "id")?;
    let current = fetch_file(conn, &file_id).await?;
    let metadata = match payload.metadata {
        Some(metadata) => apply_json_object_update(
            current.get("metadata").cloned().unwrap_or_else(|| json!({})),
            metadata,
            "metadata",
            state.strict_mutation_operators,
        )?,
        None => Value::Null,
    };
    let uploaded_at = match clean_optional(payload.uploaded_at) {
        Some(raw) => Some(normalize_rfc3339_utc(&raw)?),
        None => None,
    };
    let expires_at = match clean_optional(payload.expires_at) {
        Some(raw) => Some(normalize_rfc3339_utc(&raw)?),
        None => None,
    };
    let json_expr = json_input_expr(state.jsonb_enabled);
    let changed = conn
        .execute(
            &format!(
                "UPDATE __kdb_files
                 SET bucket = COALESCE(?, bucket),
                     storage_backend = COALESCE(?, storage_backend),
                     storage_path = COALESCE(?, storage_path),
                     filename = COALESCE(?, filename),
                     content_type = COALESCE(?, content_type),
                     size_bytes = COALESCE(?, size_bytes),
                     sha256 = COALESCE(?, sha256),
                     status = COALESCE(?, status),
                     owner_type = COALESCE(?, owner_type),
                     owner_id = COALESCE(?, owner_id),
                     metadata = CASE WHEN ? IS NULL THEN metadata ELSE {json_expr} END,
                     uploaded_at = COALESCE(?, uploaded_at),
                     expires_at = COALESCE(?, expires_at),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?"
            ),
            libsql::params![
                to_sql_nullable_text(clean_optional(payload.bucket)),
                to_sql_nullable_text(clean_optional(payload.storage_backend)),
                to_sql_nullable_text(clean_optional(payload.storage_path)),
                to_sql_nullable_text(clean_optional(payload.filename)),
                to_sql_nullable_text(clean_optional(payload.content_type)),
                payload.size_bytes.map(|v| v.max(0)),
                to_sql_nullable_text(clean_optional(payload.sha256)),
                to_sql_nullable_text(clean_optional(payload.status)),
                to_sql_nullable_text(clean_optional(payload.owner_type)),
                to_sql_nullable_text(clean_optional(payload.owner_id)),
                if metadata.is_null() { libsql::Value::Null } else { libsql::Value::Text(metadata.to_string()) },
                metadata.to_string(),
                to_sql_nullable_text(uploaded_at),
                to_sql_nullable_text(expires_at),
                file_id.clone()
            ],
        )
        .await
        .map_err(|e| AppError::BadRequest(format!("file_update failed: {e}")))?;
    if changed == 0 {
        return Err(AppError::BadRequest("file not found".to_string()));
    }
    state
        .db_manager
        .append_wal_record(
            db_path,
            "FILE_UPDATE",
            &json!({"id": file_id}).to_string(),
        )
        .await?;
    let item = fetch_file(conn, &file_id).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": item}))))
}

async fn file_delete(
    state: &AppState,
    db_path: &str,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let file_id = required_text(payload.id, "id")?;
    let purge = payload.purge.unwrap_or(false);
    let changed = if purge {
        conn.execute("DELETE FROM __kdb_files WHERE id = ?", libsql::params![file_id.clone()])
            .await
            .map_err(|e| AppError::Internal(format!("file_delete purge failed: {e}")))?
    } else {
        conn.execute(
            "UPDATE __kdb_files
             SET status = 'deleted', deleted_at = COALESCE(deleted_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ? AND deleted_at IS NULL AND lower(status) <> 'deleted'",
            libsql::params![file_id.clone()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("file_delete failed: {e}")))?
    };
    if changed > 0 {
        state
            .db_manager
            .append_wal_record(
                db_path,
                "FILE_DELETE",
                &json!({"id": file_id, "purge": purge}).to_string(),
            )
            .await?;
    }
    Ok(GatewayResponse::ok(Some(json!({
        "id": file_id,
        "deleted": changed > 0,
        "purged": purge,
        "bytes_deleted": false
    }))))
}

async fn fetch_file(conn: &libsql::Connection, file_id: &str) -> AppResult<Value> {
    fetch_file_optional(conn, file_id)
        .await?
        .ok_or_else(|| AppError::BadRequest("file not found".to_string()))
}

async fn fetch_file_optional(conn: &libsql::Connection, file_id: &str) -> AppResult<Option<Value>> {
    let mut rows = conn
        .query(
            &format!(
                "SELECT {} FROM __kdb_files
                 WHERE id = ? AND deleted_at IS NULL AND lower(status) <> 'deleted'
                 LIMIT 1",
                file_select()
            ),
            libsql::params![file_id.to_string()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("file_get query failed: {e}")))?;
    if let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("file_get row read failed: {e}")))?
    {
        Ok(Some(file_from_row(&row)?))
    } else {
        Ok(None)
    }
}

async fn file_count(conn: &libsql::Connection, where_clause: &str, binds: Vec<libsql::Value>) -> AppResult<i64> {
    let mut rows = conn
        .query(&format!("SELECT COUNT(*) FROM __kdb_files WHERE {where_clause}"), binds)
        .await
        .map_err(|e| AppError::Internal(format!("file_query count failed: {e}")))?;
    let row = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("file_query count row failed: {e}")))?
        .ok_or_else(|| AppError::Internal("file_query count returned no row".to_string()))?;
    row.get::<i64>(0)
        .map_err(|e| AppError::Internal(format!("file_query count decode failed: {e}")))
}

fn file_select() -> &'static str {
    "id, bucket, storage_backend, storage_path, filename, content_type, size_bytes, sha256, status,
     owner_type, owner_id, json(metadata), uploaded_at, created_at, updated_at, deleted_at, expires_at"
}

fn file_from_row(row: &libsql::Row) -> AppResult<Value> {
    let metadata_raw = row
        .get::<Option<String>>(11)
        .map_err(|e| AppError::Internal(format!("file metadata decode failed: {e}")))?
        .unwrap_or_else(|| "{}".to_string());
    let metadata = serde_json::from_str::<Value>(&metadata_raw).unwrap_or_else(|_| json!({}));
    Ok(json!({
        "id": row.get::<String>(0).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "bucket": row.get::<String>(1).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "storage_backend": row.get::<String>(2).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "storage_path": row.get::<String>(3).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "filename": row.get::<Option<String>>(4).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "content_type": row.get::<Option<String>>(5).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "size_bytes": row.get::<i64>(6).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "sha256": row.get::<Option<String>>(7).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "status": row.get::<String>(8).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "owner_type": row.get::<Option<String>>(9).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "owner_id": row.get::<Option<String>>(10).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "metadata": metadata,
        "uploaded_at": row.get::<String>(12).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "created_at": row.get::<String>(13).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "updated_at": row.get::<String>(14).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "deleted_at": row.get::<Option<String>>(15).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?,
        "expires_at": row.get::<Option<String>>(16).map_err(|e| AppError::Internal(format!("file decode failed: {e}")))?
    }))
}

fn normalize_optional_file_id(id: Option<String>) -> AppResult<Option<String>> {
    Ok(clean_optional(id))
}

#[cfg(test)]
mod file_id_tests {
    use super::{file_order_by, file_query, normalize_optional_file_id};
    use crate::{
        api::dto::{GatewayRequest, OperationPayload},
        storage::schema::init_schema_with_retry,
    };
    use serde_json::json;

    #[test]
    fn file_sort_validates_fields_and_preserves_priority() {
        assert_eq!(file_order_by(None).unwrap(), "uploaded_at DESC, created_at DESC, id DESC");
        assert_eq!(file_order_by(Some(&json!("size_bytes desc, filename"))).unwrap(), "size_bytes DESC, filename ASC, id DESC");
        assert_eq!(file_order_by(Some(&json!({"id": 1}))).unwrap(), "id ASC");
        for value in [json!("unknown"), json!("filename sideways"), json!("filename,"), json!("metadata..rank"), json!("json(metadata)"), json!({}), json!(false)] {
            assert!(file_order_by(Some(&value)).is_err(), "accepted {value}");
        }
    }

    #[tokio::test]
    async fn file_query_sorts_filtered_rows_before_pagination() {
        let db = libsql::Builder::new_local(":memory:").build().await.unwrap();
        let conn = db.connect().unwrap();
        init_schema_with_retry(&conn, false).await.unwrap();
        for (id, owner, filename, size, rank) in [
            ("a", "owner-1", "z.png", 10, 30),
            ("b", "owner-1", "b.png", 20, 20),
            ("c", "owner-1", "a.png", 20, 10),
            ("d", "owner-2", "d.png", 100, 100),
        ] {
            conn.execute(
                "INSERT INTO __kdb_files (id, storage_backend, storage_path, owner_id, filename, size_bytes, metadata, uploaded_at)
                 VALUES (?, 'local', ?, ?, ?, ?, json(?), '2026-01-01T00:00:00Z')",
                libsql::params![id, format!("/files/{id}"), owner, filename, size, json!({"nested": {"rank": rank}, "x'); --": rank}).to_string()],
            ).await.unwrap();
        }
        for (sort, page, expected) in [
            (None, 1, "c"),
            (Some(json!("size_bytes desc")), 1, "c"),
            (Some(json!("size_bytes desc")), 2, "b"),
            (Some(json!("size_bytes desc, filename desc")), 1, "b"),
            (Some(json!("metadata.nested.rank desc")), 1, "a"),
            (Some(json!({"metadata.x'); --": -1})), 1, "a"),
            (Some(json!({"id": 1})), 1, "a"),
        ] {
            let response = file_query(&conn, GatewayRequest {
                db: None,
                operation: "file_query".to_string(),
                namespace: None,
                payload: OperationPayload {
                    sort,
                    owner_id: Some("owner-1".to_string()),
                    page: Some(page),
                    per_page: Some(1),
                    ..Default::default()
                },
            }).await.unwrap();
            let data = response.data.unwrap();
            assert_eq!(data["items"][0]["id"], expected);
            assert_eq!(data["total_items"], 3);
            assert_eq!(data["pagination"]["page"], page);
        }
    }

    #[test]
    fn file_ids_accept_and_preserve_custom_values() {
        assert_eq!(
            normalize_optional_file_id(Some("  media/Legacy-001  ".to_string())).unwrap(),
            Some("media/Legacy-001".to_string())
        );
        assert_eq!(normalize_optional_file_id(Some("   ".to_string())).unwrap(), None);
    }
}
