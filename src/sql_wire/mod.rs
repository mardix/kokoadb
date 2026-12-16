//! Optional read-only PostgreSQL wire listener for SQLite user tables.

mod catalog;

use std::{
    fmt, fs::File, io::BufReader, net::SocketAddr, path::PathBuf, sync::Arc, time::Duration,
};

use async_trait::async_trait;
use futures::{Sink, stream};
use libsql::{AuthAction, Authorization, Builder, OpenFlags, Value};
use pgwire::{
    api::{
        ClientInfo, METADATA_DATABASE, PgWireServerHandlers, Type,
        auth::{
            AuthSource, DefaultServerParameterProvider, LoginInfo, Password, StartupHandler,
            cleartext::CleartextPasswordAuthStartupHandler,
        },
        portal::{Format, Portal},
        query::{ExtendedQueryHandler, SimpleQueryHandler},
        results::{
            DataRowEncoder, DescribePortalResponse, DescribeStatementResponse, FieldInfo,
            QueryResponse, Response, Tag,
        },
        stmt::{NoopQueryParser, StoredStatement},
    },
    error::{ErrorInfo, PgWireError, PgWireResult},
    messages::{PgWireBackendMessage, PgWireFrontendMessage, data::DataRow},
    tokio::process_socket,
};
use subtle::ConstantTimeEq;
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};
use tokio_rustls::{TlsAcceptor, rustls::ServerConfig};

use crate::{
    config::env_value,
    state::AppState,
    storage::{db_path::resolve_db_file, manager::MultiDbManager},
};

const MAX_ROWS: usize = 10_000;
const MAX_RESULT_BYTES: usize = 8 * 1024 * 1024;
const MAX_SQL_BYTES: usize = 64 * 1024;
const SQL_USERNAME: &str = "kokoa";

#[derive(Clone, serde::Serialize)]
pub struct SqlConnectionInfo {
    port: u16,
    username: &'static str,
    tls_required: bool,
    loopback_host: Option<String>,
}

pub async fn start(state: &AppState, data_dir: &str) -> Result<Option<SqlConnectionInfo>, String> {
    let Some(bind) = env_value("KOKOADB_SQL_BIND").filter(|v| !v.trim().is_empty()) else {
        return Ok(None);
    };
    let addr: SocketAddr = bind
        .trim()
        .parse()
        .map_err(|_| "KOKOADB_SQL_BIND must be an IP:port")?;
    let password = env_value("KOKOADB_SQL_PASSWORD")
        .filter(|v| !v.trim().is_empty())
        .ok_or("KOKOADB_SQL_PASSWORD is required when SQL is enabled")?;
    let cert = env_value("KOKOADB_SQL_TLS_CERT").filter(|v| !v.is_empty());
    let key = env_value("KOKOADB_SQL_TLS_KEY").filter(|v| !v.is_empty());
    let tls = match (cert, key) {
        (Some(cert), Some(key)) => Some(load_tls(&cert, &key).map_err(|e| format!("SQL TLS: {e}"))?),
        (None, None) if addr.ip().is_loopback() => None,
        _ => return Err("SQL TLS requires both KOKOADB_SQL_TLS_CERT and KOKOADB_SQL_TLS_KEY; TLS is mandatory on non-loopback addresses".into()),
    };

    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("SQL listen on {addr}: {e}"))?;
    let bound = listener
        .local_addr()
        .map_err(|e| format!("SQL listener address: {e}"))?;
    let info = SqlConnectionInfo {
        port: bound.port(),
        username: SQL_USERNAME,
        tls_required: tls.is_some(),
        loopback_host: bound.ip().is_loopback().then(|| bound.ip().to_string()),
    };
    let mut parameters = DefaultServerParameterProvider::default();
    parameters.server_version = "14.0-Kokoa".into();
    parameters.is_superuser = false;
    parameters.default_transaction_read_only = true;
    parameters.in_hot_standby = true;

    let handlers = Arc::new(Handlers {
        auth: Arc::new(WireStartup {
            tls_required: tls.is_some(),
            inner: CleartextPasswordAuthStartupHandler::new(
                WireAuth {
                    password,
                    data_dir: data_dir.into(),
                    manager: state.db_manager.clone(),
                    timeout: Duration::from_millis(state.operation_timeout_ms),
                },
                parameters,
            ),
        }),
        backend: Arc::new(Backend {
            data_dir: data_dir.into(),
            manager: state.db_manager.clone(),
            limit: Duration::from_millis(state.operation_timeout_ms),
            parser: Arc::new(NoopQueryParser::new()),
            workers: Arc::new(Semaphore::new(4)),
        }),
    });
    let connections = Arc::new(Semaphore::new(32));

    eprintln!("read-only SQL wire listening on {bound}");
    tokio::spawn(async move {
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let Ok(permit) = connections.clone().try_acquire_owned() else {
                continue;
            };
            let handlers = handlers.clone();
            let tls = tls.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = process_socket(socket, tls, handlers).await;
            });
        }
    });
    Ok(Some(info))
}

fn load_tls(cert: &str, key: &str) -> std::io::Result<TlsAcceptor> {
    let certs = rustls_pemfile::certs(&mut BufReader::new(File::open(cert)?))
        .collect::<std::io::Result<Vec<_>>>()?;
    let key = rustls_pemfile::private_key(&mut BufReader::new(File::open(key)?))?
        .ok_or_else(|| std::io::Error::other("no private key found"))?;
    let config = ServerConfig::builder_with_provider(Arc::new(
        tokio_rustls::rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(std::io::Error::other)?
    .with_no_client_auth()
    .with_single_cert(certs, key)
    .map_err(std::io::Error::other)?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

struct WireAuth {
    password: String,
    data_dir: String,
    manager: Arc<MultiDbManager>,
    timeout: Duration,
}

impl fmt::Debug for WireAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("WireAuth")
    }
}

#[async_trait]
impl AuthSource for WireAuth {
    async fn get_password(&self, _: &LoginInfo) -> PgWireResult<Password> {
        Err(PgWireError::InvalidPassword(SQL_USERNAME.into()))
    }

    async fn verify_password(
        &self,
        login: &LoginInfo,
        password: &[u8],
    ) -> PgWireResult<Option<()>> {
        if login.user() != Some(SQL_USERNAME)
            || !bool::from(self.password.as_bytes().ct_eq(password))
        {
            return Err(PgWireError::InvalidPassword(SQL_USERNAME.into()));
        }
        let (db, _) = target_db(&self.data_dir, login.database().unwrap_or_default())?;
        ensure_loaded(&self.manager, &db, self.timeout).await?;
        Ok(None)
    }
}

struct WireStartup {
    tls_required: bool,
    inner: CleartextPasswordAuthStartupHandler<WireAuth, DefaultServerParameterProvider>,
}

#[async_trait]
impl StartupHandler for WireStartup {
    async fn on_startup<C>(
        &self,
        client: &mut C,
        message: PgWireFrontendMessage,
    ) -> PgWireResult<()>
    where
        C: ClientInfo + Sink<PgWireBackendMessage> + Unpin + Send + Sync,
        C::Error: fmt::Debug,
        PgWireError: From<C::Error>,
    {
        if self.tls_required && !client.is_secure() {
            return Err(wire_error("28000", "TLS is required"));
        }
        self.inner.on_startup(client, message).await
    }
}

struct Handlers {
    auth: Arc<WireStartup>,
    backend: Arc<Backend>,
}

impl PgWireServerHandlers for Handlers {
    fn startup_handler(&self) -> Arc<impl StartupHandler> {
        self.auth.clone()
    }

    fn simple_query_handler(&self) -> Arc<impl SimpleQueryHandler> {
        self.backend.clone()
    }

    fn extended_query_handler(&self) -> Arc<impl ExtendedQueryHandler> {
        self.backend.clone()
    }
}

struct Backend {
    data_dir: String,
    manager: Arc<MultiDbManager>,
    limit: Duration,
    parser: Arc<NoopQueryParser>,
    workers: Arc<Semaphore>,
}

fn target_db(data_dir: &str, db: &str) -> PgWireResult<(String, PathBuf)> {
    if db.split('/').any(|part| {
        let part = part.trim().to_ascii_lowercase();
        part == "."
            || part.starts_with("__kdb_")
            || part.starts_with("__kongodb_")
            || part.starts_with("_tmp_")
            || part.starts_with("._tmp_")
    }) {
        return Err(wire_error("3D000", "select an existing user database"));
    }
    resolve_db_file(data_dir, db).map_err(|_| wire_error("3D000", "invalid database path"))
}

async fn ensure_loaded(manager: &MultiDbManager, db: &str, duration: Duration) -> PgWireResult<()> {
    timeout(duration, manager.get_conn_with_create(db, false))
        .await
        .map_err(|_| timed_out())?
        .map(|_| ())
        .map_err(|err| match err {
            crate::error::AppError::NotFound(_) => wire_error("3D000", "database not found"),
            _ => wire_error("58000", "could not open database"),
        })
}

fn wire_error(code: &str, msg: impl Into<String>) -> PgWireError {
    PgWireError::UserError(Box::new(ErrorInfo::new(
        "ERROR".into(),
        code.into(),
        msg.into(),
    )))
}

fn timed_out() -> PgWireError {
    wire_error("57014", "SQL query timed out")
}

fn sqlite_error(err: libsql::Error) -> PgWireError {
    wire_error("42000", err.to_string())
}

fn reserved(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("__kdb_")
        || name.starts_with("sqlite_")
        || name.starts_with("pragma_")
        || matches!(name.as_str(), "dbstat" | "sqlite_master")
}

async fn open_reader(path: PathBuf, internal_catalog: bool) -> PgWireResult<libsql::Connection> {
    let conn = Builder::new_local(path)
        .flags(OpenFlags::SQLITE_OPEN_READ_ONLY)
        .build()
        .await
        .map_err(sqlite_error)?
        .connect()
        .map_err(sqlite_error)?;
    conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;")
        .await
        .map_err(sqlite_error)?;
    if !internal_catalog {
        conn.authorizer(Some(Arc::new(|ctx| match ctx.action {
            AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
            AuthAction::Read { table_name, .. } if !reserved(table_name) => Authorization::Allow,
            AuthAction::Function { function_name }
                if !matches!(
                    function_name.to_ascii_lowercase().as_str(),
                    "load_extension" | "readfile" | "writefile" | "edit"
                ) =>
            {
                Authorization::Allow
            }
            _ => Authorization::Deny,
        })))
        .map_err(sqlite_error)?;
    }
    Ok(conn)
}

#[async_trait]
impl SimpleQueryHandler for Backend {
    async fn do_query<C>(&self, client: &mut C, sql: &str) -> PgWireResult<Vec<Response>>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        Ok(vec![
            self.run(client, sql, vec![], Format::UnifiedText, false)
                .await?
                .response(),
        ])
    }
}

#[async_trait]
impl ExtendedQueryHandler for Backend {
    type Statement = String;
    type QueryParser = NoopQueryParser;

    fn query_parser(&self) -> Arc<NoopQueryParser> {
        self.parser.clone()
    }

    async fn do_query<C>(
        &self,
        client: &mut C,
        portal: &Portal<String>,
        _: usize,
    ) -> PgWireResult<Response>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        let params = (0..portal.parameter_len())
            .map(|idx| bind_param(portal, idx))
            .collect::<PgWireResult<Vec<_>>>()?;
        Ok(self
            .run(
                client,
                &portal.statement.statement,
                params,
                portal.result_column_format.clone(),
                false,
            )
            .await?
            .response())
    }

    async fn do_describe_statement<C>(
        &self,
        client: &mut C,
        stmt: &StoredStatement<String>,
    ) -> PgWireResult<DescribeStatementResponse>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        let result = self
            .run(client, &stmt.statement, vec![], Format::UnifiedText, true)
            .await?;
        let count = result.param_count.max(stmt.parameter_types.len());
        let parameters = (0..count)
            .map(|idx| {
                stmt.parameter_types
                    .get(idx)
                    .and_then(Clone::clone)
                    .unwrap_or(Type::TEXT)
            })
            .collect();
        Ok(DescribeStatementResponse::new(parameters, result.fields))
    }

    async fn do_describe_portal<C>(
        &self,
        client: &mut C,
        portal: &Portal<String>,
    ) -> PgWireResult<DescribePortalResponse>
    where
        C: ClientInfo + Unpin + Send + Sync,
    {
        let result = self
            .run(
                client,
                &portal.statement.statement,
                vec![],
                portal.result_column_format.clone(),
                true,
            )
            .await?;
        Ok(DescribePortalResponse::new(result.fields))
    }
}

fn bind_param(portal: &Portal<String>, idx: usize) -> PgWireResult<Value> {
    let pg_type = portal
        .statement
        .parameter_types
        .get(idx)
        .and_then(Option::as_ref)
        .unwrap_or(&Type::TEXT);
    // Validate the format count before pgwire indexes the per-parameter formats.
    checked_format(&portal.parameter_format, idx)?;
    macro_rules! read {
        ($ty:ty, $variant:ident) => {
            portal
                .parameter::<$ty>(idx, pg_type)?
                .map(|v| Value::$variant(v.into()))
                .unwrap_or(Value::Null)
        };
    }
    Ok(match *pg_type {
        Type::BOOL => read!(bool, Integer),
        Type::INT2 => read!(i16, Integer),
        Type::INT4 => read!(i32, Integer),
        Type::INT8 => read!(i64, Integer),
        Type::OID => read!(u32, Integer),
        Type::FLOAT4 => read!(f32, Real),
        Type::FLOAT8 => read!(f64, Real),
        Type::BYTEA => read!(Vec<u8>, Blob),
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME => read!(String, Text),
        _ if portal.parameter_format.is_text(idx) => match &portal.parameters[idx] {
            Some(value) => Value::Text(
                std::str::from_utf8(value)
                    .map_err(|_| wire_error("22021", "invalid UTF-8 parameter"))?
                    .into(),
            ),
            None => Value::Null,
        },
        _ => return Err(wire_error("0A000", "unsupported binary SQL parameter")),
    })
}

fn checked_format(format: &Format, idx: usize) -> PgWireResult<pgwire::api::results::FieldFormat> {
    if matches!(format, Format::Individual(codes) if idx >= codes.len()) {
        return Err(wire_error("08P01", "invalid number of field formats"));
    }
    Ok(format.format_for(idx))
}

#[derive(Default)]
struct Output {
    fields: Vec<FieldInfo>,
    rows: Vec<DataRow>,
    command: Option<&'static str>,
    param_count: usize,
}

impl Output {
    fn response(self) -> Response {
        if let Some(command) = self.command {
            Response::Execution(Tag::new(command))
        } else {
            Response::Query(QueryResponse::new(
                Arc::new(self.fields),
                stream::iter(self.rows.into_iter().map(Ok)),
            ))
        }
    }
}

impl Backend {
    async fn run(
        &self,
        client: &impl ClientInfo,
        sql: &str,
        params: Vec<Value>,
        format: Format,
        describe: bool,
    ) -> PgWireResult<Output> {
        if sql.len() > MAX_SQL_BYTES {
            return Err(wire_error("54000", "SQL statement is too large"));
        }
        let (db, path) = target_db(
            &self.data_dir,
            client
                .metadata()
                .get(METADATA_DATABASE)
                .map_or("", String::as_str),
        )?;
        let sql = normalize_sql(sql)?;
        if catalog::is_session_setting(&sql) {
            return Ok(Output {
                command: Some("SET"),
                ..Output::default()
            });
        }
        let catalog_query = catalog::translate(&sql, &db, &params);
        let internal_catalog = catalog_query.is_some();
        let (sql, params) = if let Some(query) = catalog_query {
            (query.sql, query.params)
        } else {
            if !matches!(
                sql.split_whitespace()
                    .next()
                    .map(str::to_ascii_lowercase)
                    .as_deref(),
                Some("select" | "with" | "explain")
            ) {
                return Err(wire_error(
                    "25006",
                    "only read-only SQLite queries are supported",
                ));
            }
            (sql, params)
        };
        let start = std::time::Instant::now();
        let permit = timeout(self.limit, self.workers.clone().acquire_owned())
            .await
            .map_err(|_| timed_out())?
            .map_err(|_| wire_error("58000", "SQL listener is unavailable"))?;
        let lease = self.manager.database_lease(&db)
            .map_err(|err| wire_error("55006", err.to_string()))?;
        if !tokio::fs::try_exists(&path).await.unwrap_or(false) {
            ensure_loaded(
                &self.manager,
                &db,
                self.limit.saturating_sub(start.elapsed()),
            )
            .await?;
        }
        let reader = Arc::new((open_reader(path, internal_catalog).await?, lease));
        let deadline = self.limit.saturating_sub(start.elapsed());
        let expires = std::time::Instant::now() + deadline;
        let runtime = tokio::runtime::Handle::current();
        let worker_reader = reader.clone();
        let mut work = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            if std::time::Instant::now() >= expires {
                return Err(timed_out());
            }
            runtime.block_on(collect(
                &worker_reader.0,
                &sql,
                params,
                format,
                describe,
                internal_catalog,
            ))
        });
        match timeout(deadline, &mut work).await {
            Ok(result) => result.map_err(|_| wire_error("58000", "SQL query worker failed"))?,
            Err(_) => {
                work.abort();
                let _ = reader.0.interrupt();
                Err(timed_out())
            }
        }
    }
}

async fn collect(
    conn: &libsql::Connection,
    sql: &str,
    params: Vec<Value>,
    format: Format,
    describe: bool,
    catalog: bool,
) -> PgWireResult<Output> {
    let stmt = conn.prepare(sql).await.map_err(sqlite_error)?;
    let mut output = Output::default();
    for (index, col) in stmt.columns().into_iter().enumerate() {
        output.fields.push(FieldInfo::new(
            col.name().to_string(),
            None,
            None,
            if catalog && col.name() == "conkey" {
                Type::INT2_ARRAY
            } else {
                sqlite_type(col.decl_type().unwrap_or(""))
            },
            checked_format(&format, index)?,
        ));
    }
    if !catalog {
        output.param_count = (1..=stmt.parameter_count())
            .map(|n| param_index(&stmt, n))
            .collect::<PgWireResult<Vec<_>>>()?
            .into_iter()
            .max()
            .map_or(0, |n| n + 1);
    }
    if describe {
        return Ok(output);
    }
    let binds = if catalog {
        params
    } else {
        if output.param_count != params.len() {
            return Err(wire_error("08P01", "incorrect number of SQL parameters"));
        }
        (1..=stmt.parameter_count())
            .map(|n| Ok(params[param_index(&stmt, n)?].clone()))
            .collect::<PgWireResult<Vec<_>>>()?
    };
    let mut rows = stmt.query(binds).await.map_err(sqlite_error)?;
    let mut encoder = DataRowEncoder::new(Arc::new(output.fields.clone()));
    let mut bytes = 0usize;
    while let Some(row) = rows.next().await.map_err(sqlite_error)? {
        if output.rows.len() == MAX_ROWS {
            return Err(wire_error(
                "54000",
                "SQL result exceeds 10000 rows; use LIMIT or a narrower filter",
            ));
        }
        for (index, field) in output.fields.iter().enumerate() {
            encode_cell(
                &mut encoder,
                field.datatype(),
                row.get_value(index as i32).map_err(sqlite_error)?,
            )?;
        }
        let row = encoder.take_row();
        bytes += row.data.len() + 7;
        if bytes > MAX_RESULT_BYTES {
            return Err(wire_error(
                "54000",
                "SQL result exceeds 8 MiB; use LIMIT or select fewer columns",
            ));
        }
        output.rows.push(row);
    }
    Ok(output)
}

fn param_index(stmt: &libsql::Statement, index: usize) -> PgWireResult<usize> {
    match stmt.parameter_name(index as i32) {
        None => Ok(index - 1),
        Some(name) => name
            .strip_prefix('$')
            .or_else(|| name.strip_prefix('?'))
            .and_then(|n| n.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(1))
            .filter(|&n| n < 1024)
            .ok_or_else(|| wire_error("0A000", "use positional SQL parameters")),
    }
}

fn sqlite_type(declared: &str) -> Type {
    let ty = declared.to_ascii_uppercase();
    if ty.contains("INT") {
        Type::INT8
    } else if ty.contains("REAL") || ty.contains("FLOA") || ty.contains("DOUB") {
        Type::FLOAT8
    } else if ty.contains("BLOB") {
        Type::BYTEA
    } else {
        Type::TEXT
    }
}

fn encode_cell(encoder: &mut DataRowEncoder, ty: &Type, value: Value) -> PgWireResult<()> {
    match (ty, value) {
        (_, Value::Null) => encoder.encode_field(&None::<String>),
        (&Type::INT8, Value::Integer(v)) => encoder.encode_field(&v),
        (&Type::FLOAT8, Value::Real(v)) => encoder.encode_field(&v),
        (&Type::FLOAT8, Value::Integer(v)) => encoder.encode_field(&(v as f64)),
        (&Type::BYTEA, Value::Blob(v)) => encoder.encode_field(&v),
        (&Type::INT2_ARRAY, Value::Text(v)) => {
            let keys = v
                .trim_matches(['{', '}'])
                .split(',')
                .map(str::parse::<i16>)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| wire_error("58000", "invalid catalog key"))?;
            encoder.encode_field(&keys)
        }
        (&Type::TEXT, Value::Text(v)) => encoder.encode_field(&v),
        (&Type::TEXT, Value::Integer(v)) => encoder.encode_field(&v.to_string()),
        (&Type::TEXT, Value::Real(v)) => encoder.encode_field(&v.to_string()),
        (&Type::TEXT, Value::Blob(v)) => {
            use base64::Engine;
            encoder.encode_field(&base64::engine::general_purpose::STANDARD.encode(v))
        }
        _ => Err(wire_error(
            "42804",
            "value does not match its SQLite column type; use CAST",
        )),
    }
}

// Keep literals and quoted names intact. SQL tools qualify tables with the synthetic public schema.
fn normalize_sql(raw: &str) -> PgWireResult<String> {
    let sql = raw.trim().trim_end_matches(';').trim_end();
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        match bytes[i] {
            b'\'' | b'"' | b'`' | b'[' => {
                let quote = if bytes[i] == b'[' { b']' } else { bytes[i] };
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == quote {
                        i += 1;
                        if bytes.get(i) != Some(&quote) || quote == b']' {
                            break;
                        }
                    }
                    i += 1;
                }
            }
            b'-' if bytes.get(i + 1) == Some(&b'-') => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                out.push(' ');
                continue;
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let end = sql[i + 2..]
                    .find("*/")
                    .ok_or_else(|| wire_error("42601", "unclosed SQL comment"))?;
                i += end + 4;
                out.push(' ');
                continue;
            }
            b';' => return Err(wire_error("42601", "only one SQL statement is supported")),
            c if ident_byte(c) => {
                i += 1;
                while bytes.get(i).is_some_and(|c| ident_byte(*c)) {
                    i += 1;
                }
            }
            _ => i += 1,
        }
        let token = &sql[start..i];
        if ["public", "\"public\"", "`public`", "[public]"]
            .iter()
            .any(|name| token.eq_ignore_ascii_case(name))
        {
            let dot = bytes[i..]
                .iter()
                .position(|c| !c.is_ascii_whitespace())
                .map(|n| i + n);
            if let Some(dot) = dot.filter(|&n| bytes[n] == b'.') {
                i = dot + 1;
                continue;
            }
        }
        out.push_str(token);
    }
    Ok(out.trim().to_string())
}

fn ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$' || !byte.is_ascii()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_sql_preserves_literals_and_rejects_second_statements() {
        assert_eq!(
            normalize_sql(r#" SELECT 'public.a; z' FROM "public"."table one"; "#).unwrap(),
            r#"SELECT 'public.a; z' FROM "table one""#
        );
        assert!(normalize_sql("SELECT 1; ATTACH DATABASE 'other.db' AS other").is_err());
        assert!(target_db("/tmp", "__kdb_system").is_err());
    }

    #[tokio::test]
    async fn reader_and_catalog_only_expose_user_tables() {
        let path = std::env::temp_dir().join(format!("kokoa_sql_{}.db", uuid::Uuid::new_v4()));
        let db = Builder::new_local(path.clone()).build().await.unwrap();
        let conn = db.connect().unwrap();
        conn.execute_batch(
            "CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT);
             CREATE TABLE __kdb_private (secret TEXT);
             CREATE VIEW indirect AS SELECT secret FROM __kdb_private;
             INSERT INTO customers VALUES (1, 'dev@example.com');",
        )
        .await
        .unwrap();
        let reader = open_reader(path.clone(), false).await.unwrap();
        for forbidden in [
            "SELECT secret FROM __kdb_private",
            "SELECT * FROM indirect",
            "SELECT * FROM pragma_table_info('__kdb_private')",
            "WITH x AS (SELECT 1) DELETE FROM customers RETURNING id",
        ] {
            assert!(reader.prepare(forbidden).await.is_err(), "{forbidden}");
        }
        let output = collect(
            &reader,
            "SELECT id, email FROM customers WHERE id = $2 AND email = $1",
            vec![Value::Text("dev@example.com".into()), Value::Integer(1)],
            Format::UnifiedBinary,
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(output.rows.len(), 1);
        assert_eq!(output.fields[0].datatype(), &Type::INT8);

        let meta = catalog::translate("SELECT * FROM information_schema.columns", "app/main", &[])
            .unwrap();
        let trusted = open_reader(path.clone(), true).await.unwrap();
        let output = collect(
            &trusted,
            &meta.sql,
            meta.params,
            Format::UnifiedText,
            false,
            true,
        )
        .await
        .unwrap();
        assert!(
            !output
                .rows
                .iter()
                .any(|row| row.data.windows(13).any(|s| s == b"__kdb_private"))
        );
        assert!(
            output
                .rows
                .iter()
                .any(|row| row.data.windows(9).any(|s| s == b"customers"))
        );
        drop((trusted, reader, conn, db));
        tokio::fs::remove_file(path).await.unwrap();
    }
}
