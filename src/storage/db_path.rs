//! Validation and normalization of `db_path` into a safe on-disk sqlite file path.

use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
};

use crate::error::{AppError, AppResult};

pub async fn local_file_size(path: &Path) -> AppResult<Option<u64>> {
    match tokio::fs::metadata(path).await {
        Ok(meta) => Ok(meta.is_file().then(|| meta.len())),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(AppError::Internal(format!("failed to read db metadata: {err}"))),
    }
}

/// Sum file lengths under the configured data root without following nested symlinks.
pub(super) async fn local_directory_size(root: &Path) -> std::io::Result<u64> {
    let mut pending = vec![root.to_path_buf()];
    let mut total = 0u64;
    while let Some(dir) = pending.pop() {
        let mut entries = match tokio::fs::read_dir(dir).await {
            Ok(entries) => entries,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        };
        while let Some(entry) = entries.next_entry().await? {
            let metadata = match entry.metadata().await {
                Ok(metadata) => metadata,
                Err(err) if err.kind() == ErrorKind::NotFound => continue,
                Err(err) => return Err(err),
            };
            if metadata.is_dir() {
                pending.push(entry.path());
            } else if metadata.is_file() {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    Ok(total)
}

pub fn resolve_db_file(base_path: &str, db_path: &str) -> AppResult<(String, PathBuf)> {
    let normalized = normalize_db_path(db_path)?;

    let mut out = PathBuf::from(base_path);
    let mut parts = normalized.split('/').peekable();

    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            out.push(format!("{}.db", part));
        } else {
            out.push(part);
        }
    }

    Ok((normalized, out))
}

fn normalize_db_path(input: &str) -> AppResult<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("db_path is required".to_string()));
    }

    if trimmed.starts_with('/') || trimmed.contains('\\') || trimmed.contains("..") {
        return Err(AppError::BadRequest("invalid db_path".to_string()));
    }

    let mut segments = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            return Err(AppError::BadRequest("invalid db_path".to_string()));
        }
        if !seg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
        {
            return Err(AppError::BadRequest(format!(
                "invalid db_path segment: {seg}"
            )));
        }
        segments.push(seg.to_string());
    }

    Ok(segments.join("/"))
}
