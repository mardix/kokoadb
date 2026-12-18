//! Storage abstraction modules for local and s3 backends.

pub mod auto_index;
pub(crate) mod access;
pub mod backup;
pub mod db_path;
pub mod local;
pub mod manager;
pub mod metric_rollups;
pub mod reaper;
pub mod s3_wal;
pub mod schema;
pub(crate) mod streams;
pub mod system_catalog;
