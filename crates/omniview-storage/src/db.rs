use omniview_core::AppError;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const V001_INIT_SQL: &str = include_str!("../migrations/V001__init.sql");
const V002_READING_VIEW_STATE_SQL: &str =
    include_str!("../migrations/V002__reading_view_state.sql");
const V003_IDENTITY_HARDENING_SQL: &str =
    include_str!("../migrations/V003__identity_hardening.sql");
const V004_READING_ORDER_SQL: &str = include_str!("../migrations/V004__reading_order.sql");
const V005_BOOKMARK_CARRY_SQL: &str = include_str!("../migrations/V005__bookmark_carry.sql");
const V006_BOOKMARK_REVIEW_BASIS_SQL: &str =
    include_str!("../migrations/V006__bookmark_review_basis.sql");
const V007_NOTES_CANVAS_SQL: &str = include_str!("../migrations/V007__notes_canvas.sql");
const V008_NOTES_SYNC_HYGIENE_SQL: &str =
    include_str!("../migrations/V008__notes_sync_hygiene.sql");

/// Highest schema version this build understands. A database stamped with a
/// newer version is refused rather than silently opened (and possibly
/// corrupted) by older code.
pub const LATEST_SCHEMA_VERSION: i64 = 8;

const MIGRATIONS: &[(i64, &str)] = &[
    (1, V001_INIT_SQL),
    (2, V002_READING_VIEW_STATE_SQL),
    (3, V003_IDENTITY_HARDENING_SQL),
    (4, V004_READING_ORDER_SQL),
    (5, V005_BOOKMARK_CARRY_SQL),
    (6, V006_BOOKMARK_REVIEW_BASIS_SQL),
    (7, V007_NOTES_CANVAS_SQL),
    (8, V008_NOTES_SYNC_HYGIENE_SQL),
];

/// Opens the primary read-write SQLite connection, enforces mandatory PRAGMAs, and applies forward-only migrations.
pub fn open_and_migrate(db_path: &Path) -> Result<Connection, AppError> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::internal(format!("create db dir: {e}")))?;
    }

    let mut conn =
        Connection::open(db_path).map_err(|e| AppError::internal(format!("sqlite open: {e}")))?;
    apply_and_verify_pragmas(&conn)?;
    run_migrations(&mut conn, db_path)?;
    Ok(conn)
}

/// Opens a dedicated read-only SQLite connection for the WAL reader pool and verifies `query_only = ON`.
pub fn open_readonly(db_path: &Path) -> Result<Connection, AppError> {
    let conn = Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| AppError::internal(format!("sqlite open readonly: {e}")))?;
    apply_and_verify_readonly_pragmas(&conn)?;
    Ok(conn)
}

fn apply_and_verify_readonly_pragmas(conn: &Connection) -> Result<(), AppError> {
    conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| AppError::internal(format!("set readonly pragmas: {e}")))?;

    let query_only: i64 = conn
        .query_row("PRAGMA query_only;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify query_only: {e}")))?;
    let fk: i64 = conn
        .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify readonly foreign_keys: {e}")))?;
    let timeout: i64 = conn
        .query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify readonly busy_timeout: {e}")))?;

    if query_only != 1 || fk != 1 || timeout != 5000 {
        return Err(AppError::internal(format!(
            "readonly pragma verification failed: query_only={query_only}, fk={fk}, busy_timeout={timeout}"
        )));
    }
    Ok(())
}

fn apply_and_verify_pragmas(conn: &Connection) -> Result<(), AppError> {
    let journal_mode: String = conn
        .query_row("PRAGMA journal_mode = WAL;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("pragma journal_mode: {e}")))?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        return Err(AppError::internal(format!(
            "expected WAL journal_mode, got {journal_mode}"
        )));
    }

    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| AppError::internal(format!("set pragmas: {e}")))?;

    let fk: i64 = conn
        .query_row("PRAGMA foreign_keys;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify foreign_keys: {e}")))?;
    // synchronous: 0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA. Verify it actually took.
    let synchronous: i64 = conn
        .query_row("PRAGMA synchronous;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify synchronous: {e}")))?;
    let timeout: i64 = conn
        .query_row("PRAGMA busy_timeout;", [], |row| row.get(0))
        .map_err(|e| AppError::internal(format!("verify busy_timeout: {e}")))?;

    if fk != 1 || synchronous != 1 || timeout != 5000 {
        return Err(AppError::internal(format!(
            "pragma verification failed: fk={fk}, synchronous={synchronous}, busy_timeout={timeout}"
        )));
    }
    Ok(())
}

fn integrity_check_pragma(conn: &Connection, pragma: &str) -> Result<(), AppError> {
    let mut stmt = conn
        .prepare(pragma)
        .map_err(|e| AppError::internal(format!("{pragma} prepare: {e}")))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| AppError::internal(format!("{pragma}: {e}")))?;
    for row in rows {
        let message = row.map_err(|e| AppError::internal(format!("{pragma} row: {e}")))?;
        if !message.eq_ignore_ascii_case("ok") {
            return Err(AppError::internal(format!(
                "database {pragma} failed: {message}"
            )));
        }
    }
    // Foreign-key violations are not covered by integrity_check/quick_check.
    let fk_violation: Option<String> = conn
        .query_row("PRAGMA foreign_key_check;", [], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .map_err(|e| AppError::internal(format!("foreign_key_check: {e}")))?;
    if let Some(table) = fk_violation {
        return Err(AppError::internal(format!(
            "database foreign_key_check failed in table {table}"
        )));
    }
    Ok(())
}

fn integrity_check(conn: &Connection) -> Result<(), AppError> {
    integrity_check_pragma(conn, "PRAGMA integrity_check;")
}

fn quick_check(conn: &Connection) -> Result<(), AppError> {
    integrity_check_pragma(conn, "PRAGMA quick_check;")
}

/// File-level backup taken before applying pending migrations to an existing
/// database. Uses `VACUUM INTO` so WAL content is included consistently.
/// Failure aborts the migration: upgrading without a backup is not attempted.
fn backup_before_migration(
    conn: &Connection,
    db_path: &Path,
    from_version: i64,
) -> Result<PathBuf, AppError> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let file_name = db_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "omniview.db".to_string());
    let backup_path = db_path.with_file_name(format!(
        "{file_name}.pre-v{LATEST_SCHEMA_VERSION}-from-v{from_version}-{stamp}.bak"
    ));
    // VACUUM INTO refuses to overwrite; the timestamped name is fresh. The
    // path is bound as a parameter, never interpolated.
    conn.execute("VACUUM INTO ?1;", [backup_path.to_string_lossy().as_ref()])
        .map_err(|e| AppError::internal(format!("pre-migration backup failed: {e}")))?;
    Ok(backup_path)
}

fn run_migrations(conn: &mut Connection, db_path: &Path) -> Result<(), AppError> {
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version     INTEGER PRIMARY KEY,
            applied_at  INTEGER NOT NULL
        );",
        [],
    )
    .map_err(|e| AppError::internal(format!("create schema_migrations: {e}")))?;

    // Version lookup errors are fatal, never swallowed as "not applied".
    let current_version: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations;",
            [],
            |row| row.get(0),
        )
        .map_err(|e| AppError::internal(format!("read schema version: {e}")))?;

    if current_version > LATEST_SCHEMA_VERSION {
        return Err(AppError::internal(format!(
            "database schema version {current_version} is newer than supported {LATEST_SCHEMA_VERSION}; refusing to open"
        )));
    }
    if current_version < 0 {
        return Err(AppError::internal("database schema version is invalid"));
    }

    let pending: Vec<&(i64, &str)> = MIGRATIONS
        .iter()
        .filter(|(version, _)| *version > current_version)
        .collect();
    if pending.is_empty() {
        quick_check(conn)?;
        return Ok(());
    }

    // Existing database (not a fresh create): verify integrity, then back up
    // before touching the schema. Fresh databases need neither.
    let user_table_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';",
            [],
            |row| row.get(0),
        )
        .map_err(|e| AppError::internal(format!("count tables: {e}")))?;
    // schema_migrations alone means a fresh database.
    let is_existing = current_version > 0 || user_table_count > 1;
    if is_existing {
        integrity_check(conn)?;
        backup_before_migration(conn, db_path, current_version)?;
    }

    // All pending migrations plus their version rows commit or roll back as
    // one transaction; a crash mid-upgrade leaves the old schema intact.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| AppError::internal(format!("begin migration transaction: {e}")))?;
    for (version, sql) in &pending {
        // V002 historically may already be present without a version row
        // (column added by an older build); skip re-adding it.
        if *version == 2 && column_exists(&tx, "reading_states", "view_state_json")? {
            // fall through to version registration only
        } else {
            tx.execute_batch(sql)
                .map_err(|e| AppError::internal(format!("apply V{version:03}: {e}")))?;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        tx.execute(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2);",
            rusqlite::params![version, now],
        )
        .map_err(|e| AppError::internal(format!("record V{version:03}: {e}")))?;
    }
    tx.commit()
        .map_err(|e| AppError::internal(format!("commit migrations: {e}")))?;

    integrity_check(conn)?;
    prune_old_backups(db_path);
    Ok(())
}

/// Keeps the two newest pre-migration backups next to the database; older
/// ones are removed so upgrades do not accumulate files without bound.
fn prune_old_backups(db_path: &Path) {
    let Some(parent) = db_path.parent() else {
        return;
    };
    let file_name = db_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let prefix = format!("{file_name}.pre-v");
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    let mut backups: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|path| {
            path.file_name()
                .map(|n| {
                    let name = n.to_string_lossy();
                    name.starts_with(&prefix) && name.ends_with(".bak")
                })
                .unwrap_or(false)
        })
        .collect();
    backups.sort();
    while backups.len() > 2 {
        let oldest = backups.remove(0);
        let _ = std::fs::remove_file(oldest);
    }
}

fn column_exists(conn: &Connection, table: &str, column: &str) -> Result<bool, AppError> {
    // `table` is a compile-time constant at every call site.
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table});"))
        .map_err(|e| AppError::internal(format!("pragma table_info: {e}")))?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| AppError::internal(format!("read table_info: {e}")))?;
    for name in names {
        let name = name.map_err(|e| AppError::internal(format!("col name: {e}")))?;
        if name.eq_ignore_ascii_case(column) {
            return Ok(true);
        }
    }
    Ok(false)
}
