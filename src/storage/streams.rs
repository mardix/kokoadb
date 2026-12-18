//! Append-only timelines, lossless chunks, and their transactional counters.

use std::io::Read;

use chrono::{DateTime, SecondsFormat, Utc};
use libsql::{Connection, Row, TransactionBehavior, Value as SqlValue, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    api::dto::OperationPayload,
    diagnostics::serialized_bytes,
    error::{AppError, AppResult},
    query::jql::build_where_on_base,
};

pub(crate) const MAX_CHUNK_BYTES: usize = 1024 * 1024;
const PAGE_BYTES: u64 = 1024 * 1024;
const MAX_ITEMS: usize = 200;
const MAX_METADATA_BYTES: u64 = 8192;
const SUMMARY_COLUMNS: &str = "id, stream_key, type, json(metadata), next_seq, created_at,
    last_append_at, total_items, recent_items, chunks, tenant_id, user_id";

#[derive(Clone, Copy, Debug)]
pub(crate) struct StreamPolicy {
    pub hot_messages: i64,
    pub idle_secs: i64,
    pub chunk_bytes: usize,
}

impl Default for StreamPolicy {
    fn default() -> Self {
        Self {
            hot_messages: 100,
            idle_secs: 86_400,
            chunk_bytes: 256 * 1024,
        }
    }
}

struct Stream {
    id: i64,
    key: String,
    kind: String,
    tenant_id: Option<String>,
    user_id: Option<String>,
    metadata: Value,
    next_seq: i64,
    created_at: i64,
    last_append_at: i64,
    total: i64,
    recent: i64,
    chunks: i64,
}

impl Stream {
    fn from_row(row: &Row) -> AppResult<Self> {
        let metadata: String = row.get(3).map_err(db_err)?;
        Ok(Self {
            id: row.get(0).map_err(db_err)?,
            key: row.get(1).map_err(db_err)?,
            kind: row.get(2).map_err(db_err)?,
            tenant_id: row.get(10).map_err(db_err)?,
            user_id: row.get(11).map_err(db_err)?,
            metadata: serde_json::from_str(&metadata).map_err(db_err)?,
            next_seq: row.get(4).map_err(db_err)?,
            created_at: row.get(5).map_err(db_err)?,
            last_append_at: row.get(6).map_err(db_err)?,
            total: row.get(7).map_err(db_err)?,
            recent: row.get(8).map_err(db_err)?,
            chunks: row.get(9).map_err(db_err)?,
        })
    }

    fn summary(&self) -> Value {
        json!({
            "stream": self.key, "type": self.kind, "metadata": self.metadata,
            "tenant_id": self.tenant_id, "user_id": self.user_id,
            "created_at": format_time(self.created_at), "last_append_at": format_time(self.last_append_at),
            "stats": { "total_items": self.total, "recent_items": self.recent,
                "compacted_items": self.total - self.recent, "chunks": self.chunks }
        })
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Message {
    seq: i64,
    ts: String,
    data: Value,
}

impl Message {
    fn from_row(row: &Row) -> AppResult<Self> {
        let data: String = row.get(2).map_err(db_err)?;
        Ok(Self {
            seq: row.get(0).map_err(db_err)?,
            ts: row.get(1).map_err(db_err)?,
            data: serde_json::from_str(&data).map_err(db_err)?,
        })
    }
}

fn db_err(err: impl std::fmt::Display) -> AppError {
    AppError::Internal(format!("stream storage: {err}"))
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::BadRequest(message.into())
}

fn format_time(epoch: i64) -> String {
    DateTime::from_timestamp(epoch, 0)
        .unwrap_or_default()
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn name(value: Option<&str>, field: &str, max_bytes: usize) -> AppResult<String> {
    let value = value.unwrap_or_default().trim();
    if value.is_empty() || value.len() > max_bytes || value.chars().any(char::is_control) {
        return Err(invalid(format!(
            "{field} must be a nonempty string of at most {max_bytes} bytes"
        )));
    }
    Ok(value.to_owned())
}

fn metadata(value: Value) -> AppResult<String> {
    if !value.is_object() || serialized_bytes(&value) > MAX_METADATA_BYTES {
        return Err(invalid("metadata must be an object of at most 8 KiB"));
    }
    Ok(value.to_string())
}

fn due_at(recent: i64, last: i64, now: i64, policy: StreamPolicy) -> Option<i64> {
    (recent > 0).then(|| {
        if recent > policy.hot_messages {
            now
        } else {
            last + policy.idle_secs
        }
    })
}

async fn find(conn: &Connection, key: &str) -> AppResult<Option<Stream>> {
    let sql = format!("SELECT {SUMMARY_COLUMNS} FROM __kdb_streams WHERE stream_key=?");
    let mut rows = conn.query(&sql, params![key]).await.map_err(db_err)?;
    rows.next()
        .await
        .map_err(db_err)?
        .as_ref()
        .map(Stream::from_row)
        .transpose()
}

async fn require(conn: &Connection, key: &str) -> AppResult<Stream> {
    find(conn, key)
        .await?
        .ok_or_else(|| AppError::NotFound("stream not found".into()))
}

pub(crate) async fn execute(
    conn: &Connection,
    operation: &str,
    p: OperationPayload,
    policy: StreamPolicy,
) -> AppResult<Value> {
    if p.collection.is_some() || p.namespaces.is_some() || p.scope.is_some() {
        return Err(invalid(
            "stream operations use payload.stream, not a namespace or scope",
        ));
    }
    if p.dry_run.is_some() {
        return Err(invalid("stream operations do not support dry_run"));
    }
    if operation != "stream_append" && (p.tenant_id.is_some() || p.user_id.is_some()) {
        return Err(invalid(
            "set tenant_id and user_id on the first stream_append; use filter to select by ID",
        ));
    }
    if matches!(operation, "stream_list" | "stream_aggregate") {
        if p.stream.is_some() {
            return Err(invalid("use prefix or filter to select streams"));
        }
        return if operation == "stream_list" {
            list(conn, p).await
        } else {
            aggregate(conn, p).await
        };
    }
    if p.filter.is_some() {
        return Err(invalid(
            "filter is available only for stream_list and stream_aggregate",
        ));
    }
    let key = name(p.stream.as_deref(), "stream", 256)?;
    match operation {
        "stream_append" => append(conn, &key, p, policy).await,
        "stream_read" => read_page(conn, &key, p).await,
        "stream_delete" => {
            delete(
                conn,
                &key,
                p.seq
                    .filter(|v| *v > 0)
                    .ok_or_else(|| invalid("seq must be a positive integer"))?,
                policy,
            )
            .await
        }
        "stream_drop" => drop_stream(conn, &key).await,
        "stream_update_metadata" => update_metadata(conn, &key, p).await,
        _ => Err(invalid("unknown stream operation")),
    }
}

async fn append(
    conn: &Connection,
    key: &str,
    p: OperationPayload,
    policy: StreamPolicy,
) -> AppResult<Value> {
    let items = p
        .items
        .filter(|v| !v.is_empty() && v.len() <= MAX_ITEMS)
        .ok_or_else(|| invalid("items must contain 1 to 200 message objects"))?;
    let kind = p
        .catalog_type
        .as_deref()
        .map(|v| name(Some(v), "type", 64))
        .transpose()?;
    let tenant_id = p
        .tenant_id
        .as_deref()
        .map(|v| name(Some(v), "tenant_id", 256))
        .transpose()?;
    let user_id = p
        .user_id
        .as_ref()
        .map(|v| name(v.as_str(), "user_id", 256))
        .transpose()?;
    let metadata_provided = p.metadata.is_some();
    let metadata = metadata(p.metadata.unwrap_or_else(|| json!({})))?;
    let time = Utc::now();
    let now = time.timestamp();
    let ts = time.to_rfc3339_opts(SecondsFormat::Millis, true);
    let count = items.len() as i64;
    let mut batch_bytes = 0u64;
    for data in &items {
        if !data.is_object() {
            return Err(invalid("each stream item must be an object"));
        }
        // Account for the full stored message using a worst-case sequence number.
        let bytes = serialized_bytes(&json!({"seq": i64::MAX, "ts": ts, "data": data})) + 1;
        if bytes > policy.chunk_bytes as u64 {
            return Err(invalid(
                "a stream item exceeds the uncompressed chunk byte limit",
            ));
        }
        batch_bytes += bytes;
    }
    if batch_bytes > PAGE_BYTES {
        return Err(invalid("stream append exceeds the 1 MiB batch limit"));
    }

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await
        .map_err(db_err)?;
    let existing = find(&tx, key).await?;
    let stream = if let Some(stream) = existing {
        if kind.as_ref().is_some_and(|kind| kind != &stream.kind) {
            return Err(AppError::Conflict("stream type cannot be changed".into()));
        }
        if tenant_id.as_ref().is_some_and(|v| Some(v) != stream.tenant_id.as_ref())
            || user_id.as_ref().is_some_and(|v| Some(v) != stream.user_id.as_ref())
        {
            return Err(AppError::Conflict(
                "stream tenant_id and user_id cannot be changed".into(),
            ));
        }
        if metadata_provided
            && serde_json::from_str::<Value>(&metadata).map_err(db_err)? != stream.metadata
        {
            return Err(invalid(
                "use stream_update_metadata to change an existing stream's metadata",
            ));
        }
        stream
    } else {
        let kind = kind.ok_or_else(|| invalid("type is required when creating a stream"))?;
        tx.execute(
            "INSERT INTO __kdb_streams
                (stream_key,type,metadata,created_at,last_append_at,tenant_id,user_id)
                VALUES (?,?,jsonb(?),?,?,?,?)",
            params![key, kind, metadata, now, now, tenant_id, user_id],
        )
        .await
        .map_err(db_err)?;
        require(&tx, key).await?
    };
    let next = stream
        .next_seq
        .checked_add(count)
        .ok_or_else(|| invalid("stream sequence exhausted"))?;
    {
        let stmt = tx
            .prepare(
                "INSERT INTO __kdb_stream_messages (stream_id,seq,ts,data)
                              VALUES (?,?,?,jsonb(?))",
            )
            .await
            .map_err(db_err)?;
        for (i, data) in items.into_iter().enumerate() {
            stmt.reset();
            stmt.execute(params![
                stream.id,
                stream.next_seq + i as i64,
                ts.as_str(),
                data.to_string()
            ])
            .await
            .map_err(db_err)?;
        }
    }
    tx.execute(
        "UPDATE __kdb_streams SET next_seq=?,last_append_at=?,compact_at=?,
               total_items=total_items+?,recent_items=recent_items+? WHERE id=?",
        params![
            next,
            now,
            due_at(stream.recent + count, now, now, policy),
            count,
            count,
            stream.id
        ],
    )
    .await
    .map_err(db_err)?;
    tx.commit().await.map_err(db_err)?;
    Ok(json!({"stream":key,"count":count,"first_seq":stream.next_seq,"last_seq":next - 1}))
}

async fn update_metadata(conn: &Connection, key: &str, p: OperationPayload) -> AppResult<Value> {
    if p.catalog_type.is_some() {
        return Err(invalid("stream type cannot be changed"));
    }
    let metadata = metadata(p.metadata.ok_or_else(|| invalid("metadata is required"))?)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await
        .map_err(db_err)?;
    let changed = tx
        .execute(
            "UPDATE __kdb_streams SET metadata=jsonb(?) WHERE stream_key=?",
            params![metadata, key],
        )
        .await
        .map_err(db_err)?;
    if changed == 0 {
        return Err(AppError::NotFound("stream not found".into()));
    }
    let result = require(&tx, key).await?.summary();
    tx.commit().await.map_err(db_err)?;
    Ok(result)
}

async fn drop_stream(conn: &Connection, key: &str) -> AppResult<Value> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await
        .map_err(db_err)?;
    let stream = require(&tx, key).await?;
    // Explicit child deletes also work on connections without foreign-key enforcement.
    tx.execute(
        "DELETE FROM __kdb_stream_messages WHERE stream_id=?",
        [stream.id],
    )
    .await
    .map_err(db_err)?;
    tx.execute(
        "DELETE FROM __kdb_stream_chunks WHERE stream_id=?",
        [stream.id],
    )
    .await
    .map_err(db_err)?;
    tx.execute("DELETE FROM __kdb_streams WHERE id=?", [stream.id])
        .await
        .map_err(db_err)?;
    tx.commit().await.map_err(db_err)?;
    Ok(json!({"stream":key,"deleted":true,"count":stream.total}))
}

fn decode_chunk(blob: Vec<u8>, raw_bytes: i64) -> AppResult<Vec<Message>> {
    let limit = usize::try_from(raw_bytes).map_err(db_err)?;
    if limit == 0 || limit > MAX_CHUNK_BYTES {
        return Err(db_err("invalid chunk size"));
    }
    let mut reader = zstd::stream::read::Decoder::new(blob.as_slice()).map_err(db_err)?;
    reader.window_log_max(21).map_err(db_err)?;
    let mut raw = Vec::with_capacity(limit);
    reader
        .take(limit as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(db_err)?;
    if raw.len() != limit {
        return Err(db_err("chunk length mismatch"));
    }
    raw.split(|&byte| byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).map_err(db_err))
        .collect()
}

fn encode_messages(items: &[Message]) -> AppResult<Vec<u8>> {
    let mut raw = Vec::new();
    for item in items {
        serde_json::to_writer(&mut raw, item).map_err(db_err)?;
        raw.push(b'\n');
    }
    Ok(raw)
}

async fn compress(raw: Vec<u8>) -> AppResult<(Vec<u8>, i64)> {
    tokio::task::spawn_blocking(move || {
        let len = raw.len() as i64;
        let blob = zstd::stream::encode_all(raw.as_slice(), 3).map_err(db_err)?;
        Ok((blob, len))
    })
    .await
    .map_err(db_err)?
}

struct Page {
    items: Vec<Message>,
    bytes: u64,
    limit: usize,
}

impl Page {
    fn push(&mut self, item: Message) -> bool {
        let bytes = serialized_bytes(&item) + 1;
        if self.bytes + bytes > PAGE_BYTES {
            return false;
        }
        self.bytes += bytes;
        self.items.push(item);
        self.items.len() < self.limit
    }
}

async fn read_page(conn: &Connection, key: &str, p: OperationPayload) -> AppResult<Value> {
    if p.before.is_some() && p.after.is_some() {
        return Err(invalid("before and after are mutually exclusive"));
    }
    if p.before.is_some_and(|n| n <= 0) || p.after.is_some_and(|n| n < 0) {
        return Err(invalid(
            "before must be positive and after cannot be negative",
        ));
    }
    let stream = require(conn, key).await?;
    let forward = p.after.is_some();
    let cursor = p.after.or(p.before).unwrap_or(i64::MAX);
    let mut page = Page {
        items: Vec::new(),
        bytes: 0,
        limit: page_limit(p.limit)? as usize,
    };
    // Compaction only moves the oldest rows; chunks always precede the recent tail.
    if forward {
        if read_chunks(conn, stream.id, cursor, true, &mut page).await? {
            read_recent(conn, stream.id, cursor, true, &mut page).await?;
        }
    } else {
        if read_recent(conn, stream.id, cursor, false, &mut page).await? {
            read_chunks(conn, stream.id, cursor, false, &mut page).await?;
        }
        page.items.reverse();
    }
    let first = page.items.first().map(|item| item.seq);
    let last = page.items.last().map(|item| item.seq);
    let (has_older, has_newer) =
        if let (Some(first), Some(last)) = (first, last) {
            let mut rows = conn.query(
            "SELECT EXISTS(SELECT 1 FROM __kdb_stream_messages WHERE stream_id=?1 AND seq<?2)
                 OR EXISTS(SELECT 1 FROM __kdb_stream_chunks WHERE stream_id=?1 AND first_seq<?2),
                    EXISTS(SELECT 1 FROM __kdb_stream_messages WHERE stream_id=?1 AND seq>?3)
                 OR EXISTS(SELECT 1 FROM __kdb_stream_chunks WHERE stream_id=?1 AND last_seq>?3)",
            params![stream.id, first, last],
        ).await.map_err(db_err)?;
            let row = rows
                .next()
                .await
                .map_err(db_err)?
                .ok_or_else(|| db_err("missing page flags"))?;
            (
                row.get::<i64>(0).map_err(db_err)? != 0,
                row.get::<i64>(1).map_err(db_err)? != 0,
            )
        } else {
            (false, false)
        };
    let mut result = stream.summary();
    result["count"] = json!(page.items.len());
    result["items"] = json!(page.items);
    result["first_seq"] = json!(first);
    result["last_seq"] = json!(last);
    result["has_older"] = json!(has_older);
    result["has_newer"] = json!(has_newer);
    Ok(result)
}

async fn read_recent(
    conn: &Connection,
    id: i64,
    cursor: i64,
    forward: bool,
    page: &mut Page,
) -> AppResult<bool> {
    let (op, order) = if forward { (">", "ASC") } else { ("<", "DESC") };
    let sql = format!(
        "SELECT seq,ts,json(data) FROM __kdb_stream_messages
                       WHERE stream_id=? AND seq{op}? ORDER BY seq {order} LIMIT ?"
    );
    let mut rows = conn
        .query(
            &sql,
            params![id, cursor, (page.limit - page.items.len()) as i64],
        )
        .await
        .map_err(db_err)?;
    while let Some(row) = rows.next().await.map_err(db_err)? {
        if !page.push(Message::from_row(&row)?) {
            return Ok(false);
        }
    }
    Ok(true)
}

async fn read_chunks(
    conn: &Connection,
    id: i64,
    cursor: i64,
    forward: bool,
    page: &mut Page,
) -> AppResult<bool> {
    let (bound, op, order) = if forward {
        ("last_seq", ">", "ASC")
    } else {
        ("first_seq", "<", "DESC")
    };
    let sql = format!(
        "SELECT raw_bytes,data FROM __kdb_stream_chunks
                       WHERE stream_id=? AND {bound}{op}? ORDER BY {bound} {order}"
    );
    let mut rows = conn
        .query(&sql, params![id, cursor])
        .await
        .map_err(db_err)?;
    while let Some(row) = rows.next().await.map_err(db_err)? {
        let mut messages = decode_chunk(row.get(1).map_err(db_err)?, row.get(0).map_err(db_err)?)?;
        if !forward {
            messages.reverse();
        }
        for item in messages {
            if (if forward {
                item.seq > cursor
            } else {
                item.seq < cursor
            }) && !page.push(item)
            {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

async fn delete(conn: &Connection, key: &str, seq: i64, policy: StreamPolicy) -> AppResult<Value> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await
        .map_err(db_err)?;
    let stream = require(&tx, key).await?;
    let hot = tx
        .execute(
            "DELETE FROM __kdb_stream_messages WHERE stream_id=? AND seq=?",
            params![stream.id, seq],
        )
        .await
        .map_err(db_err)?
        == 1;
    let mut deleted = hot;
    let mut chunks_removed = 0i64;
    if !hot {
        let chunk = {
            let mut rows = tx.query("SELECT first_seq,last_seq,raw_bytes,data FROM __kdb_stream_chunks
                                     WHERE stream_id=? AND first_seq<=? ORDER BY first_seq DESC LIMIT 1",
                                    params![stream.id, seq]).await.map_err(db_err)?;
            if let Some(row) = rows.next().await.map_err(db_err)? {
                if row.get::<i64>(1).map_err(db_err)? >= seq {
                    Some((
                        row.get::<i64>(0).map_err(db_err)?,
                        decode_chunk(row.get(3).map_err(db_err)?, row.get(2).map_err(db_err)?)?,
                    ))
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some((first, mut messages)) = chunk {
            let original = messages.len();
            messages.retain(|item| item.seq != seq);
            if original != messages.len() {
                deleted = true;
                tx.execute(
                    "DELETE FROM __kdb_stream_chunks WHERE stream_id=? AND first_seq=?",
                    params![stream.id, first],
                )
                .await
                .map_err(db_err)?;
                if messages.is_empty() {
                    chunks_removed = 1;
                } else {
                    let (blob, len) = compress(encode_messages(&messages)?).await?;
                    insert_chunk(&tx, stream.id, &messages, blob, len).await?;
                }
            }
        }
    }
    if deleted {
        let recent = stream.recent - i64::from(hot);
        tx.execute("UPDATE __kdb_streams SET total_items=total_items-1,recent_items=?,chunks=chunks-?,compact_at=?
                    WHERE id=?", params![recent, chunks_removed, due_at(recent, stream.last_append_at, Utc::now().timestamp(), policy), stream.id])
            .await.map_err(db_err)?;
    }
    tx.commit().await.map_err(db_err)?;
    Ok(json!({"stream":key,"seq":seq,"deleted":deleted}))
}

async fn insert_chunk(
    conn: &Connection,
    id: i64,
    items: &[Message],
    data: Vec<u8>,
    len: i64,
) -> AppResult<()> {
    let Some((first, last)) = items.first().zip(items.last()) else {
        return Err(db_err("empty chunk"));
    };
    conn.execute(
        "INSERT INTO __kdb_stream_chunks
                  (stream_id,first_seq,last_seq,message_count,raw_bytes,data) VALUES (?,?,?,?,?,?)",
        params![
            id,
            first.seq,
            last.seq,
            items.len() as i64,
            len,
            SqlValue::Blob(data)
        ],
    )
    .await
    .map_err(db_err)?;
    Ok(())
}

pub(crate) async fn due(conn: &Connection, now: i64) -> AppResult<bool> {
    let mut tables = conn
        .query("SELECT 1 FROM sqlite_schema WHERE name='__kdb_streams'", ())
        .await
        .map_err(db_err)?;
    if tables.next().await.map_err(db_err)?.is_none() {
        return Ok(false);
    }
    drop(tables);
    let mut rows = conn
        .query(
            "SELECT 1 FROM __kdb_streams WHERE compact_at<=? LIMIT 1",
            [now],
        )
        .await
        .map_err(db_err)?;
    Ok(rows.next().await.map_err(db_err)?.is_some())
}

pub(crate) async fn compact_due(
    conn: &Connection,
    policy: StreamPolicy,
    now: i64,
) -> AppResult<usize> {
    // Cold local files may not have gone through schema initialization yet.
    super::schema::ensure_stream_scope_schema(conn).await?;
    // Bound each pass and rotate per stream; never build the whole transcript in memory.
    let due_streams = {
        let mut rows = conn
            .query(
                &format!(
                    "SELECT {SUMMARY_COLUMNS} FROM __kdb_streams
                             WHERE compact_at<=? ORDER BY compact_at,id LIMIT 4"
                ),
                [now],
            )
            .await
            .map_err(db_err)?;
        let mut out = Vec::new();
        while let Some(row) = rows.next().await.map_err(db_err)? {
            out.push(Stream::from_row(&row)?);
        }
        out
    };
    let mut compacted = 0;
    for stream in due_streams {
        compacted += compact_one(conn, stream, policy, now).await?;
    }
    Ok(compacted)
}

async fn compact_one(
    conn: &Connection,
    stream: Stream,
    policy: StreamPolicy,
    now: i64,
) -> AppResult<usize> {
    let target = eligible(&stream, policy, now).min(MAX_ITEMS as i64);
    if target == 0 {
        conn.execute(
            "UPDATE __kdb_streams SET compact_at=? WHERE id=? AND next_seq=? AND recent_items=?",
            params![
                due_at(stream.recent, stream.last_append_at, now, policy),
                stream.id,
                stream.next_seq,
                stream.recent
            ],
        )
        .await
        .map_err(db_err)?;
        return Ok(0);
    }
    let mut items = Vec::new();
    let mut raw = Vec::new();
    {
        let mut rows = conn
            .query(
                "SELECT seq,ts,json(data) FROM __kdb_stream_messages
                        WHERE stream_id=? ORDER BY seq LIMIT ?",
                params![stream.id, target],
            )
            .await
            .map_err(db_err)?;
        while let Some(row) = rows.next().await.map_err(db_err)? {
            let item = Message::from_row(&row)?;
            let bytes = serde_json::to_vec(&item).map_err(db_err)?;
            if bytes.len() + 1 > MAX_CHUNK_BYTES {
                return Err(db_err("stored message exceeds the maximum chunk size"));
            }
            // A single older item may be above today's configured target after a config change.
            if !items.is_empty() && raw.len() + bytes.len() + 1 > policy.chunk_bytes {
                break;
            }
            raw.extend(bytes);
            raw.push(b'\n');
            items.push(item);
        }
    }
    let Some((first, last)) = items.first().zip(items.last()) else {
        return Ok(0);
    };
    let count = items.len() as i64;
    let (blob, len) = compress(raw).await?;

    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await
        .map_err(db_err)?;
    let Some(current) = find(&tx, &stream.key).await? else {
        return Ok(0);
    };
    if current.id != stream.id || eligible(&current, policy, now) < count {
        return Ok(0);
    }
    // Sequences aren't reused. The row count on the same range detects intervening deletes.
    let removed = tx
        .execute(
            "DELETE FROM __kdb_stream_messages WHERE stream_id=? AND seq BETWEEN ? AND ?",
            params![stream.id, first.seq, last.seq],
        )
        .await
        .map_err(db_err)?;
    if removed != count as u64 {
        return Ok(0);
    }
    insert_chunk(&tx, stream.id, &items, blob, len).await?;
    let recent = current.recent - count;
    let due = if recent > 0 && now >= current.last_append_at + policy.idle_secs {
        Some(now + 1)
    } else {
        due_at(recent, current.last_append_at, now + 1, policy)
    };
    tx.execute(
        "UPDATE __kdb_streams SET recent_items=?,chunks=chunks+1,compact_at=? WHERE id=?",
        params![recent, due, stream.id],
    )
    .await
    .map_err(db_err)?;
    tx.commit().await.map_err(db_err)?;
    Ok(items.len())
}

fn eligible(stream: &Stream, policy: StreamPolicy, now: i64) -> i64 {
    if now >= stream.last_append_at + policy.idle_secs {
        stream.recent
    } else {
        (stream.recent - policy.hot_messages).max(0)
    }
}

fn page_limit(limit: Option<i64>) -> AppResult<i64> {
    let limit = limit.unwrap_or(50);
    if !(1..=MAX_ITEMS as i64).contains(&limit) {
        return Err(invalid("limit must be between 1 and 200"));
    }
    Ok(limit)
}

fn list_filter(p: &OperationPayload) -> AppResult<(String, Vec<SqlValue>)> {
    let mut conditions = vec!["1=1".to_string()];
    let mut binds = Vec::new();
    let mut filter = p.filter.clone().unwrap_or_else(|| json!({}));
    if !filter.is_object() || serialized_bytes(&filter) > MAX_METADATA_BYTES {
        return Err(invalid("filter must be an object of at most 8 KiB"));
    }
    if let Some(kind) = p.catalog_type.as_deref() {
        conditions.push("type=?".into());
        binds.push(name(Some(kind), "type", 64)?.into());
    }
    if let Some(obj) = filter.as_object_mut() {
        // Exact top-level filters use the ordinary SQLite indexes.
        for field in ["type", "tenant_id", "user_id"] {
            if let Some(Value::String(value)) = obj.get(field) {
                conditions.push(format!("{field}=?"));
                binds.push(value.clone().into());
                obj.remove(field);
            }
        }
    }
    if let Some(prefix) = p.prefix.as_deref().filter(|v| !v.is_empty()) {
        conditions.push("instr(stream_key, ?)=1".into());
        binds.push(name(Some(prefix), "prefix", 256)?.into());
    }
    if filter.as_object().is_some_and(|obj| !obj.is_empty()) {
        let base = "json_object('stream',stream_key,'type',type,'metadata',json(metadata),
            'tenant_id',tenant_id,'user_id',user_id,
            'created_at',strftime('%Y-%m-%dT%H:%M:%SZ',created_at,'unixepoch'),
            'last_append_at',strftime('%Y-%m-%dT%H:%M:%SZ',last_append_at,'unixepoch'),
            'total_items',total_items,'recent_items',recent_items,
            'compacted_items',total_items-recent_items,'chunks',chunks)";
        let compiled = build_where_on_base(base, &filter)?;
        conditions.push(format!("({})", compiled.sql));
        binds.extend(compiled.binds);
    }
    Ok((conditions.join(" AND "), binds))
}

async fn list(conn: &Connection, p: OperationPayload) -> AppResult<Value> {
    let (filter, mut binds) = list_filter(&p)?;
    let limit = page_limit(p.limit)?;
    let offset = p.offset.unwrap_or(0);
    if offset < 0 {
        return Err(invalid("offset must be nonnegative"));
    }
    let total = {
        let mut rows = conn
            .query(
                &format!("SELECT COUNT(*) FROM __kdb_streams WHERE {filter}"),
                binds.clone(),
            )
            .await
            .map_err(db_err)?;
        rows.next()
            .await
            .map_err(db_err)?
            .ok_or_else(|| db_err("missing stream count"))?
            .get::<i64>(0)
            .map_err(db_err)?
    };
    let mut items = Vec::new();
    binds.extend([limit.into(), offset.into()]);
    let mut rows = conn
        .query(
            &format!(
                "SELECT {SUMMARY_COLUMNS} FROM __kdb_streams
                                      WHERE {filter} ORDER BY stream_key LIMIT ? OFFSET ?"
            ),
            binds,
        )
        .await
        .map_err(db_err)?;
    while let Some(row) = rows.next().await.map_err(db_err)? {
        items.push(Stream::from_row(&row)?.summary());
    }
    let next = offset.saturating_add(items.len() as i64);
    Ok(
        json!({"items":items,"count":items.len(),"total_items":total,
        "limit":limit,"offset":offset,"next_offset":(next < total).then_some(next)}),
    )
}

async fn aggregate(conn: &Connection, p: OperationPayload) -> AppResult<Value> {
    let (filter, mut binds) = list_filter(&p)?;
    let group = match p.group_by.as_ref() {
        None => false,
        Some(value) if value.as_str() == Some("type") => true,
        Some(_) => return Err(invalid("stream_aggregate group_by must be \"type\"")),
    };
    let default = json!({"streams":{"$count":"*"},"messages":{"$sum":"total_items"}});
    let compute = p
        .compute
        .as_ref()
        .unwrap_or(&default)
        .as_object()
        .filter(|v| !v.is_empty() && v.len() <= 16)
        .ok_or_else(|| invalid("compute must contain 1 to 16 metrics"))?;
    let mut cols = Vec::new();
    for (alias, spec) in compute {
        name(Some(alias), "compute alias", 64)?;
        let expr = match spec
            .as_object()
            .filter(|v| v.len() == 1)
            .and_then(|obj| obj.iter().next())
        {
            Some((op, field)) if op == "$count" && field.as_str() == Some("*") => "COUNT(*)",
            Some((op, field)) if op == "$sum" => match field.as_str() {
                Some("total_items") => "COALESCE(SUM(total_items),0)",
                Some("recent_items") => "COALESCE(SUM(recent_items),0)",
                Some("compacted_items") => "COALESCE(SUM(total_items-recent_items),0)",
                Some("chunks") => "COALESCE(SUM(chunks),0)",
                _ => {
                    return Err(invalid(
                        "$sum requires total_items, recent_items, compacted_items, or chunks",
                    ));
                }
            },
            _ => {
                return Err(invalid(
                    "stream_aggregate supports $count: \"*\" and $sum over counters",
                ));
            }
        };
        cols.push(expr);
    }
    let mut sql = format!(
        "SELECT {}{} FROM __kdb_streams WHERE {filter}",
        if group { "type," } else { "" },
        cols.join(",")
    );
    let limit = page_limit(p.limit)?;
    let offset = p.offset.unwrap_or(0);
    if offset < 0 {
        return Err(invalid("offset must be nonnegative"));
    }
    if group {
        sql.push_str(" GROUP BY type ORDER BY type LIMIT ? OFFSET ?");
        binds.extend([(limit + 1).into(), offset.into()]);
    } else if p.limit.is_some() || p.offset.is_some() {
        return Err(invalid("stream_aggregate pagination requires group_by"));
    }
    let mut items = Vec::new();
    let mut rows = conn.query(&sql, binds).await.map_err(db_err)?;
    while let Some(row) = rows.next().await.map_err(db_err)? {
        let mut values = serde_json::Map::new();
        for (i, alias) in compute.keys().enumerate() {
            values.insert(
                alias.clone(),
                json!(
                    row.get::<i64>((i + usize::from(group)) as i32)
                        .map_err(db_err)?
                ),
            );
        }
        if group {
            items.push(json!({"type":row.get::<String>(0).map_err(db_err)?,"compute":values}));
        } else {
            return Ok(json!({"compute":values}));
        }
    }
    let next = if items.len() > limit as usize {
        items.pop();
        Some(offset.saturating_add(limit))
    } else {
        None
    };
    Ok(json!({"items":items,"count":items.len(),"limit":limit,"offset":offset,"next_offset":next}))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn fixture() -> Connection {
        let db = libsql::Builder::new_local(":memory:")
            .build()
            .await
            .unwrap();
        let conn = db.connect().unwrap();
        crate::storage::schema::init_schema_with_retry(&conn, false)
            .await
            .unwrap();
        conn
    }

    async fn call(
        conn: &Connection,
        op: &str,
        payload: Value,
        policy: StreamPolicy,
    ) -> AppResult<Value> {
        execute(conn, op, serde_json::from_value(payload).unwrap(), policy).await
    }

    #[tokio::test]
    async fn stream_scope_is_optional_immutable_and_filterable() {
        let conn = fixture().await;
        let policy = StreamPolicy::default();
        for (key, tenant, user) in [
            ("a", "tenant-a", "user-1"),
            ("b", "tenant-b", "user-1"),
            ("c", "tenant-a", "user-2"),
        ] {
            call(
                &conn,
                "stream_append",
                json!({"stream":key,"type":"chat","tenant_id":tenant,"user_id":user,"items":[{}]}),
                policy,
            )
            .await
            .unwrap();
        }
        let page = call(
            &conn,
            "stream_list",
            json!({"filter":{"tenant_id":"tenant-a","$or":[{"user_id":"user-1"},{"user_id":"unknown"}]}}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(page["total_items"], 1);
        assert_eq!(page["items"][0]["stream"], "a");
        assert_eq!(page["items"][0]["tenant_id"], "tenant-a");
        assert_eq!(page["items"][0]["user_id"], "user-1");

        let totals = call(
            &conn,
            "stream_aggregate",
            json!({"filter":{"tenant_id":"tenant-a","user_id":"user-1"}}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(totals["compute"], json!({"streams":1,"messages":1}));
        assert!(matches!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"a","tenant_id":"tenant-b","items":[{}]}),
                policy,
            )
            .await,
            Err(AppError::Conflict(_))
        ));
        assert!(matches!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"a","user_id":3,"items":[{}]}),
                policy,
            )
            .await,
            Err(AppError::BadRequest(_))
        ));
        let next = call(
            &conn,
            "stream_append",
            json!({"stream":"a","tenant_id":"tenant-a","user_id":"user-1","items":[{}]}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(next["first_seq"], 2);
        let page = call(&conn, "stream_read", json!({"stream":"a"}), policy)
            .await
            .unwrap();
        assert_eq!(page["tenant_id"], "tenant-a");
        assert_eq!(page["user_id"], "user-1");
    }

    #[tokio::test]
    async fn compaction_and_deletion_keep_sequence_cursors_and_counts() {
        let conn = fixture().await;
        let policy = StreamPolicy {
            hot_messages: 2,
            ..Default::default()
        };
        let items = (1..=6)
            .map(|n| json!({"text":format!("message {n}")}))
            .collect::<Vec<_>>();
        let appended = call(
            &conn,
            "stream_append",
            json!({"stream":"a","type":"chat","items":items}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(
            appended,
            json!({"stream":"a","count":6,"first_seq":1,"last_seq":6})
        );

        let now = Utc::now().timestamp();
        assert!(due(&conn, now).await.unwrap());
        assert_eq!(compact_due(&conn, policy, now).await.unwrap(), 4);
        let p = call(
            &conn,
            "stream_read",
            json!({"stream":"a","before":6,"limit":3}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(
            p["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|m| m["seq"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            [3, 4, 5]
        );
        assert_eq!(
            p["stats"],
            json!({"total_items":6,"recent_items":2,"compacted_items":4,"chunks":1})
        );
        assert_eq!(p["has_older"], true);
        assert_eq!(p["has_newer"], true);

        for seq in [2, 5, 1, 3, 4] {
            assert_eq!(
                call(
                    &conn,
                    "stream_delete",
                    json!({"stream":"a","seq":seq}),
                    policy
                )
                .await
                .unwrap()["deleted"],
                true
            );
        }
        assert_eq!(
            call(
                &conn,
                "stream_delete",
                json!({"stream":"a","seq":2}),
                policy
            )
            .await
            .unwrap()["deleted"],
            false
        );
        let p = call(
            &conn,
            "stream_read",
            json!({"stream":"a","after":5}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(p["first_seq"], 6);
        assert_eq!(
            p["stats"],
            json!({"total_items":1,"recent_items":1,"compacted_items":0,"chunks":0})
        );
        assert_eq!(p["has_older"], false);
        assert_eq!(p["has_newer"], false);

        assert_eq!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"a","items":[{"text":"new"}]}),
                policy
            )
            .await
            .unwrap()["first_seq"],
            7
        );
        assert_eq!(
            compact_due(&conn, policy, now + policy.idle_secs + 1)
                .await
                .unwrap(),
            2
        );
        assert_eq!(
            call(&conn, "stream_drop", json!({"stream":"a"}), policy)
                .await
                .unwrap()["count"],
            2
        );
        for table in [
            "__kdb_streams",
            "__kdb_stream_messages",
            "__kdb_stream_chunks",
        ] {
            let mut rows = conn
                .query(&format!("SELECT COUNT(*) FROM {table}"), ())
                .await
                .unwrap();
            assert_eq!(
                rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(),
                0
            );
        }
    }

    #[tokio::test]
    async fn stats_filter_metadata_and_aggregate_without_message_bodies() {
        let conn = fixture().await;
        let policy = StreamPolicy::default();
        for (key, kind, status) in [
            ("a", "chat", "open"),
            ("b", "chat", "closed"),
            ("c", "log", "open"),
        ] {
            call(
                &conn,
                "stream_append",
                json!({"stream":key,"type":kind,"metadata":{"status":status},
                "items":[{"msg":key},{"msg":key}]}),
                policy,
            )
            .await
            .unwrap();
        }
        let page = call(
            &conn,
            "stream_list",
            json!({"filter":{"$or":[{"type":"chat"},{"type":"log"}],
            "metadata.status":"open"},"limit":1}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(page["total_items"], 2);
        assert_eq!(page["items"][0]["stream"], "a");
        assert_eq!(page["items"][0]["stats"]["total_items"], 2);
        assert_eq!(page["next_offset"], 1);
        let counts = call(
            &conn,
            "stream_aggregate",
            json!({"group_by":"type",
            "filter":{"metadata.status":"open"}}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(
            counts["items"],
            json!([
                {"type":"chat","compute":{"streams":1,"messages":2}},
                {"type":"log","compute":{"streams":1,"messages":2}}
            ])
        );
        call(
            &conn,
            "stream_update_metadata",
            json!({"stream":"b","metadata":{"status":"open"}}),
            policy,
        )
        .await
        .unwrap();
        let totals = call(
            &conn,
            "stream_aggregate",
            json!({"type":"chat", "filter":{"metadata.status":"open"}}),
            policy,
        )
        .await
        .unwrap();
        assert_eq!(totals["compute"], json!({"streams":2,"messages":4}));
        assert!(matches!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"b","type":"log","items":[{}]}),
                policy
            )
            .await,
            Err(AppError::Conflict(_))
        ));
        assert!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"b","items":[{},42]}),
                policy
            )
            .await
            .is_err()
        );
        assert!(
            call(
                &conn,
                "stream_read",
                json!({"stream":"b","before":1,"after":0}),
                policy
            )
            .await
            .is_err()
        );
        assert!(
            call(
                &conn,
                "stream_drop",
                json!({"stream":"b","dry_run":true}),
                policy
            )
            .await
            .is_err()
        );
        assert_eq!(
            call(&conn, "stream_read", json!({"stream":"b"}), policy)
                .await
                .unwrap()["stats"]["total_items"],
            2
        );
    }

    #[tokio::test]
    async fn failed_chunk_install_leaves_original_rows_intact() {
        let conn = fixture().await;
        let policy = StreamPolicy {
            hot_messages: 0,
            chunk_bytes: 4096,
            ..Default::default()
        };
        let now = Utc::now().timestamp();
        call(
            &conn,
            "stream_append",
            json!({"stream":"a","type":"chat","items":[{"text":"first"}]}),
            policy,
        )
        .await
        .unwrap();
        conn.execute_batch(
            "CREATE TRIGGER stream_test_failure BEFORE INSERT ON __kdb_stream_chunks
                            BEGIN SELECT RAISE(ABORT, 'test'); END;",
        )
        .await
        .unwrap();
        assert!(compact_due(&conn, policy, now + 1).await.is_err());
        let data = call(&conn, "stream_read", json!({"stream":"a"}), policy)
            .await
            .unwrap();
        assert_eq!(data["items"][0]["data"]["text"], "first");
        assert_eq!(
            data["stats"],
            json!({"total_items":1,"recent_items":1,"compacted_items":0,"chunks":0})
        );
        assert!(
            call(
                &conn,
                "stream_append",
                json!({"stream":"a","items":[{"text":"x".repeat(4096)}]}),
                policy
            )
            .await
            .is_err()
        );
        assert!(due(&conn, now + 1).await.unwrap());
    }
}
