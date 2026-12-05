//! Emits internal service events to stderr and the system catalog.

use std::{fmt::Display, io::Write};

use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};

use crate::storage::system_catalog::{SystemCatalog, SystemDbEventRecord};

pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| info.payload().downcast_ref::<&str>().copied())
            .unwrap_or("non-string panic payload");
        stderr_event(
            "service.panic",
            "error",
            None,
            message,
            Some(json!({
                "location": info.location().map(ToString::to_string),
                "thread": std::thread::current().name()
            })),
        );
        previous(info);
    }));
}

fn stderr_event(
    event: &str,
    level: &str,
    db: Option<&str>,
    message: &str,
    metadata: Option<Value>,
) {
    let entry = json!({
        "ts": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        "event": event,
        "level": level,
        "db": db,
        "message": message,
        "metadata": metadata,
    });
    let _ = writeln!(std::io::stderr().lock(), "{entry}");
}

pub async fn record(
    catalog: Option<&SystemCatalog>,
    event: &str,
    level: &str,
    db: Option<&str>,
    message: impl Display,
) {
    let message = message.to_string();
    // A large error should not turn into an unbounded catalog entry.
    let message = match message.char_indices().nth(4096) {
        Some((end, _)) => format!("{}...", &message[..end]),
        None => message,
    };
    stderr_event(event, level, db, &message, None);
    if let Some(catalog) = catalog {
        let record = SystemDbEventRecord {
            db: db.map(str::to_owned),
            event: event.to_owned(),
            level: level.to_owned(),
            message: Some(message),
            metadata: None,
        };
        if let Err(err) = catalog.insert_event(&record).await {
            stderr_event(
                "system_catalog.log_write_failed",
                "error",
                db,
                &err.to_string(),
                None,
            );
        }
    }
}

pub async fn error(
    catalog: Option<&SystemCatalog>,
    event: &str,
    db: Option<&str>,
    error: impl Display,
) {
    record(catalog, event, "error", db, error).await;
}
