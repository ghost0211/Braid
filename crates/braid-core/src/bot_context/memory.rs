//! Safe per-Bot `MEMORY.md` storage under `<data_dir>/bots/<canonical_bot_id>/MEMORY.md`.
//!
//! Security & durability invariants:
//! - Only accepts validated canonical Bot IDs (`[A-Za-z0-9][A-Za-z0-9_-]{0,63}`); rejects
//!   empty strings, path separators, `.`/`..`, control characters, and Windows reserved names.
//! - Inspects `data_dir`, `bots/`, `<bot_id>/`, and `MEMORY.md` with `symlink_metadata` and
//!   handle-level identity verification, rejecting symlinks, Windows reparse points
//!   (`FILE_ATTRIBUTE_REPARSE_POINT`), abnormal hardlinks (`nlink > 1` on Unix and
//!   `nNumberOfLinks > 1` via `GetFileInformationByHandle` on Windows), non-regular files
//!   (directories, FIFOs, devices), TOCTOU file identity swaps ([`FileIdentity`]), and any
//!   canonical path escape.
//! - Missing `MEMORY.md` returns empty content (`""`) and [`BOT_EMPTY_MEMORY_REVISION`] without
//!   creating files or directories. Permission/IO failures and invalid UTF-8 decoding errors
//!   always fail explicitly and are never treated as empty or overwritten.
//! - Enforces [`BOT_MAX_MEMORY_BYTES`] (16 KiB UTF-8) strictly without silent truncation and
//!   rejects recognized secrets before touching disk.
//! - Serializes writes per `(data_dir, bot_id)`, creates an exclusive (`create_new(true)`)
//!   temporary file in the target directory, `sync_all`s it, re-verifies the current on-disk
//!   revision before atomic replacement, and cleans up the temp file on any error or conflict.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Weak};
use std::time::UNIX_EPOCH;

use braid_protocol::{
    BOT_EMPTY_MEMORY_REVISION, BOT_MAX_MEMORY_BYTES, BotMemory, BotMemorySaveInput,
};
use braid_store::DataPaths;
use parking_lot::Mutex as SyncMutex;
use sha2::{Digest, Sha256};
use ulid::Ulid;

use crate::bot_context::error::{BotContextError, BotContextResult};
use crate::bot_context::secrets::ensure_no_secrets;
use crate::support::{now_ms, path_starts_with, paths_equal, strip_windows_verbatim};

/// Fixed directory name under `DataPaths::data_dir()` holding all Bot memory directories.
pub const BOT_MEMORY_DIR_NAME: &str = "bots";

/// Fixed Markdown filename inside `<data_dir>/bots/<canonical_bot_id>/`.
pub const BOT_MEMORY_FILE_NAME: &str = "MEMORY.md";

/// Maximum length of a canonical Bot ID accepted for memory directory derivation.
pub const BOT_MAX_CANONICAL_ID_BYTES: usize = 64;

/// Cross-platform stable file identity used to detect TOCTOU replacement between path
/// inspection, file handle opening, and pre-replace re-verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileIdentity {
    /// POSIX `(dev, ino)` device and inode tuple.
    Unix { dev: u64, ino: u64 },
    /// Windows NTFS/ReFS `(volume_serial, index_high, index_low)` tuple reported by
    /// `GetFileInformationByHandle`.
    Windows {
        volume_serial: u32,
        index_high: u32,
        index_low: u32,
    },
}

impl FileIdentity {
    /// Returns `true` iff `self` and `other` identify the exact same underlying file object.
    pub const fn matches(self, other: Self) -> bool {
        match (self, other) {
            (Self::Unix { dev: d1, ino: i1 }, Self::Unix { dev: d2, ino: i2 }) => {
                d1 == d2 && i1 == i2
            }
            (
                Self::Windows {
                    volume_serial: v1,
                    index_high: h1,
                    index_low: l1,
                },
                Self::Windows {
                    volume_serial: v2,
                    index_high: h2,
                    index_low: l2,
                },
            ) => v1 == v2 && h1 == h2 && l1 == l2,
            _ => false,
        }
    }
}

/// Platform-independent projection of Win32 `BY_HANDLE_FILE_INFORMATION` fields needed for
/// handle-level reparse point, regular-file, hardlink, and identity checks.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct WindowsHandleFileInfo {
    pub file_attributes: u32,
    pub volume_serial: u32,
    pub number_of_links: u32,
    pub index_high: u32,
    pub index_low: u32,
}

#[cfg(windows)]
const WIN_FILE_ATTRIBUTE_REPARSE_POINT: u32 =
    windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
#[cfg(not(windows))]
#[allow(dead_code)]
const WIN_FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

#[cfg(windows)]
const WIN_FILE_ATTRIBUTE_DIRECTORY: u32 =
    windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;
#[cfg(not(windows))]
#[allow(dead_code)]
const WIN_FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;

#[cfg(windows)]
const WIN_FILE_ATTRIBUTE_DEVICE: u32 =
    windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DEVICE;
#[cfg(not(windows))]
#[allow(dead_code)]
const WIN_FILE_ATTRIBUTE_DEVICE: u32 = 0x0040;

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const fn windows_attributes_is_reparse_point(file_attributes: u32) -> bool {
    (file_attributes & WIN_FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) const fn windows_has_abnormal_hardlink_count(number_of_links: u32) -> bool {
    number_of_links > 1
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn verify_windows_handle_file_info(
    info: WindowsHandleFileInfo,
) -> BotContextResult<FileIdentity> {
    if windows_attributes_is_reparse_point(info.file_attributes) {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must not be a symlink or reparse point".to_owned(),
        });
    }
    if (info.file_attributes & WIN_FILE_ATTRIBUTE_DIRECTORY) != 0
        || (info.file_attributes & WIN_FILE_ATTRIBUTE_DEVICE) != 0
    {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must be a regular file".to_owned(),
        });
    }
    if windows_has_abnormal_hardlink_count(info.number_of_links) {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must not have multiple hardlinks (nlink > 1)".to_owned(),
        });
    }
    Ok(FileIdentity::Windows {
        volume_serial: info.volume_serial,
        index_high: info.index_high,
        index_low: info.index_low,
    })
}

fn same_optional_file_identity(a: Option<FileIdentity>, b: Option<FileIdentity>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(left), Some(right)) => left.matches(right),
        _ => false,
    }
}

struct ValidatedMemoryRead {
    memory: BotMemory,
    identity: Option<FileIdentity>,
}

const WINDOWS_RESERVED_DEVICE_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

type LockMap = HashMap<(PathBuf, String), Weak<SyncMutex<()>>>;

static BOT_MEMORY_LOCKS: LazyLock<SyncMutex<LockMap>> =
    LazyLock::new(|| SyncMutex::new(HashMap::new()));

/// Computes the lowercase SHA-256 hexadecimal digest of UTF-8 `text`.
///
/// For `""`, returns [`BOT_EMPTY_MEMORY_REVISION`].
pub fn compute_sha256_hex(text: &str) -> String {
    compute_sha256_hex_bytes(text.as_bytes())
}

pub(crate) fn compute_sha256_hex_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_lower(&digest)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Validates that `bot_id` is a canonical, filesystem-safe identifier suitable for
/// `<data_dir>/bots/<bot_id>/MEMORY.md`.
///
/// Rejects empty strings, leading/trailing whitespace, path separators (`/` and `\`),
/// dots (`.` / `..`), control characters, non-ASCII characters, Windows reserved device names,
/// and strings longer than [`BOT_MAX_CANONICAL_ID_BYTES`].
pub fn validate_canonical_bot_id(bot_id: &str) -> BotContextResult<&str> {
    if bot_id.is_empty() {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id must not be empty".to_owned(),
        });
    }
    if bot_id.len() > BOT_MAX_CANONICAL_ID_BYTES {
        return Err(BotContextError::InvalidBotId {
            detail: format!("bot_id exceeds {BOT_MAX_CANONICAL_ID_BYTES} bytes"),
        });
    }
    if bot_id.contains('/') || bot_id.contains('\\') || bot_id.contains("..") {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id must not contain path separators or traversal segments".to_owned(),
        });
    }
    if bot_id.bytes().any(|b| b.is_ascii_control()) {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id must not contain control characters".to_owned(),
        });
    }
    let bytes = bot_id.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id must start with an ASCII letter or digit".to_owned(),
        });
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
    {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id may only contain ASCII letters, digits, '-' and '_'".to_owned(),
        });
    }
    let lower = bot_id.to_ascii_lowercase();
    if WINDOWS_RESERVED_DEVICE_NAMES.contains(&lower.as_str()) {
        return Err(BotContextError::InvalidBotId {
            detail: "bot_id must not be a reserved Windows device name".to_owned(),
        });
    }
    Ok(bot_id)
}

fn normalize_revision_hex(raw: &str) -> BotContextResult<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(BotContextError::ValidationFailed {
            field: "expected_revision",
            detail: "expected_revision must be a 64-character SHA-256 hex digest".to_owned(),
        });
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let lb = left.as_bytes();
    let rb = right.as_bytes();
    if lb.len() != rb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (a, b) in lb.iter().zip(rb.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Pure filesystem service for reading, atomically saving, and clearing per-Bot `MEMORY.md`.
///
/// Independent of SQLite repositories; callers pass `DataPaths::data_dir()` and canonical
/// `BotId`s resolved from storage.
#[derive(Debug, Clone)]
pub struct BotMemoryStore {
    data_dir: PathBuf,
}

impl BotMemoryStore {
    /// Creates a memory store rooted at `data_dir`.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    /// Creates a memory store backed by Braid's [`DataPaths`].
    pub fn from_data_paths(paths: &DataPaths) -> Self {
        Self::new(paths.data_dir().to_path_buf())
    }

    /// Returns the configured data directory root.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Computes the fixed path `<data_dir>/bots/<canonical_bot_id>/MEMORY.md` after validating `bot_id`.
    pub fn resolved_memory_path(&self, bot_id: &str) -> BotContextResult<PathBuf> {
        let canonical_id = validate_canonical_bot_id(bot_id)?;
        Ok(self
            .data_dir
            .join(BOT_MEMORY_DIR_NAME)
            .join(canonical_id)
            .join(BOT_MEMORY_FILE_NAME))
    }

    /// Reads `<data_dir>/bots/<bot_id>/MEMORY.md` safely without creating or mutating files.
    ///
    /// - Missing file or missing parent directories return empty Markdown (`""`) and
    ///   [`BOT_EMPTY_MEMORY_REVISION`].
    /// - Symlinks, Windows reparse points, abnormal Unix hardlinks (`nlink > 1`), non-regular
    ///   files, path escapes, invalid UTF-8 bytes, oversized files (> 16 KiB), and I/O or
    ///   permission errors always return explicit errors.
    pub fn read(&self, bot_id: &str) -> BotContextResult<BotMemory> {
        let canonical_id = validate_canonical_bot_id(bot_id)?;
        self.read_validated(canonical_id)
    }

    /// Reads only the current SHA-256 hex revision of `MEMORY.md` without exposing its body.
    pub fn read_revision(&self, bot_id: &str) -> BotContextResult<String> {
        Ok(self.read(bot_id)?.revision)
    }

    /// Atomically saves or clears (`markdown == ""`) `<data_dir>/bots/<bot_id>/MEMORY.md`
    /// with optimistic concurrency verification (`expected_revision`).
    ///
    /// - Rejects content exceeding [`BOT_MAX_MEMORY_BYTES`] (never silently truncates).
    /// - Rejects recognized secrets before touching disk.
    /// - Serializes concurrent writes per `(data_dir, bot_id)`.
    /// - Re-checks current on-disk revision right before atomic replacement; external edits
    ///   fail with [`BotContextError::MemoryConflict`] while leaving both on-disk content and
    ///   the caller's draft intact.
    pub fn save(&self, input: &BotMemorySaveInput) -> BotContextResult<BotMemory> {
        self.save_with_pre_replace_hook(input, None)
    }

    /// Explicitly clears `<data_dir>/bots/<bot_id>/MEMORY.md` by atomically writing `""`.
    pub fn clear(&self, bot_id: &str, expected_revision: &str) -> BotContextResult<BotMemory> {
        let input = BotMemorySaveInput {
            bot_id: bot_id.to_owned(),
            markdown: String::new(),
            expected_revision: expected_revision.to_owned(),
        };
        self.save(&input)
    }

    pub(crate) fn save_with_pre_replace_hook(
        &self,
        input: &BotMemorySaveInput,
        pre_replace_hook: Option<&dyn Fn()>,
    ) -> BotContextResult<BotMemory> {
        let canonical_id = validate_canonical_bot_id(&input.bot_id)?;
        let expected_revision = normalize_revision_hex(&input.expected_revision)?;

        if input.markdown.len() > BOT_MAX_MEMORY_BYTES {
            return Err(BotContextError::ByteLimitExceeded {
                field: "memory",
                actual_bytes: input.markdown.len(),
                max_bytes: BOT_MAX_MEMORY_BYTES,
            });
        }

        ensure_no_secrets(&input.markdown, "memory")?;

        let lock = acquire_bot_lock(&self.data_dir, canonical_id);
        let _guard = lock.lock();

        // 1. Validate existing parent chain and verify optimistic concurrency before creating anything.
        let current = self.read_validated_with_identity(canonical_id)?;
        if !constant_time_eq(&current.memory.revision, &expected_revision) {
            return Err(BotContextError::MemoryConflict {
                expected_revision,
                actual_revision: current.memory.revision,
            });
        }

        // 2. Ensure `<data_dir>/bots/<bot_id>` exists safely without following symlinks/reparse points.
        let bot_dir = self.ensure_safe_bot_dir(canonical_id)?;
        let memory_path = bot_dir.join(BOT_MEMORY_FILE_NAME);

        // 3. Create an exclusive temporary file in the same directory so rename is atomic on the
        //    same filesystem mount and failures never clobber the previous `MEMORY.md`.
        let temp_name = format!(".{BOT_MEMORY_FILE_NAME}.tmp-{}", Ulid::generate());
        let temp_path = bot_dir.join(temp_name);
        let mut temp_guard = TempFileGuard::new(temp_path.clone());

        {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts
                .open(&temp_path)
                .map_err(|source| BotContextError::MemoryIo {
                    operation: "create_temp",
                    kind: source.kind(),
                    source,
                })?;
            file.write_all(input.markdown.as_bytes())
                .map_err(|source| BotContextError::MemoryIo {
                    operation: "write_temp",
                    kind: source.kind(),
                    source,
                })?;
            file.sync_all()
                .map_err(|source| BotContextError::MemoryIo {
                    operation: "sync_temp",
                    kind: source.kind(),
                    source,
                })?;
        }

        if let Some(hook) = pre_replace_hook {
            hook();
        }

        // 4. Re-verify parent chain, target file safety, on-disk revision, and stable file
        //    identity immediately before atomic replacement to catch concurrent edits or TOCTOU swaps.
        let rechecked = self.read_validated_with_identity(canonical_id)?;
        if !constant_time_eq(&rechecked.memory.revision, &expected_revision) {
            return Err(BotContextError::MemoryConflict {
                expected_revision,
                actual_revision: rechecked.memory.revision,
            });
        }
        if !same_optional_file_identity(current.identity, rechecked.identity) {
            return Err(BotContextError::InvalidMemoryPath {
                detail: "MEMORY.md changed file identity before atomic replacement".to_owned(),
            });
        }

        // 5. Atomic replace within the same directory.
        fs::rename(&temp_path, &memory_path).map_err(|source| BotContextError::MemoryIo {
            operation: "atomic_replace",
            kind: source.kind(),
            source,
        })?;
        temp_guard.disarm();
        sync_parent_dir(&bot_dir);

        let updated_at = fs::symlink_metadata(&memory_path)
            .ok()
            .and_then(|meta| metadata_modified_ms(&meta))
            .or_else(|| Some(now_ms()));

        let revision = compute_sha256_hex(&input.markdown);
        Ok(BotMemory {
            bot_id: canonical_id.to_owned(),
            markdown: input.markdown.clone(),
            revision,
            byte_len: input.markdown.len() as u32,
            updated_at,
        })
    }

    fn read_validated(&self, canonical_id: &str) -> BotContextResult<BotMemory> {
        Ok(self.read_validated_with_identity(canonical_id)?.memory)
    }

    fn read_validated_with_identity(
        &self,
        canonical_id: &str,
    ) -> BotContextResult<ValidatedMemoryRead> {
        let Some(canon_data_dir) = inspect_existing_dir(&self.data_dir, None, "data_dir")? else {
            return Ok(ValidatedMemoryRead {
                memory: empty_memory(canonical_id),
                identity: None,
            });
        };

        let bots_dir = self.data_dir.join(BOT_MEMORY_DIR_NAME);
        let Some(canon_bots_dir) = inspect_existing_dir(
            &bots_dir,
            Some((&canon_data_dir, BOT_MEMORY_DIR_NAME)),
            "bots",
        )?
        else {
            return Ok(ValidatedMemoryRead {
                memory: empty_memory(canonical_id),
                identity: None,
            });
        };

        let bot_dir = bots_dir.join(canonical_id);
        let Some(canon_bot_dir) = inspect_existing_dir(
            &bot_dir,
            Some((&canon_bots_dir, canonical_id)),
            "bot directory",
        )?
        else {
            return Ok(ValidatedMemoryRead {
                memory: empty_memory(canonical_id),
                identity: None,
            });
        };

        let memory_path = bot_dir.join(BOT_MEMORY_FILE_NAME);
        let link_meta = match fs::symlink_metadata(&memory_path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return Ok(ValidatedMemoryRead {
                    memory: empty_memory(canonical_id),
                    identity: None,
                });
            }
            Err(source) => {
                return Err(BotContextError::MemoryIo {
                    operation: "stat_memory",
                    kind: source.kind(),
                    source,
                });
            }
        };

        let pre_open_identity = inspect_pre_open_memory_identity(&memory_path, &link_meta)?;

        let canon_memory = fs::canonicalize(&memory_path)
            .map(strip_windows_verbatim)
            .map_err(|source| BotContextError::MemoryIo {
                operation: "canonicalize_memory",
                kind: source.kind(),
                source,
            })?;
        let expected_memory = canon_bot_dir.join(BOT_MEMORY_FILE_NAME);
        if !path_starts_with(&canon_memory, &canon_bot_dir)
            || !paths_equal(&canon_memory, &expected_memory)
        {
            return Err(BotContextError::InvalidMemoryPath {
                detail: "MEMORY.md resolves outside its canonical bot directory".to_owned(),
            });
        }

        let file = open_memory_file_for_read(&memory_path)?;
        let opened_meta = file
            .metadata()
            .map_err(|source| BotContextError::MemoryIo {
                operation: "fstat_memory",
                kind: source.kind(),
                source,
            })?;
        let opened_identity = inspect_opened_memory_identity(&file, &opened_meta)?;
        if !pre_open_identity.matches(opened_identity) {
            return Err(BotContextError::InvalidMemoryPath {
                detail: "MEMORY.md changed identity while opening".to_owned(),
            });
        }

        let mut raw = Vec::new();
        file.take((BOT_MAX_MEMORY_BYTES + 1) as u64)
            .read_to_end(&mut raw)
            .map_err(|source| BotContextError::MemoryIo {
                operation: "read_memory",
                kind: source.kind(),
                source,
            })?;

        if raw.len() > BOT_MAX_MEMORY_BYTES {
            let reported = usize::try_from(opened_meta.len()).unwrap_or(raw.len());
            return Err(BotContextError::ByteLimitExceeded {
                field: "memory",
                actual_bytes: reported.max(raw.len()),
                max_bytes: BOT_MAX_MEMORY_BYTES,
            });
        }

        let markdown = String::from_utf8(raw).map_err(|_| BotContextError::MemoryDecodeFailed)?;
        let revision = compute_sha256_hex(&markdown);
        let byte_len = markdown.len() as u32;
        let updated_at = metadata_modified_ms(&opened_meta);

        Ok(ValidatedMemoryRead {
            memory: BotMemory {
                bot_id: canonical_id.to_owned(),
                markdown,
                revision,
                byte_len,
                updated_at,
            },
            identity: Some(opened_identity),
        })
    }

    fn ensure_safe_bot_dir(&self, canonical_id: &str) -> BotContextResult<PathBuf> {
        let canon_data_dir = match inspect_existing_dir(&self.data_dir, None, "data_dir")? {
            Some(dir) => dir,
            None => {
                fs::create_dir_all(&self.data_dir).map_err(|source| BotContextError::MemoryIo {
                    operation: "create_data_dir",
                    kind: source.kind(),
                    source,
                })?;
                inspect_existing_dir(&self.data_dir, None, "data_dir")?.ok_or_else(|| {
                    BotContextError::InvalidMemoryPath {
                        detail: "data_dir disappeared immediately after creation".to_owned(),
                    }
                })?
            }
        };

        let bots_dir = self.data_dir.join(BOT_MEMORY_DIR_NAME);
        let canon_bots_dir = ensure_child_dir(&bots_dir, &canon_data_dir, BOT_MEMORY_DIR_NAME)?;

        let bot_dir = bots_dir.join(canonical_id);
        let _canon_bot_dir = ensure_child_dir(&bot_dir, &canon_bots_dir, canonical_id)?;

        Ok(bot_dir)
    }
}

fn ensure_child_dir(
    child_path: &Path,
    canon_parent: &Path,
    child_name: &str,
) -> BotContextResult<PathBuf> {
    if let Some(existing) =
        inspect_existing_dir(child_path, Some((canon_parent, child_name)), child_name)?
    {
        return Ok(existing);
    }

    match fs::create_dir(child_path) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(source) => {
            return Err(BotContextError::MemoryIo {
                operation: "create_dir",
                kind: source.kind(),
                source,
            });
        }
    }

    inspect_existing_dir(child_path, Some((canon_parent, child_name)), child_name)?.ok_or_else(
        || BotContextError::InvalidMemoryPath {
            detail: format!("directory '{child_name}' disappeared immediately after creation"),
        },
    )
}

fn inspect_existing_dir(
    path: &Path,
    expected_parent: Option<(&Path, &str)>,
    label: &str,
) -> BotContextResult<Option<PathBuf>> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(source) => {
            return Err(BotContextError::MemoryIo {
                operation: "stat_dir",
                kind: source.kind(),
                source,
            });
        }
    };

    if meta.file_type().is_symlink() || is_windows_reparse_point(&meta) {
        return Err(BotContextError::InvalidMemoryPath {
            detail: format!("{label} must not be a symlink or reparse point"),
        });
    }
    if !meta.file_type().is_dir() {
        return Err(BotContextError::InvalidMemoryPath {
            detail: format!("{label} must be a directory"),
        });
    }

    let canon = fs::canonicalize(path)
        .map(strip_windows_verbatim)
        .map_err(|source| BotContextError::MemoryIo {
            operation: "canonicalize_dir",
            kind: source.kind(),
            source,
        })?;

    if let Some((canon_parent, expected_name)) = expected_parent {
        let expected = canon_parent.join(expected_name);
        if !path_starts_with(&canon, canon_parent) || !paths_equal(&canon, &expected) {
            return Err(BotContextError::InvalidMemoryPath {
                detail: format!("{label} resolves outside its canonical parent directory"),
            });
        }
    }

    Ok(Some(canon))
}

fn verify_regular_memory_metadata(meta: &fs::Metadata) -> BotContextResult<()> {
    if meta.file_type().is_symlink() || is_windows_reparse_point(meta) {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must not be a symlink or reparse point".to_owned(),
        });
    }
    if !meta.file_type().is_file() {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must be a regular file".to_owned(),
        });
    }
    #[cfg(unix)]
    if unix_has_abnormal_hardlink_count(meta) {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "MEMORY.md must not have multiple hardlinks (nlink > 1)".to_owned(),
        });
    }
    Ok(())
}

fn empty_memory(bot_id: &str) -> BotMemory {
    BotMemory {
        bot_id: bot_id.to_owned(),
        markdown: String::new(),
        revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
        byte_len: 0,
        updated_at: None,
    }
}

fn acquire_bot_lock(data_dir: &Path, bot_id: &str) -> Arc<SyncMutex<()>> {
    let normalized_root = canonicalize_lock_root(data_dir);
    let key = (normalized_root, bot_id.to_owned());

    let mut map = BOT_MEMORY_LOCKS.lock();
    if let Some(existing) = map.get(&key).and_then(Weak::upgrade) {
        return existing;
    }
    if map.len() > 64 {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    let lock = Arc::new(SyncMutex::new(()));
    map.insert(key, Arc::downgrade(&lock));
    lock
}

/// Resolves a stable canonical root path for lock-keying even when `data_dir` has not been
/// created yet (canonicalizing the nearest existing ancestor so concurrent first-time writers
/// always contend on the same lock key on platforms with symlinked temp roots such as macOS).
fn canonicalize_lock_root(data_dir: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(data_dir) {
        return strip_windows_verbatim(canon);
    }

    let mut existing = data_dir.to_path_buf();
    let mut tail = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name().map(|s| s.to_os_string()) else {
            break;
        };
        let Some(parent) = existing.parent() else {
            break;
        };
        tail.push(name);
        existing = parent.to_path_buf();
    }

    let mut resolved = fs::canonicalize(&existing)
        .map(strip_windows_verbatim)
        .unwrap_or_else(|_| strip_windows_verbatim(existing));
    for segment in tail.into_iter().rev() {
        resolved.push(segment);
    }
    resolved
}

fn metadata_modified_ms(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()
        .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
        .and_then(|dur| i64::try_from(dur.as_millis()).ok())
}

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[cfg(windows)]
fn is_windows_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    windows_attributes_is_reparse_point(meta.file_attributes())
}

#[cfg(not(windows))]
fn is_windows_reparse_point(_meta: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn unix_has_abnormal_hardlink_count(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.nlink() > 1
}

#[cfg(unix)]
fn inspect_pre_open_memory_identity(
    _path: &Path,
    link_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    verify_regular_memory_metadata(link_meta)?;
    Ok(FileIdentity::Unix {
        dev: link_meta.dev(),
        ino: link_meta.ino(),
    })
}

#[cfg(unix)]
fn open_memory_file_for_read(path: &Path) -> BotContextResult<File> {
    File::open(path).map_err(|source| BotContextError::MemoryIo {
        operation: "open_memory",
        kind: source.kind(),
        source,
    })
}

#[cfg(unix)]
fn inspect_opened_memory_identity(
    _file: &File,
    opened_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    verify_regular_memory_metadata(opened_meta)?;
    Ok(FileIdentity::Unix {
        dev: opened_meta.dev(),
        ino: opened_meta.ino(),
    })
}

#[cfg(windows)]
fn inspect_pre_open_memory_identity(
    path: &Path,
    link_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    };

    verify_regular_memory_metadata(link_meta)?;

    let probe = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|source| {
            if source.kind() == ErrorKind::NotFound {
                BotContextError::InvalidMemoryPath {
                    detail: "MEMORY.md disappeared during safety check".to_owned(),
                }
            } else {
                BotContextError::MemoryIo {
                    operation: "stat_memory",
                    kind: source.kind(),
                    source,
                }
            }
        })?;
    let info = windows_query_handle_info(&probe)?;
    verify_windows_handle_file_info(info)
}

#[cfg(windows)]
fn open_memory_file_for_read(path: &Path) -> BotContextResult<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|source| BotContextError::MemoryIo {
            operation: "open_memory",
            kind: source.kind(),
            source,
        })
}

#[cfg(windows)]
fn inspect_opened_memory_identity(
    file: &File,
    opened_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    verify_regular_memory_metadata(opened_meta)?;
    let info = windows_query_handle_info(file)?;
    verify_windows_handle_file_info(info)
}

#[cfg(windows)]
fn windows_query_handle_info(file: &File) -> BotContextResult<WindowsHandleFileInfo> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let handle: HANDLE = file.as_raw_handle();
    // SAFETY: `handle` is an open Win32 file handle owned by `file` for the duration of this
    // call, and `info` is a properly aligned, writable `BY_HANDLE_FILE_INFORMATION` struct.
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        return Err(BotContextError::InvalidMemoryPath {
            detail: "failed to verify MEMORY.md handle attributes and identity on Windows"
                .to_owned(),
        });
    }

    Ok(WindowsHandleFileInfo {
        file_attributes: info.dwFileAttributes,
        volume_serial: info.dwVolumeSerialNumber,
        number_of_links: info.nNumberOfLinks,
        index_high: info.nFileIndexHigh,
        index_low: info.nFileIndexLow,
    })
}

#[cfg(not(any(unix, windows)))]
fn inspect_pre_open_memory_identity(
    _path: &Path,
    _link_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    Err(BotContextError::InvalidMemoryPath {
        detail: "unsupported platform for safe MEMORY.md identity verification".to_owned(),
    })
}

#[cfg(not(any(unix, windows)))]
fn open_memory_file_for_read(_path: &Path) -> BotContextResult<File> {
    Err(BotContextError::InvalidMemoryPath {
        detail: "unsupported platform for safe MEMORY.md opening".to_owned(),
    })
}

#[cfg(not(any(unix, windows)))]
fn inspect_opened_memory_identity(
    _file: &File,
    _opened_meta: &fs::Metadata,
) -> BotContextResult<FileIdentity> {
    Err(BotContextError::InvalidMemoryPath {
        detail: "unsupported platform for safe MEMORY.md identity verification".to_owned(),
    })
}

#[cfg(unix)]
fn sync_parent_dir(dir: &Path) {
    if let Ok(handle) = File::open(dir) {
        let _ = handle.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent_dir(_dir: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_identity_matches_unix_and_windows_variants_strictly() {
        let u1 = FileIdentity::Unix { dev: 10, ino: 200 };
        let u2 = FileIdentity::Unix { dev: 10, ino: 200 };
        let u_diff_dev = FileIdentity::Unix { dev: 11, ino: 200 };
        let u_diff_ino = FileIdentity::Unix { dev: 10, ino: 201 };

        assert!(u1.matches(u2));
        assert!(!u1.matches(u_diff_dev));
        assert!(!u1.matches(u_diff_ino));

        let w1 = FileIdentity::Windows {
            volume_serial: 0xABCD_1234,
            index_high: 0x0001_0000,
            index_low: 0x0000_0042,
        };
        let w2 = FileIdentity::Windows {
            volume_serial: 0xABCD_1234,
            index_high: 0x0001_0000,
            index_low: 0x0000_0042,
        };
        let w_diff_vol = FileIdentity::Windows {
            volume_serial: 0xABCD_1235,
            index_high: 0x0001_0000,
            index_low: 0x0000_0042,
        };
        let w_diff_hi = FileIdentity::Windows {
            volume_serial: 0xABCD_1234,
            index_high: 0x0001_0001,
            index_low: 0x0000_0042,
        };
        let w_diff_lo = FileIdentity::Windows {
            volume_serial: 0xABCD_1234,
            index_high: 0x0001_0000,
            index_low: 0x0000_0043,
        };

        assert!(w1.matches(w2));
        assert!(!w1.matches(w_diff_vol));
        assert!(!w1.matches(w_diff_hi));
        assert!(!w1.matches(w_diff_lo));
        assert!(!u1.matches(w1));

        assert!(same_optional_file_identity(None, None));
        assert!(same_optional_file_identity(Some(w1), Some(w2)));
        assert!(!same_optional_file_identity(None, Some(w1)));
        assert!(!same_optional_file_identity(Some(w1), None));
        assert!(!same_optional_file_identity(Some(w1), Some(w_diff_lo)));
    }

    #[test]
    fn windows_handle_info_validation_detects_reparse_points_hardlinks_and_non_regular_files() {
        let regular_attrs: u32 = 0x0020; // FILE_ATTRIBUTE_ARCHIVE
        assert!(!windows_attributes_is_reparse_point(regular_attrs));
        assert!(windows_attributes_is_reparse_point(
            regular_attrs | WIN_FILE_ATTRIBUTE_REPARSE_POINT
        ));

        assert!(!windows_has_abnormal_hardlink_count(0));
        assert!(!windows_has_abnormal_hardlink_count(1));
        assert!(windows_has_abnormal_hardlink_count(2));
        assert!(windows_has_abnormal_hardlink_count(10));

        // 1. Clean single-link regular NTFS file succeeds and returns exact FileIdentity.
        let clean = WindowsHandleFileInfo {
            file_attributes: regular_attrs,
            volume_serial: 0x1122_3344,
            number_of_links: 1,
            index_high: 0x5566_7788,
            index_low: 0x99AA_BBCC,
        };
        let identity = verify_windows_handle_file_info(clean).expect("regular NTFS file allowed");
        assert_eq!(
            identity,
            FileIdentity::Windows {
                volume_serial: 0x1122_3344,
                index_high: 0x5566_7788,
                index_low: 0x99AA_BBCC,
            }
        );

        // 2. NTFS hardlink (nNumberOfLinks > 1) rejected with InvalidMemoryPath.
        let hardlinked = WindowsHandleFileInfo {
            number_of_links: 2,
            ..clean
        };
        let hardlink_err = verify_windows_handle_file_info(hardlinked).unwrap_err();
        assert!(
            matches!(hardlink_err, BotContextError::InvalidMemoryPath { .. }),
            "expected InvalidMemoryPath for hardlinked NTFS file, got {hardlink_err:?}"
        );

        // 3. Handle-level FILE_ATTRIBUTE_REPARSE_POINT rejected with InvalidMemoryPath.
        let reparse = WindowsHandleFileInfo {
            file_attributes: regular_attrs | WIN_FILE_ATTRIBUTE_REPARSE_POINT,
            ..clean
        };
        let reparse_err = verify_windows_handle_file_info(reparse).unwrap_err();
        assert!(
            matches!(reparse_err, BotContextError::InvalidMemoryPath { .. }),
            "expected InvalidMemoryPath for Windows reparse point, got {reparse_err:?}"
        );

        // 4. Directory and device attributes rejected with InvalidMemoryPath.
        let dir_info = WindowsHandleFileInfo {
            file_attributes: WIN_FILE_ATTRIBUTE_DIRECTORY,
            ..clean
        };
        assert!(matches!(
            verify_windows_handle_file_info(dir_info),
            Err(BotContextError::InvalidMemoryPath { .. })
        ));

        let dev_info = WindowsHandleFileInfo {
            file_attributes: WIN_FILE_ATTRIBUTE_DEVICE,
            ..clean
        };
        assert!(matches!(
            verify_windows_handle_file_info(dev_info),
            Err(BotContextError::InvalidMemoryPath { .. })
        ));
    }
}
