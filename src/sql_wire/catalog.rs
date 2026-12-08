//! Small PostgreSQL metadata facade backed by SQLite's user table schema.

use libsql::Value;

pub(super) struct CatalogQuery {
    pub sql: String,
    pub params: Vec<Value>,
}

pub(super) fn is_session_setting(sql: &str) -> bool {
    let sql = sql.to_ascii_lowercase();
    // These client initialization settings do not change SQLite session behavior.
    [
        "set application_name",
        "set extra_float_digits",
        "set search_path",
        "set client_encoding",
        "set statement_timeout",
        "set timezone",
        "set time zone",
    ]
    .iter()
    .any(|prefix| {
        sql.strip_prefix(prefix)
            .is_some_and(|tail| tail.starts_with(char::is_whitespace) || tail.starts_with('='))
    })
}

const TABLES: &str = "WITH k AS (
 SELECT rowid + 10000 AS oid, name, type, sql AS definition
 FROM main.sqlite_schema
 WHERE type IN ('table', 'view')
 AND substr(lower(name), 1, 6) <> '__kdb_'
 AND substr(lower(name), 1, 7) <> 'sqlite_'
 AND substr(lower(name), 1, 7) <> 'pragma_'
)";
const COLUMNS: &str = ", cols AS (
 SELECT k.*, p.cid + 1 AS ordinal, p.name AS col, p.type AS declared,
        p.pk, p.\"notnull\" AS required, p.dflt_value AS default_value,
        CASE WHEN upper(p.type) LIKE '%INT%' THEN 20
             WHEN upper(p.type) LIKE '%REAL%' OR upper(p.type) LIKE '%DOUB%' OR upper(p.type) LIKE '%FLOA%' THEN 701
             WHEN upper(p.type) LIKE '%BLOB%' THEN 17 ELSE 25 END AS type_oid
 FROM k JOIN pragma_table_xinfo(k.name, 'main') p WHERE p.hidden <> 1
)";

pub(super) fn translate(sql: &str, db: &str, bound: &[Value]) -> Option<CatalogQuery> {
    let lower = sql.to_ascii_lowercase();
    let compact: String = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut values = Vec::new();
    let query = match compact.as_str() {
        "select version()" => "SELECT 'PostgreSQL 14.0 compatible wire / Kokoa SQLite' AS version".into(),
        "select current_database()" | "select current_catalog" => {
            values.push(Value::Text(db.into()));
            if compact.ends_with("current_catalog") {
                "SELECT ? AS current_catalog".into()
            } else {
                "SELECT ? AS current_database".into()
            }
        }
        "select current_schema()" | "select current_schema" => "SELECT 'public' AS current_schema".into(),
        "select current_user" | "select session_user" => "SELECT 'kokoa' AS current_user".into(),
        "show transaction_read_only" | "show default_transaction_read_only" => {
            format!("SELECT 'on' AS {}", &compact[5..])
        }
        "show search_path" => "SELECT 'public' AS search_path".into(),
        "show server_version" => "SELECT '14.0-Kokoa' AS server_version".into(),
        "show server_version_num" => "SELECT '140000' AS server_version_num".into(),
        "show standard_conforming_strings" => "SELECT 'on' AS standard_conforming_strings".into(),
        "show transaction isolation level" => "SELECT 'read committed' AS transaction_isolation".into(),
        "select * from information_schema.tables" => {
            values.push(Value::Text(db.into()));
            format!("{TABLES} SELECT ? AS table_catalog, 'public' AS table_schema, name AS table_name,
                     CASE type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS table_type FROM k ORDER BY name")
        }
        "select * from information_schema.columns" => {
            values.push(Value::Text(db.into()));
            format!("{TABLES}{COLUMNS} SELECT ? AS table_catalog, 'public' AS table_schema, name AS table_name,
                col AS column_name, ordinal AS ordinal_position, declared AS data_type,
                CASE WHEN required OR pk THEN 'NO' ELSE 'YES' END AS is_nullable, default_value AS column_default
                FROM cols ORDER BY name, ordinal")
        }
        _ if compact.starts_with("select current_database() as \"table_cat\"")
            && compact.contains("pg_catalog.pg_class c") => {
            values.extend([Value::Text(db.into()),
                filter(&compact, "n.nspname", "like", bound),
                filter(&compact, "c.relname", "like", bound),
                Value::Integer(i64::from(compact.contains("c.relkind = 'r'"))),
                Value::Integer(i64::from(compact.contains("c.relkind = 'v'")))]);
            format!("{TABLES} SELECT ? AS TABLE_CAT, 'public' AS TABLE_SCHEM, name AS TABLE_NAME,
                CASE type WHEN 'view' THEN 'VIEW' ELSE 'TABLE' END AS TABLE_TYPE, NULL AS REMARKS,
                NULL AS TYPE_CAT, NULL AS TYPE_SCHEM, NULL AS TYPE_NAME, NULL AS SELF_REFERENCING_COL_NAME,
                NULL AS REF_GENERATION FROM k
                WHERE 'public' LIKE coalesce(?, '%') AND name LIKE coalesce(?, '%') ESCAPE char(92)
                  AND ((?4 = 0 AND ?5 = 0) OR (type='table' AND ?4) OR (type='view' AND ?5))
                ORDER BY TABLE_TYPE, TABLE_NAME")
        }
        _ if compact.starts_with("select * from (select current_database() as current_database")
            && compact.contains("join pg_catalog.pg_attribute a") => {
            values.extend([filter(&compact, "n.nspname", "like", bound),
                filter(&compact, "c.relname", "like", bound),
                filter(&compact, "attname", "like", bound)]);
            format!("{TABLES}{COLUMNS} SELECT 'public' AS nspname, name AS relname, col AS attname,
                 type_oid AS atttypid, required OR pk AS attnotnull, -1 AS atttypmod, -1 AS attlen,
                 -1 AS typtypmod, ordinal AS attnum, NULL AS attidentity, NULL AS attgenerated,
                 default_value AS adsrc, NULL AS description, 0 AS typbasetype, 'b' AS typtype
                FROM cols WHERE 'public' LIKE coalesce(?, '%') AND name LIKE coalesce(?, '%') ESCAPE char(92)
                  AND col LIKE coalesce(?, '%') ESCAPE char(92) ORDER BY name, ordinal")
        }
        _ if compact.starts_with("select result.table_cat as")
            && compact.contains("from pg_catalog.pg_constraint con") => {
            values.extend([Value::Text(db.into()), filter(&compact, "n.nspname", "=", bound),
                filter(&compact, "ct.relname", "=", bound)]);
            format!("{TABLES}{COLUMNS} SELECT ? AS TABLE_CAT, 'public' AS TABLE_SCHEM, name AS TABLE_NAME,
                col AS COLUMN_NAME, pk AS KEY_SEQ, name || '_pkey' AS PK_NAME
                FROM cols WHERE pk > 0 AND 'public' = coalesce(?, 'public')
                    AND name = coalesce(?, name) ORDER BY name, pk")
        }
        _ if compact.starts_with("select nspname as \"table_schem\"")
            && relation(&compact, "pg_catalog", "pg_namespace") => {
            values.extend([Value::Text(db.into()), filter(&compact, "nspname", "like", bound)]);
            "SELECT 'public' AS TABLE_SCHEM, ? AS TABLE_CATALOG WHERE 'public' LIKE coalesce(?, '%')".into()
        }
        _ if compact.starts_with("select datname as \"table_cat\"")
            && relation(&compact, "pg_catalog", "pg_database") => {
            values.push(Value::Text(db.into()));
            "SELECT ? AS TABLE_CAT".into()
        }
        // DBeaver uses these PostgreSQL catalog reads to populate its navigator.
        _ if compact.starts_with("select db.oid") && relation(&compact, "pg_catalog", "pg_database") => {
            values.push(Value::Text(db.into()));
            "SELECT 1 AS oid, ? AS datname, 10 AS datdba, 6 AS encoding, 'C' AS datcollate,
                    'C' AS datctype, 0 AS datistemplate, 1 AS datallowconn, -1 AS datconnlimit,
                    0 AS dattablespace, NULL AS description".into()
        }
        _ if compact.starts_with("select n.oid") && relation(&compact, "pg_catalog", "pg_namespace") => {
            "SELECT 2200 AS oid, 'public' AS nspname, 10 AS nspowner, NULL AS nspacl, NULL AS description
             UNION ALL SELECT 11, 'pg_catalog', 10, NULL, NULL".into()
        }
        _ if compact.starts_with("select t.oid") && relation(&compact, "pg_catalog", "pg_type") => {
            "WITH t(oid, typname, typlen, typbyval, typcategory) AS (VALUES
                 (16,'bool',1,1,'B'), (17,'bytea',-1,0,'U'), (18,'char',1,1,'S'),
                 (19,'name',64,0,'S'), (20,'int8',8,1,'N'), (21,'int2',2,1,'N'),
                 (23,'int4',4,1,'N'), (25,'text',-1,0,'S'), (26,'oid',4,1,'N'),
                 (700,'float4',4,1,'N'), (701,'float8',8,1,'N'), (1043,'varchar',-1,0,'S'))
             SELECT t.*, 11 AS typnamespace, 10 AS typowner, 'b' AS typtype,
                 1 AS typisdefined, 0 AS typispreferred, ',' AS typdelim, 0 AS typrelid,
                 0 AS typelem, 0 AS typarray, 0 AS typbasetype, -1 AS typtypmod, 0 AS typndims,
                 0 AS typnotnull, 0 AS typcollation, NULL AS typdefault, NULL AS description,
                 NULL AS relkind, NULL AS elem_type FROM t".into()
        }
        _ if compact.starts_with("select c.relname") && relation(&compact, "pg_catalog", "pg_attribute") => {
            values.extend([catalog_filter(&compact, "c.oid", bound),
                catalog_filter(&compact, "c.relnamespace", bound)]);
            format!("{TABLES}{COLUMNS}
             SELECT name AS relname, oid AS attrelid, col AS attname, type_oid AS atttypid,
                 ordinal AS attnum, CASE type_oid WHEN 20 THEN 8 WHEN 701 THEN 8 ELSE -1 END AS attlen,
                 -1 AS atttypmod, 0 AS attndims, required OR pk AS attnotnull,
                 default_value IS NOT NULL AS atthasdef, default_value AS def_value,
                 0 AS attisdropped, '' AS attidentity, '' AS attgenerated,
                 0 AS attcollation, NULL AS description
             FROM cols WHERE oid = coalesce(?, oid) AND coalesce(?, 2200) = 2200
             ORDER BY name, ordinal")
        }
        _ if compact.starts_with("select c.oid") && relation(&compact, "pg_catalog", "pg_constraint") => {
            values.push(catalog_filter(&compact, "t.oid", bound));
            format!("{TABLES}{COLUMNS}
             SELECT 100000000 + oid AS oid, name || '_pkey' AS conname, 2200 AS connamespace,
                 'p' AS contype, oid AS conrelid, 0 AS confrelid, 0 AS conindid,
                 0 AS condeferrable, 0 AS condeferred, 1 AS convalidated, 0 AS conislocal,
                 name AS tabrelname, 0 AS refnamespace, NULL AS description,
                 '{{' || group_concat(ordinal, ',') || '}}' AS conkey
             FROM (SELECT * FROM cols WHERE pk > 0 AND oid = coalesce(?, oid) ORDER BY oid, pk)
             GROUP BY oid, name")
        }
        _ if compact.starts_with("select c.oid") && relation(&compact, "pg_catalog", "pg_class") => {
            values.extend([table_filter(&compact, bound),
                catalog_filter(&compact, "c.relnamespace", bound)]);
            format!("{TABLES}
             SELECT oid, name AS relname, 2200 AS relnamespace, 0 AS reltype,
                  10 AS relowner, 0 AS relam, 0 AS reltablespace, 0 AS reltuples, 0 AS relpages,
                  0 AS relhasindex, 0 AS relhassubclass, 'p' AS relpersistence,
                  CASE type WHEN 'view' THEN 'v' ELSE 'r' END AS relkind,
                  0 AS relispartition, 0 AS relrowsecurity, 0 AS relforcerowsecurity,
                  NULL AS description, NULL AS partition_expr, NULL AS partition_key
             FROM k WHERE name = coalesce(?, name) AND coalesce(?, 2200) = 2200 ORDER BY name")
        }
        _ => return None,
    };
    Some(CatalogQuery {
        sql: query,
        params: values,
    })
}

fn relation(sql: &str, schema: &str, name: &str) -> bool {
    sql.starts_with("select ")
        && (sql.contains(&format!(" from {schema}.{name} "))
            || sql.ends_with(&format!(" from {schema}.{name}"))
            || (schema == "pg_catalog"
                && (sql.contains(&format!(" from {name} "))
                    || sql.ends_with(&format!(" from {name}")))))
}

fn table_filter(sql: &str, bound: &[Value]) -> Value {
    for field in ["relname", "table_name"] {
        let value = catalog_filter(sql, field, bound);
        if !matches!(value, Value::Null) {
            return value;
        }
    }
    Value::Null
}

fn catalog_filter(sql: &str, column: &str, bound: &[Value]) -> Value {
    filter(sql, column, "=", bound)
}

fn filter(sql: &str, column: &str, operator: &str, bound: &[Value]) -> Value {
    let pattern = format!(
        r"\b{}\s*{}\s*\$(\d+)\b",
        regex_lite::escape(column),
        operator
    );
    regex_lite::Regex::new(&pattern)
        .ok()
        .and_then(|re| re.captures(sql))
        .and_then(|captures| captures.get(1)?.as_str().parse::<usize>().ok())
        .and_then(|n| n.checked_sub(1))
        .and_then(|n| bound.get(n))
        .cloned()
        .unwrap_or(Value::Null)
}
