// Identity-store operations: stores user login metadata without authenticating users.

async fn user_create(
    state: &AppState,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    execute_user_create(conn, state.jsonb_enabled, req.payload, state.identity_create_max_batch).await
}

fn prepare_user_create_payload(payload: &mut OperationPayload, max_batch: usize) -> AppResult<()> {
    parse_batch_on_error(payload.on_error.as_deref(), "user_create")?;
    if let Some(users) = payload.users.as_ref() {
        if users.is_empty() || users.len() > max_batch {
            return Err(AppError::BadRequest(format!("users must contain 1 to {max_batch} items")));
        }
        let fields = serde_json::to_value(&*payload)
            .map_err(|e| AppError::Internal(format!("user_create payload serialization failed: {e}")))?;
        if fields.as_object().unwrap().iter().any(|(key, value)| {
            !value.is_null() && !matches!(key.as_str(), "users" | "commit" | "on_error")
        }) {
            return Err(AppError::BadRequest("users cannot be combined with single-user fields".to_string()));
        }
    }
    if let Some(users) = payload.users.as_mut() {
        for user in users {
            let fields = user.as_object_mut().ok_or_else(|| AppError::BadRequest("users items must be objects".to_string()))?;
            if fields.keys().any(|key| !matches!(key.as_str(),
                "user_id" | "email" | "username" | "phone" | "first_name" | "last_name"
                | "profile_photo" | "status" | "status_reason" | "password_hash" | "password_algo"
                | "requires_password_change" | "provider" | "provider_user_id" | "data"
            )) {
                return Err(AppError::BadRequest("users items must contain only user_create fields".to_string()));
            }
            let mut item: OperationPayload = serde_json::from_value(Value::Object(fields.clone()))
                .map_err(|e| AppError::BadRequest(format!("invalid users item: {e}")))?;
            let id = normalize_optional_id(user_id_text(item.user_id.take(), "user_id")?)?
                .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
            fields.insert("user_id".to_string(), json!(id));
        }
    } else {
        let id = normalize_optional_id(user_id_text(payload.user_id.take(), "user_id")?)?
            .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
        payload.user_id = Some(serde_json::from_value(json!(id))
            .map_err(|e| AppError::Internal(format!("user ID serialization failed: {e}")))?);
    }
    Ok(())
}

async fn execute_user_create(
    conn: &libsql::Connection,
    jsonb_enabled: bool,
    mut payload: OperationPayload,
    max_batch: usize,
) -> AppResult<GatewayResponse> {
    prepare_user_create_payload(&mut payload, max_batch)?;
    let on_error = parse_batch_on_error(payload.on_error.as_deref(), "user_create")?;
    let is_batch = payload.users.is_some();
    let users = match payload.users.take() {
        Some(users) => users.into_iter().map(|user| serde_json::from_value(user)
            .map_err(|e| AppError::BadRequest(format!("invalid users item: {e}"))))
            .collect::<AppResult<Vec<OperationPayload>>>()?,
        None => vec![payload],
    };
    let tx = conn.transaction().await
        .map_err(|e| AppError::Internal(format!("user_create transaction failed: {e}")))?;
    let count = users.len();
    let mut results = Vec::with_capacity(count);
    let mut succeeded = 0;
    for (index, user) in users.into_iter().enumerate() {
        let user_id = user.user_id.clone();
        let savepoint = format!("__kdb_user_create_{index}");
        if on_error == BatchOnError::Continue {
            tx.execute(&format!("SAVEPOINT {savepoint}"), ()).await
                .map_err(|e| AppError::Internal(format!("user_create savepoint failed: {e}")))?;
        }
        match create_identity_user(&tx, jsonb_enabled, user).await {
            Ok(item) => {
                if on_error == BatchOnError::Continue {
                    release_transaction_savepoint(&tx, &savepoint).await?;
                }
                succeeded += 1;
                results.push(json!({"index": index, "user_id": user_id, "status": "success", "item": item}));
            }
            Err(error) if on_error == BatchOnError::Continue && is_batch => {
                rollback_transaction_savepoint(&tx, &savepoint).await?;
                results.push(json!({"index": index, "user_id": user_id, "status": "error", "error": batch_error_value(error)}));
            }
            Err(error) => {
                tx.rollback().await.map_err(|e| AppError::Internal(format!("user_create rollback failed: {e}")))?;
                return Err(error);
            }
        }
    }
    tx.commit().await.map_err(|e| AppError::Internal(format!("user_create commit failed: {e}")))?;
    if !is_batch {
        return Ok(GatewayResponse::ok(Some(json!({"item": results[0]["item"]}))));
    }
    let mut response = GatewayResponse::ok(Some(json!({
        "count": count, "succeeded": succeeded, "failed": count - succeeded, "results": results
    })));
    if succeeded < count {
        response.status = if succeeded == 0 { "error" } else { "partial" };
    }
    Ok(response)
}

async fn create_identity_user(
    conn: &libsql::Connection,
    jsonb_enabled: bool,
    payload: OperationPayload,
) -> AppResult<Value> {
    let user_id = normalize_optional_id(user_id_text(payload.user_id, "user_id")?)?
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    let status = non_empty_or(payload.status, "status", "active")?;
    let email = clean_optional(payload.email);
    let username = clean_optional(payload.username);
    let phone = clean_optional(payload.phone);
    let first_name = clean_optional(payload.first_name);
    let last_name = clean_optional(payload.last_name);
    let profile_photo = clean_optional(payload.profile_photo);
    let status_reason = clean_optional(payload.status_reason);
    let password_hash = clean_optional(payload.password_hash);
    let password_algo = clean_optional(payload.password_algo);
    let requires_password_change = payload.requires_password_change.unwrap_or(false);
    let provider = payload.provider;
    let provider_user_id = payload.provider_user_id;
    let data = payload.data.unwrap_or_else(|| json!({}));
    if !data.is_object() {
        return Err(AppError::BadRequest("data must be an object when provided".to_string()));
    }
    let json_expr = json_input_expr(jsonb_enabled);
    conn.execute(
        &format!(
            "INSERT INTO __kdb_identity_users (
                id, email, username, phone, first_name, last_name, profile_photo,
                status, status_reason, password_hash, password_algo,
                password_updated_at, requires_password_change, data
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END, ?, {json_expr})"
        ),
        libsql::params![
            user_id.clone(),
            to_sql_nullable_text(email.clone()),
            to_sql_nullable_text(username),
            to_sql_nullable_text(phone),
            to_sql_nullable_text(first_name),
            to_sql_nullable_text(last_name),
            to_sql_nullable_text(profile_photo),
            status.clone(),
            to_sql_nullable_text(status_reason),
            to_sql_nullable_text(password_hash.clone()),
            to_sql_nullable_text(password_algo),
            to_sql_nullable_text(password_hash),
            if requires_password_change { 1 } else { 0 },
            data.to_string()
        ],
    )
    .await
    .map_err(|e| AppError::BadRequest(format!("user_create failed: {e}")))?;
    log_identity_event(
        conn,
        Some(&user_id),
        "user.created",
        json!({"status": status, "requires_password_change": requires_password_change}),
    )
    .await?;
    if clean_optional(provider.clone()).is_some()
        || clean_optional(provider_user_id.clone()).is_some()
    {
        link_identity_provider(
            jsonb_enabled,
            conn,
            &user_id,
            provider,
            provider_user_id,
            email,
            json!({}),
        )
        .await?;
    }
    let user = fetch_identity_user(conn, &user_id).await?;
    Ok(user)
}

async fn user_get(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let include_credentials = payload.include_credentials.unwrap_or(false);
    if clean_optional(payload.provider.clone()).is_some()
        || clean_optional(payload.provider_user_id.clone()).is_some()
    {
        let provider = required_text(payload.provider, "provider")?;
        let provider_user_id = required_text(payload.provider_user_id, "provider_user_id")?;
        let mut rows = conn
            .query(
                &format!(
                    "SELECT {} FROM __kdb_identity_users u
                     JOIN __kdb_identity_providers p ON p.user_id = u.id
                     WHERE p.provider = ? AND p.provider_user_id = ?
                     LIMIT 1",
                    identity_user_select_with_alias("u")
                ),
                libsql::params![provider, provider_user_id],
            )
            .await
            .map_err(|e| AppError::Internal(format!("user_get provider query failed: {e}")))?;
        let mut item = if let Some(row) = rows
            .next()
            .await
            .map_err(|e| AppError::Internal(format!("user_get provider row read failed: {e}")))?
        {
            Some(identity_user_from_row(&row)?)
        } else {
            None
        };
        if include_credentials {
            attach_identity_credentials(conn, &mut item).await?;
        }
        return Ok(GatewayResponse::ok(Some(json!({"item": item}))));
    }

    let (where_sql, bind) = if let Some(user_id) = user_id_text(payload.user_id, "user_id")?.or(payload.id) {
        ("id = ?", user_id)
    } else if let Some(email) = clean_optional(payload.email) {
        ("email = ?", email)
    } else if let Some(username) = clean_optional(payload.username) {
        ("username = ?", username)
    } else {
        return Err(AppError::BadRequest("user_id, id, email, or username is required".to_string()));
    };
    let mut rows = conn
        .query(
            &format!("SELECT {} FROM __kdb_identity_users WHERE {where_sql} LIMIT 1", identity_user_select()),
            libsql::params![bind],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_get query failed: {e}")))?;
    let mut item = if let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_get row read failed: {e}")))?
    {
        Some(identity_user_from_row(&row)?)
    } else {
        None
    };
    if include_credentials {
        attach_identity_credentials(conn, &mut item).await?;
    }
    Ok(GatewayResponse::ok(Some(json!({"item": item}))))
}

async fn attach_identity_credentials(
    conn: &libsql::Connection,
    item: &mut Option<Value>,
) -> AppResult<()> {
    let Some(item) = item.as_mut() else {
        return Ok(());
    };
    let Some(user_id) = item.get("id").and_then(Value::as_str) else {
        return Err(AppError::Internal(
            "user_get credential attachment missing user id".to_string(),
        ));
    };
    let mut rows = conn
        .query(
            "SELECT password_hash, password_algo
             FROM __kdb_identity_users WHERE id = ? LIMIT 1",
            libsql::params![user_id.to_string()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_get credentials query failed: {e}")))?;
    let row = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_get credentials row read failed: {e}")))?
        .ok_or_else(|| AppError::Internal("user_get credentials user disappeared".to_string()))?;
    let password_hash = row.get::<Option<String>>(0).map_err(|e| {
        AppError::Internal(format!("user_get password_hash decode failed: {e}"))
    })?;
    let password_algo = row.get::<Option<String>>(1).map_err(|e| {
        AppError::Internal(format!("user_get password_algo decode failed: {e}"))
    })?;
    let object = item
        .as_object_mut()
        .ok_or_else(|| AppError::Internal("user_get item must be an object".to_string()))?;
    object.insert(
        "password_hash".to_string(),
        password_hash.map(Value::String).unwrap_or(Value::Null),
    );
    object.insert(
        "password_algo".to_string(),
        password_algo.map(Value::String).unwrap_or(Value::Null),
    );
    Ok(())
}

async fn user_query(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let order_by = identity_user_order_by(payload.sort.as_ref())?;
    let page = payload.page.unwrap_or(1).max(1);
    let limit = payload
        .per_page
        .or(payload.limit)
        .unwrap_or(25)
        .clamp(1, 200);
    let offset = payload.offset.unwrap_or((page - 1) * limit).max(0);
    let mut clauses = Vec::<String>::new();
    let mut binds = Vec::<libsql::Value>::new();

    if let Some(status) = clean_optional(payload.status) {
        clauses.push("status = ?".to_string());
        binds.push(libsql::Value::Text(status));
    }
    if let Some(email) = clean_optional(payload.email) {
        clauses.push("email = ?".to_string());
        binds.push(libsql::Value::Text(email));
    }
    if let Some(username) = clean_optional(payload.username) {
        clauses.push("username = ?".to_string());
        binds.push(libsql::Value::Text(username));
    }
    if let Some(email_verified) = payload.email_verified {
        clauses.push(if email_verified {
            "email_verified_at IS NOT NULL".to_string()
        } else {
            "email_verified_at IS NULL".to_string()
        });
    }
    if let Some(q) = clean_optional(payload.search) {
        clauses.push("(email LIKE ? OR username LIKE ? OR phone LIKE ? OR first_name LIKE ? OR last_name LIKE ? OR id LIKE ?)".to_string());
        let like = format!("%{}%", q.replace('%', "\\%").replace('_', "\\_"));
        binds.extend([
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like.clone()),
            libsql::Value::Text(like),
        ]);
    }
    if let Some(filter) = payload.filter {
        let filter = normalize_json_store_filter(filter, "data")?;
        let compiled = build_where_on_base("data", &filter)?;
        if compiled.sql != "1=1" {
            clauses.push(format!("({})", compiled.sql));
            binds.extend(compiled.binds);
        }
    }

    let where_clause = if clauses.is_empty() {
        "1=1".to_string()
    } else {
        clauses.join(" AND ")
    };
    let total_items = identity_count(conn, &where_clause, binds.clone()).await?;
    let mut page_binds = binds;
    page_binds.push(libsql::Value::Integer(limit));
    page_binds.push(libsql::Value::Integer(offset));
    let mut rows = conn
        .query(
            &format!(
                "SELECT {} FROM __kdb_identity_users
                 WHERE {where_clause}
                 ORDER BY {order_by}
                 LIMIT ? OFFSET ?",
                identity_user_select()
            ),
            page_binds,
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_query query failed: {e}")))?;
    let mut items = Vec::<Value>::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_query row read failed: {e}")))?
    {
        let mut item = identity_user_from_row(&row)?;
        enrich_identity_user(conn, &mut item).await?;
        track_read_value(&item)?;
        items.push(item);
    }
    let (next_offset, prev_offset) = build_offsets(total_items, items.len(), limit, offset);
    let total_pages = if total_items == 0 {
        0
    } else {
        (total_items + limit - 1) / limit
    };
    let next_page = if next_offset.is_null() { Value::Null } else { Value::from(page + 1) };
    let prev_page = if prev_offset.is_null() { Value::Null } else { Value::from((page - 1).max(1)) };
    Ok(GatewayResponse::ok(Some(json!({
        "items": items,
        "count": items.len(),
        "total_items": total_items,
        "limit": limit,
        "offset": offset,
        "next_offset": next_offset,
        "prev_offset": prev_offset,
        "pagination": {
            "total_items": total_items,
            "count": items.len(),
            "per_page": limit,
            "page": page,
            "total_pages": total_pages,
            "next_page": next_page,
            "prev_page": prev_page
        }
    }))))
}

fn identity_user_order_by(sort: Option<&Value>) -> AppResult<String> {
    let Some(sort) = sort else {
        return Ok("created_at DESC, id DESC".to_string());
    };
    let fields = match sort {
        Value::String(value) => parse_sort_string(value)?,
        Value::Object(values) if !values.is_empty() => values
            .iter()
            .map(|(field, direction)| Ok((field.clone(), parse_sort_dir(direction)?)))
            .collect::<AppResult<Vec<_>>>()?,
        _ => {
            return Err(AppError::BadRequest(
                "user_query sort must be a non-empty string or object".to_string(),
            ));
        }
    };
    let mut parts = Vec::new();
    let mut has_id = false;
    for (field, direction) in fields {
        let expression = if let Some(path) = field.strip_prefix("data.") {
            validate_projection_path(path, "sort")?;
            format!("json_extract(data, '$.{}')", path.replace('\'', "''"))
        } else if field != "json(data)"
            && identity_user_select().split(',').any(|column| column.trim() == field)
        {
            has_id |= field == "id";
            field
        } else {
            return Err(AppError::BadRequest(format!("unsupported user_query sort field: {field}")));
        };
        parts.push(format!("{expression} {direction}"));
    }
    if !has_id {
        parts.push("id DESC".to_string());
    }
    Ok(parts.join(", "))
}

async fn user_get_details(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = if let Some(user_id) = user_id_text(payload.user_id, "user_id")?.or(payload.id) {
        user_id
    } else if let Some(email) = clean_optional(payload.email) {
        user_id_by_field(conn, "email", &email).await?
    } else if let Some(username) = clean_optional(payload.username) {
        user_id_by_field(conn, "username", &username).await?
    } else {
        return Err(AppError::BadRequest("user_id, id, email, or username is required".to_string()));
    };
    let mut user = fetch_identity_user(conn, &user_id).await?;
    enrich_identity_user(conn, &mut user).await?;
    let providers = fetch_identity_providers(conn, &user_id).await?;
    let events = fetch_identity_events(conn, &user_id, 50).await?;
    Ok(GatewayResponse::ok(Some(json!({
        "item": user,
        "providers": providers,
        "events": events
    }))))
}

async fn user_update(
    state: &AppState,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let mut current = fetch_identity_user(conn, &user_id).await?;
    let email = clean_optional(payload.email);
    let username = clean_optional(payload.username);
    let phone = clean_optional(payload.phone);
    let first_name = clean_optional(payload.first_name);
    let last_name = clean_optional(payload.last_name);
    let profile_photo = clean_optional(payload.profile_photo);
    let email_verified_at = clean_optional(payload.email_verified_at)
        .map(|v| normalize_rfc3339_utc(&v))
        .transpose()?;
    let phone_verified_at = clean_optional(payload.phone_verified_at)
        .map(|v| normalize_rfc3339_utc(&v))
        .transpose()?;
    let requires_password_change = payload.requires_password_change;
    let data = match payload.data {
        Some(data) => apply_json_object_update(
            current.get("data").cloned().unwrap_or_else(|| json!({})),
            data,
            "data",
            state.strict_mutation_operators,
        )?,
        None => current.get("data").cloned().unwrap_or_else(|| json!({})),
    };
    let json_expr = json_input_expr(state.jsonb_enabled);
    conn.execute(
        &format!(
            "UPDATE __kdb_identity_users
             SET email = COALESCE(?, email),
                 username = COALESCE(?, username),
                 phone = COALESCE(?, phone),
                 first_name = COALESCE(?, first_name),
                 last_name = COALESCE(?, last_name),
                 profile_photo = COALESCE(?, profile_photo),
                 email_verified_at = COALESCE(?, email_verified_at),
                 phone_verified_at = COALESCE(?, phone_verified_at),
                 requires_password_change = COALESCE(?, requires_password_change),
                 data = {json_expr},
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?"
        ),
        libsql::params![
            to_sql_nullable_text(email),
            to_sql_nullable_text(username),
            to_sql_nullable_text(phone),
            to_sql_nullable_text(first_name),
            to_sql_nullable_text(last_name),
            to_sql_nullable_text(profile_photo),
            to_sql_nullable_text(email_verified_at),
            to_sql_nullable_text(phone_verified_at),
            requires_password_change.map(|value| if value { 1 } else { 0 }),
            data.to_string(),
            user_id.clone()
        ],
    )
    .await
    .map_err(|e| AppError::BadRequest(format!("user_update failed: {e}")))?;
    log_identity_event(conn, Some(&user_id), "user.updated", json!({})).await?;
    current = fetch_identity_user(conn, &user_id).await?;
    enrich_identity_user(conn, &mut current).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": current}))))
}

async fn user_update_password(
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let password_hash = required_text(payload.password_hash, "password_hash")?;
    let password_algo = required_text(payload.password_algo, "password_algo")?;
    let requires_password_change = payload.requires_password_change;
    let tx = conn.transaction().await.map_err(|e| {
        AppError::Internal(format!("user_update_password tx begin failed: {e}"))
    })?;
    let updated = tx
        .execute(
            "UPDATE __kdb_identity_users
             SET password_hash = ?, password_algo = ?,
                 password_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                 requires_password_change = COALESCE(?, requires_password_change),
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?",
            libsql::params![
                password_hash,
                password_algo.clone(),
                requires_password_change.map(|value| if value { 1 } else { 0 }),
                user_id.clone()
            ],
        )
        .await
        .map_err(|e| AppError::BadRequest(format!("user_update_password failed: {e}")))?;
    if updated == 0 {
        return Err(AppError::BadRequest(format!("user not found: {user_id}")));
    }
    insert_identity_event_tx(
        &tx,
        Some(&user_id),
        "user.password_updated",
        json!({
            "password_algo": password_algo,
            "requires_password_change": requires_password_change
        }),
    )
    .await?;
    tx.commit().await.map_err(|e| {
        AppError::Internal(format!("user_update_password tx commit failed: {e}"))
    })?;
    let user = fetch_identity_user(conn, &user_id).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": user}))))
}

async fn user_update_status(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let status = required_text(payload.status, "status")?;
    let expires_at = normalize_future_time(payload.status_expires_at, payload.status_expires_in, "status")?;
    let status_next = clean_optional(payload.status_next);
    if expires_at.is_some() && status_next.is_none() {
        return Err(AppError::BadRequest("status_next is required when status expiration is provided".to_string()));
    }
    if expires_at.is_none() && status_next.is_some() {
        return Err(AppError::BadRequest("status expiration is required when status_next is provided".to_string()));
    }

    let previous = fetch_identity_user(conn, &user_id).await?;
    conn.execute(
        "UPDATE __kdb_identity_users
         SET status = ?, status_reason = ?, status_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             status_expires_at = ?, status_next = ?, status_next_reason = ?, status_changed_by = ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?",
        libsql::params![
            status.clone(),
            to_sql_nullable_text(clean_optional(payload.status_reason.clone())),
            to_sql_nullable_text(expires_at.clone()),
            to_sql_nullable_text(status_next.clone()),
            to_sql_nullable_text(clean_optional(payload.status_next_reason.clone())),
            to_sql_nullable_text(clean_optional(payload.changed_by.clone())),
            user_id.clone()
        ],
    )
    .await
    .map_err(|e| AppError::Internal(format!("user_update_status failed: {e}")))?;
    log_identity_event(
        conn,
        Some(&user_id),
        "user.status_updated",
        json!({
            "previous_status": previous.get("status").cloned().unwrap_or(Value::Null),
            "status": status,
            "status_reason": payload.status_reason,
            "status_expires_at": expires_at,
            "status_next": status_next,
            "status_next_reason": payload.status_next_reason,
            "changed_by": payload.changed_by
        }),
    )
    .await?;
    let user = fetch_identity_user(conn, &user_id).await?;
    Ok(GatewayResponse::ok(Some(json!({"item": user}))))
}

async fn user_delete(conn: &libsql::Connection, req: GatewayRequest) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let purge = payload.purge.unwrap_or(false);
    let tx = conn
        .transaction()
        .await
        .map_err(|e| AppError::Internal(format!("user_delete tx begin failed: {e}")))?;
    if purge {
        let deleted_tokens = tx
            .execute("DELETE FROM __kdb_identity_tokens WHERE user_id = ?", libsql::params![user_id.clone()])
            .await
            .map_err(|e| AppError::Internal(format!("user_delete token purge failed: {e}")))?;
        let deleted_providers = tx
            .execute("DELETE FROM __kdb_identity_providers WHERE user_id = ?", libsql::params![user_id.clone()])
            .await
            .map_err(|e| AppError::Internal(format!("user_delete provider purge failed: {e}")))?;
        let deleted_events = tx
            .execute("DELETE FROM __kdb_identity_events WHERE user_id = ?", libsql::params![user_id.clone()])
            .await
            .map_err(|e| AppError::Internal(format!("user_delete event purge failed: {e}")))?;
        let deleted_users = tx
            .execute("DELETE FROM __kdb_identity_users WHERE id = ?", libsql::params![user_id.clone()])
            .await
            .map_err(|e| AppError::Internal(format!("user_delete purge failed: {e}")))?;
        tx.commit()
            .await
            .map_err(|e| AppError::Internal(format!("user_delete tx commit failed: {e}")))?;
        return Ok(GatewayResponse::ok(Some(json!({
            "purged": true,
            "user_id": user_id,
            "deleted_users": deleted_users,
            "deleted_tokens": deleted_tokens,
            "deleted_providers": deleted_providers,
            "deleted_events": deleted_events
        }))));
    }
    tx.execute(
        "UPDATE __kdb_identity_users
         SET status = 'deleted', status_reason = COALESCE(?, status_reason),
             status_changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             status_expires_at = NULL, status_next = NULL, status_next_reason = NULL,
             deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?",
        libsql::params![to_sql_nullable_text(clean_optional(payload.status_reason)), user_id.clone()],
    )
    .await
    .map_err(|e| AppError::Internal(format!("user_delete soft delete failed: {e}")))?;
    let revoked_tokens = tx
        .execute(
            "UPDATE __kdb_identity_tokens
             SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL",
            libsql::params![user_id.clone()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_delete token revoke failed: {e}")))?;
    tx.commit()
        .await
        .map_err(|e| AppError::Internal(format!("user_delete tx commit failed: {e}")))?;
    log_identity_event(conn, Some(&user_id), "user.deleted", json!({"purge": false})).await?;
    Ok(GatewayResponse::ok(Some(json!({
        "deleted": true,
        "purged": false,
        "user_id": user_id,
        "revoked_tokens": revoked_tokens
    }))))
}

async fn user_link_provider(
    state: &AppState,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let provider = required_text(payload.provider, "provider")?;
    let provider_user_id = required_text(payload.provider_user_id, "provider_user_id")?;
    let email = clean_optional(payload.email);
    let data = payload.data.unwrap_or_else(|| json!({}));
    if !data.is_object() {
        return Err(AppError::BadRequest("data must be an object when provided".to_string()));
    }
    let provider_id = link_identity_provider(
        state.jsonb_enabled,
        conn,
        &user_id,
        Some(provider.clone()),
        Some(provider_user_id.clone()),
        email.clone(),
        data,
    )
    .await?;
    log_identity_event(
        conn,
        Some(&user_id),
        "user.provider_linked",
        json!({"provider_id": provider_id, "provider": provider, "provider_user_id": provider_user_id, "email": email}),
    )
    .await?;
    Ok(GatewayResponse::ok(Some(json!({
        "provider_id": provider_id,
        "user_id": user_id,
        "provider": provider,
        "provider_user_id": provider_user_id
    }))))
}

async fn user_unlink_provider(
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = clean_optional(user_id_text(payload.user_id, "user_id")?.or(payload.id));
    let provider = required_text(payload.provider, "provider")?;
    let provider_user_id = required_text(payload.provider_user_id, "provider_user_id")?;
    let mut rows = conn
        .query(
            "SELECT user_id FROM __kdb_identity_providers
             WHERE provider = ? AND provider_user_id = ?
               AND (? IS NULL OR user_id = ?)
             LIMIT 1",
            libsql::params![
                provider.clone(),
                provider_user_id.clone(),
                to_sql_nullable_text(user_id.clone()),
                to_sql_nullable_text(user_id.clone())
            ],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_unlink_provider lookup failed: {e}")))?;
    let linked_user_id = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_unlink_provider row read failed: {e}")))?
        .map(|row| {
            row.get::<String>(0)
                .map_err(|e| AppError::Internal(format!("user_unlink_provider decode failed: {e}")))
        })
        .transpose()?;
    drop(rows);

    let deleted = conn
        .execute(
            "DELETE FROM __kdb_identity_providers
             WHERE provider = ? AND provider_user_id = ?
               AND (? IS NULL OR user_id = ?)",
            libsql::params![
                provider.clone(),
                provider_user_id.clone(),
                to_sql_nullable_text(user_id.clone()),
                to_sql_nullable_text(user_id)
            ],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_unlink_provider failed: {e}")))?;
    if let Some(linked_user_id) = linked_user_id.as_deref() {
        log_identity_event(
            conn,
            Some(linked_user_id),
            "user.provider_unlinked",
            json!({"provider": provider, "provider_user_id": provider_user_id}),
        )
        .await?;
    }
    Ok(GatewayResponse::ok(Some(json!({
        "unlinked": deleted,
        "user_id": linked_user_id,
        "provider": provider,
        "provider_user_id": provider_user_id
    }))))
}

async fn link_identity_provider(
    jsonb_enabled: bool,
    conn: &libsql::Connection,
    user_id: &str,
    provider: Option<String>,
    provider_user_id: Option<String>,
    email: Option<String>,
    data: Value,
) -> AppResult<String> {
    let provider = required_text(provider, "provider")?;
    let provider_user_id = required_text(provider_user_id, "provider_user_id")?;
    ensure_identity_user_exists(conn, user_id).await?;
    let provider_id = Uuid::new_v4().simple().to_string();
    let json_expr = json_input_expr(jsonb_enabled);
    conn.execute(
        &format!(
            "INSERT INTO __kdb_identity_providers (id, user_id, provider, provider_user_id, email, data)
             VALUES (?, ?, ?, ?, ?, {json_expr})"
        ),
        libsql::params![
            provider_id.clone(),
            user_id.to_string(),
            provider,
            provider_user_id,
            to_sql_nullable_text(clean_optional(email)),
            data.to_string()
        ],
    )
    .await
    .map_err(|e| AppError::BadRequest(format!("user_link_provider failed: {e}")))?;
    Ok(provider_id)
}

async fn ensure_identity_user_exists(conn: &libsql::Connection, user_id: &str) -> AppResult<()> {
    let mut rows = conn
        .query(
            "SELECT 1 FROM __kdb_identity_users WHERE id = ? LIMIT 1",
            libsql::params![user_id.to_string()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("identity user existence check failed: {e}")))?;
    if rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity user existence row failed: {e}")))?
        .is_some()
    {
        Ok(())
    } else {
        Err(AppError::BadRequest(format!("user not found: {user_id}")))
    }
}

async fn user_create_token(
    state: &AppState,
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let user_id = required_text(user_id_text(payload.user_id, "user_id")?.or(payload.id), "user_id")?;
    let kind = required_text(payload.kind, "kind")?;
    let token_hash = required_text(payload.token_hash, "token_hash")?;
    let expires_at = normalize_future_time(payload.expires_at, payload.expires_in, "token")?;
    let allow_multi = payload.allow_multi.unwrap_or(false);
    let data = payload.data.unwrap_or_else(|| json!({}));
    if !data.is_object() {
        return Err(AppError::BadRequest("data must be an object when provided".to_string()));
    }
    let token_id = Uuid::new_v4().simple().to_string();
    let tx = conn
        .transaction()
        .await
        .map_err(|e| AppError::Internal(format!("user_create_token tx begin failed: {e}")))?;
    if !allow_multi {
        tx.execute(
            "UPDATE __kdb_identity_tokens
             SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE user_id = ? AND kind = ? AND used_at IS NULL AND revoked_at IS NULL",
            libsql::params![user_id.clone(), kind.clone()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_create_token revoke previous failed: {e}")))?;
    }
    let json_expr = json_input_expr(state.jsonb_enabled);
    tx.execute(
        &format!(
            "INSERT INTO __kdb_identity_tokens (id, user_id, kind, token_hash, expires_at, data)
             VALUES (?, ?, ?, ?, ?, {json_expr})"
        ),
        libsql::params![
            token_id.clone(),
            user_id.clone(),
            kind.clone(),
            token_hash,
            to_sql_nullable_text(expires_at.clone()),
            data.to_string()
        ],
    )
    .await
    .map_err(|e| AppError::BadRequest(format!("user_create_token failed: {e}")))?;
    tx.commit()
        .await
        .map_err(|e| AppError::Internal(format!("user_create_token tx commit failed: {e}")))?;
    log_identity_event(
        conn,
        Some(&user_id),
        "user.token_created",
        json!({"token_id": token_id, "kind": kind, "expires_at": expires_at, "allow_multi": allow_multi}),
    )
    .await?;
    Ok(GatewayResponse::ok(Some(json!({
        "token_id": token_id,
        "user_id": user_id,
        "kind": kind,
        "expires_at": expires_at,
        "allow_multi": allow_multi
    }))))
}

async fn user_get_token(
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let token_id = clean_optional(payload.token_id.or(payload.id));
    let token_hash = clean_optional(payload.token_hash);
    if token_id.is_some() == token_hash.is_some() {
        return Err(AppError::BadRequest(
            "provide exactly one of token_id or token_hash".to_string(),
        ));
    }
    let (sql, binds) = if let Some(token_id) = token_id {
        (
            format!("{} WHERE id = ? LIMIT 1", identity_token_select()),
            vec![libsql::Value::Text(token_id)],
        )
    } else {
        let kind = required_text(payload.kind, "kind")?;
        (
            format!(
                "{} WHERE token_hash = ? AND kind = ? LIMIT 1",
                identity_token_select()
            ),
            vec![
                libsql::Value::Text(token_hash.unwrap_or_default()),
                libsql::Value::Text(kind),
            ],
        )
    };
    let mut rows = conn
        .query(&sql, binds)
        .await
        .map_err(|e| AppError::Internal(format!("user_get_token query failed: {e}")))?;
    let item = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_get_token row failed: {e}")))?
        .map(|row| identity_token_from_row(&row))
        .transpose()?;
    Ok(GatewayResponse::ok(Some(json!({"item": item}))))
}

async fn user_consume_token(
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let token_hash = required_text(payload.token_hash, "token_hash")?;
    let kind = required_text(payload.kind, "kind")?;
    let tx = conn.transaction().await.map_err(|e| {
        AppError::Internal(format!("user_consume_token tx begin failed: {e}"))
    })?;
    let mut rows = tx
        .query(
            "UPDATE __kdb_identity_tokens
             SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE token_hash = ? AND kind = ?
               AND used_at IS NULL AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             RETURNING id, user_id, kind, expires_at, used_at, revoked_at, json(data), created_at",
            libsql::params![token_hash, kind],
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_consume_token update failed: {e}")))?;
    let item = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_consume_token row failed: {e}")))?
        .map(|row| identity_token_from_row_with_status(&row, "used"))
        .transpose()?;
    drop(rows);
    let Some(item) = item else {
        tx.commit().await.map_err(|e| {
            AppError::Internal(format!("user_consume_token no-op commit failed: {e}"))
        })?;
        return Ok(GatewayResponse::ok(Some(json!({
            "consumed": false,
            "item": Value::Null
        }))));
    };
    let user_id = item.get("user_id").and_then(Value::as_str).unwrap_or_default();
    let token_id = item.get("token_id").and_then(Value::as_str).unwrap_or_default();
    let token_kind = item.get("kind").and_then(Value::as_str).unwrap_or_default();
    insert_identity_event_tx(
        &tx,
        Some(user_id),
        "user.token_consumed",
        json!({"token_id": token_id, "kind": token_kind}),
    )
    .await?;
    tx.commit().await.map_err(|e| {
        AppError::Internal(format!("user_consume_token tx commit failed: {e}"))
    })?;
    Ok(GatewayResponse::ok(Some(json!({
        "consumed": true,
        "item": item
    }))))
}

async fn user_revoke_token(
    conn: &libsql::Connection,
    req: GatewayRequest,
) -> AppResult<GatewayResponse> {
    let payload = req.payload;
    let token_id = clean_optional(payload.token_id.or(payload.id));
    let token_hash = clean_optional(payload.token_hash);
    let user_id = clean_optional(user_id_text(payload.user_id, "user_id")?);
    let selector_count = usize::from(token_id.is_some())
        + usize::from(token_hash.is_some())
        + usize::from(user_id.is_some());
    if selector_count != 1 {
        return Err(AppError::BadRequest(
            "provide exactly one selector: token_id, token_hash, or user_id".to_string(),
        ));
    }
    let kind = clean_optional(payload.kind);
    if token_hash.is_some() && kind.is_none() {
        return Err(AppError::BadRequest(
            "kind is required with token_hash".to_string(),
        ));
    }
    let (selector, binds) = if let Some(token_id) = token_id {
        ("id = ?".to_string(), vec![libsql::Value::Text(token_id)])
    } else if let Some(token_hash) = token_hash {
        (
            "token_hash = ? AND kind = ?".to_string(),
            vec![
                libsql::Value::Text(token_hash),
                libsql::Value::Text(kind.clone().unwrap_or_default()),
            ],
        )
    } else if let Some(user_id) = user_id {
        if let Some(kind) = kind {
            (
                "user_id = ? AND kind = ?".to_string(),
                vec![libsql::Value::Text(user_id), libsql::Value::Text(kind)],
            )
        } else {
            ("user_id = ?".to_string(), vec![libsql::Value::Text(user_id)])
        }
    } else {
        unreachable!()
    };
    let tx = conn.transaction().await.map_err(|e| {
        AppError::Internal(format!("user_revoke_token tx begin failed: {e}"))
    })?;
    let mut rows = tx
        .query(
            &format!(
                "UPDATE __kdb_identity_tokens
                 SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE {selector}
                   AND used_at IS NULL AND revoked_at IS NULL
                   AND (expires_at IS NULL OR expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                 RETURNING id, user_id, kind"
            ),
            binds,
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_revoke_token update failed: {e}")))?;
    let mut revoked = Vec::<(String, String, String)>::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_revoke_token row failed: {e}")))?
    {
        revoked.push((
            row.get(0).map_err(|e| AppError::Internal(format!("token id decode failed: {e}")))?,
            row.get(1).map_err(|e| AppError::Internal(format!("token user decode failed: {e}")))?,
            row.get(2).map_err(|e| AppError::Internal(format!("token kind decode failed: {e}")))?,
        ));
    }
    drop(rows);
    for (token_id, user_id, kind) in &revoked {
        insert_identity_event_tx(
            &tx,
            Some(user_id),
            "user.token_revoked",
            json!({"token_id": token_id, "kind": kind}),
        )
        .await?;
    }
    tx.commit().await.map_err(|e| {
        AppError::Internal(format!("user_revoke_token tx commit failed: {e}"))
    })?;
    Ok(GatewayResponse::ok(Some(json!({
        "revoked_count": revoked.len(),
        "token_ids": revoked.into_iter().map(|item| item.0).collect::<Vec<_>>()
    }))))
}

fn identity_token_select() -> &'static str {
    "SELECT id, user_id, kind, expires_at, used_at, revoked_at, json(data), created_at FROM __kdb_identity_tokens"
}

fn identity_token_from_row(row: &libsql::Row) -> AppResult<Value> {
    let expires_at: Option<String> = row
        .get(3)
        .map_err(|e| AppError::Internal(format!("token expires_at decode failed: {e}")))?;
    let used_at: Option<String> = row
        .get(4)
        .map_err(|e| AppError::Internal(format!("token used_at decode failed: {e}")))?;
    let revoked_at: Option<String> = row
        .get(5)
        .map_err(|e| AppError::Internal(format!("token revoked_at decode failed: {e}")))?;
    let status = if revoked_at.is_some() {
        "revoked"
    } else if used_at.is_some() {
        "used"
    } else if expires_at
        .as_deref()
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .is_some_and(|value| value.with_timezone(&Utc) <= Utc::now())
    {
        "expired"
    } else {
        "active"
    };
    identity_token_value(row, expires_at, used_at, revoked_at, status)
}

fn identity_token_from_row_with_status(row: &libsql::Row, status: &str) -> AppResult<Value> {
    let expires_at = row
        .get(3)
        .map_err(|e| AppError::Internal(format!("token expires_at decode failed: {e}")))?;
    let used_at = row
        .get(4)
        .map_err(|e| AppError::Internal(format!("token used_at decode failed: {e}")))?;
    let revoked_at = row
        .get(5)
        .map_err(|e| AppError::Internal(format!("token revoked_at decode failed: {e}")))?;
    identity_token_value(row, expires_at, used_at, revoked_at, status)
}

fn identity_token_value(
    row: &libsql::Row,
    expires_at: Option<String>,
    used_at: Option<String>,
    revoked_at: Option<String>,
    status: &str,
) -> AppResult<Value> {
    let raw_data: Option<String> = row
        .get(6)
        .map_err(|e| AppError::Internal(format!("token data decode failed: {e}")))?;
    Ok(json!({
        "token_id": row.get::<String>(0).map_err(|e| AppError::Internal(format!("token id decode failed: {e}")))?,
        "user_id": row.get::<String>(1).map_err(|e| AppError::Internal(format!("token user decode failed: {e}")))?,
        "kind": row.get::<String>(2).map_err(|e| AppError::Internal(format!("token kind decode failed: {e}")))?,
        "status": status,
        "expires_at": expires_at,
        "used_at": used_at,
        "revoked_at": revoked_at,
        "data": raw_data.as_deref().and_then(|value| serde_json::from_str::<Value>(value).ok()).unwrap_or_else(|| json!({})),
        "created_at": row.get::<String>(7).map_err(|e| AppError::Internal(format!("token created_at decode failed: {e}")))?
    }))
}

async fn fetch_identity_user(conn: &libsql::Connection, user_id: &str) -> AppResult<Value> {
    let mut rows = conn
        .query(
            &format!("SELECT {} FROM __kdb_identity_users WHERE id = ? LIMIT 1", identity_user_select()),
            libsql::params![user_id.to_string()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("identity user fetch failed: {e}")))?;
    let row = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity user row read failed: {e}")))?
        .ok_or_else(|| AppError::BadRequest(format!("user not found: {user_id}")))?;
    identity_user_from_row(&row)
}

async fn identity_count(
    conn: &libsql::Connection,
    where_clause: &str,
    binds: Vec<libsql::Value>,
) -> AppResult<i64> {
    let mut rows = conn
        .query(
            &format!("SELECT COUNT(*) FROM __kdb_identity_users WHERE {where_clause}"),
            binds,
        )
        .await
        .map_err(|e| AppError::Internal(format!("user_query count failed: {e}")))?;
    if let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("user_query count row failed: {e}")))?
    {
        row.get::<i64>(0)
            .map_err(|e| AppError::Internal(format!("user_query count decode failed: {e}")))
    } else {
        Ok(0)
    }
}

async fn user_id_by_field(conn: &libsql::Connection, field: &str, value: &str) -> AppResult<String> {
    let sql = match field {
        "email" => "SELECT id FROM __kdb_identity_users WHERE email = ? LIMIT 1",
        "username" => "SELECT id FROM __kdb_identity_users WHERE username = ? LIMIT 1",
        _ => return Err(AppError::BadRequest("unsupported identity selector".to_string())),
    };
    let mut rows = conn
        .query(sql, libsql::params![value.to_string()])
        .await
        .map_err(|e| AppError::Internal(format!("identity lookup failed: {e}")))?;
    let row = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity lookup row failed: {e}")))?
        .ok_or_else(|| AppError::BadRequest("user not found".to_string()))?;
    row.get::<String>(0)
        .map_err(|e| AppError::Internal(format!("identity lookup decode failed: {e}")))
}

async fn enrich_identity_user(conn: &libsql::Connection, user: &mut Value) -> AppResult<()> {
    let Some(user_id) = user.get("id").and_then(Value::as_str).map(str::to_string) else {
        return Ok(());
    };
    let providers = fetch_identity_providers(conn, &user_id).await?;
    let mut methods = Vec::<Value>::new();
    if user.get("password_algo").and_then(Value::as_str).is_some() {
        methods.push(Value::String("password".to_string()));
    }
    for provider in &providers {
        if let Some(name) = provider.get("provider").and_then(Value::as_str) {
            methods.push(Value::String(name.to_string()));
        }
    }
    methods.sort_by(|a, b| a.as_str().unwrap_or("").cmp(b.as_str().unwrap_or("")));
    methods.dedup();
    let email_verified = user.get("email_verified_at").and_then(Value::as_str).is_some();
    if let Some(obj) = user.as_object_mut() {
        obj.insert("login_methods".to_string(), Value::Array(methods));
        obj.insert("email_verified".to_string(), Value::Bool(email_verified));
        obj.insert("provider_count".to_string(), Value::from(providers.len()));
    }
    Ok(())
}

async fn fetch_identity_providers(conn: &libsql::Connection, user_id: &str) -> AppResult<Vec<Value>> {
    let mut rows = conn
        .query(
            "SELECT id, user_id, provider, provider_user_id, email, json(data), created_at, updated_at
             FROM __kdb_identity_providers
             WHERE user_id = ?
             ORDER BY created_at DESC",
            libsql::params![user_id.to_string()],
        )
        .await
        .map_err(|e| AppError::Internal(format!("identity providers query failed: {e}")))?;
    let mut items = Vec::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity provider row failed: {e}")))?
    {
        let raw_data: Option<String> = row
            .get(5)
            .map_err(|e| AppError::Internal(format!("identity provider data decode failed: {e}")))?;
        items.push(json!({
            "id": row.get::<String>(0).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "user_id": row.get::<String>(1).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "provider": row.get::<String>(2).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "provider_user_id": row.get::<String>(3).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "email": row.get::<Option<String>>(4).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "data": raw_data.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or_else(|| json!({})),
            "created_at": row.get::<String>(6).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?,
            "updated_at": row.get::<String>(7).map_err(|e| AppError::Internal(format!("identity provider decode failed: {e}")))?
        }));
    }
    Ok(items)
}

async fn fetch_identity_events(conn: &libsql::Connection, user_id: &str, limit: i64) -> AppResult<Vec<Value>> {
    let mut rows = conn
        .query(
            "SELECT id, user_id, event, json(data), created_at
             FROM __kdb_identity_events
             WHERE user_id = ?
             ORDER BY created_at DESC
             LIMIT ?",
            libsql::params![user_id.to_string(), limit],
        )
        .await
        .map_err(|e| AppError::Internal(format!("identity events query failed: {e}")))?;
    let mut items = Vec::new();
    while let Some(row) = rows
        .next()
        .await
        .map_err(|e| AppError::Internal(format!("identity event row failed: {e}")))?
    {
        let raw_data: Option<String> = row
            .get(3)
            .map_err(|e| AppError::Internal(format!("identity event data decode failed: {e}")))?;
        items.push(json!({
            "id": row.get::<String>(0).map_err(|e| AppError::Internal(format!("identity event decode failed: {e}")))?,
            "user_id": row.get::<Option<String>>(1).map_err(|e| AppError::Internal(format!("identity event decode failed: {e}")))?,
            "event": row.get::<String>(2).map_err(|e| AppError::Internal(format!("identity event decode failed: {e}")))?,
            "data": raw_data.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or_else(|| json!({})),
            "created_at": row.get::<String>(4).map_err(|e| AppError::Internal(format!("identity event decode failed: {e}")))?
        }));
    }
    Ok(items)
}

fn identity_user_select() -> &'static str {
    "id, email, username, phone, first_name, last_name, profile_photo, status, status_reason, status_changed_at, status_expires_at,
     status_next, status_next_reason, status_changed_by, password_algo, password_updated_at,
     requires_password_change, email_verified_at, phone_verified_at, last_login_at, json(data), created_at, updated_at, deleted_at"
}

fn identity_user_select_with_alias(alias: &str) -> String {
    identity_user_select()
        .split(',')
        .map(|part| {
            let part = part.trim();
            if part == "json(data)" {
                format!("json({alias}.data)")
            } else {
                format!("{alias}.{part}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn identity_user_from_row(row: &libsql::Row) -> AppResult<Value> {
    let raw_data: Option<String> = row
        .get(20)
        .map_err(|e| AppError::Internal(format!("identity user data decode failed: {e}")))?;
    let data = raw_data
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or_else(|| json!({}));
    Ok(json!({
        "id": row.get::<String>(0).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "email": row.get::<Option<String>>(1).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "username": row.get::<Option<String>>(2).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "phone": row.get::<Option<String>>(3).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "first_name": row.get::<Option<String>>(4).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "last_name": row.get::<Option<String>>(5).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "profile_photo": row.get::<Option<String>>(6).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status": row.get::<String>(7).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_reason": row.get::<Option<String>>(8).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_changed_at": row.get::<String>(9).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_expires_at": row.get::<Option<String>>(10).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_next": row.get::<Option<String>>(11).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_next_reason": row.get::<Option<String>>(12).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "status_changed_by": row.get::<Option<String>>(13).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "password_algo": row.get::<Option<String>>(14).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "password_updated_at": row.get::<Option<String>>(15).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "requires_password_change": row.get::<i64>(16).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))? != 0,
        "email_verified_at": row.get::<Option<String>>(17).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "phone_verified_at": row.get::<Option<String>>(18).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "last_login_at": row.get::<Option<String>>(19).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "data": data,
        "created_at": row.get::<String>(21).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "updated_at": row.get::<String>(22).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?,
        "deleted_at": row.get::<Option<String>>(23).map_err(|e| AppError::Internal(format!("identity user decode failed: {e}")))?
    }))
}

async fn log_identity_event(
    conn: &libsql::Connection,
    user_id: Option<&str>,
    event: &str,
    data: Value,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO __kdb_identity_events (id, user_id, event, data)
         VALUES (?, ?, ?, json(?))",
        libsql::params![
            Uuid::new_v4().simple().to_string(),
            to_sql_nullable_text(user_id.map(str::to_string)),
            event.to_string(),
            data.to_string()
        ],
    )
    .await
    .map_err(|e| AppError::Internal(format!("identity event insert failed: {e}")))?;
    Ok(())
}

async fn insert_identity_event_tx(
    tx: &libsql::Transaction,
    user_id: Option<&str>,
    event: &str,
    data: Value,
) -> AppResult<()> {
    tx.execute(
        "INSERT INTO __kdb_identity_events (id, user_id, event, data)
         VALUES (?, ?, ?, json(?))",
        libsql::params![
            Uuid::new_v4().simple().to_string(),
            to_sql_nullable_text(user_id.map(str::to_string)),
            event.to_string(),
            data.to_string()
        ],
    )
    .await
    .map_err(|e| AppError::Internal(format!("identity event insert failed: {e}")))?;
    Ok(())
}

fn normalize_future_time(value: Option<String>, seconds: Option<i64>, label: &str) -> AppResult<Option<String>> {
    match (clean_optional(value), seconds) {
        (Some(_), Some(_)) => Err(AppError::BadRequest(format!("{label}_expires_at and {label}_expires_in cannot both be provided"))),
        (Some(raw), None) => Ok(Some(normalize_rfc3339_utc(&raw)?)),
        (None, Some(secs)) => {
            if secs <= 0 {
                return Err(AppError::BadRequest(format!("{label}_expires_in must be greater than 0")));
            }
            Ok(Some((Utc::now() + Duration::seconds(secs)).to_rfc3339_opts(SecondsFormat::Millis, true)))
        }
        (None, None) => Ok(None),
    }
}

fn normalize_rfc3339_utc(raw: &str) -> AppResult<String> {
    let dt = chrono::DateTime::parse_from_rfc3339(raw)
        .map_err(|_| AppError::BadRequest("datetime must be RFC3339".to_string()))?;
    Ok(dt.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn normalize_optional_id(id: Option<String>) -> AppResult<Option<String>> {
    Ok(clean_optional(id))
}

fn user_id_text<T: serde::Serialize>(value: Option<T>, name: &str) -> AppResult<Option<String>> {
    let value = serde_json::to_value(value)
        .map_err(|e| AppError::Internal(format!("user ID serialization failed: {e}")))?;
    match value {
        Value::Null => Ok(None),
        Value::String(value) => Ok(clean_optional(Some(value))),
        _ => Err(AppError::BadRequest(format!(
            "{name} must be a string for this operation"
        ))),
    }
}

fn required_text(value: Option<String>, name: &str) -> AppResult<String> {
    clean_optional(value).ok_or_else(|| AppError::BadRequest(format!("{name} is required")))
}

fn non_empty_or(value: Option<String>, name: &str, default: &str) -> AppResult<String> {
    match clean_optional(value) {
        Some(v) => Ok(v),
        None if !default.is_empty() => Ok(default.to_string()),
        None => Err(AppError::BadRequest(format!("{name} is required"))),
    }
}

fn clean_optional(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

#[cfg(test)]
mod identity_id_tests {
    use super::{execute_user_create, identity_user_order_by, normalize_optional_id, prepare_user_create_payload, user_get, user_query};
    use crate::{
        api::dto::{GatewayRequest, OperationPayload},
        storage::schema::init_schema_with_retry,
    };
    use libsql::Builder;
    use uuid::Uuid;

    #[test]
    fn user_batches_validate_limits_shapes_and_reserve_stable_ids() {
        use serde_json::json;
        let mut payload: OperationPayload = serde_json::from_value(json!({
            "users": [{"user_id": " custom "}, {"email": "a@example.com"}], "commit": false
        })).unwrap();
        prepare_user_create_payload(&mut payload, 2).unwrap();
        let first = payload.users.clone().unwrap();
        assert_eq!(first[0]["user_id"], "custom");
        assert_eq!(first[1]["user_id"].as_str().unwrap().len(), 32);
        prepare_user_create_payload(&mut payload, 2).unwrap();
        assert_eq!(payload.users.unwrap(), first);
        for invalid in [
            json!({"users": []}),
            json!({"users": [{}, {}, {}]}),
            json!({"users": [{}], "email": "mixed@example.com"}),
            json!({"users": [1]}),
            json!({"users": [{"users": []}]}),
            json!({"users": [{}], "on_error": "skip"}),
        ] {
            let mut payload = serde_json::from_value(invalid).unwrap();
            assert!(prepare_user_create_payload(&mut payload, 2).is_err());
        }
    }

    #[tokio::test]
    async fn user_batches_rollback_and_continue_with_atomic_providers_and_events() {
        use serde_json::json;
        let db = Builder::new_local(":memory:").build().await.unwrap();
        let conn = db.connect().unwrap();
        init_schema_with_retry(&conn, false).await.unwrap();
        for jsonb in [false, true] {
            conn.execute("DELETE FROM __kdb_identity_providers", ()).await.unwrap();
            conn.execute("DELETE FROM __kdb_identity_events", ()).await.unwrap();
            conn.execute("DELETE FROM __kdb_identity_users", ()).await.unwrap();
            let payload = serde_json::from_value(json!({"users": [
                {"user_id": "a", "email": "a@example.com"},
                {"user_id": "b", "email": "a@example.com"}
            ]})).unwrap();
            assert!(execute_user_create(&conn, jsonb, payload, 500).await.is_err());
            assert_eq!(super::identity_count(&conn, "1=1", vec![]).await.unwrap(), 0);
            let payload = serde_json::from_value(json!({"users": [
                {"user_id": "a", "email": "a@example.com", "provider": "google", "provider_user_id": "external"},
                {"user_id": "b", "email": "b@example.com", "provider": "google", "provider_user_id": "external"},
                {"user_id": "c", "email": "c@example.com", "data": {"role": "admin"}},
                {"user_id": "d", "username": "same"},
                {"user_id": "e", "username": "same"}
            ], "on_error": "continue"})).unwrap();
            let response = execute_user_create(&conn, jsonb, payload, 500).await.unwrap();
            assert_eq!(response.status, "partial");
            let data = response.data.unwrap();
            assert_eq!(data["succeeded"], 3);
            assert_eq!(data["failed"], 2);
            assert_eq!(data["results"][1]["index"], 1);
            assert_eq!(data["results"][1]["status"], "error");
            assert_eq!(data["results"][2]["item"]["data"]["role"], "admin");
            assert!(super::fetch_identity_user(&conn, "b").await.is_err());
            let mut rows = conn.query("SELECT (SELECT COUNT(*) FROM __kdb_identity_events), (SELECT COUNT(*) FROM __kdb_identity_providers)", ()).await.unwrap();
            let row = rows.next().await.unwrap().unwrap();
            assert_eq!(row.get::<i64>(0).unwrap(), 3);
            assert_eq!(row.get::<i64>(1).unwrap(), 1);
            drop(rows);
            let invalid = serde_json::from_value(json!({"user_id": "failed", "provider": "google"})).unwrap();
            assert!(execute_user_create(&conn, jsonb, invalid, 500).await.is_err());
            assert!(super::fetch_identity_user(&conn, "failed").await.is_err());
            let single = serde_json::from_value(json!({"user_id": "single", "email": "single@example.com"})).unwrap();
            let data = execute_user_create(&conn, jsonb, single, 500).await.unwrap().data.unwrap();
            assert_eq!(data["item"]["id"], "single");
            assert!(data.get("results").is_none());
        }
    }

    #[test]
    fn user_sort_validates_fields_and_preserves_priority() {
        use serde_json::json;
        assert_eq!(identity_user_order_by(None).unwrap(), "created_at DESC, id DESC");
        assert_eq!(identity_user_order_by(Some(&json!("last_login_at desc, email"))).unwrap(), "last_login_at DESC, email ASC, id DESC");
        assert_eq!(identity_user_order_by(Some(&json!({"id": 1}))).unwrap(), "id ASC");
        for value in [json!("password_hash"), json!("email sideways"), json!("email, "), json!("data.x'); DROP TABLE users; --"), json!({}), json!(false)] {
            assert!(identity_user_order_by(Some(&value)).is_err(), "accepted {value}");
        }
    }

    #[tokio::test]
    async fn user_query_sorts_before_paginating_with_stable_ties() {
        use serde_json::json;
        let db = Builder::new_local(":memory:").build().await.unwrap();
        let conn = db.connect().unwrap();
        init_schema_with_retry(&conn, false).await.unwrap();
        for (id, email, score) in [("a", "z@example.com", 10), ("b", "b@example.com", 20), ("c", "a@example.com", 30)] {
            conn.execute(
                "INSERT INTO __kdb_identity_users (id, email, data) VALUES (?, ?, json(?))",
                libsql::params![id, email, json!({"score": score}).to_string()],
            ).await.unwrap();
        }
        for (sort, page, expected) in [("data.score desc", 1, "c"), ("data.score desc", 2, "b"), ("first_name", 1, "c"), ("id asc", 1, "a")] {
            let response = user_query(&conn, GatewayRequest {
                db: None,
                operation: "user_query".to_string(),
                namespace: None,
                payload: OperationPayload {
                    sort: Some(json!(sort)),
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
    fn identity_ids_accept_and_preserve_custom_values() {
        assert_eq!(
            normalize_optional_id(Some("  Legacy-User:ABC  ".to_string())).unwrap(),
            Some("Legacy-User:ABC".to_string())
        );
        assert_eq!(normalize_optional_id(Some("   ".to_string())).unwrap(), None);
    }

    #[tokio::test]
    async fn credentials_are_explicit_and_absent_from_normal_user_reads() {
        let path = std::env::temp_dir().join(format!(
            "kokoadb_identity_credentials_{}.db",
            Uuid::new_v4().simple()
        ));
        let db = Builder::new_local(&path).build().await.unwrap();
        let conn = db.connect().unwrap();
        init_schema_with_retry(&conn, false).await.unwrap();
        conn.execute(
            "INSERT INTO __kdb_identity_users
             (id, email, status, password_hash, password_algo, requires_password_change, data)
             VALUES (?, ?, 'active', ?, 'argon2id', 1, json('{}'))",
            libsql::params![
                "user-1",
                "user@example.com",
                "$argon2id$v=19$test"
            ],
        )
        .await
        .unwrap();

        let mut payload = OperationPayload::default();
        payload.email = Some("user@example.com".to_string());
        let public_user = user_get(
            &conn,
            GatewayRequest {
                db: None,
                operation: "user_get".to_string(),
                namespace: None,
                payload: payload.clone(),
            },
        )
        .await
        .unwrap();
        let public_item = public_user
            .data
            .as_ref()
            .and_then(|data| data.get("item"))
            .unwrap();
        assert!(public_item.get("password_hash").is_none());

        payload.include_credentials = Some(true);
        let credential_user = user_get(
            &conn,
            GatewayRequest {
                db: None,
                operation: "user_get".to_string(),
                namespace: None,
                payload,
            },
        )
        .await
        .unwrap();
        let item = credential_user
            .data
            .as_ref()
            .and_then(|data| data.get("item"))
            .unwrap();
        assert_eq!(item["id"], "user-1");
        assert_eq!(item["password_hash"], "$argon2id$v=19$test");
        assert_eq!(item["password_algo"], "argon2id");
        assert_eq!(item["requires_password_change"], true);

        drop(conn);
        drop(db);
        let _ = tokio::fs::remove_file(path).await;
    }
}
