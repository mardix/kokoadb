//! Builds UTC metric summaries and compacts retained history inside the reaper transaction.

use libsql::Connection;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct RollupPolicy {
    pub enabled: bool,
    pub raw_days: u64,
    pub daily_days: u64,
    pub monthly_days: u64,
}

impl Default for RollupPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            raw_days: 90,
            daily_days: 730,
            monthly_days: 1825,
        }
    }
}

fn rollup_error(error: libsql::Error) -> AppError {
    AppError::Internal(format!("metric rollup maintenance failed: {error}"))
}

async fn first_bucket(conn: &Connection, sql: &str, bind: &str) -> AppResult<Option<String>> {
    let mut rows = conn
        .query(sql, libsql::params![bind])
        .await
        .map_err(rollup_error)?;
    match rows.next().await.map_err(rollup_error)? {
        Some(row) => row.get(0).map_err(rollup_error),
        None => Ok(None),
    }
}

async fn summarize_raw(conn: &Connection, day: &str, kind: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO __kdb_metric_rollups
         SELECT ?, ?, event, coalesce(tenant_id, ''), count(*), sum(value), min(value), max(value)
         FROM __kdb_metric_events WHERE ts >= ? AND ts < date(?, '+1 day')
         GROUP BY event, coalesce(tenant_id, '')
         ON CONFLICT(kind, bucket, event, tenant) DO UPDATE SET
            hits = hits + excluded.hits, sum_value = sum_value + excluded.sum_value,
            min_value = min(min_value, excluded.min_value),
            max_value = max(max_value, excluded.max_value)",
        libsql::params![kind, day, day, day],
    )
    .await
    .map_err(rollup_error)?;
    Ok(())
}

async fn clear_live_day(conn: &Connection, day: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM __kdb_metric_rollups WHERE kind = 'live' AND bucket = ?",
        [day],
    )
    .await
    .map_err(rollup_error)?;
    conn.execute("DELETE FROM __kdb_metric_rollup_dirty WHERE day = ?", [day])
        .await
        .map_err(rollup_error)?;
    Ok(())
}

async fn set_progress(conn: &Connection, key: &str, day: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO __kdb_metric_rollup_progress VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET day = max(day, excluded.day)",
        libsql::params![key, day],
    )
    .await
    .map_err(rollup_error)?;
    Ok(())
}

pub async fn maintain(conn: &Connection, policy: RollupPolicy) -> AppResult<(u64, bool)> {
    if !policy.enabled {
        return Ok((0, false));
    }

    let mut deleted = 0;
    // Live summaries can be rebuilt from raw rows. Only compaction needs to
    // trigger replication on its own.
    let mut changed = false;
    let raw_cutoff = format!("-{} days", policy.raw_days);
    if policy.raw_days > 0 {
        if let Some(day) = first_bucket(
            conn,
            "SELECT substr(ts, 1, 10) FROM __kdb_metric_events WHERE ts < date('now', ?)
             ORDER BY ts LIMIT 1",
            &raw_cutoff,
        )
        .await?
        {
            summarize_raw(conn, &day, "daily").await?;
            clear_live_day(conn, &day).await?;
            deleted = conn
                .execute(
                    "DELETE FROM __kdb_metric_events WHERE ts >= ? AND ts < date(?, '+1 day')",
                    libsql::params![day.as_str(), day.as_str()],
                )
                .await
                .map_err(rollup_error)?;
            changed = true;
        }
    }

    let live_from = if policy.raw_days == 0 {
        "-999999 days"
    } else {
        &raw_cutoff
    };
    if let Some(day) = first_bucket(
        conn,
        "SELECT day FROM __kdb_metric_rollup_dirty
         WHERE day >= date('now', ?) AND day < date('now') ORDER BY day LIMIT 1",
        live_from,
    )
    .await?
    {
        clear_live_day(conn, &day).await?;
        summarize_raw(conn, &day, "live").await?;
    }

    if let Some(day) = first_bucket(conn,
        "SELECT substr(ts, 1, 10) FROM __kdb_metric_events
         WHERE ts >= max(date('now', ?), coalesce(
             (SELECT date(day, '+1 day') FROM __kdb_metric_rollup_progress WHERE key = 'backfill'), ''))
           AND ts < date('now') ORDER BY ts LIMIT 1", live_from).await?
    {
        clear_live_day(conn, &day).await?;
        summarize_raw(conn, &day, "live").await?;
        set_progress(conn, "backfill", &day).await?;
    }

    if policy.daily_days > 0 {
        if let Some(month) = first_bucket(
            conn,
            "SELECT substr(bucket, 1, 7) || '-01' FROM __kdb_metric_rollups
             WHERE kind = 'daily' AND bucket < date('now', ?, 'start of month')
             ORDER BY bucket LIMIT 1",
            &format!("-{} days", policy.daily_days),
        )
        .await?
        {
            conn.execute(
                "INSERT INTO __kdb_metric_rollups
                 SELECT 'monthly', ?, event, tenant, sum(hits), sum(sum_value), min(min_value), max(max_value)
                 FROM __kdb_metric_rollups WHERE kind = 'daily' AND bucket >= ? AND bucket < date(?, '+1 month')
                 GROUP BY event, tenant
                 ON CONFLICT(kind, bucket, event, tenant) DO UPDATE SET
                    hits = hits + excluded.hits, sum_value = sum_value + excluded.sum_value,
                    min_value = min(min_value, excluded.min_value),
                    max_value = max(max_value, excluded.max_value)",
                libsql::params![month.as_str(), month.as_str(), month.as_str()],
            ).await.map_err(rollup_error)?;
            conn.execute(
                "DELETE FROM __kdb_metric_rollups WHERE kind = 'daily' AND bucket >= ? AND bucket < date(?, '+1 month')",
                libsql::params![month.as_str(), month.as_str()],
            ).await.map_err(rollup_error)?;
            changed = true;
        }
    }

    if policy.monthly_days > 0 {
        if let Some(month) = first_bucket(
            conn,
            "SELECT bucket FROM __kdb_metric_rollups
             WHERE kind = 'monthly' AND bucket < date('now', ?, 'start of month')
             ORDER BY bucket LIMIT 1",
            &format!("-{} days", policy.monthly_days),
        )
        .await?
        {
            conn.execute(
                "DELETE FROM __kdb_metric_rollups WHERE kind = 'monthly' AND bucket = ?",
                [month.as_str()],
            )
            .await
            .map_err(rollup_error)?;
            set_progress(conn, "expired_month", &month).await?;
            changed = true;
        }
    }
    Ok((deleted, changed))
}
