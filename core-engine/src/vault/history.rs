// Copyright 2026 Frobbly Foundation
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! Local-first note version history stored under `<vault>/.skillweaver/history/`.
//!
//! Uses a custom `SWHST001` binary pack codec with full UTF-8 keyframes, content
//! deduplication references, bounded record lengths, valid-prefix tail recovery,
//! atomic compaction, cross-process `vault.lock` coordination, and crash-recoverable
//! rename/delete journaling. History I/O stays lazily off the vault startup path.

use super::paths::{ensure_md_ext, normalize_rel_path};
use crate::fs_util::{
    create_exclusive_sibling_temp, publish_staged_temp_durable, rename_with_transient_retry,
    sync_parent_dir, write_atomic_durable, write_atomic_durable_detailed, DurablePublishOutcome,
    OwnedTempGuard,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const HISTORY_SUBDIR: &str = ".skillweaver/history";
const VAULT_META_DIR: &str = ".skillweaver";
const CONFIG_FILE_NAME: &str = "config.json";
const RETENTION_FILE_NAME: &str = "retention.json";
const INDEX_FILE_NAME: &str = "index.json";
const JOURNAL_FILE_NAME: &str = "journal.json";
const PRUNE_TXN_FILE_NAME: &str = "prune-txn.json";
const LOCK_FILE_NAME: &str = "vault.lock";
const GITIGNORE_FILE_NAME: &str = ".gitignore";
const GITIGNORE_BLOCK_BEGIN: &str = "# >>> Skillweaver managed history ignore >>>";
const GITIGNORE_BLOCK_END: &str = "# <<< Skillweaver managed history ignore <<<";

const SWHST_MAGIC: &[u8; 8] = b"SWHST001";
const SWHST_VERSION_V1: u16 = 1;
const SWHST_VERSION_V2: u16 = 2;
const SWHST_ENDIAN_LITTLE: u8 = 1;
const SWHST_HEADER_LEN: usize = 24;
const ENCODING_UTF8_FULL: u8 = 1;
const FLAG_EXPLICIT_CHECKPOINT: u8 = 0x01;
const FLAG_DEDUP_REF: u8 = 0x02;
const RECORD_META_LEN: usize = 36;
const RECORD_CHECKSUM_LEN: usize = 8;
const MIN_RECORD_BODY_LEN: usize = RECORD_META_LEN + RECORD_CHECKSUM_LEN;
const MAX_FORMAT_V2_PACK_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_RECORDS_PER_PACK: usize = 100_000;
const FULL_SCAN_FAST_THRESHOLD: u64 = 512 * 1024;
const STREAM_BUF_LEN: usize = 64 * 1024;
const PER_NOTE_SIZE_WARN: &str =
    "Older versions of this note were removed because its history reached the 4 MB size limit.";
const VAULT_SIZE_WARN: &str =
    "Older versions in this folder were removed because folder history reached the 250 MB size limit.";
const RETENTION_UNREADABLE_WARN: &str =
    "Skillweaver could not read how many old versions to keep. Nothing was deleted. Choose a number again in Settings, History & Storage.";
const CONFIG_UNREADABLE_WARN: &str =
    "Version history is off, because its settings could not be read. Turn it on again in Settings, History & Storage.";
const HISTORY_DIR_BLOCKED_WARN: &str =
    "Version history is off, because its folder could not be opened.";

pub const VALID_RETENTION_LIMITS: [usize; 4] = [10, 25, 50, 100];

pub const MAX_SNAPSHOTS_PER_NOTE: usize = 10;
pub const MAX_BYTES_PER_NOTE: u64 = 4 * 1024 * 1024;
pub const MAX_VAULT_HISTORY_BYTES: u64 = 250 * 1024 * 1024;
pub const MAX_RECORD_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
pub const TOMBSTONE_RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1000;
pub const AUTO_COALESCE_WINDOW_MS: u64 = 3 * 60 * 1000;

const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(3);

static NEXT_ID_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HistoryTrigger {
    AutoSave,
    ManualSave,
    PreAiEdit,
    McpWrite,
    WikilinkRewrite,
    PreRestore,
    ExternalReload,
    PreDelete,
}

impl HistoryTrigger {
    fn to_u8(self) -> u8 {
        match self {
            Self::AutoSave => 1,
            Self::ManualSave => 2,
            Self::PreAiEdit => 3,
            Self::McpWrite => 4,
            Self::WikilinkRewrite => 5,
            Self::PreRestore => 6,
            Self::ExternalReload => 7,
            Self::PreDelete => 8,
        }
    }

    fn from_u8(val: u8) -> Option<Self> {
        match val {
            1 => Some(Self::AutoSave),
            2 => Some(Self::ManualSave),
            3 => Some(Self::PreAiEdit),
            4 => Some(Self::McpWrite),
            5 => Some(Self::WikilinkRewrite),
            6 => Some(Self::PreRestore),
            7 => Some(Self::ExternalReload),
            8 => Some(Self::PreDelete),
            _ => None,
        }
    }

    pub fn is_explicit_checkpoint(self) -> bool {
        matches!(
            self,
            Self::ManualSave | Self::PreAiEdit | Self::PreRestore | Self::PreDelete
        )
    }

    pub fn is_strong_checkpoint(self) -> bool {
        matches!(self, Self::PreAiEdit | Self::PreRestore | Self::PreDelete)
    }

    pub fn is_coalesce_trigger(self) -> bool {
        matches!(self, Self::AutoSave | Self::McpWrite)
    }

    pub fn from_wire(raw: Option<&str>) -> (Self, HistoryRequirement) {
        match raw.map(str::trim).unwrap_or("auto") {
            "manual" => (Self::ManualSave, HistoryRequirement::BestEffort),
            "ai" => (Self::PreAiEdit, HistoryRequirement::BestEffort),
            "ai_rollback" => (Self::PreAiEdit, HistoryRequirement::RequiredRollback),
            "restore" => (Self::PreRestore, HistoryRequirement::RequiredRollback),
            _ => (Self::AutoSave, HistoryRequirement::BestEffort),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryRequirement {
    BestEffort,
    RequiredRollback,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HistoryRetentionLimits {
    pub max_snapshots_per_note: usize,
    pub max_bytes_per_note: u64,
    pub max_vault_bytes: u64,
    pub tombstone_retention_ms: u64,
    pub coalesce_window_ms: u64,
}

impl Default for HistoryRetentionLimits {
    fn default() -> Self {
        Self {
            max_snapshots_per_note: MAX_SNAPSHOTS_PER_NOTE,
            max_bytes_per_note: MAX_BYTES_PER_NOTE,
            max_vault_bytes: MAX_VAULT_HISTORY_BYTES,
            tombstone_retention_ms: TOMBSTONE_RETENTION_MS,
            coalesce_window_ms: AUTO_COALESCE_WINDOW_MS,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct ConfigFileOnDisk {
    enabled: bool,
    share_in_git: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct RetentionFileOnDisk {
    version: u32,
    max_versions: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum RetentionReadState {
    Valid(Option<usize>),
    DefaultLimit,
    MissingWithV2Packs(String),
    Broken(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct VaultHistoryConfig {
    pub enabled: bool,
    pub share_in_git: bool,
    pub max_versions: Option<usize>,
    pub retention_broken: bool,
    pub history_bytes: u64,
    pub warning: Option<String>,
    #[serde(skip)]
    pub(crate) config_error: bool,
}

impl Default for VaultHistoryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            share_in_git: false,
            max_versions: Some(MAX_SNAPSHOTS_PER_NOTE),
            retention_broken: false,
            history_bytes: 0,
            warning: None,
            config_error: false,
        }
    }
}

impl VaultHistoryConfig {
    pub fn is_config_error(&self) -> bool {
        self.config_error
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistoryRetentionPreview {
    pub max_versions: Option<usize>,
    pub versions_to_delete: usize,
    pub notes_affected: usize,
    pub history_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistoryRetentionUpdateOutcome {
    pub config: VaultHistoryConfig,
    pub deleted_versions: usize,
    pub notes_updated: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum NoteHistoryStatus {
    Active,
    Deleted { deleted_at_ms: u64 },
    Ambiguous { reason: String, recorded_at_ms: u64 },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteHistoryEntry {
    pub note_id: String,
    pub rel_path: String,
    pub status: NoteHistoryStatus,
    pub last_updated_ms: u64,
    pub last_content_hash: Option<String>,
    pub last_trigger: Option<HistoryTrigger>,
    pub auto_window_start_ms: Option<u64>,
    pub auto_window_last_ms: Option<u64>,
    #[serde(default)]
    pub auto_window_record_id: Option<u64>,
    pub snapshot_count: usize,
    pub pack_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
struct HistoryIndex {
    version: u32,
    entries: Vec<NoteHistoryEntry>,
}

impl Default for HistoryIndex {
    fn default() -> Self {
        Self {
            version: 1,
            entries: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PendingJournalOp {
    Rename {
        pairs: Vec<(String, String)>,
        recorded_at_ms: u64,
    },
    Delete {
        rel_paths: Vec<String>,
        recorded_at_ms: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistoryVersionMeta {
    pub record_id: u64,
    pub timestamp_ms: u64,
    pub trigger: HistoryTrigger,
    pub content_hash: String,
    pub byte_len: usize,
    pub explicit: bool,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteHistoryList {
    pub note_id: Option<String>,
    pub rel_path: String,
    pub enabled: bool,
    pub share_in_git: bool,
    pub versions: Vec<HistoryVersionMeta>,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeletedNoteHistoryItem {
    pub note_id: String,
    pub last_rel_path: String,
    pub status: NoteHistoryStatus,
    pub deleted_at_ms: u64,
    pub last_updated_ms: u64,
    pub snapshot_count: usize,
    pub pack_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HistorySnapshotContent {
    pub note_id: String,
    pub record_id: u64,
    pub timestamp_ms: u64,
    pub trigger: HistoryTrigger,
    pub content_hash: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RestoreHistoryOutcome {
    pub rel_path: String,
    pub content_hash: String,
    pub created_new: bool,
    pub sidecar_error: Option<String>,
    pub publish_warning: Option<String>,
    pub history_warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PurgeHistoryOutcome {
    pub removed_packs: usize,
    pub removed_bytes: u64,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExternalReloadOutcome {
    pub captured: bool,
    pub disabled: bool,
    pub warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureOutcome {
    Captured {
        note_id: String,
        record_id: u64,
        deduplicated: bool,
        warning: Option<String>,
    },
    Coalesced,
    Disabled,
    SkippedOverCap(String),
}

#[derive(Debug, Clone)]
struct DecodedPackRecord {
    record_id: u64,
    timestamp_ms: u64,
    trigger: HistoryTrigger,
    flags: u8,
    content_hash: u64,
    original_len: u32,
    ref_record_id: Option<u64>,
    text: Option<String>,
}

#[derive(Debug)]
struct PackReadResult {
    records: Vec<DecodedPackRecord>,
}

#[derive(Debug)]
enum PackError {
    UnsupportedVersion(u16),
    CorruptHeader(String),
    Io(std::io::Error),
}

impl std::fmt::Display for PackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedVersion(v) => {
                write!(f, "Unsupported history pack version {v}")
            }
            Self::CorruptHeader(msg) => write!(f, "Corrupt history pack header: {msg}"),
            Self::Io(err) => write!(f, "History pack I/O error: {err}"),
        }
    }
}

#[derive(Debug, Clone)]
struct CoalesceEntry {
    pack_path: PathBuf,
    pack_stamp: (u128, u64),
    window_start_ms: u64,
    last_trigger: HistoryTrigger,
    last_saved_hash: String,
}

#[derive(Debug, Clone)]
struct PackRecordMeta {
    record_id: u64,
    timestamp_ms: u64,
    trigger: HistoryTrigger,
    flags: u8,
    content_hash: u64,
    original_len: u32,
    ref_record_id: Option<u64>,
    frame_offset: u64,
    frame_len: u64,
    payload_offset: u64,
    payload_len: u32,
}

impl HasEvictionMeta for PackRecordMeta {
    fn record_id(&self) -> u64 {
        self.record_id
    }
    fn timestamp_ms(&self) -> u64 {
        self.timestamp_ms
    }
    fn trigger(&self) -> HistoryTrigger {
        self.trigger
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PackScanMode {
    FullVerify,
    FastMetaVerifyTail,
}

#[derive(Debug)]
struct PackMetaScanResult {
    version: u16,
    records: Vec<PackRecordMeta>,
    valid_prefix_len: u64,
    truncated_tail: bool,
}

#[derive(Default)]
struct VaultHistoryMemState {
    config: Option<VaultHistoryConfig>,
    config_stamp: Option<(u128, u64)>,
    retention_stamp: Option<(u128, u64)>,
    index_stamp: Option<(u128, u64)>,
    case_sensitive: Option<bool>,
    coalesce: HashMap<String, CoalesceEntry>,
}

struct InProcessGate {
    held: Mutex<bool>,
    cvar: Condvar,
}

#[derive(Clone, Copy)]
struct PackFormatCacheEntry {
    len: u64,
    modified: SystemTime,
    version: u16,
}

static HISTORY_MEM_STATE: OnceLock<Mutex<HashMap<PathBuf, VaultHistoryMemState>>> = OnceLock::new();
static PACK_FORMAT_CACHE: OnceLock<
    Mutex<HashMap<PathBuf, HashMap<std::ffi::OsString, PackFormatCacheEntry>>>,
> = OnceLock::new();
#[cfg(test)]
thread_local! {
    static HAS_V2_OPEN_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
static IN_PROCESS_VAULT_GATES: OnceLock<Mutex<HashMap<PathBuf, Arc<InProcessGate>>>> =
    OnceLock::new();

fn pack_format_cache(
) -> &'static Mutex<HashMap<PathBuf, HashMap<std::ffi::OsString, PackFormatCacheEntry>>> {
    PACK_FORMAT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn history_mem_map() -> &'static Mutex<HashMap<PathBuf, VaultHistoryMemState>> {
    HISTORY_MEM_STATE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn in_process_vault_gate(canon_root: &Path) -> Arc<InProcessGate> {
    let map = IN_PROCESS_VAULT_GATES.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(canon_root.to_path_buf()).or_insert_with(|| {
        Arc::new(InProcessGate {
            held: Mutex::new(false),
            cvar: Condvar::new(),
        })
    }))
}

fn file_stamp_metadata(path: &Path) -> Option<(u128, u64)> {
    match fs::metadata(path) {
        Ok(meta) => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            Some((modified, meta.len()))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some((0, 0)),
        Err(_) => None,
    }
}

#[cfg(windows)]
fn file_stamp(path: &Path) -> Option<(u128, u64)> {
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    struct Win32FileAttributeData {
        file_attributes: u32,
        creation_time_low: u32,
        creation_time_high: u32,
        last_access_time_low: u32,
        last_access_time_high: u32,
        last_write_time_low: u32,
        last_write_time_high: u32,
        file_size_high: u32,
        file_size_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileAttributesExW(
            lp_file_name: *const u16,
            f_info_level_id: i32,
            lp_file_information: *mut Win32FileAttributeData,
        ) -> i32;
    }

    const GET_FILE_EX_INFO_STANDARD: i32 = 0;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const WINDOWS_TICK_TO_UNIX_EPOCH: u64 = 116_444_736_000_000_000;

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut data = std::mem::MaybeUninit::<Win32FileAttributeData>::uninit();
    // SAFETY: `wide` is NUL-terminated UTF-16 and `data` points to aligned writable stack storage.
    let ok = unsafe {
        GetFileAttributesExW(wide.as_ptr(), GET_FILE_EX_INFO_STANDARD, data.as_mut_ptr())
    };
    if ok == 0 {
        let kind = std::io::Error::last_os_error().kind();
        return (kind == std::io::ErrorKind::NotFound).then_some((0, 0));
    }
    // SAFETY: `GetFileAttributesExW` succeeded, so all fields of `data` are initialized.
    let data = unsafe { data.assume_init() };
    if (data.file_attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0 {
        return file_stamp_metadata(path);
    }
    let ticks = (u64::from(data.last_write_time_high) << 32) | u64::from(data.last_write_time_low);
    let modified = u128::from(ticks.saturating_sub(WINDOWS_TICK_TO_UNIX_EPOCH)) * 100;
    let len = (u64::from(data.file_size_high) << 32) | u64::from(data.file_size_low);
    Some((modified, len))
}

#[cfg(not(windows))]
fn file_stamp(path: &Path) -> Option<(u128, u64)> {
    file_stamp_metadata(path)
}

pub fn vault_lock_path_for_root(canon_root: &Path) -> PathBuf {
    canon_root.join(VAULT_META_DIR).join(LOCK_FILE_NAME)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn format_hash_hex(hash: u64) -> String {
    format!("{hash:016x}")
}

fn parse_note_id_hex(note_id: &str) -> Result<u64, String> {
    if note_id.len() != 16 || !note_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid history note id: {note_id}"));
    }
    u64::from_str_radix(note_id, 16).map_err(|_| format!("Invalid history note id: {note_id}"))
}

fn allocate_unique_note_id(existing: &[NoteHistoryEntry], rel_path: &str, now_ms: u64) -> String {
    loop {
        let seq = NEXT_ID_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = u64::from(std::process::id());
        let seed = format!("{now_ms}:{pid}:{seq}:{rel_path}");
        let id_u64 = fnv1a_64(seed.as_bytes()).max(1);
        let candidate = format!("{id_u64:016x}");
        if !existing.iter().any(|e| e.note_id == candidate) {
            return candidate;
        }
    }
}

#[allow(dead_code)]
fn allocate_record_id(existing: &[DecodedPackRecord], now_ms: u64) -> u64 {
    let base = existing.iter().map(|r| r.record_id).max().unwrap_or(0);
    let seq = NEXT_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    base.saturating_add(1).max(now_ms ^ seq).max(1)
}

pub fn history_dir_for_root(canon_root: &Path) -> PathBuf {
    canon_root.join(".skillweaver").join("history")
}

fn pack_path(history_dir: &Path, note_id: &str) -> Result<PathBuf, String> {
    let _ = parse_note_id_hex(note_id)?;
    Ok(history_dir.join(format!("{note_id}.swhst")))
}

fn path_lookup_key(rel_path: &str, case_sensitive: bool) -> String {
    if case_sensitive {
        rel_path.to_string()
    } else {
        rel_path.to_lowercase()
    }
}

fn paths_match_for_history(
    canon_root: &Path,
    rel_a: &str,
    rel_b: &str,
    default_case_sensitive: bool,
) -> bool {
    if rel_a == rel_b {
        return true;
    }
    if default_case_sensitive {
        return false;
    }
    if rel_a.to_lowercase() != rel_b.to_lowercase() {
        return false;
    }
    let pa = canon_root.join(rel_a);
    let pb = canon_root.join(rel_b);
    if pa.symlink_metadata().is_ok() && pb.symlink_metadata().is_ok() {
        return crate::fs_util::is_same_file(&pa, &pb).unwrap_or(true);
    }
    true
}

fn detect_case_sensitive(canon_root: &Path, history_dir: &Path) -> bool {
    if let Ok(map) = history_mem_map().lock() {
        if let Some(state) = map.get(canon_root) {
            if let Some(cs) = state.case_sensitive {
                return cs;
            }
        }
    }

    // Probe actual filesystem behavior on all platforms (NTFS supports per-directory case sensitivity).
    let probe_dir = if history_dir.is_dir() {
        history_dir.to_path_buf()
    } else if canon_root.join(VAULT_META_DIR).is_dir() {
        canon_root.join(VAULT_META_DIR)
    } else {
        canon_root.to_path_buf()
    };

    let pid = std::process::id();
    let seq = NEXT_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe_upper = probe_dir.join(format!(".swtmp_CASE_{pid}_{seq}"));
    let probe_lower = probe_dir.join(format!(".swtmp_case_{pid}_{seq}"));
    let detected = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_upper)
    {
        Ok(file) => {
            drop(file);
            let is_cs = !probe_lower.exists();
            let _ = fs::remove_file(&probe_upper);
            is_cs
        }
        Err(_) => cfg!(not(windows)),
    };

    if let Ok(mut map) = history_mem_map().lock() {
        map.entry(canon_root.to_path_buf())
            .or_default()
            .case_sensitive = Some(detected);
    }
    detected
}

fn managed_gitignore_section(share_in_git: bool) -> String {
    if share_in_git {
        format!(
            "{GITIGNORE_BLOCK_BEGIN}\n# Managed by Skillweaver - local history sharing enabled\n*.lock\n*.swtmp-*\njournal.json\n{GITIGNORE_BLOCK_END}\n"
        )
    } else {
        format!(
            "{GITIGNORE_BLOCK_BEGIN}\n# Managed by Skillweaver - keep local version history out of Git\n*\n!.gitignore\n{GITIGNORE_BLOCK_END}\n"
        )
    }
}

fn merge_managed_gitignore(existing: Option<&str>, share_in_git: bool) -> String {
    let managed = managed_gitignore_section(share_in_git);
    let Some(raw) = existing else {
        return managed;
    };

    if let Some(start_idx) = raw.find(GITIGNORE_BLOCK_BEGIN) {
        if let Some(rel_end) = raw[start_idx..].find(GITIGNORE_BLOCK_END) {
            let end_line_start = start_idx + rel_end + GITIGNORE_BLOCK_END.len();
            let after_end = if raw[end_line_start..].starts_with("\r\n") {
                &raw[end_line_start + 2..]
            } else if raw[end_line_start..].starts_with('\n') {
                &raw[end_line_start + 1..]
            } else {
                &raw[end_line_start..]
            };
            let prefix = raw[..start_idx].trim_end_matches(['\r', '\n']);
            let suffix = after_end.trim_start_matches(['\r', '\n']);
            let mut out = String::new();
            if !prefix.is_empty() {
                out.push_str(prefix);
                out.push('\n');
            }
            out.push_str(&managed);
            if !suffix.is_empty() {
                out.push_str(suffix);
                if !suffix.ends_with('\n') {
                    out.push('\n');
                }
            }
            return out;
        }
    }

    // Legacy v1.6.3 migration: preserve any user custom rules while replacing the old Skillweaver block.
    let mut kept_lines: Vec<&str> = Vec::new();
    let lines: Vec<&str> = raw.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed == "# Managed by Skillweaver - local history sharing enabled" {
            i += 1;
            while i < lines.len()
                && matches!(lines[i].trim(), "*.lock" | "*.swtmp-*" | "journal.json")
            {
                i += 1;
            }
            continue;
        }
        if trimmed == "# Managed by Skillweaver - keep local version history out of Git" {
            i += 1;
            while i < lines.len() && matches!(lines[i].trim(), "*" | "!.gitignore") {
                i += 1;
            }
            continue;
        }
        kept_lines.push(lines[i]);
        i += 1;
    }

    let mut out = managed;
    for line in kept_lines {
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn ensure_history_dir_and_gitignore(
    history_dir: &Path,
    config: &VaultHistoryConfig,
) -> Result<(), String> {
    fs::create_dir_all(history_dir)
        .map_err(|e| format!("Failed to create history directory: {e}"))?;
    let gitignore_path = history_dir.join(GITIGNORE_FILE_NAME);
    let existing = match fs::read_to_string(&gitignore_path) {
        Ok(s) => Some(s),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(format!("Failed to read history .gitignore: {err}")),
    };
    let desired = merge_managed_gitignore(existing.as_deref(), config.share_in_git);
    if existing.as_deref() != Some(desired.as_str()) {
        write_atomic_durable(&gitignore_path, desired.as_bytes())
            .map_err(|e| format!("Failed to write history .gitignore: {e}"))?;
    }
    Ok(())
}

fn validate_retention_choice(max_versions: Option<usize>) -> Result<(), String> {
    if let Some(n) = max_versions {
        if !VALID_RETENTION_LIMITS.contains(&n) {
            return Err(format!(
                "Invalid history retention limit {n}. Choose 10, 25, 50, 100, or No limit."
            ));
        }
    }
    Ok(())
}

fn read_pack_header_version_uncached(
    path: &Path,
    header: &mut [u8; SWHST_HEADER_LEN],
) -> Option<u16> {
    #[cfg(test)]
    HAS_V2_OPEN_COUNT.with(|c| c.set(c.get() + 1));
    let mut f = File::open(path).ok()?;
    match f.read_exact(header) {
        Ok(()) => {
            if &header[0..8] == SWHST_MAGIC {
                Some(u16::from_le_bytes([header[8], header[9]]))
            } else {
                Some(0)
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => Some(0),
        Err(_) => None,
    }
}

type FirstLookV1IndexHints = HashMap<String, Option<(String, usize, u64)>>;

fn load_first_look_v1_index_hints(history_dir: &Path) -> Option<FirstLookV1IndexHints> {
    let raw = fs::read_to_string(history_dir.join(INDEX_FILE_NAME)).ok()?;
    let index = serde_json::from_str::<HistoryIndex>(&raw).ok()?;
    if index.version != 1 {
        return None;
    }
    let mut hints: FirstLookV1IndexHints = HashMap::with_capacity(index.entries.len());
    for entry in index.entries {
        let key = entry.note_id.to_ascii_lowercase();
        hints
            .entry(key)
            .and_modify(|slot| *slot = None)
            .or_insert(Some((
                entry.note_id,
                entry.snapshot_count,
                entry.pack_bytes,
            )));
    }
    Some(hints)
}

fn has_any_v2_pack(history_dir: &Path) -> bool {
    let rd = match fs::read_dir(history_dir) {
        Ok(rd) => rd,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return false,
        // When unsure whether extended packs exist, keep everything.
        Err(_) => return true,
    };

    let cached_dir_opt = pack_format_cache()
        .lock()
        .ok()
        .and_then(|map| map.get(history_dir).cloned());
    // On the first look at a folder, trust index.json only to skip opening unambiguous format-1 packs.
    let index_v1_hints = if cached_dir_opt.is_none() {
        load_first_look_v1_index_hints(history_dir)
    } else {
        None
    };
    let mut cached_dir = cached_dir_opt.unwrap_or_default();
    let mut next_cache: HashMap<std::ffi::OsString, PackFormatCacheEntry> = HashMap::new();
    let mut header = [0u8; SWHST_HEADER_LEN];
    let mut found_v2 = false;

    for item in rd {
        let Ok(item) = item else {
            return true;
        };
        let name = item.file_name();
        let path = item.path();
        if path.extension().and_then(|e| e.to_str()) != Some("swhst") {
            continue;
        }
        let Ok(meta) = item.metadata() else {
            return true;
        };
        let len = meta.len();
        let modified = meta.modified().ok();
        let ver = if let Some(mtime) = modified {
            if let Some(entry) = cached_dir.get(&name) {
                if entry.len == len && entry.modified == mtime {
                    next_cache.insert(name, *entry);
                    if entry.version >= SWHST_VERSION_V2 {
                        found_v2 = true;
                    }
                    continue;
                }
            }
            let hinted_v1 = index_v1_hints.as_ref().and_then(|hints| {
                let stem = name.to_str()?.strip_suffix(".swhst")?;
                let (note_id, snapshot_count, pack_bytes) =
                    hints.get(&stem.to_ascii_lowercase())?.as_ref()?;
                if note_id == stem
                    && len == *pack_bytes
                    && len > SWHST_HEADER_LEN as u64
                    && (1..=MAX_SNAPSHOTS_PER_NOTE).contains(snapshot_count)
                    && len <= MAX_BYTES_PER_NOTE
                {
                    Some(SWHST_VERSION_V1)
                } else {
                    None
                }
            });
            match hinted_v1 {
                Some(v) => v,
                None => match read_pack_header_version_uncached(&path, &mut header) {
                    Some(v) => v,
                    // Temporarily unreadable file may be a v2 pack from a sync tool.
                    None => return true,
                },
            }
        } else {
            match read_pack_header_version_uncached(&path, &mut header) {
                Some(v) => v,
                None => return true,
            }
        };
        if let Some(mtime) = modified {
            next_cache.insert(
                name,
                PackFormatCacheEntry {
                    len,
                    modified: mtime,
                    version: ver,
                },
            );
        }
        if ver >= SWHST_VERSION_V2 {
            found_v2 = true;
        }
    }

    if let Ok(mut map) = pack_format_cache().lock() {
        map.insert(history_dir.to_path_buf(), next_cache);
    }
    cached_dir.clear();
    found_v2
}

fn read_retention_from_dir(history_dir: &Path) -> RetentionReadState {
    let path = history_dir.join(RETENTION_FILE_NAME);
    if path.is_dir() {
        return RetentionReadState::Broken(RETENTION_UNREADABLE_WARN.to_string());
    }
    match fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<RetentionFileOnDisk>(&raw) {
            Ok(parsed) if parsed.version == 1 => {
                if validate_retention_choice(parsed.max_versions).is_ok() {
                    RetentionReadState::Valid(parsed.max_versions)
                } else {
                    RetentionReadState::Broken(RETENTION_UNREADABLE_WARN.to_string())
                }
            }
            Ok(_) | Err(_) => RetentionReadState::Broken(RETENTION_UNREADABLE_WARN.to_string()),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if has_any_v2_pack(history_dir) {
                RetentionReadState::MissingWithV2Packs(RETENTION_UNREADABLE_WARN.to_string())
            } else {
                RetentionReadState::DefaultLimit
            }
        }
        Err(_) => RetentionReadState::Broken(RETENTION_UNREADABLE_WARN.to_string()),
    }
}

fn save_retention_to_dir(history_dir: &Path, max_versions: Option<usize>) -> Result<(), String> {
    validate_retention_choice(max_versions)?;
    let cfg = read_config_from_dir(history_dir);
    if cfg.config_error {
        return Err(cfg
            .warning
            .unwrap_or_else(|| CONFIG_UNREADABLE_WARN.to_string()));
    }
    ensure_history_dir_and_gitignore(history_dir, &cfg)?;
    let payload = RetentionFileOnDisk {
        version: 1,
        max_versions,
    };
    let json = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("Failed to serialize history limit file: {e}"))?;
    write_atomic_durable(&history_dir.join(RETENTION_FILE_NAME), json.as_bytes())
        .map_err(|e| format!("Failed to save history limit file: {e}"))
}

fn limits_for_retention_choice(max_versions: Option<usize>) -> HistoryRetentionLimits {
    match max_versions {
        Some(limit) => HistoryRetentionLimits {
            max_snapshots_per_note: limit,
            max_bytes_per_note: MAX_BYTES_PER_NOTE,
            max_vault_bytes: MAX_VAULT_HISTORY_BYTES,
            tombstone_retention_ms: TOMBSTONE_RETENTION_MS,
            coalesce_window_ms: AUTO_COALESCE_WINDOW_MS,
        },
        None => HistoryRetentionLimits {
            max_snapshots_per_note: usize::MAX,
            max_bytes_per_note: u64::MAX,
            max_vault_bytes: u64::MAX,
            tombstone_retention_ms: TOMBSTONE_RETENTION_MS,
            coalesce_window_ms: AUTO_COALESCE_WINDOW_MS,
        },
    }
}

fn resolve_limits_from_state(
    state: &RetentionReadState,
    base_limits: Option<HistoryRetentionLimits>,
) -> (HistoryRetentionLimits, Option<String>) {
    let base = base_limits.unwrap_or_default();
    if let Some(explicit) = base_limits {
        return match state {
            RetentionReadState::MissingWithV2Packs(warn) | RetentionReadState::Broken(warn) => (
                HistoryRetentionLimits {
                    max_snapshots_per_note: usize::MAX,
                    max_bytes_per_note: u64::MAX,
                    max_vault_bytes: u64::MAX,
                    tombstone_retention_ms: explicit.tombstone_retention_ms,
                    coalesce_window_ms: explicit.coalesce_window_ms,
                },
                Some(warn.clone()),
            ),
            RetentionReadState::Valid(_) | RetentionReadState::DefaultLimit => (explicit, None),
        };
    }
    match state {
        RetentionReadState::Valid(None) => (
            HistoryRetentionLimits {
                max_snapshots_per_note: usize::MAX,
                max_bytes_per_note: u64::MAX,
                max_vault_bytes: u64::MAX,
                tombstone_retention_ms: base.tombstone_retention_ms,
                coalesce_window_ms: base.coalesce_window_ms,
            },
            None,
        ),
        RetentionReadState::Valid(Some(limit)) => (
            HistoryRetentionLimits {
                max_snapshots_per_note: *limit,
                max_bytes_per_note: MAX_BYTES_PER_NOTE,
                max_vault_bytes: MAX_VAULT_HISTORY_BYTES,
                tombstone_retention_ms: base.tombstone_retention_ms,
                coalesce_window_ms: base.coalesce_window_ms,
            },
            None,
        ),
        RetentionReadState::DefaultLimit => (base, None),
        RetentionReadState::MissingWithV2Packs(warn) | RetentionReadState::Broken(warn) => (
            HistoryRetentionLimits {
                max_snapshots_per_note: usize::MAX,
                max_bytes_per_note: u64::MAX,
                max_vault_bytes: u64::MAX,
                tombstone_retention_ms: base.tombstone_retention_ms,
                coalesce_window_ms: base.coalesce_window_ms,
            },
            Some(warn.clone()),
        ),
    }
}

pub(crate) fn effective_retention_limits_for_root(
    canon_root: &Path,
) -> (HistoryRetentionLimits, Option<String>) {
    let history_dir = history_dir_for_root(canon_root);
    let state = read_retention_from_dir(&history_dir);
    resolve_limits_from_state(&state, None)
}

fn read_config_file_only(history_dir: &Path) -> (bool, bool, bool, Option<String>) {
    if history_dir.exists() && !history_dir.is_dir() {
        return (
            false,
            false,
            true,
            Some(HISTORY_DIR_BLOCKED_WARN.to_string()),
        );
    }
    let path = history_dir.join(CONFIG_FILE_NAME);
    match fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<ConfigFileOnDisk>(&raw) {
            Ok(cfg) => (cfg.enabled, cfg.share_in_git, false, None),
            Err(_) => (false, false, true, Some(CONFIG_UNREADABLE_WARN.to_string())),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (false, false, false, None),
        Err(_) => (false, false, true, Some(CONFIG_UNREADABLE_WARN.to_string())),
    }
}

pub(crate) struct WriteHistorySettings {
    pub(crate) cfg: VaultHistoryConfig,
    retention_state: RetentionReadState,
    pub(crate) limits: HistoryRetentionLimits,
    cfg_stamp: Option<(u128, u64)>,
    ret_stamp: Option<(u128, u64)>,
}

pub(crate) fn read_history_settings_for_write(canon_root: &Path) -> WriteHistorySettings {
    let history_dir = history_dir_for_root(canon_root);
    let (enabled, share_in_git, config_error, cfg_warning) = read_config_file_only(&history_dir);
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    let ret_stamp = file_stamp(&history_dir.join(RETENTION_FILE_NAME));
    let retention_state = if enabled {
        read_retention_from_dir(&history_dir)
    } else {
        RetentionReadState::DefaultLimit
    };
    let (limits, ret_warning) = if enabled {
        resolve_limits_from_state(&retention_state, None)
    } else {
        (HistoryRetentionLimits::default(), None)
    };
    let (max_versions, retention_broken) = match &retention_state {
        RetentionReadState::Valid(choice) => (*choice, false),
        RetentionReadState::DefaultLimit => (Some(MAX_SNAPSHOTS_PER_NOTE), false),
        RetentionReadState::MissingWithV2Packs(_) | RetentionReadState::Broken(_) => (None, true),
    };
    let warning = match (cfg_warning, ret_warning) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    WriteHistorySettings {
        cfg: VaultHistoryConfig {
            enabled,
            share_in_git,
            max_versions,
            retention_broken,
            history_bytes: 0,
            warning,
            config_error,
        },
        retention_state,
        limits,
        cfg_stamp,
        ret_stamp,
    }
}

fn read_config_from_dir(history_dir: &Path) -> VaultHistoryConfig {
    if history_dir.exists() && !history_dir.is_dir() {
        return VaultHistoryConfig {
            enabled: false,
            share_in_git: false,
            max_versions: Some(MAX_SNAPSHOTS_PER_NOTE),
            retention_broken: false,
            history_bytes: 0,
            warning: Some(HISTORY_DIR_BLOCKED_WARN.to_string()),
            config_error: true,
        };
    }
    let (enabled, share_in_git, config_error, cfg_warning) = read_config_file_only(history_dir);

    let retention_state = read_retention_from_dir(history_dir);
    let (max_versions, retention_broken, ret_warning) = match retention_state {
        RetentionReadState::Valid(choice) => (choice, false, None),
        RetentionReadState::DefaultLimit => (Some(MAX_SNAPSHOTS_PER_NOTE), false, None),
        RetentionReadState::MissingWithV2Packs(w) | RetentionReadState::Broken(w) => {
            (None, true, Some(w))
        }
    };
    let warning = match (cfg_warning, ret_warning) {
        (Some(a), Some(b)) => Some(format!("{a} {b}")),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };
    let history_bytes = if history_dir.is_dir() {
        sum_physical_swhst_bytes(history_dir)
    } else {
        0
    };
    VaultHistoryConfig {
        enabled,
        share_in_git,
        max_versions,
        retention_broken,
        history_bytes,
        warning,
        config_error,
    }
}

fn save_config_to_dir(history_dir: &Path, config: &VaultHistoryConfig) -> Result<(), String> {
    let file_cfg = ConfigFileOnDisk {
        enabled: config.enabled,
        share_in_git: config.share_in_git,
    };
    let json = serde_json::to_string_pretty(&file_cfg)
        .map_err(|e| format!("Failed to serialize history config: {e}"))?;
    let gitignore_path = history_dir.join(GITIGNORE_FILE_NAME);
    let prev_gitignore = fs::read(&gitignore_path).ok();
    ensure_history_dir_and_gitignore(history_dir, config)?;
    if let Err(err) = write_atomic_durable(&history_dir.join(CONFIG_FILE_NAME), json.as_bytes()) {
        if let Some(prev) = prev_gitignore {
            let _ = write_atomic_durable(&gitignore_path, &prev);
        }
        return Err(format!("Failed to save history config: {err}"));
    }
    Ok(())
}

struct GateGuard {
    gate: Arc<InProcessGate>,
}

impl Drop for GateGuard {
    fn drop(&mut self) {
        let mut guard = self.gate.held.lock().unwrap_or_else(|e| e.into_inner());
        *guard = false;
        self.gate.cvar.notify_all();
    }
}

/// Cross-process and intra-process write lock (`<vault>/.skillweaver/vault.lock`).
/// Decoupled from optional `.skillweaver/history/` storage; the OS releases file locks on exit.
pub struct VaultWriteLock {
    file: Option<File>,
    _gate: GateGuard,
}

impl Drop for VaultWriteLock {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
    }
}

pub fn acquire_vault_write_lock(canon_root: &Path) -> Result<VaultWriteLock, String> {
    let gate = in_process_vault_gate(canon_root);
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    {
        let mut held = gate
            .held
            .lock()
            .map_err(|_| "In-process vault lock poisoned".to_string())?;
        while *held {
            let now = Instant::now();
            if now >= deadline {
                return Err("Timed out waiting for concurrent vault write lock".to_string());
            }
            let wait_for = deadline.saturating_duration_since(now);
            let (next, _) = gate
                .cvar
                .wait_timeout(held, wait_for)
                .map_err(|_| "In-process vault lock poisoned".to_string())?;
            held = next;
        }
        *held = true;
    }
    let gate_guard = GateGuard { gate };

    let lock_path = vault_lock_path_for_root(canon_root);
    let open_lock = || {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
    };
    let file = match open_lock() {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(meta_dir) = lock_path.parent() {
                fs::create_dir_all(meta_dir).map_err(|e| {
                    format!(
                        "Failed to create vault coordination directory {}: {e}",
                        meta_dir.display()
                    )
                })?;
            }
            open_lock().map_err(|e| {
                format!(
                    "Failed to open vault write lock {}: {e}",
                    lock_path.display()
                )
            })?
        }
        Err(e) => {
            return Err(format!(
                "Failed to open vault write lock {}: {e}",
                lock_path.display()
            ));
        }
    };

    let mut backoff_ms = 2u64;
    loop {
        match file.try_lock() {
            Ok(()) => {
                return Ok(VaultWriteLock {
                    file: Some(file),
                    _gate: gate_guard,
                });
            }
            Err(fs::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err("Timed out waiting for concurrent vault write lock".to_string());
                }
                std::thread::sleep(Duration::from_millis(backoff_ms));
                backoff_ms = (backoff_ms * 2).min(25);
            }
            Err(fs::TryLockError::Error(err)) => {
                return Err(format!("Failed to acquire vault write lock: {err}"));
            }
        }
    }
}

fn read_index(history_dir: &Path) -> Result<HistoryIndex, String> {
    let path = history_dir.join(INDEX_FILE_NAME);
    if !path.exists() {
        return Ok(HistoryIndex::default());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read history index {}: {e}", path.display()))?;
    serde_json::from_str::<HistoryIndex>(&raw)
        .map_err(|e| format!("Failed to parse history index {}: {e}", path.display()))
}

#[cfg(test)]
thread_local! {
    static INJECT_INDEX_WRITE_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INJECT_STAGE_PACK_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
fn with_injected_index_write_failure<T>(f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            INJECT_INDEX_WRITE_FAILURE.with(|flag| flag.set(false));
        }
    }
    INJECT_INDEX_WRITE_FAILURE.with(|flag| flag.set(true));
    let _reset = Reset;
    f()
}

#[cfg(test)]
fn with_injected_stage_pack_failure<T>(f: impl FnOnce() -> T) -> T {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            INJECT_STAGE_PACK_FAILURE.with(|flag| flag.set(false));
        }
    }
    INJECT_STAGE_PACK_FAILURE.with(|flag| flag.set(true));
    let _reset = Reset;
    f()
}

fn write_index(history_dir: &Path, index: &HistoryIndex) -> Result<DurablePublishOutcome, String> {
    #[cfg(test)]
    if INJECT_INDEX_WRITE_FAILURE.with(|flag| flag.get()) {
        return Err("Failed to save history index: injected write failure".to_string());
    }
    let json = serde_json::to_string_pretty(index)
        .map_err(|e| format!("Failed to serialize history index: {e}"))?;
    write_atomic_durable_detailed(&history_dir.join(INDEX_FILE_NAME), json.as_bytes())
        .map_err(|e| format!("Failed to save history index: {e}"))
}

fn stage_index_temp(history_dir: &Path, index: &HistoryIndex) -> Result<OwnedTempGuard, String> {
    let json = serde_json::to_string_pretty(index)
        .map_err(|e| format!("Failed to serialize history index: {e}"))?;
    create_exclusive_sibling_temp(history_dir, json.as_bytes(), true)
        .map_err(|e| format!("Failed to stage history index: {e}"))
}

fn publish_staged_index(
    history_dir: &Path,
    guard: &mut OwnedTempGuard,
) -> Result<DurablePublishOutcome, String> {
    #[cfg(test)]
    if INJECT_INDEX_WRITE_FAILURE.with(|flag| flag.get()) {
        return Err("Failed to save history index: injected write failure".to_string());
    }
    publish_staged_temp_durable(guard, &history_dir.join(INDEX_FILE_NAME), true)
        .map_err(|e| format!("Failed to save history index: {e}"))
}

fn required_pack_version(record_count: usize, total_bytes: u64) -> u16 {
    if record_count > MAX_SNAPSHOTS_PER_NOTE || total_bytes > MAX_BYTES_PER_NOTE {
        SWHST_VERSION_V2
    } else {
        SWHST_VERSION_V1
    }
}

fn encode_pack_header_with_version(note_id: u64, version: u16) -> [u8; SWHST_HEADER_LEN] {
    let mut header = [0u8; SWHST_HEADER_LEN];
    header[0..8].copy_from_slice(SWHST_MAGIC);
    header[8..10].copy_from_slice(&version.to_le_bytes());
    header[10] = SWHST_ENDIAN_LITTLE;
    header[11] = 0;
    header[12..20].copy_from_slice(&note_id.to_le_bytes());
    let csum = (fnv1a_64(&header[0..20]) & 0xffff_ffff) as u32;
    header[20..24].copy_from_slice(&csum.to_le_bytes());
    header
}

fn encode_pack_header(note_id: u64) -> [u8; SWHST_HEADER_LEN] {
    encode_pack_header_with_version(note_id, SWHST_VERSION_V1)
}

fn finalize_pack_header_version(buf: &mut [u8], note_id: u64, record_count: usize) {
    if buf.len() >= SWHST_HEADER_LEN {
        let ver = required_pack_version(record_count, buf.len() as u64);
        buf[0..SWHST_HEADER_LEN].copy_from_slice(&encode_pack_header_with_version(note_id, ver));
    }
}

fn validate_pack_header(bytes: &[u8], expected_note_id: u64) -> Result<u16, PackError> {
    if bytes.len() < SWHST_HEADER_LEN {
        return Err(PackError::CorruptHeader(
            "Header shorter than 24 bytes".to_string(),
        ));
    }
    if &bytes[0..8] != SWHST_MAGIC {
        return Err(PackError::CorruptHeader("Invalid magic bytes".to_string()));
    }
    let version = u16::from_le_bytes([bytes[8], bytes[9]]);
    if version == 0 || version > SWHST_VERSION_V2 {
        return Err(PackError::UnsupportedVersion(version));
    }
    if bytes[10] != SWHST_ENDIAN_LITTLE {
        return Err(PackError::CorruptHeader(
            "Unsupported byte order".to_string(),
        ));
    }
    let note_id = u64::from_le_bytes(bytes[12..20].try_into().unwrap());
    let stored_csum = u32::from_le_bytes(bytes[20..24].try_into().unwrap());
    let calc_csum = (fnv1a_64(&bytes[0..20]) & 0xffff_ffff) as u32;
    if stored_csum != calc_csum {
        return Err(PackError::CorruptHeader(
            "Header checksum mismatch".to_string(),
        ));
    }
    if note_id != expected_note_id {
        return Err(PackError::CorruptHeader(
            "Header note ID mismatch".to_string(),
        ));
    }
    Ok(version)
}

fn encode_record_frame(rec: &DecodedPackRecord) -> Result<Vec<u8>, String> {
    let payload_bytes: Vec<u8> = if (rec.flags & FLAG_DEDUP_REF) != 0 {
        let ref_id = rec
            .ref_record_id
            .ok_or_else(|| "Dedup record missing target record_id".to_string())?;
        ref_id.to_le_bytes().to_vec()
    } else {
        let txt = rec
            .text
            .as_deref()
            .ok_or_else(|| "Full snapshot record missing UTF-8 text".to_string())?;
        if txt.len() > MAX_RECORD_PAYLOAD_BYTES {
            return Err("Snapshot exceeds maximum record payload limit".to_string());
        }
        txt.as_bytes().to_vec()
    };

    let payload_len = u32::try_from(payload_bytes.len())
        .map_err(|_| "Snapshot exceeds u32 payload bound".to_string())?;
    let body_len = RECORD_META_LEN
        .checked_add(payload_bytes.len())
        .and_then(|n| n.checked_add(RECORD_CHECKSUM_LEN))
        .ok_or_else(|| "Record size overflow".to_string())?;
    let body_len_u32 =
        u32::try_from(body_len).map_err(|_| "Record exceeds u32 length".to_string())?;

    let mut frame = Vec::with_capacity(4 + body_len);
    frame.extend_from_slice(&body_len_u32.to_le_bytes());
    let body_start = frame.len();
    frame.extend_from_slice(&rec.record_id.to_le_bytes());
    frame.extend_from_slice(&rec.timestamp_ms.to_le_bytes());
    frame.push(rec.trigger.to_u8());
    frame.push(ENCODING_UTF8_FULL);
    frame.push(rec.flags);
    frame.push(0);
    frame.extend_from_slice(&rec.content_hash.to_le_bytes());
    frame.extend_from_slice(&rec.original_len.to_le_bytes());
    frame.extend_from_slice(&payload_len.to_le_bytes());
    frame.extend_from_slice(&payload_bytes);
    let csum = fnv1a_64(&frame[body_start..]);
    frame.extend_from_slice(&csum.to_le_bytes());
    Ok(frame)
}

#[allow(dead_code, unused_assignments, unused_variables)]
fn decode_pack_bytes(bytes: &[u8], expected_note_id: u64) -> Result<PackReadResult, PackError> {
    validate_pack_header(bytes, expected_note_id)?;
    let mut records = Vec::new();
    let mut known_full: HashMap<u64, (u64, u32)> = HashMap::new();
    let mut cursor = SWHST_HEADER_LEN;
    let mut truncated_tail = false;

    while cursor < bytes.len() {
        if bytes.len() - cursor < 4 {
            truncated_tail = true;
            break;
        }
        let body_len = u32::from_le_bytes(bytes[cursor..cursor + 4].try_into().unwrap()) as usize;
        if !(MIN_RECORD_BODY_LEN..=RECORD_META_LEN + MAX_RECORD_PAYLOAD_BYTES + RECORD_CHECKSUM_LEN)
            .contains(&body_len)
        {
            truncated_tail = true;
            break;
        }
        let frame_start = cursor + 4;
        let Some(frame_end) = frame_start.checked_add(body_len) else {
            truncated_tail = true;
            break;
        };
        if frame_end > bytes.len() {
            truncated_tail = true;
            break;
        }
        let body = &bytes[frame_start..frame_end];
        let payload_len = u32::from_le_bytes(body[32..36].try_into().unwrap()) as usize;
        if payload_len > MAX_RECORD_PAYLOAD_BYTES
            || RECORD_META_LEN + payload_len + RECORD_CHECKSUM_LEN != body_len
        {
            truncated_tail = true;
            break;
        }

        let stored_csum = u64::from_le_bytes(body[body_len - 8..body_len].try_into().unwrap());
        let calc_csum = fnv1a_64(&body[..body_len - 8]);
        if stored_csum != calc_csum {
            truncated_tail = true;
            break;
        }

        let record_id = u64::from_le_bytes(body[0..8].try_into().unwrap());
        let timestamp_ms = u64::from_le_bytes(body[8..16].try_into().unwrap());
        let Some(trigger) = HistoryTrigger::from_u8(body[16]) else {
            truncated_tail = true;
            break;
        };
        if body[17] != ENCODING_UTF8_FULL {
            truncated_tail = true;
            break;
        }
        let flags = body[18];
        let content_hash = u64::from_le_bytes(body[20..28].try_into().unwrap());
        let original_len = u32::from_le_bytes(body[28..32].try_into().unwrap());
        let payload = &body[36..36 + payload_len];

        if (flags & FLAG_DEDUP_REF) != 0 {
            if payload.len() != 8 {
                truncated_tail = true;
                break;
            }
            let ref_id = u64::from_le_bytes(payload.try_into().unwrap());
            let Some(&(base_hash, base_len)) = known_full.get(&ref_id) else {
                truncated_tail = true;
                break;
            };
            if base_hash != content_hash || base_len != original_len {
                truncated_tail = true;
                break;
            }
            records.push(DecodedPackRecord {
                record_id,
                timestamp_ms,
                trigger,
                flags,
                content_hash,
                original_len,
                ref_record_id: Some(ref_id),
                text: None,
            });
        } else {
            if payload.len() != original_len as usize {
                truncated_tail = true;
                break;
            }
            if fnv1a_64(payload) != content_hash {
                truncated_tail = true;
                break;
            }
            let Ok(text) = std::str::from_utf8(payload) else {
                truncated_tail = true;
                break;
            };
            known_full.insert(record_id, (content_hash, original_len));
            records.push(DecodedPackRecord {
                record_id,
                timestamp_ms,
                trigger,
                flags,
                content_hash,
                original_len,
                ref_record_id: None,
                text: Some(text.to_string()),
            });
        }

        cursor = frame_end;
    }

    Ok(PackReadResult { records })
}

fn fnv1a_64_step(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn max_pack_bytes_for_version(version: u16) -> u64 {
    if version >= SWHST_VERSION_V2 {
        MAX_FORMAT_V2_PACK_BYTES
    } else {
        MAX_BYTES_PER_NOTE.saturating_mul(2)
    }
}

fn scan_pack_file(
    path: &Path,
    expected_note_id: u64,
    mode: PackScanMode,
) -> Result<PackMetaScanResult, PackError> {
    let mut file = File::open(path).map_err(PackError::Io)?;
    let file_len = file.metadata().map_err(PackError::Io)?.len();
    if file_len < SWHST_HEADER_LEN as u64 {
        return Err(PackError::CorruptHeader(
            "Header shorter than 24 bytes".to_string(),
        ));
    }
    let mut header = [0u8; SWHST_HEADER_LEN];
    file.read_exact(&mut header).map_err(PackError::Io)?;
    let version = validate_pack_header(&header, expected_note_id)?;
    let max_file_len = max_pack_bytes_for_version(version);
    if file_len > max_file_len {
        return Err(PackError::CorruptHeader(
            "Pack file exceeds safety allocation bound".to_string(),
        ));
    }

    let full_verify_all = mode == PackScanMode::FullVerify || file_len <= FULL_SCAN_FAST_THRESHOLD;
    let mut records: Vec<PackRecordMeta> = Vec::new();
    let mut known_full: HashMap<u64, (u64, u32)> = HashMap::new();
    let mut cursor = SWHST_HEADER_LEN as u64;
    let mut truncated_tail = false;
    let mut stream_buf = vec![0u8; STREAM_BUF_LEN];
    let mut utf8_pending: Vec<u8> = Vec::with_capacity(4);

    while cursor < file_len {
        if records.len() >= MAX_RECORDS_PER_PACK {
            truncated_tail = true;
            break;
        }
        if file_len - cursor < 4 {
            truncated_tail = true;
            break;
        }
        let mut len_buf = [0u8; 4];
        if file.read_exact(&mut len_buf).is_err() {
            truncated_tail = true;
            break;
        }
        let body_len = u32::from_le_bytes(len_buf) as usize;
        if !(MIN_RECORD_BODY_LEN..=RECORD_META_LEN + MAX_RECORD_PAYLOAD_BYTES + RECORD_CHECKSUM_LEN)
            .contains(&body_len)
        {
            truncated_tail = true;
            break;
        }
        let frame_start = cursor + 4;
        let Some(frame_end) = frame_start.checked_add(body_len as u64) else {
            truncated_tail = true;
            break;
        };
        if frame_end > file_len {
            truncated_tail = true;
            break;
        }
        let mut meta_buf = [0u8; RECORD_META_LEN];
        if file.read_exact(&mut meta_buf).is_err() {
            truncated_tail = true;
            break;
        }
        let payload_len = u32::from_le_bytes(meta_buf[32..36].try_into().unwrap()) as usize;
        if payload_len > MAX_RECORD_PAYLOAD_BYTES
            || RECORD_META_LEN + payload_len + RECORD_CHECKSUM_LEN != body_len
        {
            truncated_tail = true;
            break;
        }
        let record_id = u64::from_le_bytes(meta_buf[0..8].try_into().unwrap());
        let timestamp_ms = u64::from_le_bytes(meta_buf[8..16].try_into().unwrap());
        let Some(trigger) = HistoryTrigger::from_u8(meta_buf[16]) else {
            truncated_tail = true;
            break;
        };
        if meta_buf[17] != ENCODING_UTF8_FULL {
            truncated_tail = true;
            break;
        }
        let flags = meta_buf[18];
        let content_hash = u64::from_le_bytes(meta_buf[20..28].try_into().unwrap());
        let original_len = u32::from_le_bytes(meta_buf[28..32].try_into().unwrap());
        let is_dedup = (flags & FLAG_DEDUP_REF) != 0;
        let is_last_frame = frame_end == file_len;
        let verify_this_frame = full_verify_all || is_last_frame || is_dedup;

        let payload_offset = frame_start + RECORD_META_LEN as u64;
        let ref_record_id = if is_dedup {
            if payload_len != 8 {
                truncated_tail = true;
                break;
            }
            let mut ref_buf = [0u8; 8];
            if file.read_exact(&mut ref_buf).is_err() {
                truncated_tail = true;
                break;
            }
            let ref_id = u64::from_le_bytes(ref_buf);
            let Some(&(base_hash, base_len)) = known_full.get(&ref_id) else {
                truncated_tail = true;
                break;
            };
            if base_hash != content_hash || base_len != original_len {
                truncated_tail = true;
                break;
            }
            let mut csum_buf = [0u8; 8];
            if file.read_exact(&mut csum_buf).is_err() {
                truncated_tail = true;
                break;
            }
            let stored_csum = u64::from_le_bytes(csum_buf);
            let mut calc_csum = fnv1a_64_step(0xcbf29ce484222325, &meta_buf);
            calc_csum = fnv1a_64_step(calc_csum, &ref_buf);
            if stored_csum != calc_csum {
                if !full_verify_all {
                    return scan_pack_file(path, expected_note_id, PackScanMode::FullVerify);
                }
                truncated_tail = true;
                break;
            }
            Some(ref_id)
        } else {
            if payload_len != original_len as usize {
                truncated_tail = true;
                break;
            }
            if verify_this_frame {
                let mut frame_csum = fnv1a_64_step(0xcbf29ce484222325, &meta_buf);
                let mut payload_csum = 0xcbf29ce484222325u64;
                utf8_pending.clear();
                let mut remaining = payload_len;
                let mut bad_frame = false;
                while remaining > 0 {
                    let take = remaining.min(stream_buf.len());
                    if file.read_exact(&mut stream_buf[..take]).is_err() {
                        bad_frame = true;
                        break;
                    }
                    let chunk = &stream_buf[..take];
                    frame_csum = fnv1a_64_step(frame_csum, chunk);
                    payload_csum = fnv1a_64_step(payload_csum, chunk);
                    // Validate UTF-8 incrementally without allocating the full payload.
                    let slice = if utf8_pending.is_empty() {
                        chunk
                    } else {
                        utf8_pending.extend_from_slice(chunk);
                        utf8_pending.as_slice()
                    };
                    match std::str::from_utf8(slice) {
                        Ok(_) => utf8_pending.clear(),
                        Err(e) => {
                            if e.error_len().is_some() {
                                bad_frame = true;
                                break;
                            }
                            let valid_up_to = e.valid_up_to();
                            if utf8_pending.is_empty() {
                                utf8_pending.extend_from_slice(&chunk[valid_up_to..]);
                            } else {
                                utf8_pending.drain(..valid_up_to);
                            }
                        }
                    }
                    remaining -= take;
                }
                if !bad_frame && !utf8_pending.is_empty() {
                    bad_frame = true;
                }
                let mut csum_buf = [0u8; 8];
                if !bad_frame && file.read_exact(&mut csum_buf).is_err() {
                    bad_frame = true;
                }
                if bad_frame
                    || payload_csum != content_hash
                    || u64::from_le_bytes(csum_buf) != frame_csum
                {
                    if !full_verify_all {
                        return scan_pack_file(path, expected_note_id, PackScanMode::FullVerify);
                    }
                    truncated_tail = true;
                    break;
                }
            } else if file.seek(SeekFrom::Start(frame_end)).is_err() {
                truncated_tail = true;
                break;
            }
            known_full.insert(record_id, (content_hash, original_len));
            None
        };

        records.push(PackRecordMeta {
            record_id,
            timestamp_ms,
            trigger,
            flags,
            content_hash,
            original_len,
            ref_record_id,
            frame_offset: cursor,
            frame_len: 4 + body_len as u64,
            payload_offset,
            payload_len: payload_len as u32,
        });
        cursor = frame_end;
    }

    Ok(PackMetaScanResult {
        version,
        records,
        valid_prefix_len: cursor,
        truncated_tail,
    })
}

fn read_single_record_text(
    path: &Path,
    expected_note_id: u64,
    meta: &PackRecordMeta,
    all_metas: &[PackRecordMeta],
) -> Result<String, PackError> {
    let base = if (meta.flags & FLAG_DEDUP_REF) != 0 {
        let ref_id = meta.ref_record_id.ok_or_else(|| {
            PackError::CorruptHeader("Dedup record missing target record_id".to_string())
        })?;
        all_metas
            .iter()
            .find(|m| m.record_id == ref_id && (m.flags & FLAG_DEDUP_REF) == 0)
            .ok_or_else(|| PackError::CorruptHeader(format!("Dangling dedup reference {ref_id}")))?
    } else {
        meta
    };
    let payload_len = base.payload_len as usize;
    if payload_len > MAX_RECORD_PAYLOAD_BYTES || payload_len != base.original_len as usize {
        return Err(PackError::CorruptHeader(
            "Record payload length exceeds safety bound".to_string(),
        ));
    }
    let mut file = File::open(path).map_err(PackError::Io)?;
    let mut header = [0u8; SWHST_HEADER_LEN];
    file.read_exact(&mut header).map_err(PackError::Io)?;
    let _ = validate_pack_header(&header, expected_note_id)?;
    file.seek(SeekFrom::Start(base.frame_offset + 4))
        .map_err(PackError::Io)?;
    let mut meta_buf = [0u8; RECORD_META_LEN];
    file.read_exact(&mut meta_buf).map_err(PackError::Io)?;
    let mut payload = vec![0u8; payload_len];
    file.read_exact(&mut payload).map_err(PackError::Io)?;
    let mut csum_buf = [0u8; 8];
    file.read_exact(&mut csum_buf).map_err(PackError::Io)?;

    let mut frame_csum = fnv1a_64_step(0xcbf29ce484222325, &meta_buf);
    frame_csum = fnv1a_64_step(frame_csum, &payload);
    if u64::from_le_bytes(csum_buf) != frame_csum {
        return Err(PackError::CorruptHeader(
            "Record checksum mismatch".to_string(),
        ));
    }
    if fnv1a_64(&payload) != base.content_hash {
        return Err(PackError::CorruptHeader(
            "Record content hash mismatch".to_string(),
        ));
    }
    String::from_utf8(payload)
        .map_err(|_| PackError::CorruptHeader("Record payload is not valid UTF-8".to_string()))
}

fn read_pack_file(path: &Path, note_id: u64) -> Result<PackReadResult, PackError> {
    let scan = scan_pack_file(path, note_id, PackScanMode::FullVerify)?;
    let mut file = File::open(path).map_err(PackError::Io)?;
    let mut records = Vec::with_capacity(scan.records.len());
    for m in scan.records {
        let text = if (m.flags & FLAG_DEDUP_REF) != 0 {
            None
        } else {
            file.seek(SeekFrom::Start(m.payload_offset))
                .map_err(PackError::Io)?;
            let mut payload = vec![0u8; m.payload_len as usize];
            file.read_exact(&mut payload).map_err(PackError::Io)?;
            let txt = String::from_utf8(payload).map_err(|_| {
                PackError::CorruptHeader("Record payload is not valid UTF-8".to_string())
            })?;
            Some(txt)
        };
        records.push(DecodedPackRecord {
            record_id: m.record_id,
            timestamp_ms: m.timestamp_ms,
            trigger: m.trigger,
            flags: m.flags,
            content_hash: m.content_hash,
            original_len: m.original_len,
            ref_record_id: m.ref_record_id,
            text,
        });
    }
    Ok(PackReadResult { records })
}

#[allow(dead_code)]
fn resolve_record_text(records: &[DecodedPackRecord], record_id: u64) -> Option<String> {
    let rec = records.iter().find(|r| r.record_id == record_id)?;
    if let Some(ref txt) = rec.text {
        return Some(txt.clone());
    }
    let ref_id = rec.ref_record_id?;
    records
        .iter()
        .find(|r| r.record_id == ref_id)
        .and_then(|base| base.text.clone())
}

fn resolve_all_records_full_text(records: &[DecodedPackRecord]) -> HashMap<u64, String> {
    let mut bases = HashMap::new();
    for r in records {
        if let Some(ref txt) = r.text {
            bases.insert(r.record_id, txt.clone());
        }
    }
    let mut out = HashMap::new();
    for r in records {
        if let Some(ref txt) = r.text {
            out.insert(r.record_id, txt.clone());
        } else if let Some(ref_id) = r.ref_record_id {
            if let Some(txt) = bases.get(&ref_id) {
                out.insert(r.record_id, txt.clone());
            }
        }
    }
    out
}

fn rebuild_normalized_pack_bytes(
    note_id: u64,
    records: &[DecodedPackRecord],
    full_texts: &HashMap<u64, String>,
) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(SWHST_HEADER_LEN + records.len() * 64);
    out.extend_from_slice(&encode_pack_header(note_id));
    // Verify candidate bytes alongside 64-bit FNV-1a and length so hash collisions never alias text.
    let mut bases_for_key: HashMap<(u64, u32), Vec<(u64, String)>> = HashMap::new();

    for rec in records {
        let txt = rec
            .text
            .as_ref()
            .or_else(|| full_texts.get(&rec.record_id))
            .ok_or_else(|| "Missing snapshot text during pack compaction".to_string())?;
        let key = (rec.content_hash, rec.original_len);
        let matching_base = bases_for_key.get(&key).and_then(|cands| {
            cands
                .iter()
                .find(|(_, base_txt)| base_txt == txt)
                .map(|(id, _)| *id)
        });

        let normalized = if let Some(base_id) = matching_base {
            DecodedPackRecord {
                record_id: rec.record_id,
                timestamp_ms: rec.timestamp_ms,
                trigger: rec.trigger,
                flags: (rec.flags & !FLAG_DEDUP_REF) | FLAG_DEDUP_REF,
                content_hash: rec.content_hash,
                original_len: rec.original_len,
                ref_record_id: Some(base_id),
                text: None,
            }
        } else {
            bases_for_key
                .entry(key)
                .or_default()
                .push((rec.record_id, txt.clone()));
            DecodedPackRecord {
                record_id: rec.record_id,
                timestamp_ms: rec.timestamp_ms,
                trigger: rec.trigger,
                flags: rec.flags & !FLAG_DEDUP_REF,
                content_hash: rec.content_hash,
                original_len: rec.original_len,
                ref_record_id: None,
                text: Some(txt.clone()),
            }
        };
        let frame = encode_record_frame(&normalized)?;
        out.extend_from_slice(&frame);
    }
    finalize_pack_header_version(&mut out, note_id, records.len());
    Ok(out)
}

trait HasEvictionMeta {
    fn record_id(&self) -> u64;
    fn timestamp_ms(&self) -> u64;
    fn trigger(&self) -> HistoryTrigger;
}

impl HasEvictionMeta for DecodedPackRecord {
    fn record_id(&self) -> u64 {
        self.record_id
    }
    fn timestamp_ms(&self) -> u64 {
        self.timestamp_ms
    }
    fn trigger(&self) -> HistoryTrigger {
        self.trigger
    }
}

/// Chooses the next record index to drop from a slice ordered oldest to newest:
/// 1. Never drop `protected_incoming_id`.
/// 2. Protect the newest strong checkpoints (PreAiEdit, PreRestore, PreDelete), up to `floor(limit / 2)`.
/// 3. Among unprotected records, drop the one with the shortest time gap to the next newer record (older on tie).
fn pick_eviction_index<T: HasEvictionMeta>(
    records: &[T],
    max_snapshots_per_note: usize,
    protected_incoming_id: Option<u64>,
    allow_drop_strong_fallback: bool,
) -> Option<usize> {
    let n = records.len();
    if n == 0 {
        return None;
    }
    let mut protected = vec![false; n];
    for (i, rec) in records.iter().enumerate() {
        if protected_incoming_id == Some(rec.record_id()) {
            protected[i] = true;
        }
    }

    let strong_quota = if max_snapshots_per_note == usize::MAX {
        usize::MAX
    } else {
        max_snapshots_per_note / 2
    };
    let mut strong_protected = 0usize;
    for i in (0..n).rev() {
        if protected[i] && records[i].trigger().is_strong_checkpoint() {
            strong_protected = strong_protected.saturating_add(1);
        }
    }
    for i in (0..n).rev() {
        if strong_protected >= strong_quota {
            break;
        }
        if !protected[i] && records[i].trigger().is_strong_checkpoint() {
            protected[i] = true;
            strong_protected = strong_protected.saturating_add(1);
        }
    }

    let gap_key = |i: usize| -> (u64, u64, usize) {
        let gap = if i + 1 < n {
            records[i + 1]
                .timestamp_ms()
                .saturating_sub(records[i].timestamp_ms())
        } else {
            u64::MAX
        };
        (gap, records[i].timestamp_ms(), i)
    };

    let best_unprotected = (0..n)
        .filter(|&i| !protected[i])
        .min_by_key(|&i| gap_key(i));
    if best_unprotected.is_some() {
        return best_unprotected;
    }
    if allow_drop_strong_fallback {
        return (0..n)
            .filter(|&i| protected_incoming_id != Some(records[i].record_id()))
            .min_by_key(|&i| gap_key(i));
    }
    None
}

/// Collapses duplicate texts to a single row per unique text, moving the row to the newer timestamp
/// while preserving strong protection labels if either duplicate was a strong checkpoint.
fn dedup_records_by_text(
    records: Vec<DecodedPackRecord>,
    full_texts: &HashMap<u64, String>,
    incoming_record_id: Option<u64>,
) -> (Vec<DecodedPackRecord>, bool) {
    let mut out: Vec<DecodedPackRecord> = Vec::with_capacity(records.len());
    let mut incoming_deduped = false;

    for rec in records {
        let Some(txt) = rec
            .text
            .clone()
            .or_else(|| full_texts.get(&rec.record_id).cloned())
        else {
            continue;
        };
        let dup_pos = out.iter().position(|existing| {
            existing.content_hash == rec.content_hash
                && existing.original_len == rec.original_len
                && existing.text.as_deref() == Some(txt.as_str())
        });
        if let Some(old_idx) = dup_pos {
            let older = out.remove(old_idx);
            let merged_trigger =
                if older.trigger.is_strong_checkpoint() && !rec.trigger.is_strong_checkpoint() {
                    older.trigger
                } else {
                    rec.trigger
                };
            let merged_flags = if merged_trigger.is_strong_checkpoint() {
                FLAG_EXPLICIT_CHECKPOINT
            } else {
                0
            };
            if Some(rec.record_id) == incoming_record_id {
                incoming_deduped = true;
            }
            out.push(DecodedPackRecord {
                record_id: rec.record_id,
                timestamp_ms: rec.timestamp_ms,
                trigger: merged_trigger,
                flags: merged_flags,
                content_hash: rec.content_hash,
                original_len: rec.original_len,
                ref_record_id: None,
                text: Some(txt),
            });
        } else {
            let flags = if rec.trigger.is_strong_checkpoint() {
                FLAG_EXPLICIT_CHECKPOINT
            } else {
                0
            };
            out.push(DecodedPackRecord {
                record_id: rec.record_id,
                timestamp_ms: rec.timestamp_ms,
                trigger: rec.trigger,
                flags,
                content_hash: rec.content_hash,
                original_len: rec.original_len,
                ref_record_id: None,
                text: Some(txt),
            });
        }
    }

    out.sort_by_key(|r| r.timestamp_ms);
    (out, incoming_deduped)
}

type RetainedPackSelection = (Vec<DecodedPackRecord>, Vec<u8>, bool);

fn select_retained_records_with_incoming(
    records: Vec<DecodedPackRecord>,
    limits: HistoryRetentionLimits,
    note_id: u64,
    incoming_record_id: Option<u64>,
) -> Result<Option<RetainedPackSelection>, String> {
    let full_texts = resolve_all_records_full_text(&records);
    let (mut records, _) = dedup_records_by_text(records, &full_texts, incoming_record_id);
    let mut size_pruned = false;

    loop {
        let encoded = rebuild_normalized_pack_bytes(note_id, &records, &full_texts)?;
        if records.len() <= limits.max_snapshots_per_note
            && (encoded.len() as u64) <= limits.max_bytes_per_note
        {
            if let Some(inc) = incoming_record_id {
                if !records.iter().any(|r| r.record_id == inc) {
                    return Ok(None);
                }
            }
            return Ok(Some((records, encoded, size_pruned)));
        }
        if records.len() <= 1 {
            if (encoded.len() as u64) > limits.max_bytes_per_note {
                return Err("Snapshot exceeds per-note history byte cap".to_string());
            }
            if let Some(inc) = incoming_record_id {
                if !records.iter().any(|r| r.record_id == inc) {
                    return Ok(None);
                }
            }
            return Ok(Some((records, encoded, size_pruned)));
        }
        let over_byte_cap = (encoded.len() as u64) > limits.max_bytes_per_note;
        if over_byte_cap && records.len() <= limits.max_snapshots_per_note {
            size_pruned = true;
        }
        let Some(prune_idx) = pick_eviction_index(
            &records,
            limits.max_snapshots_per_note,
            incoming_record_id,
            over_byte_cap,
        ) else {
            return Ok(None);
        };
        let removed = records.remove(prune_idx);
        if Some(removed.record_id) == incoming_record_id {
            return Ok(None);
        }
    }
}

fn stage_validated_pack(
    history_dir: &Path,
    note_id: u64,
    encoded_bytes: &[u8],
    limits: HistoryRetentionLimits,
) -> Result<OwnedTempGuard, String> {
    #[cfg(test)]
    if INJECT_STAGE_PACK_FAILURE.with(|flag| flag.get()) {
        return Err("Failed to stage history pack: injected permission error".to_string());
    }
    let max_stage = if limits.max_bytes_per_note == u64::MAX {
        MAX_FORMAT_V2_PACK_BYTES
    } else {
        limits.max_bytes_per_note.saturating_add(64 * 1024)
    };
    if (encoded_bytes.len() as u64) > max_stage {
        return Err("Compacted history pack exceeds staging byte bound".to_string());
    }
    let guard = create_exclusive_sibling_temp(history_dir, encoded_bytes, true)
        .map_err(|e| format!("Failed to stage history pack: {e}"))?;
    let staged_res = scan_pack_file(&guard.path, note_id, PackScanMode::FullVerify)
        .map_err(|e| format!("Staged history pack validation failed: {e}"))?;
    if staged_res.truncated_tail {
        return Err("Staged history pack failed completeness check".to_string());
    }
    Ok(guard)
}

fn stage_stream_rewritten_pack(
    history_dir: &Path,
    src_pack: &Path,
    note_id: u64,
    retained_metas: &[PackRecordMeta],
    new_frame: Option<&[u8]>,
    new_timestamp_ms: u64,
) -> Result<(OwnedTempGuard, u64), String> {
    #[cfg(test)]
    if INJECT_STAGE_PACK_FAILURE.with(|flag| flag.get()) {
        return Err("Failed to stage history pack: injected permission error".to_string());
    }
    let total_records = retained_metas.len() + usize::from(new_frame.is_some());
    let total_bytes = (SWHST_HEADER_LEN as u64)
        .saturating_add(retained_metas.iter().map(|m| m.frame_len).sum::<u64>())
        .saturating_add(new_frame.map(|f| f.len() as u64).unwrap_or(0));
    let version = required_pack_version(total_records, total_bytes);
    let header = encode_pack_header_with_version(note_id, version);

    let guard = create_exclusive_sibling_temp(history_dir, &header, false)
        .map_err(|e| format!("Failed to stage history pack: {e}"))?;
    {
        let mut src = File::open(src_pack)
            .map_err(|e| format!("Failed to open source history pack for rewrite: {e}"))?;
        let dst_file = OpenOptions::new()
            .write(true)
            .open(&guard.path)
            .map_err(|e| format!("Failed to open staged history pack: {e}"))?;
        let mut dst = BufWriter::with_capacity(STREAM_BUF_LEN, dst_file);
        dst.seek(SeekFrom::Start(SWHST_HEADER_LEN as u64))
            .map_err(|e| format!("Failed to seek staged history pack: {e}"))?;
        let mut buf = vec![0u8; STREAM_BUF_LEN];
        let mut wrote_new = false;
        for m in retained_metas {
            if !wrote_new && new_timestamp_ms < m.timestamp_ms {
                if let Some(frame) = new_frame {
                    dst.write_all(frame)
                        .map_err(|e| format!("Failed to write new history frame: {e}"))?;
                    wrote_new = true;
                }
            }
            src.seek(SeekFrom::Start(m.frame_offset))
                .map_err(|e| format!("Failed to seek source history frame: {e}"))?;
            let mut remaining = m.frame_len;
            while remaining > 0 {
                let take = remaining.min(buf.len() as u64) as usize;
                src.read_exact(&mut buf[..take])
                    .map_err(|e| format!("Failed to read source history frame: {e}"))?;
                dst.write_all(&buf[..take])
                    .map_err(|e| format!("Failed to copy history frame: {e}"))?;
                remaining -= take as u64;
            }
        }
        if !wrote_new {
            if let Some(frame) = new_frame {
                dst.write_all(frame)
                    .map_err(|e| format!("Failed to write new history frame: {e}"))?;
            }
        }
        dst.flush()
            .and_then(|()| dst.get_ref().sync_all())
            .map_err(|e| format!("Failed to sync staged history pack: {e}"))?;
    }
    let staged_res = scan_pack_file(&guard.path, note_id, PackScanMode::FullVerify)
        .map_err(|e| format!("Staged history pack validation failed: {e}"))?;
    if staged_res.truncated_tail || staged_res.records.len() != total_records {
        return Err("Staged history pack failed completeness check".to_string());
    }
    Ok((guard, total_bytes))
}

fn write_validated_pack_atomic(
    history_dir: &Path,
    pack_file: &Path,
    note_id: u64,
    encoded_bytes: &[u8],
    limits: HistoryRetentionLimits,
) -> Result<(), String> {
    let mut guard = stage_validated_pack(history_dir, note_id, encoded_bytes, limits)?;
    publish_staged_temp_durable(&mut guard, pack_file, true)
        .map_err(|e| format!("Failed to publish compacted history pack: {e}"))?;
    Ok(())
}

#[derive(Debug)]
enum PreparedNotePackPlan {
    AppendInPlace {
        seek_offset: u64,
        frame: Vec<u8>,
        new_snapshot_count: usize,
        projected_pack_bytes: u64,
        deduped: bool,
    },
    WriteFullPack {
        encoded: Vec<u8>,
        new_snapshot_count: usize,
        projected_pack_bytes: u64,
        deduped: bool,
        size_pruned: bool,
    },
    StreamRewritePack {
        retained_metas: Vec<PackRecordMeta>,
        new_frame: Option<Vec<u8>>,
        new_timestamp_ms: u64,
        new_snapshot_count: usize,
        projected_pack_bytes: u64,
        deduped: bool,
        size_pruned: bool,
    },
    Skipped(String),
}

fn prepare_note_pack_plan(
    pack_file: &Path,
    note_id: u64,
    new_rec: DecodedPackRecord,
    previous_bytes: &str,
    limits: HistoryRetentionLimits,
) -> Result<PreparedNotePackPlan, String> {
    if !pack_file.exists() {
        let mut bytes = Vec::with_capacity(SWHST_HEADER_LEN + 128);
        bytes.extend_from_slice(&encode_pack_header(note_id));
        bytes.extend_from_slice(&encode_record_frame(&new_rec)?);
        finalize_pack_header_version(&mut bytes, note_id, 1);
        if limits.max_snapshots_per_note == 0 {
            return Ok(PreparedNotePackPlan::Skipped(
                "Per-note snapshot limit is zero".to_string(),
            ));
        }
        if (bytes.len() as u64) > limits.max_bytes_per_note {
            return Ok(PreparedNotePackPlan::Skipped(
                "Note snapshot exceeds per-note history byte cap".to_string(),
            ));
        }
        let projected_pack_bytes = bytes.len() as u64;
        return Ok(PreparedNotePackPlan::WriteFullPack {
            encoded: bytes,
            new_snapshot_count: 1,
            projected_pack_bytes,
            deduped: false,
            size_pruned: false,
        });
    }

    let scan = match scan_pack_file(pack_file, note_id, PackScanMode::FastMetaVerifyTail) {
        Ok(res) => res,
        Err(PackError::UnsupportedVersion(v)) => {
            return Err(format!(
                "History pack uses newer unsupported format version {v}"
            ));
        }
        Err(err) => return Err(err.to_string()),
    };

    let metas = scan.records;
    let has_legacy_dedup = metas.iter().any(|r| (r.flags & FLAG_DEDUP_REF) != 0);

    // Check only matching (content_hash, original_len) candidates on disk instead of reading the whole pack.
    let mut has_existing_dup = false;
    let mut seen_keys: HashMap<(u64, u32), Vec<usize>> = HashMap::with_capacity(metas.len());
    for (idx, m) in metas.iter().enumerate() {
        if (m.flags & FLAG_DEDUP_REF) != 0 {
            has_existing_dup = true;
            break;
        }
        let key = (m.content_hash, m.original_len);
        let entry = seen_keys.entry(key).or_default();
        if !entry.is_empty() {
            if let Ok(cur_txt) = read_single_record_text(pack_file, note_id, m, &metas) {
                for &prev_idx in entry.iter() {
                    if read_single_record_text(pack_file, note_id, &metas[prev_idx], &metas)
                        .ok()
                        .as_deref()
                        == Some(cur_txt.as_str())
                    {
                        has_existing_dup = true;
                        break;
                    }
                }
            }
            if has_existing_dup {
                break;
            }
        }
        entry.push(idx);
    }

    let mut deduped = false;
    if let Some(cands) = seen_keys.get(&(new_rec.content_hash, new_rec.original_len)) {
        for &idx in cands {
            if read_single_record_text(pack_file, note_id, &metas[idx], &metas)
                .ok()
                .as_deref()
                == Some(previous_bytes)
            {
                deduped = true;
                break;
            }
        }
    }

    let frame = encode_record_frame(&new_rec)?;
    let projected_bytes = scan.valid_prefix_len.saturating_add(frame.len() as u64);
    let projected_count = metas.len() + 1;
    let required_ver = required_pack_version(projected_count, projected_bytes);
    let out_of_order_ts = metas
        .last()
        .is_some_and(|last| new_rec.timestamp_ms < last.timestamp_ms);
    let need_compact = scan.truncated_tail
        || has_legacy_dedup
        || has_existing_dup
        || deduped
        || out_of_order_ts
        || projected_count > limits.max_snapshots_per_note
        || projected_bytes > limits.max_bytes_per_note
        || scan.version != required_ver;

    if !need_compact {
        return Ok(PreparedNotePackPlan::AppendInPlace {
            seek_offset: scan.valid_prefix_len,
            frame,
            new_snapshot_count: projected_count,
            projected_pack_bytes: projected_bytes,
            deduped: false,
        });
    }

    // Fast streaming rewrite for large packs when no legacy dedup / incoming collision needs full-text merging.
    if !has_legacy_dedup
        && !has_existing_dup
        && !deduped
        && !scan.truncated_tail
        && (scan.valid_prefix_len > MAX_BYTES_PER_NOTE || projected_bytes > MAX_BYTES_PER_NOTE)
    {
        let mut combined: Vec<PackRecordMeta> = metas.clone();
        let incoming_id = new_rec.record_id;
        let new_ts = new_rec.timestamp_ms;
        let incoming_meta = PackRecordMeta {
            record_id: incoming_id,
            timestamp_ms: new_ts,
            trigger: new_rec.trigger,
            flags: new_rec.flags,
            content_hash: new_rec.content_hash,
            original_len: new_rec.original_len,
            ref_record_id: None,
            frame_offset: 0,
            frame_len: frame.len() as u64,
            payload_offset: 0,
            payload_len: new_rec.original_len,
        };
        combined.push(incoming_meta);
        combined.sort_by_key(|m| m.timestamp_ms);
        let mut size_pruned = false;
        let mut total_bytes: u64 = (SWHST_HEADER_LEN as u64)
            .saturating_add(combined.iter().map(|m| m.frame_len).sum::<u64>());
        while combined.len() > limits.max_snapshots_per_note
            || total_bytes > limits.max_bytes_per_note
        {
            if combined.len() <= 1 {
                if total_bytes > limits.max_bytes_per_note {
                    return Err("Snapshot exceeds per-note history byte cap".to_string());
                }
                break;
            }
            let over_byte_cap = total_bytes > limits.max_bytes_per_note;
            if over_byte_cap && combined.len() <= limits.max_snapshots_per_note {
                size_pruned = true;
            }
            let Some(prune_idx) = pick_eviction_index(
                &combined,
                limits.max_snapshots_per_note,
                Some(incoming_id),
                over_byte_cap,
            ) else {
                return Ok(PreparedNotePackPlan::Skipped(
                    "Per-note snapshot limit reached with protected checkpoints".to_string(),
                ));
            };
            let removed = combined.remove(prune_idx);
            if removed.record_id == incoming_id {
                return Ok(PreparedNotePackPlan::Skipped(
                    "Per-note snapshot limit reached with protected checkpoints".to_string(),
                ));
            }
            total_bytes = total_bytes.saturating_sub(removed.frame_len);
        }
        let new_snapshot_count = combined.len();
        let retained_metas: Vec<PackRecordMeta> = combined
            .into_iter()
            .filter(|m| m.record_id != incoming_id)
            .collect();
        return Ok(PreparedNotePackPlan::StreamRewritePack {
            retained_metas,
            new_frame: Some(frame),
            new_timestamp_ms: new_ts,
            new_snapshot_count,
            projected_pack_bytes: total_bytes,
            deduped: false,
            size_pruned,
        });
    }

    let read_res = match read_pack_file(pack_file, note_id) {
        Ok(res) => res,
        Err(PackError::UnsupportedVersion(v)) => {
            return Err(format!(
                "History pack uses newer unsupported format version {v}"
            ));
        }
        Err(err) => return Err(err.to_string()),
    };
    let incoming_id = new_rec.record_id;
    let mut records = read_res.records;
    records.push(new_rec);
    let Some((retained, encoded, size_pruned)) =
        select_retained_records_with_incoming(records, limits, note_id, Some(incoming_id))?
    else {
        return Ok(PreparedNotePackPlan::Skipped(
            "Per-note snapshot limit reached with protected checkpoints".to_string(),
        ));
    };
    let projected_pack_bytes = encoded.len() as u64;
    Ok(PreparedNotePackPlan::WriteFullPack {
        encoded,
        new_snapshot_count: retained.len(),
        projected_pack_bytes,
        deduped,
        size_pruned,
    })
}

fn clear_entry_coalesce_state(entry: &mut NoteHistoryEntry) {
    entry.auto_window_start_ms = None;
    entry.auto_window_last_ms = None;
    entry.auto_window_record_id = None;
    entry.last_trigger = None;
    entry.last_content_hash = None;
}

fn reconcile_physical_pack_bytes_and_orphans(history_dir: &Path, index: &mut HistoryIndex) -> u64 {
    let mut known_ids = HashSet::with_capacity(index.entries.len());
    for entry in &mut index.entries {
        known_ids.insert(entry.note_id.clone());
        let Ok(p) = pack_path(history_dir, &entry.note_id) else {
            entry.pack_bytes = 0;
            entry.snapshot_count = 0;
            clear_entry_coalesce_state(entry);
            continue;
        };
        match fs::metadata(&p) {
            Ok(meta) => {
                let actual_len = meta.len();
                let size_changed = actual_len != entry.pack_bytes;
                entry.pack_bytes = actual_len;
                if actual_len <= SWHST_HEADER_LEN as u64 {
                    entry.snapshot_count = 0;
                    clear_entry_coalesce_state(entry);
                } else if size_changed || entry.snapshot_count == 0 {
                    if let Ok(id_u64) = parse_note_id_hex(&entry.note_id) {
                        match scan_pack_file(&p, id_u64, PackScanMode::FullVerify) {
                            Ok(res) => {
                                entry.snapshot_count = res.records.len();
                                if res.records.is_empty() {
                                    clear_entry_coalesce_state(entry);
                                }
                            }
                            Err(_) => {
                                entry.snapshot_count = 0;
                                clear_entry_coalesce_state(entry);
                            }
                        }
                    }
                }
            }
            Err(_) => {
                entry.pack_bytes = 0;
                entry.snapshot_count = 0;
                clear_entry_coalesce_state(entry);
            }
        }
    }

    let mut orphan_bytes = 0u64;
    if let Ok(rd) = fs::read_dir(history_dir) {
        for item in rd.flatten() {
            let path = item.path();
            if path.extension().and_then(|e| e.to_str()) != Some("swhst") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !known_ids.contains(stem) {
                orphan_bytes =
                    orphan_bytes.saturating_add(item.metadata().map(|m| m.len()).unwrap_or(0));
            }
        }
    }
    orphan_bytes
}

enum StagedPruneOp {
    ReplacePack {
        note_id: String,
        pack_path: PathBuf,
        staged: OwnedTempGuard,
        backup_guard: Option<OwnedTempGuard>,
    },
    RemovePack {
        note_id: String,
        pack_path: PathBuf,
        backup_guard: Option<OwnedTempGuard>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum PersistedPruneOp {
    ReplacePack {
        note_id: String,
        staged_file_name: String,
        #[serde(default)]
        backup_file_name: Option<String>,
    },
    RemovePack {
        note_id: String,
        #[serde(default)]
        backup_file_name: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
enum PersistedPrunePhase {
    #[default]
    Committing,
    RollingBack,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedPruneTxn {
    version: u32,
    #[serde(default)]
    phase: PersistedPrunePhase,
    max_vault_bytes: u64,
    target_note_id: String,
    target_pack_created: bool,
    target_prev_len: Option<u64>,
    target_backup_file_name: Option<String>,
    #[serde(default)]
    staged_index_file_name: Option<String>,
    #[serde(default)]
    rollback_index_file_name: Option<String>,
    #[serde(default)]
    rollback_temp_file_name: Option<String>,
    #[serde(default)]
    target_retention_json: Option<String>,
    ops: Vec<PersistedPruneOp>,
    pre_commit_index: HistoryIndex,
    committed_index: HistoryIndex,
}

fn is_owned_temp_filename(name: &str) -> bool {
    !name.is_empty()
        && name.starts_with(".swtmp-")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
}

fn owned_guard_file_name(guard: Option<&OwnedTempGuard>) -> Result<Option<String>, String> {
    let Some(g) = guard else {
        return Ok(None);
    };
    let fname = g
        .path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Invalid staged temp filename".to_string())?;
    if !is_owned_temp_filename(fname) {
        return Err(format!("Unexpected staged temp filename: {fname}"));
    }
    Ok(Some(fname.to_string()))
}

fn stage_pack_backup_guard(
    history_dir: &Path,
    original_bytes: Option<&[u8]>,
) -> Result<Option<OwnedTempGuard>, String> {
    let Some(bytes) = original_bytes else {
        return Ok(None);
    };
    create_exclusive_sibling_temp(history_dir, bytes, true)
        .map(Some)
        .map_err(|e| format!("Failed to stage pruned pack backup: {e}"))
}

fn remove_owned_temp_file(history_dir: &Path, opt_name: Option<&str>) {
    if let Some(name) = opt_name {
        if is_owned_temp_filename(name) {
            let _ = fs::remove_file(history_dir.join(name));
        }
    }
}

fn cleanup_prune_txn_temp_files(history_dir: &Path, txn: &PersistedPruneTxn, include_staged: bool) {
    remove_owned_temp_file(history_dir, txn.staged_index_file_name.as_deref());
    remove_owned_temp_file(history_dir, txn.rollback_index_file_name.as_deref());
    remove_owned_temp_file(history_dir, txn.rollback_temp_file_name.as_deref());
    remove_owned_temp_file(history_dir, txn.target_backup_file_name.as_deref());
    for op in &txn.ops {
        match op {
            PersistedPruneOp::ReplacePack {
                staged_file_name,
                backup_file_name,
                ..
            } => {
                if include_staged {
                    remove_owned_temp_file(history_dir, Some(staged_file_name.as_str()));
                }
                remove_owned_temp_file(history_dir, backup_file_name.as_deref());
            }
            PersistedPruneOp::RemovePack {
                backup_file_name, ..
            } => {
                remove_owned_temp_file(history_dir, backup_file_name.as_deref());
            }
        }
    }
}

fn verify_index_packs_intact(history_dir: &Path, index: &HistoryIndex) -> Result<(), String> {
    for entry in &index.entries {
        if entry.snapshot_count == 0 {
            continue;
        }
        let note_id_u64 = parse_note_id_hex(&entry.note_id)?;
        let p = pack_path(history_dir, &entry.note_id)?;
        if !p.is_file() {
            return Err(format!(
                "Expected pre-commit history pack {} for {} is missing",
                p.display(),
                entry.note_id
            ));
        }
        let read_res = scan_pack_file(&p, note_id_u64, PackScanMode::FullVerify).map_err(|e| {
            format!(
                "Pre-commit history pack {} validation failed: {e}",
                p.display()
            )
        })?;
        if read_res.truncated_tail || read_res.records.len() != entry.snapshot_count {
            return Err(format!(
                "Pre-commit history pack {} count mismatch (expected {}, found {}, truncated={})",
                p.display(),
                entry.snapshot_count,
                read_res.records.len(),
                read_res.truncated_tail
            ));
        }
    }
    Ok(())
}

fn persist_txn_file(txn_path: &Path, txn: &PersistedPruneTxn) -> Result<(), String> {
    let txn_bytes = serde_json::to_vec_pretty(txn)
        .map_err(|e| format!("Failed to serialize prune transaction: {e}"))?;
    write_atomic_durable(txn_path, &txn_bytes)
        .map_err(|e| format!("Failed to persist prune transaction: {e}"))
}

fn restore_pack_from_backup_file(
    history_dir: &Path,
    txn_path: &Path,
    txn: &mut PersistedPruneTxn,
    dest_pack: &Path,
    opt_backup_name: Option<&str>,
) -> Result<(), String> {
    let Some(bak_name) = opt_backup_name else {
        return Ok(());
    };
    if !is_owned_temp_filename(bak_name) {
        return Err(format!(
            "Invalid backup temp filename in prune transaction: {bak_name}"
        ));
    }
    let bak_path = history_dir.join(bak_name);
    if !bak_path.is_file() {
        if dest_pack.is_file() {
            return Ok(());
        }
        return Err(format!(
            "Rollback backup {} for {} is missing",
            bak_path.display(),
            dest_pack.display()
        ));
    }
    let bak_bytes = fs::read(&bak_path)
        .map_err(|e| format!("Failed to read rollback backup {}: {e}", bak_path.display()))?;
    if fs::read(dest_pack).ok().as_deref() == Some(bak_bytes.as_slice()) {
        return Ok(());
    }
    remove_owned_temp_file(history_dir, txn.rollback_temp_file_name.as_deref());
    let mut guard = create_exclusive_sibling_temp(history_dir, &bak_bytes, true)
        .map_err(|e| format!("Failed to stage rollback pack {}: {e}", dest_pack.display()))?;
    txn.rollback_temp_file_name = owned_guard_file_name(Some(&guard))?;
    persist_txn_file(txn_path, txn)?;
    publish_staged_temp_durable(&mut guard, dest_pack, true).map_err(|e| {
        format!(
            "Failed to restore history pack {} during rollback: {e}",
            dest_pack.display()
        )
    })?;
    Ok(())
}

fn execute_prune_rollback_locked(
    canon_root: &Path,
    history_dir: &Path,
    txn_path: &Path,
    txn: &mut PersistedPruneTxn,
) -> Result<HistoryIndex, String> {
    // R1: Restore any pruned/compacted packs on other notes in reverse order.
    let ops_snapshot = txn.ops.clone();
    for op in ops_snapshot.iter().rev() {
        let (note_id, bak_name) = match op {
            PersistedPruneOp::ReplacePack {
                note_id,
                backup_file_name,
                ..
            } => (note_id, backup_file_name.as_deref()),
            PersistedPruneOp::RemovePack {
                note_id,
                backup_file_name,
            } => (note_id, backup_file_name.as_deref()),
        };
        let dest_pack = pack_path(history_dir, note_id)?;
        restore_pack_from_backup_file(history_dir, txn_path, txn, &dest_pack, bak_name)?;
    }

    // R2: Undo the target note pack change with explicit error propagation.
    if !txn.target_note_id.is_empty() {
        let target_pack = pack_path(history_dir, &txn.target_note_id)?;
        if txn.target_pack_created {
            match fs::remove_file(&target_pack) {
                Ok(()) => {
                    let _ = sync_parent_dir(&target_pack);
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(format!(
                        "Failed to remove target pack {} during rollback: {err}",
                        target_pack.display()
                    ));
                }
            }
        } else if let Some(prev_len) = txn.target_prev_len {
            if target_pack.is_file() {
                let cur_len = fs::metadata(&target_pack)
                    .map_err(|e| {
                        format!(
                            "Failed to stat target pack {} during rollback: {e}",
                            target_pack.display()
                        )
                    })?
                    .len();
                if cur_len != prev_len {
                    let file = OpenOptions::new()
                        .write(true)
                        .open(&target_pack)
                        .map_err(|e| {
                            format!(
                                "Failed to open target pack {} for rollback truncation: {e}",
                                target_pack.display()
                            )
                        })?;
                    file.set_len(prev_len)
                        .and_then(|()| file.sync_all())
                        .map_err(|e| {
                            format!(
                                "Failed to truncate target pack {} during rollback: {e}",
                                target_pack.display()
                            )
                        })?;
                }
            }
        } else {
            let target_bak = txn.target_backup_file_name.clone();
            restore_pack_from_backup_file(
                history_dir,
                txn_path,
                txn,
                &target_pack,
                target_bak.as_deref(),
            )?;
        }

        // R3: Ensure any newly created target pack is gone and verify all pre-commit packs on disk.
        if txn.target_pack_created && target_pack.exists() {
            return Err(format!(
                "Target history pack {} still exists before restoring pre-commit index",
                target_pack.display()
            ));
        }
    }
    verify_index_packs_intact(history_dir, &txn.pre_commit_index)?;
    let mut restored_index = txn.pre_commit_index.clone();
    reconcile_physical_pack_bytes_and_orphans(history_dir, &mut restored_index);
    let current_disk_index = read_index(history_dir).ok();
    if current_disk_index.as_ref() != Some(&restored_index) {
        let existing_rb_name = (restored_index == txn.pre_commit_index)
            .then_some(txn.rollback_index_file_name.as_deref())
            .flatten()
            .filter(|name| is_owned_temp_filename(name))
            .map(str::to_string)
            .filter(|name| history_dir.join(name).is_file());

        if let Some(name) = existing_rb_name {
            let mut existing_guard = OwnedTempGuard {
                path: history_dir.join(name),
                armed: false,
            };
            publish_staged_index(history_dir, &mut existing_guard)?;
        } else {
            remove_owned_temp_file(history_dir, txn.rollback_index_file_name.as_deref());
            let mut rollback_idx_guard = stage_index_temp(history_dir, &restored_index)?;
            txn.rollback_index_file_name = owned_guard_file_name(Some(&rollback_idx_guard))?;
            persist_txn_file(txn_path, txn)?;
            rollback_idx_guard.armed = false;
            publish_staged_index(history_dir, &mut rollback_idx_guard)?;
        }
    }

    // R4: Remove only owned tx temps and clear prune-txn.json.
    cleanup_prune_txn_temp_files(history_dir, txn, true);
    match fs::remove_file(txn_path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!(
                "Failed to clear rolled-back prune transaction {}: {err}",
                txn_path.display()
            ));
        }
    }
    if let Ok(mut map) = history_mem_map().lock() {
        map.remove(canon_root);
    }
    Ok(restored_index)
}

struct VaultPrunePlan {
    next_index: HistoryIndex,
    changed: bool,
    pruned_non_expired: bool,
    ops: Vec<StagedPruneOp>,
}

fn sum_physical_swhst_bytes(history_dir: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(history_dir) else {
        return 0;
    };
    let mut sum = 0u64;
    for item in rd.flatten() {
        let path = item.path();
        if path.extension().and_then(|e| e.to_str()) == Some("swhst") {
            sum = sum.saturating_add(item.metadata().map(|m| m.len()).unwrap_or(0));
        }
    }
    sum
}

impl VaultPrunePlan {
    fn to_persisted_ops(&self) -> Result<Vec<PersistedPruneOp>, String> {
        let mut out = Vec::with_capacity(self.ops.len());
        for op in &self.ops {
            match op {
                StagedPruneOp::ReplacePack {
                    note_id,
                    staged,
                    backup_guard,
                    ..
                } => {
                    let staged_file_name = owned_guard_file_name(Some(staged))?
                        .ok_or_else(|| "Missing staged pack filename".to_string())?;
                    let backup_file_name = owned_guard_file_name(backup_guard.as_ref())?;
                    out.push(PersistedPruneOp::ReplacePack {
                        note_id: note_id.clone(),
                        staged_file_name,
                        backup_file_name,
                    });
                }
                StagedPruneOp::RemovePack {
                    note_id,
                    backup_guard,
                    ..
                } => {
                    let backup_file_name = owned_guard_file_name(backup_guard.as_ref())?;
                    out.push(PersistedPruneOp::RemovePack {
                        note_id: note_id.clone(),
                        backup_file_name,
                    });
                }
            }
        }
        Ok(out)
    }

    fn disarm_all(&mut self) {
        for op in &mut self.ops {
            match op {
                StagedPruneOp::ReplacePack {
                    staged,
                    backup_guard,
                    ..
                } => {
                    staged.armed = false;
                    if let Some(ref mut g) = backup_guard {
                        g.armed = false;
                    }
                }
                StagedPruneOp::RemovePack { backup_guard, .. } => {
                    if let Some(ref mut g) = backup_guard {
                        g.armed = false;
                    }
                }
            }
        }
    }

    fn apply_ops_checked(
        &mut self,
        history_dir: &Path,
        max_vault_bytes: u64,
    ) -> Result<(), String> {
        for op in &mut self.ops {
            match op {
                StagedPruneOp::ReplacePack {
                    pack_path, staged, ..
                } => {
                    publish_staged_temp_durable(staged, pack_path, true).map_err(|err| {
                        format!(
                            "Failed to publish pruned pack {}: {err}",
                            pack_path.display()
                        )
                    })?;
                }
                StagedPruneOp::RemovePack { pack_path, .. } => {
                    match fs::remove_file(pack_path.as_path()) {
                        Ok(()) => {}
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                        Err(err) => {
                            return Err(format!(
                                "Failed to remove pruned pack {}: {err}",
                                pack_path.display()
                            ));
                        }
                    }
                }
            }
        }

        let physical_total = sum_physical_swhst_bytes(history_dir);
        if physical_total > max_vault_bytes {
            return Err(format!(
                "Verified physical history bytes ({physical_total}) exceed vault limit ({max_vault_bytes}) after pruning"
            ));
        }
        Ok(())
    }
}

fn read_pack_backup_if_present(path: &Path) -> Result<Option<Vec<u8>>, ()> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

fn can_modify_pack_path(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(meta) => !meta.permissions().readonly(),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

fn plan_vault_prune_locked(
    history_dir: &Path,
    index: &HistoryIndex,
    target_note_id: &str,
    projected_target_bytes: u64,
    limits: HistoryRetentionLimits,
    now_ms: u64,
) -> Result<Option<VaultPrunePlan>, String> {
    let mut next_index = index.clone();
    let orphan_bytes = reconcile_physical_pack_bytes_and_orphans(history_dir, &mut next_index);

    let other_total = |idx: &HistoryIndex| -> u64 {
        idx.entries
            .iter()
            .filter(|e| e.note_id != target_note_id)
            .map(|e| e.pack_bytes)
            .sum::<u64>()
            .saturating_add(orphan_bytes)
    };

    if other_total(&next_index).saturating_add(projected_target_bytes) <= limits.max_vault_bytes {
        return Ok(Some(VaultPrunePlan {
            next_index,
            changed: false,
            pruned_non_expired: false,
            ops: Vec::new(),
        }));
    }

    let mut any_index_change = false;
    let mut pruned_non_expired = false;
    let mut ops = Vec::new();

    // 1. Plan expired tombstone removals (> tombstone_retention_ms) without touching disk yet.
    let mut kept_entries = Vec::with_capacity(next_index.entries.len());
    for entry in next_index.entries.drain(..) {
        if entry.note_id != target_note_id {
            if let NoteHistoryStatus::Deleted { deleted_at_ms } = entry.status {
                if now_ms.saturating_sub(deleted_at_ms) >= limits.tombstone_retention_ms {
                    if let Ok(p) = pack_path(history_dir, &entry.note_id) {
                        if can_modify_pack_path(&p) {
                            if let Ok(original_bytes) = read_pack_backup_if_present(&p) {
                                let backup_guard = stage_pack_backup_guard(
                                    history_dir,
                                    original_bytes.as_deref(),
                                )?;
                                ops.push(StagedPruneOp::RemovePack {
                                    note_id: entry.note_id.clone(),
                                    pack_path: p,
                                    backup_guard,
                                });
                                any_index_change = true;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        kept_entries.push(entry);
    }
    next_index.entries = kept_entries;

    if other_total(&next_index).saturating_add(projected_target_bytes) <= limits.max_vault_bytes {
        return Ok(Some(VaultPrunePlan {
            next_index,
            changed: any_index_change,
            pruned_non_expired: false,
            ops,
        }));
    }

    // 2. Plan oldest automatic revisions across other notes (deleted first, then active),
    // staging compacted packs to temporary files while keeping original packs intact until commit.
    let mut order: Vec<usize> = (0..next_index.entries.len())
        .filter(|&i| next_index.entries[i].note_id != target_note_id)
        .collect();
    order.sort_by_key(|&idx| {
        let e = &next_index.entries[idx];
        let is_deleted = matches!(e.status, NoteHistoryStatus::Deleted { .. });
        (!is_deleted, e.last_updated_ms)
    });

    for idx in order {
        let mut current_total = other_total(&next_index).saturating_add(projected_target_bytes);
        if current_total <= limits.max_vault_bytes {
            break;
        }
        let other_baseline = other_total(&next_index)
            .saturating_sub(next_index.entries[idx].pack_bytes)
            .saturating_add(projected_target_bytes);
        let entry = &mut next_index.entries[idx];
        let Ok(note_id_u64) = parse_note_id_hex(&entry.note_id) else {
            continue;
        };
        let Ok(p_path) = pack_path(history_dir, &entry.note_id) else {
            continue;
        };
        if !can_modify_pack_path(&p_path) {
            continue;
        }
        let Ok(original_bytes) = read_pack_backup_if_present(&p_path) else {
            continue;
        };
        let Ok(read_res) = read_pack_file(&p_path, note_id_u64) else {
            continue;
        };
        let mut records = read_res.records;
        let full_texts = resolve_all_records_full_text(&records);
        let mut candidate_records = records.clone();
        let mut candidate_encoded: Option<Vec<u8>> = None;

        while current_total > limits.max_vault_bytes {
            let Some(p_idx) = pick_eviction_index(
                &candidate_records,
                limits.max_snapshots_per_note,
                None,
                false,
            ) else {
                break;
            };
            candidate_records.remove(p_idx);
            if candidate_records.is_empty() {
                current_total = current_total.saturating_sub(entry.pack_bytes);
                records = Vec::new();
                candidate_encoded = None;
                break;
            }
            if let Ok(encoded) =
                rebuild_normalized_pack_bytes(note_id_u64, &candidate_records, &full_texts)
            {
                let new_len = encoded.len() as u64;
                current_total = other_baseline.saturating_add(new_len);
                records = candidate_records.clone();
                candidate_encoded = Some(encoded);
            } else {
                break;
            }
        }

        if records.is_empty() {
            let backup_guard = stage_pack_backup_guard(history_dir, original_bytes.as_deref())?;
            ops.push(StagedPruneOp::RemovePack {
                note_id: entry.note_id.clone(),
                pack_path: p_path,
                backup_guard,
            });
            entry.pack_bytes = 0;
            entry.snapshot_count = 0;
            clear_entry_coalesce_state(entry);
            any_index_change = true;
            pruned_non_expired = true;
        } else if let Some(encoded) = candidate_encoded {
            let staged = stage_validated_pack(history_dir, note_id_u64, &encoded, limits)?;
            let staged_len = fs::metadata(&staged.path)
                .map(|m| m.len())
                .unwrap_or(encoded.len() as u64);
            let backup_guard = stage_pack_backup_guard(history_dir, original_bytes.as_deref())?;
            ops.push(StagedPruneOp::ReplacePack {
                note_id: entry.note_id.clone(),
                pack_path: p_path,
                staged,
                backup_guard,
            });
            entry.snapshot_count = records.len();
            entry.pack_bytes = staged_len;
            clear_entry_coalesce_state(entry);
            any_index_change = true;
            pruned_non_expired = true;
        }
    }

    if other_total(&next_index).saturating_add(projected_target_bytes) <= limits.max_vault_bytes {
        next_index.entries.retain(|e| {
            !matches!(e.status, NoteHistoryStatus::Deleted { .. }) || e.snapshot_count > 0
        });
        return Ok(Some(VaultPrunePlan {
            next_index,
            changed: any_index_change,
            pruned_non_expired,
            ops,
        }));
    }

    // 3. Plan removal of oldest non-protected tombstones without touching disk yet.
    let mut tombstones: Vec<usize> = next_index
        .entries
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            if e.note_id != target_note_id && matches!(e.status, NoteHistoryStatus::Deleted { .. })
            {
                Some(i)
            } else {
                None
            }
        })
        .collect();
    tombstones.sort_by_key(|&i| next_index.entries[i].last_updated_ms);
    let mut removed_indices = HashSet::new();
    let mut running_other = other_total(&next_index);

    for idx in tombstones {
        if running_other.saturating_add(projected_target_bytes) <= limits.max_vault_bytes {
            break;
        }
        let entry = &next_index.entries[idx];
        if let Ok(p) = pack_path(history_dir, &entry.note_id) {
            if can_modify_pack_path(&p) {
                if let Ok(original_bytes) = read_pack_backup_if_present(&p) {
                    let backup_guard =
                        stage_pack_backup_guard(history_dir, original_bytes.as_deref())?;
                    ops.push(StagedPruneOp::RemovePack {
                        note_id: entry.note_id.clone(),
                        pack_path: p,
                        backup_guard,
                    });
                    running_other = running_other.saturating_sub(entry.pack_bytes);
                    removed_indices.insert(idx);
                    any_index_change = true;
                }
            }
        }
    }
    if !removed_indices.is_empty() {
        let mut next = Vec::with_capacity(next_index.entries.len() - removed_indices.len());
        for (i, e) in next_index.entries.drain(..).enumerate() {
            if !removed_indices.contains(&i) {
                next.push(e);
            }
        }
        next_index.entries = next;
    }

    let before_len = next_index.entries.len();
    next_index
        .entries
        .retain(|e| !matches!(e.status, NoteHistoryStatus::Deleted { .. }) || e.snapshot_count > 0);
    if next_index.entries.len() != before_len {
        any_index_change = true;
    }

    if other_total(&next_index).saturating_add(projected_target_bytes) > limits.max_vault_bytes {
        return Ok(None);
    }

    Ok(Some(VaultPrunePlan {
        next_index,
        changed: any_index_change,
        pruned_non_expired: pruned_non_expired || !removed_indices.is_empty(),
        ops,
    }))
}

fn reconcile_journal_into_index(
    canon_root: &Path,
    history_dir: &Path,
    index: &mut HistoryIndex,
    case_sensitive: bool,
) -> Result<bool, String> {
    let journal_path = history_dir.join(JOURNAL_FILE_NAME);
    if !journal_path.exists() {
        return Ok(false);
    }
    let raw = fs::read_to_string(&journal_path).map_err(|e| {
        format!(
            "Failed to read pending history journal {} (preserved for manual recovery): {e}",
            journal_path.display()
        )
    })?;
    let op = serde_json::from_str::<PendingJournalOp>(&raw).map_err(|e| {
        format!(
            "Pending history journal {} is corrupted (preserved for manual recovery): {e}",
            journal_path.display()
        )
    })?;

    match op {
        PendingJournalOp::Rename {
            pairs,
            recorded_at_ms,
        } => {
            for (old_rel, new_rel) in pairs {
                let old_exists = canon_root.join(&old_rel).exists();
                let new_exists = canon_root.join(&new_rel).exists();
                let old_key = path_lookup_key(&old_rel, case_sensitive);
                let new_key = path_lookup_key(&new_rel, case_sensitive);

                if !old_exists && new_exists {
                    if let Some(entry) = index.entries.iter_mut().find(|e| {
                        matches!(e.status, NoteHistoryStatus::Active)
                            && path_lookup_key(&e.rel_path, case_sensitive) == old_key
                    }) {
                        entry.rel_path = new_rel;
                        entry.last_updated_ms = recorded_at_ms;
                    }
                } else if old_exists && !new_exists {
                    // Rename did not happen on disk; keep Active entry at old_rel.
                } else if old_key != new_key {
                    for entry in &mut index.entries {
                        if matches!(entry.status, NoteHistoryStatus::Active) {
                            let k = path_lookup_key(&entry.rel_path, case_sensitive);
                            if k == old_key || k == new_key {
                                entry.status = NoteHistoryStatus::Ambiguous {
                                    reason: format!(
                                        "Interrupted rename between '{old_rel}' and '{new_rel}'"
                                    ),
                                    recorded_at_ms,
                                };
                            }
                        }
                    }
                }
            }
        }
        PendingJournalOp::Delete {
            rel_paths,
            recorded_at_ms,
        } => {
            for rel in rel_paths {
                let key = path_lookup_key(&rel, case_sensitive);
                let exists = canon_root.join(&rel).exists();
                if let Some(entry) = index.entries.iter_mut().find(|e| {
                    matches!(e.status, NoteHistoryStatus::Active)
                        && path_lookup_key(&e.rel_path, case_sensitive) == key
                }) {
                    if !exists {
                        entry.status = NoteHistoryStatus::Deleted {
                            deleted_at_ms: recorded_at_ms,
                        };
                    } else {
                        entry.status = NoteHistoryStatus::Ambiguous {
                            reason: format!(
                                "Interrupted delete of '{rel}' while file is still present on disk"
                            ),
                            recorded_at_ms,
                        };
                    }
                }
            }
        }
    }

    Ok(true)
}

fn recover_pending_prune_txn_locked(
    canon_root: &Path,
    history_dir: &Path,
    index: &mut HistoryIndex,
) -> Result<bool, String> {
    let txn_path = history_dir.join(PRUNE_TXN_FILE_NAME);
    if !txn_path.exists() {
        return Ok(false);
    }
    let raw = fs::read_to_string(&txn_path).map_err(|e| {
        format!(
            "Failed to read pending history compaction transaction {} (preserved for recovery): {e}",
            txn_path.display()
        )
    })?;
    let mut txn = serde_json::from_str::<PersistedPruneTxn>(&raw).map_err(|e| {
        format!(
            "Pending history compaction transaction {} is corrupted (preserved for recovery): {e}",
            txn_path.display()
        )
    })?;
    if txn.version != 1 {
        return Err(format!(
            "Unsupported history compaction transaction version {}",
            txn.version
        ));
    }

    if txn.phase == PersistedPrunePhase::RollingBack {
        *index = execute_prune_rollback_locked(canon_root, history_dir, &txn_path, &mut txn)?;
        return Ok(true);
    }

    if *index == txn.committed_index {
        if !txn.target_note_id.is_empty() {
            let target_u64 = parse_note_id_hex(&txn.target_note_id)?;
            let target_pack = pack_path(history_dir, &txn.target_note_id)?;
            if !target_pack.is_file() {
                if txn.target_pack_created {
                    match verify_index_packs_intact(history_dir, &txn.pre_commit_index) {
                        Ok(()) => {
                            *index = execute_prune_rollback_locked(
                                canon_root,
                                history_dir,
                                &txn_path,
                                &mut txn,
                            )?;
                            return Ok(true);
                        }
                        Err(verify_err) => {
                            return Err(format!(
                                "Committed target history pack {} is missing during compaction recovery (pre-commit packs not intact: {verify_err})",
                                target_pack.display()
                            ));
                        }
                    }
                }
                return Err(format!(
                    "Committed target history pack {} is missing during compaction recovery",
                    target_pack.display()
                ));
            }
            let target_res = scan_pack_file(&target_pack, target_u64, PackScanMode::FullVerify)
                .map_err(|e| {
                    format!("Committed target history pack validation failed during recovery: {e}")
                })?;
            if target_res.truncated_tail || target_res.records.is_empty() {
                return Err(
                    "Committed target history pack failed completeness check during recovery"
                        .to_string(),
                );
            }
            let committed_target_count = txn
                .committed_index
                .entries
                .iter()
                .find(|e| e.note_id == txn.target_note_id)
                .map(|e| e.snapshot_count);
            if let Some(expected_count) = committed_target_count {
                if target_res.records.len() != expected_count {
                    match verify_index_packs_intact(history_dir, &txn.pre_commit_index) {
                        Ok(()) => {
                            *index = execute_prune_rollback_locked(
                                canon_root,
                                history_dir,
                                &txn_path,
                                &mut txn,
                            )?;
                            return Ok(true);
                        }
                        Err(verify_err) => {
                            return Err(format!(
                                "Committed target history pack {} count mismatch (expected {}, found {}) during compaction recovery (pre-commit packs not intact: {verify_err})",
                                target_pack.display(),
                                expected_count,
                                target_res.records.len()
                            ));
                        }
                    }
                }
            }
        }

        for op in &txn.ops {
            match op {
                PersistedPruneOp::ReplacePack {
                    note_id,
                    staged_file_name,
                    ..
                } => {
                    if !is_owned_temp_filename(staged_file_name) {
                        return Err(format!(
                            "Invalid staged temp filename in prune transaction: {staged_file_name}"
                        ));
                    }
                    let note_id_u64 = parse_note_id_hex(note_id)?;
                    let staged_path = history_dir.join(staged_file_name);
                    let dest_pack = pack_path(history_dir, note_id)?;
                    if staged_path.is_file() {
                        let staged_res =
                            scan_pack_file(&staged_path, note_id_u64, PackScanMode::FullVerify)
                                .map_err(|e| {
                                    format!(
                                "Staged compacted pack {} validation failed during recovery: {e}",
                                staged_path.display()
                            )
                                })?;
                        if staged_res.truncated_tail {
                            return Err(format!(
                                "Staged compacted pack {} failed completeness check",
                                staged_path.display()
                            ));
                        }
                        rename_with_transient_retry(&staged_path, &dest_pack).map_err(|e| {
                            format!(
                                "Failed to finalize compacted pack {} during recovery: {e}",
                                dest_pack.display()
                            )
                        })?;
                        let _ = sync_parent_dir(&dest_pack);
                    }
                    if !dest_pack.is_file() {
                        return Err(format!(
                            "Compacted history pack {} missing during recovery",
                            dest_pack.display()
                        ));
                    }
                    let dest_res =
                        scan_pack_file(&dest_pack, note_id_u64, PackScanMode::FullVerify).map_err(
                            |e| {
                                format!(
                                    "Compacted history pack {} decode failed during recovery: {e}",
                                    dest_pack.display()
                                )
                            },
                        )?;
                    let expected_op_count = txn
                        .committed_index
                        .entries
                        .iter()
                        .find(|e| e.note_id == *note_id)
                        .map(|e| e.snapshot_count);
                    if dest_res.truncated_tail
                        || dest_res.records.is_empty()
                        || expected_op_count.is_some_and(|exp| dest_res.records.len() != exp)
                    {
                        return Err(format!(
                            "Compacted history pack {} is incomplete after recovery",
                            dest_pack.display()
                        ));
                    }
                }
                PersistedPruneOp::RemovePack { note_id, .. } => {
                    let dest_pack = pack_path(history_dir, note_id)?;
                    match fs::remove_file(&dest_pack) {
                        Ok(()) => {}
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                        Err(err) => {
                            return Err(format!(
                                "Failed to remove pruned pack {} during recovery: {err}",
                                dest_pack.display()
                            ));
                        }
                    }
                }
            }
        }

        cleanup_prune_txn_temp_files(history_dir, &txn, false);

        reconcile_physical_pack_bytes_and_orphans(history_dir, index);
        let physical_total = sum_physical_swhst_bytes(history_dir);
        if physical_total > txn.max_vault_bytes {
            return Err(format!(
                "Verified physical history bytes ({physical_total}) exceed vault limit ({}) after compaction recovery",
                txn.max_vault_bytes
            ));
        }
        if read_index(history_dir).ok().as_ref() != Some(index) {
            let mut refresh_idx_guard = stage_index_temp(history_dir, index)?;
            txn.staged_index_file_name = owned_guard_file_name(Some(&refresh_idx_guard))?;
            persist_txn_file(&txn_path, &txn)?;
            refresh_idx_guard.armed = false;
            publish_staged_index(history_dir, &mut refresh_idx_guard)?;
        }
        if let Some(ref ret_json) = txn.target_retention_json {
            write_atomic_durable(&history_dir.join(RETENTION_FILE_NAME), ret_json.as_bytes())
                .map_err(|e| {
                    format!("Failed to finalize history limit file during recovery: {e}")
                })?;
        }
        fs::remove_file(&txn_path).map_err(|e| {
            format!(
                "Failed to clear recovered prune transaction {}: {e}",
                txn_path.display()
            )
        })?;
    } else {
        *index = execute_prune_rollback_locked(canon_root, history_dir, &txn_path, &mut txn)?;
    }

    if let Ok(mut map) = history_mem_map().lock() {
        map.remove(canon_root);
    }
    Ok(true)
}

fn reconcile_and_commit_journal_locked(
    canon_root: &Path,
    history_dir: &Path,
    index: &mut HistoryIndex,
    case_sensitive: bool,
) -> Result<bool, String> {
    let recovered_prune = recover_pending_prune_txn_locked(canon_root, history_dir, index)?;
    let had_journal = reconcile_journal_into_index(canon_root, history_dir, index, case_sensitive)?;
    if had_journal {
        write_index(history_dir, index)?;
        let _ = fs::remove_file(history_dir.join(JOURNAL_FILE_NAME));
    }
    Ok(recovered_prune || had_journal)
}

fn reconcile_missing_active_entries(
    canon_root: &Path,
    index: &mut HistoryIndex,
    now_ms: u64,
) -> bool {
    let mut changed = false;
    for entry in &mut index.entries {
        if matches!(entry.status, NoteHistoryStatus::Active)
            && !canon_root.join(&entry.rel_path).is_file()
        {
            entry.status = NoteHistoryStatus::Deleted {
                deleted_at_ms: now_ms,
            };
            changed = true;
        }
    }
    changed
}

pub fn history_index_exists(canon_root: &Path) -> bool {
    let hdir = history_dir_for_root(canon_root);
    hdir.join(INDEX_FILE_NAME).is_file()
        || hdir.join(JOURNAL_FILE_NAME).is_file()
        || hdir.join(PRUNE_TXN_FILE_NAME).is_file()
}

pub fn begin_journal_op_locked(canon_root: &Path, op: &PendingJournalOp) -> Result<(), String> {
    let history_dir = history_dir_for_root(canon_root);
    let cfg = read_config_from_dir(&history_dir);
    ensure_history_dir_and_gitignore(&history_dir, &cfg)?;
    let journal_path = history_dir.join(JOURNAL_FILE_NAME);
    if journal_path.exists() {
        let case_sensitive = detect_case_sensitive(canon_root, &history_dir);
        let mut index = read_index(&history_dir)?;
        let _ = reconcile_and_commit_journal_locked(
            canon_root,
            &history_dir,
            &mut index,
            case_sensitive,
        )?;
    }
    let json = serde_json::to_string(op)
        .map_err(|e| format!("Failed to serialize history journal: {e}"))?;
    write_atomic_durable_detailed(&journal_path, json.as_bytes())
        .map(|_| ())
        .map_err(|e| format!("Failed to write history journal: {e}"))
}

pub fn clear_journal_op_locked(canon_root: &Path) {
    let _ = fs::remove_file(history_dir_for_root(canon_root).join(JOURNAL_FILE_NAME));
}

pub fn commit_rename_locked(canon_root: &Path, pairs: &[(String, String)]) -> Result<(), String> {
    if pairs.is_empty() {
        return Ok(());
    }
    let history_dir = history_dir_for_root(canon_root);
    let case_sensitive = detect_case_sensitive(canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let _ = recover_pending_prune_txn_locked(canon_root, &history_dir, &mut index)?;
    let mut updated =
        reconcile_journal_into_index(canon_root, &history_dir, &mut index, case_sensitive)?;

    for (old_rel, new_rel) in pairs {
        if let Some(entry) = index.entries.iter_mut().find(|e| {
            matches!(e.status, NoteHistoryStatus::Active)
                && paths_match_for_history(canon_root, &e.rel_path, old_rel, case_sensitive)
        }) {
            entry.rel_path = new_rel.clone();
            entry.last_updated_ms = now_ms;
            updated = true;
        }
    }
    if updated {
        write_index(&history_dir, &index)?;
    }
    clear_journal_op_locked(canon_root);
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(canon_root) {
            mem.index_stamp = idx_stamp;
            for (old_rel, new_rel) in pairs {
                let old_k = path_lookup_key(old_rel, case_sensitive);
                let new_k = path_lookup_key(new_rel, case_sensitive);
                if let Some(c) = mem.coalesce.remove(&old_k) {
                    mem.coalesce.insert(new_k, c);
                }
            }
        }
    }
    Ok(())
}

pub fn commit_delete_locked(canon_root: &Path, rel_paths: &[String]) -> Result<(), String> {
    if rel_paths.is_empty() {
        return Ok(());
    }
    let history_dir = history_dir_for_root(canon_root);
    let case_sensitive = detect_case_sensitive(canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let _ = recover_pending_prune_txn_locked(canon_root, &history_dir, &mut index)?;
    let mut updated =
        reconcile_journal_into_index(canon_root, &history_dir, &mut index, case_sensitive)?;

    for rel in rel_paths {
        if let Some(entry) = index.entries.iter_mut().find(|e| {
            matches!(e.status, NoteHistoryStatus::Active)
                && paths_match_for_history(canon_root, &e.rel_path, rel, case_sensitive)
        }) {
            entry.status = NoteHistoryStatus::Deleted {
                deleted_at_ms: now_ms,
            };
            entry.last_updated_ms = now_ms;
            updated = true;
        }
    }
    if updated {
        write_index(&history_dir, &index)?;
    }
    clear_journal_op_locked(canon_root);
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(canon_root) {
            mem.index_stamp = idx_stamp;
            for rel in rel_paths {
                mem.coalesce.remove(&path_lookup_key(rel, case_sensitive));
            }
        }
    }
    Ok(())
}

/// Immediately tombstones any `Active` history entry for missing path(s) when deletion is observed.
pub fn mark_paths_deleted_on_disk(root: &Path, rel_paths: &[String]) -> Result<(), String> {
    if rel_paths.is_empty() {
        return Ok(());
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    if !history_index_exists(&canon_root) {
        return Ok(());
    }
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let mut changed =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;

    for rel in rel_paths {
        let Ok(norm) = normalize_rel_path(rel) else {
            continue;
        };
        if canon_root.join(&norm).is_file() {
            continue;
        }
        for entry in &mut index.entries {
            if matches!(entry.status, NoteHistoryStatus::Active)
                && paths_match_for_history(&canon_root, &entry.rel_path, &norm, case_sensitive)
            {
                entry.status = NoteHistoryStatus::Deleted {
                    deleted_at_ms: now_ms,
                };
                entry.last_updated_ms = now_ms;
                changed = true;
            }
        }
    }
    if changed {
        write_index(&history_dir, &index)?;
    }
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(&canon_root) {
            mem.index_stamp = idx_stamp;
            for rel in rel_paths {
                if let Ok(norm) = normalize_rel_path(rel) {
                    mem.coalesce.remove(&path_lookup_key(&norm, case_sensitive));
                }
            }
        }
    }
    Ok(())
}

/// Closes any stale `Active` history mapping at `rel_path` right before a fresh note creation so
/// the newly created note always receives an independent history ID.
pub(crate) fn close_active_entry_for_new_file_locked(
    canon_root: &Path,
    _lock: &VaultWriteLock,
    rel_path: &str,
) -> Result<(), String> {
    if !history_index_exists(canon_root) {
        return Ok(());
    }
    let norm = normalize_rel_path(rel_path)?;
    let history_dir = history_dir_for_root(canon_root);
    let case_sensitive = detect_case_sensitive(canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let mut changed =
        reconcile_and_commit_journal_locked(canon_root, &history_dir, &mut index, case_sensitive)?;

    let key = path_lookup_key(&norm, case_sensitive);
    for entry in &mut index.entries {
        if matches!(entry.status, NoteHistoryStatus::Active)
            && paths_match_for_history(canon_root, &entry.rel_path, &norm, case_sensitive)
        {
            entry.status = NoteHistoryStatus::Deleted {
                deleted_at_ms: now_ms,
            };
            entry.last_updated_ms = now_ms;
            changed = true;
        }
    }
    if changed {
        write_index(&history_dir, &index)?;
    }
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(canon_root) {
            mem.index_stamp = idx_stamp;
            mem.coalesce.remove(&key);
        }
    }
    Ok(())
}

fn try_fast_coalesced_hit(
    canon_root: &Path,
    rel_path: &str,
    previous_hash: &str,
    trigger: HistoryTrigger,
    now_ms: u64,
    limits: HistoryRetentionLimits,
    next_disk_hash: Option<&str>,
) -> Option<CaptureOutcome> {
    if !trigger.is_coalesce_trigger() {
        return None;
    }
    let history_dir = history_dir_for_root(canon_root);
    if file_stamp(&history_dir.join(PRUNE_TXN_FILE_NAME)).unwrap_or((0, 0)) != (0, 0) {
        return None;
    }
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME))?;
    let ret_stamp = file_stamp(&history_dir.join(RETENTION_FILE_NAME))?;
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME))?;
    let (note_pack, expected_pack_stamp, key_for_update) = {
        let map = history_mem_map().lock().ok()?;
        let mem = map.get(canon_root)?;
        if mem.config_stamp != Some(cfg_stamp)
            || mem.retention_stamp != Some(ret_stamp)
            || mem.index_stamp != Some(idx_stamp)
        {
            return None;
        }
        let cfg = mem.config.as_ref()?;
        if cfg.warning.is_some() {
            return None;
        }
        if !cfg.enabled {
            return Some(CaptureOutcome::Disabled);
        }
        let case_sensitive = mem.case_sensitive?;
        let key = path_lookup_key(rel_path, case_sensitive);
        let entry = mem.coalesce.get(&key)?;
        if entry.last_trigger == trigger
            && entry.last_saved_hash == previous_hash
            && now_ms.saturating_sub(entry.window_start_ms) < limits.coalesce_window_ms
        {
            (entry.pack_path.clone(), entry.pack_stamp, key)
        } else {
            return None;
        }
    };
    let cur_pack_stamp = file_stamp(&note_pack)?;
    if cur_pack_stamp != expected_pack_stamp || cur_pack_stamp.1 <= SWHST_HEADER_LEN as u64 {
        return None;
    }
    if let Some(next_hash) = next_disk_hash {
        if let Ok(mut map) = history_mem_map().lock() {
            if let Some(mem) = map.get_mut(canon_root) {
                if let Some(entry) = mem.coalesce.get_mut(&key_for_update) {
                    if entry.last_saved_hash == previous_hash {
                        entry.last_saved_hash = next_hash.to_string();
                    }
                }
            }
        }
    }
    Some(CaptureOutcome::Coalesced)
}

#[allow(clippy::too_many_arguments)]
fn update_mem_coalesce_after_write(
    canon_root: &Path,
    rel_path: &str,
    case_sensitive: bool,
    cfg: &VaultHistoryConfig,
    config_stamp: Option<(u128, u64)>,
    retention_stamp: Option<(u128, u64)>,
    index_stamp: Option<(u128, u64)>,
    entry: CoalesceEntry,
) {
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root.to_path_buf()).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = config_stamp;
        mem.retention_stamp = retention_stamp;
        mem.index_stamp = index_stamp;
        mem.case_sensitive = Some(case_sensitive);
        let key = path_lookup_key(rel_path, case_sensitive);
        mem.coalesce.insert(key, entry);
    }
}

pub(crate) fn update_coalesce_post_write_hash(
    canon_root: &Path,
    rel_path: &str,
    new_disk_hash: &str,
) {
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(canon_root) {
            if let Some(cs) = mem.case_sensitive {
                let key = path_lookup_key(rel_path, cs);
                if let Some(c) = mem.coalesce.get_mut(&key) {
                    c.last_saved_hash = new_disk_hash.to_string();
                }
            }
        }
    }
}

/// Captures `previous_bytes` into version history under an already-held `VaultWriteLock`.
pub fn capture_pre_write_locked(
    canon_root: &Path,
    lock: &VaultWriteLock,
    rel_path: &str,
    previous_bytes: &str,
    new_disk_hash: &str,
    trigger: HistoryTrigger,
    limits: HistoryRetentionLimits,
) -> Result<CaptureOutcome, String> {
    capture_pre_write_locked_at(
        canon_root,
        lock,
        rel_path,
        previous_bytes,
        new_disk_hash,
        trigger,
        limits,
        now_unix_ms(),
    )
}

#[allow(clippy::too_many_arguments)]
pub fn capture_pre_write_locked_at(
    canon_root: &Path,
    lock: &VaultWriteLock,
    rel_path: &str,
    previous_bytes: &str,
    new_disk_hash: &str,
    trigger: HistoryTrigger,
    limits: HistoryRetentionLimits,
    now_ms: u64,
) -> Result<CaptureOutcome, String> {
    capture_pre_write_locked_with_settings(
        canon_root,
        lock,
        rel_path,
        previous_bytes,
        new_disk_hash,
        trigger,
        limits,
        now_ms,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn capture_pre_write_locked_with_settings(
    canon_root: &Path,
    _lock: &VaultWriteLock,
    rel_path: &str,
    previous_bytes: &str,
    new_disk_hash: &str,
    trigger: HistoryTrigger,
    limits: HistoryRetentionLimits,
    now_ms: u64,
    preloaded: Option<&WriteHistorySettings>,
) -> Result<CaptureOutcome, String> {
    let norm = normalize_rel_path(rel_path)?;
    let prev_hash_u64 = fnv1a_64(previous_bytes.as_bytes());
    let prev_hash_hex = format_hash_hex(prev_hash_u64);

    if let Some(fast) = try_fast_coalesced_hit(
        canon_root,
        &norm,
        &prev_hash_hex,
        trigger,
        now_ms,
        limits,
        Some(new_disk_hash),
    ) {
        return Ok(fast);
    }

    let history_dir = history_dir_for_root(canon_root);
    let owned_settings;
    let ws = match preloaded {
        Some(s) => s,
        None => {
            owned_settings = read_history_settings_for_write(canon_root);
            &owned_settings
        }
    };
    let cfg = ws.cfg.clone();
    let cfg_stamp = ws.cfg_stamp;
    let ret_stamp = ws.ret_stamp;
    if !cfg.enabled {
        let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
        if let Ok(mut map) = history_mem_map().lock() {
            let mem = map.entry(canon_root.to_path_buf()).or_default();
            mem.config = Some(cfg.clone());
            mem.config_stamp = cfg_stamp;
            mem.retention_stamp = ret_stamp;
            mem.index_stamp = idx_stamp;
            mem.coalesce.clear();
        }
        if cfg.config_error {
            if let Some(warn) = cfg.warning {
                return Err(warn);
            }
        }
        return Ok(CaptureOutcome::Disabled);
    }

    let (limits, retention_warning) = resolve_limits_from_state(&ws.retention_state, Some(limits));

    if previous_bytes.len() > MAX_RECORD_PAYLOAD_BYTES
        || (limits.max_bytes_per_note != u64::MAX
            && (previous_bytes.len() as u64) + (SWHST_HEADER_LEN + MIN_RECORD_BODY_LEN) as u64
                > limits.max_bytes_per_note)
    {
        return Ok(CaptureOutcome::SkippedOverCap(
            "Note snapshot exceeds per-note history byte cap".to_string(),
        ));
    }

    ensure_history_dir_and_gitignore(&history_dir, &cfg)?;
    let case_sensitive = detect_case_sensitive(canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(canon_root, &history_dir, &mut index, case_sensitive)?;
    let pre_commit_index = index.clone();

    let (entry_idx, entry_created) = match index.entries.iter().position(|e| {
        matches!(e.status, NoteHistoryStatus::Active)
            && paths_match_for_history(canon_root, &e.rel_path, &norm, case_sensitive)
    }) {
        Some(idx) => (idx, false),
        None => {
            let new_id = allocate_unique_note_id(&index.entries, &norm, now_ms);
            index.entries.push(NoteHistoryEntry {
                note_id: new_id,
                rel_path: norm.clone(),
                status: NoteHistoryStatus::Active,
                last_updated_ms: now_ms,
                last_content_hash: None,
                last_trigger: None,
                auto_window_start_ms: None,
                auto_window_last_ms: None,
                auto_window_record_id: None,
                snapshot_count: 0,
                pack_bytes: 0,
            });
            (index.entries.len() - 1, true)
        }
    };

    // Check on-disk coalescing window when fast cache was cold (e.g. after app restart or MCP write).
    if trigger.is_coalesce_trigger() {
        let mut baseline_usable = false;
        let win_info_opt = {
            let e = &index.entries[entry_idx];
            if e.last_trigger == Some(trigger)
                && e.last_content_hash.as_deref() == Some(prev_hash_hex.as_str())
                && e.snapshot_count > 0
                && e.pack_bytes > SWHST_HEADER_LEN as u64
            {
                match (e.auto_window_start_ms, e.auto_window_record_id) {
                    (Some(ws), Some(rec_id))
                        if now_ms.saturating_sub(ws) < limits.coalesce_window_ms =>
                    {
                        Some((ws, rec_id))
                    }
                    _ => None,
                }
            } else {
                None
            }
        };
        if let Some((win_start, expected_baseline_id)) = win_info_opt {
            let id_str = index.entries[entry_idx].note_id.clone();
            let mut validated_pack = None;
            if let (Ok(id_u64), Ok(p_path)) =
                (parse_note_id_hex(&id_str), pack_path(&history_dir, &id_str))
            {
                if p_path.is_file() {
                    if let Ok(scan) =
                        scan_pack_file(&p_path, id_u64, PackScanMode::FastMetaVerifyTail)
                    {
                        if scan
                            .records
                            .iter()
                            .any(|r| r.record_id == expected_baseline_id)
                        {
                            baseline_usable = true;
                            validated_pack = Some(p_path);
                        }
                    }
                }
            }
            if baseline_usable {
                if let Some(validated_pack_path) = validated_pack {
                    let entry_mut = &mut index.entries[entry_idx];
                    entry_mut.auto_window_last_ms = Some(now_ms);
                    entry_mut.last_content_hash = Some(new_disk_hash.to_string());
                    entry_mut.last_updated_ms = now_ms;
                    write_index(&history_dir, &index)?;
                    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
                    let pack_stamp = file_stamp(&validated_pack_path).unwrap_or((0, 0));
                    update_mem_coalesce_after_write(
                        canon_root,
                        &norm,
                        case_sensitive,
                        &cfg,
                        cfg_stamp,
                        ret_stamp,
                        idx_stamp,
                        CoalesceEntry {
                            pack_path: validated_pack_path,
                            pack_stamp,
                            window_start_ms: win_start,
                            last_trigger: trigger,
                            last_saved_hash: new_disk_hash.to_string(),
                        },
                    );
                    return Ok(CaptureOutcome::Coalesced);
                }
            }
            // Baseline snapshot was pruned or removed; invalidate window before capturing replacement.
            clear_entry_coalesce_state(&mut index.entries[entry_idx]);
        }
    }

    let note_id_str = index.entries[entry_idx].note_id.clone();
    let note_id_u64 = parse_note_id_hex(&note_id_str)?;
    let pack_file = pack_path(&history_dir, &note_id_str)?;
    let pack_existed_before = pack_file.exists();

    let existing_metas = if pack_existed_before {
        match scan_pack_file(&pack_file, note_id_u64, PackScanMode::FastMetaVerifyTail) {
            Ok(r) => r.records,
            Err(PackError::UnsupportedVersion(v)) => {
                return Err(format!(
                    "History pack uses newer unsupported format version {v}"
                ));
            }
            Err(_) => Vec::new(),
        }
    } else {
        Vec::new()
    };

    let record_id = {
        let mut id = now_ms.max(1);
        let used: HashSet<u64> = existing_metas.iter().map(|r| r.record_id).collect();
        while used.contains(&id) {
            id = id.wrapping_add(1).max(1);
        }
        id
    };
    let mut flags = 0u8;
    if trigger.is_strong_checkpoint() {
        flags |= FLAG_EXPLICIT_CHECKPOINT;
    }

    let new_rec = DecodedPackRecord {
        record_id,
        timestamp_ms: now_ms,
        trigger,
        flags,
        content_hash: prev_hash_u64,
        original_len: u32::try_from(previous_bytes.len())
            .map_err(|_| "Snapshot length exceeds u32".to_string())?,
        ref_record_id: None,
        text: Some(previous_bytes.to_string()),
    };

    let plan = prepare_note_pack_plan(&pack_file, note_id_u64, new_rec, previous_bytes, limits)?;
    let (projected_pack_bytes, planned_snap_count, deduped, per_note_size_pruned) = match &plan {
        PreparedNotePackPlan::Skipped(reason) => {
            if entry_created {
                index.entries.remove(entry_idx);
            }
            return Ok(CaptureOutcome::SkippedOverCap(reason.clone()));
        }
        PreparedNotePackPlan::AppendInPlace {
            projected_pack_bytes,
            new_snapshot_count,
            deduped,
            ..
        } => (*projected_pack_bytes, *new_snapshot_count, *deduped, false),
        PreparedNotePackPlan::WriteFullPack {
            projected_pack_bytes,
            new_snapshot_count,
            deduped,
            size_pruned,
            ..
        }
        | PreparedNotePackPlan::StreamRewritePack {
            projected_pack_bytes,
            new_snapshot_count,
            deduped,
            size_pruned,
            ..
        } => (
            *projected_pack_bytes,
            *new_snapshot_count,
            *deduped,
            *size_pruned,
        ),
    };

    let mut prune_plan: Option<VaultPrunePlan> = None;
    let mut vault_size_pruned = false;
    if limits.max_vault_bytes < u64::MAX {
        let orphan_bytes = reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut index);
        let quick_other_sum: u64 = index
            .entries
            .iter()
            .filter(|e| e.note_id != note_id_str)
            .map(|e| e.pack_bytes)
            .sum::<u64>()
            .saturating_add(orphan_bytes);
        if quick_other_sum.saturating_add(projected_pack_bytes) > limits.max_vault_bytes {
            match plan_vault_prune_locked(
                &history_dir,
                &index,
                &note_id_str,
                projected_pack_bytes,
                limits,
                now_ms,
            )? {
                Some(plan_out) => {
                    vault_size_pruned = plan_out.pruned_non_expired;
                    index = plan_out.next_index.clone();
                    prune_plan = Some(plan_out);
                }
                None => {
                    return Ok(CaptureOutcome::SkippedOverCap(
                        "Vault history cap reached and no eligible revisions could be pruned"
                            .to_string(),
                    ));
                }
            }
        }
    }
    let pruned_any = prune_plan.as_ref().map(|p| p.changed).unwrap_or(false);

    let current_entry_idx = index
        .entries
        .iter()
        .position(|e| e.note_id == note_id_str)
        .ok_or_else(|| "Target history index entry disappeared before commit".to_string())?;

    enum PackRollback {
        RemoveNewPack,
        TruncateAppend(u64),
        RestoreFullPack(Option<Vec<u8>>),
    }

    let (window_start, window_rec_id) = if trigger.is_coalesce_trigger() {
        (Some(now_ms), Some(record_id))
    } else {
        (None, None)
    };

    let txn_path = history_dir.join(PRUNE_TXN_FILE_NAME);
    let mut target_backup_guard: Option<OwnedTempGuard> = None;
    let mut target_prev_bytes: Option<Vec<u8>> = None;
    if let PreparedNotePackPlan::WriteFullPack { .. }
    | PreparedNotePackPlan::StreamRewritePack { .. } = &plan
    {
        if pack_existed_before && prune_plan.is_some() {
            let prev = fs::read(&pack_file).ok();
            if let Some(ref bytes) = prev {
                target_backup_guard = Some(
                    create_exclusive_sibling_temp(&history_dir, bytes, true)
                        .map_err(|e| format!("Failed to stage target backup: {e}"))?,
                );
            }
            target_prev_bytes = prev;
        } else if pack_existed_before && matches!(&plan, PreparedNotePackPlan::WriteFullPack { .. })
        {
            target_prev_bytes = fs::read(&pack_file).ok();
        }
    }

    {
        let entry_mut = &mut index.entries[current_entry_idx];
        entry_mut.rel_path = norm.clone();
        entry_mut.last_updated_ms = now_ms;
        entry_mut.last_content_hash = Some(new_disk_hash.to_string());
        entry_mut.last_trigger = Some(trigger);
        entry_mut.auto_window_start_ms = window_start;
        entry_mut.auto_window_last_ms = window_start;
        entry_mut.auto_window_record_id = window_rec_id;
        entry_mut.snapshot_count = planned_snap_count;
        entry_mut.pack_bytes = projected_pack_bytes;
    }

    let mut staged_index_guard: Option<OwnedTempGuard> = None;
    let mut persisted_txn = if let Some(ref plan_out) = prune_plan {
        let target_backup_file_name = owned_guard_file_name(target_backup_guard.as_ref())?;
        let target_prev_len = match &plan {
            PreparedNotePackPlan::AppendInPlace { seek_offset, .. } => Some(*seek_offset),
            _ => None,
        };
        let idx_guard = stage_index_temp(&history_dir, &index)?;
        let staged_index_file_name = owned_guard_file_name(Some(&idx_guard))?;
        staged_index_guard = Some(idx_guard);
        let txn = PersistedPruneTxn {
            version: 1,
            phase: PersistedPrunePhase::Committing,
            max_vault_bytes: limits.max_vault_bytes,
            target_note_id: note_id_str.clone(),
            target_pack_created: !pack_existed_before,
            target_prev_len,
            target_backup_file_name,
            staged_index_file_name,
            rollback_index_file_name: None,
            rollback_temp_file_name: None,
            target_retention_json: None,
            ops: plan_out.to_persisted_ops()?,
            pre_commit_index: pre_commit_index.clone(),
            committed_index: index.clone(),
        };
        persist_txn_file(&txn_path, &txn)?;
        Some(txn)
    } else {
        None
    };

    // Publish only after per-note retention, incoming-record survival, vault budget, and txn record succeed.
    let rollback_action = match plan {
        PreparedNotePackPlan::AppendInPlace {
            seek_offset, frame, ..
        } => {
            let write_res = (|| -> Result<(), String> {
                let mut file = {
                    #[cfg(windows)]
                    {
                        use std::os::windows::fs::OpenOptionsExt;
                        const FILE_FLAG_WRITE_THROUGH: u32 = 0x8000_0000;
                        match OpenOptions::new()
                            .read(true)
                            .write(true)
                            .custom_flags(FILE_FLAG_WRITE_THROUGH)
                            .open(&pack_file)
                        {
                            Ok(f) => f,
                            Err(err) if matches!(err.raw_os_error(), Some(1 | 50 | 87)) => {
                                OpenOptions::new()
                                    .read(true)
                                    .write(true)
                                    .open(&pack_file)
                                    .map_err(|e| {
                                        format!("Failed to open history pack for append: {e}")
                                    })?
                            }
                            Err(e) => {
                                return Err(format!("Failed to open history pack for append: {e}"));
                            }
                        }
                    }
                    #[cfg(not(windows))]
                    {
                        OpenOptions::new()
                            .read(true)
                            .write(true)
                            .open(&pack_file)
                            .map_err(|e| format!("Failed to open history pack for append: {e}"))?
                    }
                };
                use std::io::Seek;
                file.seek(std::io::SeekFrom::Start(seek_offset))
                    .map_err(|e| format!("Failed to seek history pack: {e}"))?;
                file.write_all(&frame)
                    .and_then(|()| file.flush())
                    .and_then(|()| file.sync_all())
                    .map_err(|e| format!("Failed to append history snapshot: {e}"))?;
                Ok(())
            })();
            if let Err(err) = write_res {
                if persisted_txn.is_some() {
                    let _ = fs::remove_file(&txn_path);
                }
                drop(staged_index_guard);
                drop(target_backup_guard);
                drop(prune_plan);
                return Err(err);
            }
            PackRollback::TruncateAppend(seek_offset)
        }
        PreparedNotePackPlan::WriteFullPack { encoded, .. } => {
            if let Err(err) =
                write_validated_pack_atomic(&history_dir, &pack_file, note_id_u64, &encoded, limits)
            {
                if persisted_txn.is_some() {
                    let _ = fs::remove_file(&txn_path);
                }
                drop(staged_index_guard);
                drop(target_backup_guard);
                drop(prune_plan);
                return Err(err);
            }
            if pack_existed_before {
                PackRollback::RestoreFullPack(target_prev_bytes)
            } else {
                PackRollback::RemoveNewPack
            }
        }
        PreparedNotePackPlan::StreamRewritePack {
            retained_metas,
            new_frame,
            new_timestamp_ms,
            ..
        } => {
            let staged_res = stage_stream_rewritten_pack(
                &history_dir,
                &pack_file,
                note_id_u64,
                &retained_metas,
                new_frame.as_deref(),
                new_timestamp_ms,
            )
            .and_then(|(mut guard, _)| {
                publish_staged_temp_durable(&mut guard, &pack_file, true)
                    .map_err(|e| format!("Failed to publish compacted history pack: {e}"))
            });
            if let Err(err) = staged_res {
                if persisted_txn.is_some() {
                    let _ = fs::remove_file(&txn_path);
                }
                drop(staged_index_guard);
                drop(target_backup_guard);
                drop(prune_plan);
                return Err(err);
            }
            if pack_existed_before {
                PackRollback::RestoreFullPack(target_prev_bytes)
            } else {
                PackRollback::RemoveNewPack
            }
        }
        PreparedNotePackPlan::Skipped(reason) => {
            if persisted_txn.is_some() {
                let _ = fs::remove_file(&txn_path);
            }
            drop(staged_index_guard);
            drop(target_backup_guard);
            drop(prune_plan);
            return Ok(CaptureOutcome::SkippedOverCap(reason));
        }
    };

    let abort_prune_txn = |err: String,
                           txn: &mut PersistedPruneTxn,
                           idx_guard: Option<OwnedTempGuard>,
                           bak_guard: Option<OwnedTempGuard>,
                           plan_opt: Option<VaultPrunePlan>|
     -> String {
        let disarm_all_guards = |idx_g: Option<OwnedTempGuard>,
                                 bak_g: Option<OwnedTempGuard>,
                                 mut p: Option<VaultPrunePlan>| {
            if let Some(mut g) = idx_g {
                g.armed = false;
            }
            if let Some(mut g) = bak_g {
                g.armed = false;
            }
            if let Some(ref mut plan_ref) = p {
                plan_ref.disarm_all();
            }
        };

        let mut rb_idx_guard = match stage_index_temp(&history_dir, &txn.pre_commit_index) {
            Ok(g) => g,
            Err(stage_err) => {
                disarm_all_guards(idx_guard, bak_guard, plan_opt);
                if let Ok(mut map) = history_mem_map().lock() {
                    map.remove(canon_root);
                }
                return format!("{err} (failed to stage rollback index: {stage_err})");
            }
        };
        let rb_idx_name = match owned_guard_file_name(Some(&rb_idx_guard)) {
            Ok(name) => name,
            Err(name_err) => {
                disarm_all_guards(idx_guard, bak_guard, plan_opt);
                if let Ok(mut map) = history_mem_map().lock() {
                    map.remove(canon_root);
                }
                return format!("{err} (invalid rollback index temp: {name_err})");
            }
        };
        txn.phase = PersistedPrunePhase::RollingBack;
        txn.rollback_index_file_name = rb_idx_name;
        if let Err(persist_err) = persist_txn_file(&txn_path, txn) {
            txn.phase = PersistedPrunePhase::Committing;
            txn.rollback_index_file_name = None;
            drop(rb_idx_guard);
            disarm_all_guards(idx_guard, bak_guard, plan_opt);
            if let Ok(mut map) = history_mem_map().lock() {
                map.remove(canon_root);
            }
            return format!("{err} (failed to persist rollback state: {persist_err})");
        }
        rb_idx_guard.armed = false;
        disarm_all_guards(idx_guard, bak_guard, plan_opt);
        remove_owned_temp_file(&history_dir, txn.staged_index_file_name.as_deref());
        for op in &txn.ops {
            if let PersistedPruneOp::ReplacePack {
                staged_file_name, ..
            } = op
            {
                remove_owned_temp_file(&history_dir, Some(staged_file_name.as_str()));
            }
        }
        if let Err(rb_err) = execute_prune_rollback_locked(canon_root, &history_dir, &txn_path, txn)
        {
            if let Ok(mut map) = history_mem_map().lock() {
                map.remove(canon_root);
            }
            return format!("{err} (rollback deferred to recovery: {rb_err})");
        }
        err
    };

    let actual_pack_bytes = fs::metadata(&pack_file)
        .map(|m| m.len())
        .unwrap_or(projected_pack_bytes);
    if actual_pack_bytes != projected_pack_bytes {
        index.entries[current_entry_idx].pack_bytes = actual_pack_bytes;
        if let Some(ref mut txn) = persisted_txn {
            let restage_res = (|| -> Result<(), String> {
                let new_idx_guard = stage_index_temp(&history_dir, &index)?;
                let new_idx_name = owned_guard_file_name(Some(&new_idx_guard))?;
                staged_index_guard = Some(new_idx_guard);
                txn.committed_index = index.clone();
                txn.staged_index_file_name = new_idx_name;
                persist_txn_file(&txn_path, txn)
            })();
            if let Err(restage_err) = restage_res {
                let idx_g = staged_index_guard.take();
                return Err(abort_prune_txn(
                    restage_err,
                    txn,
                    idx_g,
                    target_backup_guard,
                    prune_plan,
                ));
            }
        }
    }

    let rollback_target_pack = |pack_path_ref: &Path, action: PackRollback| -> Result<(), String> {
        match action {
            PackRollback::RemoveNewPack => match fs::remove_file(pack_path_ref) {
                Ok(()) => {
                    let _ = sync_parent_dir(pack_path_ref);
                    Ok(())
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(err) => Err(format!(
                    "Failed to remove new pack {}: {err}",
                    pack_path_ref.display()
                )),
            },
            PackRollback::TruncateAppend(seek_offset) => {
                if !pack_path_ref.is_file() {
                    return Ok(());
                }
                let file = OpenOptions::new()
                    .write(true)
                    .open(pack_path_ref)
                    .map_err(|e| format!("Failed to open pack for rollback truncation: {e}"))?;
                file.set_len(seek_offset)
                    .and_then(|()| file.sync_all())
                    .map_err(|e| format!("Failed to truncate pack during rollback: {e}"))
            }
            PackRollback::RestoreFullPack(Some(prev_bytes)) => {
                write_atomic_durable(pack_path_ref, &prev_bytes)
                    .map_err(|e| format!("Failed to restore pack during rollback: {e}"))
            }
            PackRollback::RestoreFullPack(None) => Ok(()),
        }
    };

    if let Some(mut txn) = persisted_txn {
        let mut idx_guard = staged_index_guard
            .take()
            .ok_or_else(|| "Missing staged index guard for prune transaction".to_string())?;
        if let Err(err) = publish_staged_index(&history_dir, &mut idx_guard) {
            return Err(abort_prune_txn(
                err,
                &mut txn,
                Some(idx_guard),
                target_backup_guard,
                prune_plan,
            ));
        }

        let mut plan_out = prune_plan
            .take()
            .ok_or_else(|| "Missing prune plan for persisted transaction".to_string())?;
        if let Err(commit_err) = plan_out.apply_ops_checked(&history_dir, limits.max_vault_bytes) {
            return Err(abort_prune_txn(
                commit_err,
                &mut txn,
                None,
                target_backup_guard,
                Some(plan_out),
            ));
        }
        fs::remove_file(&txn_path).map_err(|e| {
            format!(
                "Failed to clear committed prune transaction {}: {e}",
                txn_path.display()
            )
        })?;
        drop(target_backup_guard);
        drop(plan_out);
    } else {
        if let Err(err) = write_index(&history_dir, &index) {
            let rb_res = rollback_target_pack(&pack_file, rollback_action);
            if let Ok(mut map) = history_mem_map().lock() {
                map.remove(canon_root);
            }
            if let Err(rb_err) = rb_res {
                return Err(format!("{err} (target rollback failed: {rb_err})"));
            }
            return Err(err);
        }
        if limits.max_vault_bytes < u64::MAX {
            let physical_total = sum_physical_swhst_bytes(&history_dir);
            if physical_total > limits.max_vault_bytes {
                let rb_res = rollback_target_pack(&pack_file, rollback_action);
                if rb_res.is_ok() {
                    let mut restored_index = pre_commit_index;
                    reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut restored_index);
                    let _ = write_index(&history_dir, &restored_index);
                }
                if let Ok(mut map) = history_mem_map().lock() {
                    map.remove(canon_root);
                }
                if let Err(rb_err) = rb_res {
                    return Err(format!(
                        "Verified physical history bytes ({physical_total}) exceed vault limit ({}) (target rollback failed: {rb_err})",
                        limits.max_vault_bytes
                    ));
                }
                return Err(format!(
                    "Verified physical history bytes ({physical_total}) exceed vault limit ({})",
                    limits.max_vault_bytes
                ));
            }
        }
    }

    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    let pack_stamp = file_stamp(&pack_file).unwrap_or((0, 0));
    if pruned_any {
        if let Ok(mut map) = history_mem_map().lock() {
            if let Some(mem) = map.get_mut(canon_root) {
                mem.coalesce.clear();
            }
        }
    }
    update_mem_coalesce_after_write(
        canon_root,
        &norm,
        case_sensitive,
        &cfg,
        cfg_stamp,
        ret_stamp,
        idx_stamp,
        CoalesceEntry {
            pack_path: pack_file,
            pack_stamp,
            window_start_ms: now_ms,
            last_trigger: trigger,
            last_saved_hash: new_disk_hash.to_string(),
        },
    );

    let mut warnings = Vec::new();
    if let Some(w) = retention_warning {
        warnings.push(w);
    }
    if per_note_size_pruned {
        warnings.push(PER_NOTE_SIZE_WARN.to_string());
    }
    if vault_size_pruned {
        warnings.push(VAULT_SIZE_WARN.to_string());
    }
    Ok(CaptureOutcome::Captured {
        note_id: note_id_str,
        record_id,
        deduplicated: deduped,
        warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
    })
}

pub(crate) fn verify_captured_record_bytes(
    canon_root: &Path,
    note_id: &str,
    record_id: u64,
    expected_bytes: &str,
) -> Result<(), String> {
    let loaded = read_version_content(canon_root, note_id, record_id)?;
    if loaded.content != expected_bytes {
        return Err("Captured rollback snapshot verification mismatch".to_string());
    }
    Ok(())
}

pub fn get_history_settings(root: &Path) -> Result<VaultHistoryConfig, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    let cfg = read_config_from_dir(&history_dir);
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    let ret_stamp = file_stamp(&history_dir.join(RETENTION_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = cfg_stamp;
        mem.retention_stamp = ret_stamp;
    }
    Ok(cfg)
}

pub fn update_history_settings(
    root: &Path,
    enabled: bool,
    share_in_git: bool,
) -> Result<VaultHistoryConfig, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let history_dir = history_dir_for_root(&canon_root);
    let file_cfg = VaultHistoryConfig {
        enabled,
        share_in_git,
        ..VaultHistoryConfig::default()
    };
    save_config_to_dir(&history_dir, &file_cfg)?;
    let cfg = read_config_from_dir(&history_dir);
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    let ret_stamp = file_stamp(&history_dir.join(RETENTION_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = cfg_stamp;
        mem.retention_stamp = ret_stamp;
        if !enabled {
            mem.coalesce.clear();
        }
    }
    Ok(cfg)
}

/// Counts how many older versions across the folder would be deleted under `max_versions`
/// without modifying any files on disk.
pub fn preview_history_retention_limit(
    root: &Path,
    max_versions: Option<usize>,
) -> Result<HistoryRetentionPreview, String> {
    validate_retention_choice(max_versions)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    if !history_dir.is_dir() {
        return Ok(HistoryRetentionPreview {
            max_versions,
            versions_to_delete: 0,
            notes_affected: 0,
            history_bytes: 0,
        });
    }
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;
    let orphan_bytes = reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut index);
    let history_bytes = sum_physical_swhst_bytes(&history_dir);

    let Some(limit) = max_versions else {
        return Ok(HistoryRetentionPreview {
            max_versions: None,
            versions_to_delete: 0,
            notes_affected: 0,
            history_bytes,
        });
    };

    let target_limits = limits_for_retention_choice(Some(limit));
    let mut versions_to_delete = 0usize;
    let mut notes_affected = 0usize;
    let mut simulated: Vec<(usize, Vec<PackRecordMeta>, u64)> = Vec::new();
    let mut total_projected_bytes = orphan_bytes;

    for (idx, entry) in index.entries.iter().enumerate() {
        let Ok(note_id_u64) = parse_note_id_hex(&entry.note_id) else {
            continue;
        };
        let Ok(p_path) = pack_path(&history_dir, &entry.note_id) else {
            continue;
        };
        if !p_path.is_file() {
            continue;
        }
        let Ok(scan) = scan_pack_file(&p_path, note_id_u64, PackScanMode::FastMetaVerifyTail)
        else {
            continue;
        };
        if scan.records.is_empty() {
            continue;
        }
        let orig_count = scan.records.len();
        let has_legacy_dedup = scan.records.iter().any(|r| (r.flags & FLAG_DEDUP_REF) != 0);
        let mut recs = if has_legacy_dedup {
            let Ok(read_res) = read_pack_file(&p_path, note_id_u64) else {
                continue;
            };
            let full_texts = resolve_all_records_full_text(&read_res.records);
            let (deduped, _) = dedup_records_by_text(read_res.records, &full_texts, None);
            deduped
                .into_iter()
                .map(|r| PackRecordMeta {
                    record_id: r.record_id,
                    timestamp_ms: r.timestamp_ms,
                    trigger: r.trigger,
                    flags: r.flags,
                    content_hash: r.content_hash,
                    original_len: r.original_len,
                    ref_record_id: None,
                    frame_offset: 0,
                    frame_len: (4 + MIN_RECORD_BODY_LEN + r.original_len as usize) as u64,
                    payload_offset: 0,
                    payload_len: r.original_len,
                })
                .collect::<Vec<_>>()
        } else {
            let mut r = scan.records;
            r.sort_by_key(|m| m.timestamp_ms);
            r
        };
        let mut pack_bytes: u64 =
            (SWHST_HEADER_LEN as u64).saturating_add(recs.iter().map(|r| r.frame_len).sum::<u64>());
        while recs.len() > limit || pack_bytes > target_limits.max_bytes_per_note {
            if recs.len() <= 1 {
                break;
            }
            let over_bytes = pack_bytes > target_limits.max_bytes_per_note;
            let Some(drop_idx) = pick_eviction_index(&recs, limit, None, over_bytes) else {
                break;
            };
            let removed = recs.remove(drop_idx);
            pack_bytes = pack_bytes.saturating_sub(removed.frame_len);
        }
        let dropped = orig_count.saturating_sub(recs.len());
        if dropped > 0 {
            versions_to_delete = versions_to_delete.saturating_add(dropped);
            notes_affected = notes_affected.saturating_add(1);
        }
        total_projected_bytes = total_projected_bytes.saturating_add(pack_bytes);
        simulated.push((idx, recs, pack_bytes));
    }

    if total_projected_bytes > target_limits.max_vault_bytes {
        let now_ms = now_unix_ms();
        let mut affected_set: HashSet<usize> = HashSet::new();
        for (idx, recs, _) in &simulated {
            let e = &index.entries[*idx];
            if recs.len() < e.snapshot_count {
                affected_set.insert(*idx);
            }
        }
        // Expired tombstones go first under the 250 MB cap.
        for (idx, recs, pack_bytes) in &mut simulated {
            if total_projected_bytes <= target_limits.max_vault_bytes {
                break;
            }
            if let NoteHistoryStatus::Deleted { deleted_at_ms } = index.entries[*idx].status {
                if now_ms.saturating_sub(deleted_at_ms) >= target_limits.tombstone_retention_ms
                    && !recs.is_empty()
                {
                    versions_to_delete = versions_to_delete.saturating_add(recs.len());
                    total_projected_bytes = total_projected_bytes.saturating_sub(*pack_bytes);
                    recs.clear();
                    *pack_bytes = 0;
                    affected_set.insert(*idx);
                }
            }
        }
        let mut order: Vec<usize> = (0..simulated.len()).collect();
        order.sort_by_key(|&pos| {
            let e = &index.entries[simulated[pos].0];
            let is_deleted = matches!(e.status, NoteHistoryStatus::Deleted { .. });
            (!is_deleted, e.last_updated_ms)
        });
        for pos in order {
            if total_projected_bytes <= target_limits.max_vault_bytes {
                break;
            }
            let (idx, recs, pack_bytes) = &mut simulated[pos];
            while total_projected_bytes > target_limits.max_vault_bytes {
                let Some(drop_idx) = pick_eviction_index(recs, limit, None, false) else {
                    break;
                };
                let removed = recs.remove(drop_idx);
                versions_to_delete = versions_to_delete.saturating_add(1);
                affected_set.insert(*idx);
                if recs.is_empty() {
                    total_projected_bytes = total_projected_bytes.saturating_sub(*pack_bytes);
                    *pack_bytes = 0;
                    break;
                }
                *pack_bytes = pack_bytes.saturating_sub(removed.frame_len);
                total_projected_bytes = total_projected_bytes.saturating_sub(removed.frame_len);
            }
        }
        notes_affected = affected_set.len();
    }

    Ok(HistoryRetentionPreview {
        max_versions: Some(limit),
        versions_to_delete,
        notes_affected,
        history_bytes,
    })
}

/// Saves the per-vault retention limit in `retention.json`. When lowering a limit removes older
/// versions, stages all rewritten packs and commits them under `prune-txn.json` crash safety.
pub fn set_history_retention_limit(
    root: &Path,
    max_versions: Option<usize>,
) -> Result<HistoryRetentionUpdateOutcome, String> {
    validate_retention_choice(max_versions)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let history_dir = history_dir_for_root(&canon_root);
    let existing_cfg = read_config_from_dir(&history_dir);
    if existing_cfg.config_error {
        return Err(existing_cfg
            .warning
            .unwrap_or_else(|| CONFIG_UNREADABLE_WARN.to_string()));
    }
    ensure_history_dir_and_gitignore(&history_dir, &existing_cfg)?;

    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;
    let pre_commit_index = index.clone();
    let orphan_bytes = reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut index);

    let clear_cache = || {
        if let Ok(mut map) = history_mem_map().lock() {
            map.remove(&canon_root);
        }
    };

    let Some(limit) = max_versions else {
        save_retention_to_dir(&history_dir, None)?;
        clear_cache();
        return Ok(HistoryRetentionUpdateOutcome {
            config: read_config_from_dir(&history_dir),
            deleted_versions: 0,
            notes_updated: 0,
        });
    };

    let target_limits = limits_for_retention_choice(Some(limit));
    let mut next_index = index.clone();
    struct NoteRetentionPlan {
        idx: usize,
        p_path: PathBuf,
        note_id_u64: u64,
        recs: Vec<PackRecordMeta>,
        pack_bytes: u64,
        needs_rewrite: bool,
        pre_encoded: Option<Vec<u8>>,
    }
    let mut per_note_retained: Vec<NoteRetentionPlan> = Vec::new();
    let mut deleted_versions = 0usize;
    let mut modified_note_ids: HashSet<String> = HashSet::new();
    let mut total_projected_bytes = orphan_bytes;

    for (idx, entry) in next_index.entries.iter().enumerate() {
        let Ok(note_id_u64) = parse_note_id_hex(&entry.note_id) else {
            continue;
        };
        let Ok(p_path) = pack_path(&history_dir, &entry.note_id) else {
            continue;
        };
        if !p_path.is_file() {
            continue;
        }
        let Ok(scan) = scan_pack_file(&p_path, note_id_u64, PackScanMode::FullVerify) else {
            continue;
        };
        if scan.records.is_empty() {
            continue;
        }
        let orig_count = scan.records.len();
        let has_legacy_dedup = scan.records.iter().any(|r| (r.flags & FLAG_DEDUP_REF) != 0);
        if has_legacy_dedup {
            let Ok(read_res) = read_pack_file(&p_path, note_id_u64) else {
                continue;
            };
            let Ok(Some((retained, encoded, _))) = select_retained_records_with_incoming(
                read_res.records,
                target_limits,
                note_id_u64,
                None,
            ) else {
                continue;
            };
            let pack_bytes = encoded.len() as u64;
            let dropped = orig_count.saturating_sub(retained.len());
            if dropped > 0 {
                deleted_versions = deleted_versions.saturating_add(dropped);
                modified_note_ids.insert(entry.note_id.clone());
            }
            let recs: Vec<PackRecordMeta> = retained
                .into_iter()
                .map(|r| PackRecordMeta {
                    record_id: r.record_id,
                    timestamp_ms: r.timestamp_ms,
                    trigger: r.trigger,
                    flags: r.flags,
                    content_hash: r.content_hash,
                    original_len: r.original_len,
                    ref_record_id: None,
                    frame_offset: 0,
                    frame_len: (4 + MIN_RECORD_BODY_LEN + r.original_len as usize) as u64,
                    payload_offset: 0,
                    payload_len: r.original_len,
                })
                .collect();
            total_projected_bytes = total_projected_bytes.saturating_add(pack_bytes);
            per_note_retained.push(NoteRetentionPlan {
                idx,
                p_path,
                note_id_u64,
                recs,
                pack_bytes,
                needs_rewrite: true,
                pre_encoded: Some(encoded),
            });
            continue;
        }
        let mut recs = scan.records;
        recs.sort_by_key(|r| r.timestamp_ms);
        let mut pack_bytes: u64 =
            (SWHST_HEADER_LEN as u64).saturating_add(recs.iter().map(|r| r.frame_len).sum::<u64>());
        while recs.len() > limit || pack_bytes > target_limits.max_bytes_per_note {
            if recs.len() <= 1 {
                break;
            }
            let over_bytes = pack_bytes > target_limits.max_bytes_per_note;
            let Some(drop_idx) = pick_eviction_index(&recs, limit, None, over_bytes) else {
                break;
            };
            let removed = recs.remove(drop_idx);
            pack_bytes = pack_bytes.saturating_sub(removed.frame_len);
        }
        let dropped = orig_count.saturating_sub(recs.len());
        let needs_rewrite = dropped > 0
            || scan.truncated_tail
            || scan.version != required_pack_version(recs.len(), pack_bytes);
        if dropped > 0 {
            deleted_versions = deleted_versions.saturating_add(dropped);
            modified_note_ids.insert(entry.note_id.clone());
        }
        total_projected_bytes = total_projected_bytes.saturating_add(pack_bytes);
        per_note_retained.push(NoteRetentionPlan {
            idx,
            p_path,
            note_id_u64,
            recs,
            pack_bytes,
            needs_rewrite,
            pre_encoded: None,
        });
    }

    if total_projected_bytes > target_limits.max_vault_bytes {
        let now_ms = now_unix_ms();
        for plan in &mut per_note_retained {
            if total_projected_bytes <= target_limits.max_vault_bytes {
                break;
            }
            if let NoteHistoryStatus::Deleted { deleted_at_ms } =
                next_index.entries[plan.idx].status
            {
                if now_ms.saturating_sub(deleted_at_ms) >= target_limits.tombstone_retention_ms
                    && !plan.recs.is_empty()
                {
                    deleted_versions = deleted_versions.saturating_add(plan.recs.len());
                    total_projected_bytes = total_projected_bytes.saturating_sub(plan.pack_bytes);
                    plan.recs.clear();
                    plan.pack_bytes = 0;
                    plan.needs_rewrite = true;
                    modified_note_ids.insert(next_index.entries[plan.idx].note_id.clone());
                }
            }
        }
        let mut order: Vec<usize> = (0..per_note_retained.len()).collect();
        order.sort_by_key(|&pos| {
            let e = &next_index.entries[per_note_retained[pos].idx];
            let is_deleted = matches!(e.status, NoteHistoryStatus::Deleted { .. });
            (!is_deleted, e.last_updated_ms)
        });
        for pos in order {
            if total_projected_bytes <= target_limits.max_vault_bytes {
                break;
            }
            let plan = &mut per_note_retained[pos];
            while total_projected_bytes > target_limits.max_vault_bytes {
                let Some(drop_idx) = pick_eviction_index(&plan.recs, limit, None, false) else {
                    break;
                };
                let removed = plan.recs.remove(drop_idx);
                deleted_versions = deleted_versions.saturating_add(1);
                plan.needs_rewrite = true;
                modified_note_ids.insert(next_index.entries[plan.idx].note_id.clone());
                if plan.recs.is_empty() {
                    total_projected_bytes = total_projected_bytes.saturating_sub(plan.pack_bytes);
                    plan.pack_bytes = 0;
                    break;
                }
                plan.pack_bytes = plan.pack_bytes.saturating_sub(removed.frame_len);
                total_projected_bytes = total_projected_bytes.saturating_sub(removed.frame_len);
            }
        }
    }

    let mut ops: Vec<StagedPruneOp> = Vec::new();
    for plan in per_note_retained {
        if !plan.needs_rewrite {
            continue;
        }
        let idx = plan.idx;
        let p_path = plan.p_path;
        let note_id_u64 = plan.note_id_u64;
        let recs = plan.recs;
        let note_id = next_index.entries[idx].note_id.clone();
        let orig_bytes = read_pack_backup_if_present(&p_path)
            .map_err(|()| format!("Failed to read backup for {}", p_path.display()))?;
        let backup_guard = stage_pack_backup_guard(&history_dir, orig_bytes.as_deref())?;
        if recs.is_empty() {
            ops.push(StagedPruneOp::RemovePack {
                note_id,
                pack_path: p_path,
                backup_guard,
            });
            next_index.entries[idx].pack_bytes = 0;
            next_index.entries[idx].snapshot_count = 0;
            clear_entry_coalesce_state(&mut next_index.entries[idx]);
        } else if let Some(encoded) = plan.pre_encoded {
            let staged = if recs.len() < {
                read_pack_file(&p_path, note_id_u64)
                    .map(|r| r.records.len())
                    .unwrap_or(recs.len())
            } {
                let keep_ids: HashSet<u64> = recs.iter().map(|m| m.record_id).collect();
                let read_res = read_pack_file(&p_path, note_id_u64).map_err(|e| e.to_string())?;
                let full_texts = resolve_all_records_full_text(&read_res.records);
                let (deduped, _) = dedup_records_by_text(read_res.records, &full_texts, None);
                let kept: Vec<DecodedPackRecord> = deduped
                    .into_iter()
                    .filter(|r| keep_ids.contains(&r.record_id))
                    .collect();
                let re_encoded = rebuild_normalized_pack_bytes(note_id_u64, &kept, &full_texts)?;
                stage_validated_pack(&history_dir, note_id_u64, &re_encoded, target_limits)?
            } else {
                stage_validated_pack(&history_dir, note_id_u64, &encoded, target_limits)?
            };
            let staged_len = fs::metadata(&staged.path)
                .map(|m| m.len())
                .unwrap_or(encoded.len() as u64);
            ops.push(StagedPruneOp::ReplacePack {
                note_id,
                pack_path: p_path,
                staged,
                backup_guard,
            });
            next_index.entries[idx].pack_bytes = staged_len;
            next_index.entries[idx].snapshot_count = recs.len();
            clear_entry_coalesce_state(&mut next_index.entries[idx]);
        } else {
            let (staged, staged_len) =
                stage_stream_rewritten_pack(&history_dir, &p_path, note_id_u64, &recs, None, 0)?;
            ops.push(StagedPruneOp::ReplacePack {
                note_id,
                pack_path: p_path,
                staged,
                backup_guard,
            });
            next_index.entries[idx].pack_bytes = staged_len;
            next_index.entries[idx].snapshot_count = recs.len();
            clear_entry_coalesce_state(&mut next_index.entries[idx]);
        }
    }

    if ops.is_empty() {
        save_retention_to_dir(&history_dir, Some(limit))?;
        clear_cache();
        return Ok(HistoryRetentionUpdateOutcome {
            config: read_config_from_dir(&history_dir),
            deleted_versions: 0,
            notes_updated: 0,
        });
    }

    next_index
        .entries
        .retain(|e| !matches!(e.status, NoteHistoryStatus::Deleted { .. }) || e.snapshot_count > 0);
    let ret_json = serde_json::to_string_pretty(&RetentionFileOnDisk {
        version: 1,
        max_versions: Some(limit),
    })
    .map_err(|e| format!("Failed to serialize history limit file: {e}"))?;

    let mut plan_out = VaultPrunePlan {
        next_index: next_index.clone(),
        changed: true,
        pruned_non_expired: true,
        ops,
    };
    let txn_path = history_dir.join(PRUNE_TXN_FILE_NAME);
    let mut staged_index_guard = stage_index_temp(&history_dir, &next_index)?;
    let staged_index_file_name = owned_guard_file_name(Some(&staged_index_guard))?;
    let mut txn = PersistedPruneTxn {
        version: 1,
        phase: PersistedPrunePhase::Committing,
        max_vault_bytes: u64::MAX,
        target_note_id: String::new(),
        target_pack_created: false,
        target_prev_len: None,
        target_backup_file_name: None,
        staged_index_file_name,
        rollback_index_file_name: None,
        rollback_temp_file_name: None,
        target_retention_json: Some(ret_json.clone()),
        ops: plan_out.to_persisted_ops()?,
        pre_commit_index,
        committed_index: next_index,
    };
    persist_txn_file(&txn_path, &txn)?;

    if let Err(err) = publish_staged_index(&history_dir, &mut staged_index_guard) {
        plan_out.disarm_all();
        txn.phase = PersistedPrunePhase::RollingBack;
        let _ = persist_txn_file(&txn_path, &txn);
        let _ = execute_prune_rollback_locked(&canon_root, &history_dir, &txn_path, &mut txn);
        clear_cache();
        return Err(err);
    }

    if let Err(err) = plan_out.apply_ops_checked(&history_dir, u64::MAX) {
        plan_out.disarm_all();
        txn.phase = PersistedPrunePhase::RollingBack;
        let _ = persist_txn_file(&txn_path, &txn);
        let _ = execute_prune_rollback_locked(&canon_root, &history_dir, &txn_path, &mut txn);
        clear_cache();
        return Err(err);
    }

    if let Err(err) =
        write_atomic_durable(&history_dir.join(RETENTION_FILE_NAME), ret_json.as_bytes())
            .map_err(|e| format!("Failed to save history limit file: {e}"))
    {
        clear_cache();
        return Err(err);
    }
    fs::remove_file(&txn_path).map_err(|e| {
        format!(
            "Failed to clear committed retention transaction {}: {e}",
            txn_path.display()
        )
    })?;
    drop(plan_out);
    clear_cache();

    Ok(HistoryRetentionUpdateOutcome {
        config: read_config_from_dir(&history_dir),
        deleted_versions,
        notes_updated: modified_note_ids.len(),
    })
}

pub fn list_note_versions(root: &Path, rel_path: &str) -> Result<NoteHistoryList, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm = normalize_rel_path(rel_path)?;
    let history_dir = history_dir_for_root(&canon_root);
    let cfg = read_config_from_dir(&history_dir);
    if !history_dir.is_dir() {
        return Ok(NoteHistoryList {
            note_id: None,
            rel_path: norm,
            enabled: cfg.enabled,
            share_in_git: cfg.share_in_git,
            versions: Vec::new(),
            warning: cfg.warning,
        });
    }

    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;

    let Some(entry_idx) = index.entries.iter().position(|e| {
        matches!(e.status, NoteHistoryStatus::Active)
            && paths_match_for_history(&canon_root, &e.rel_path, &norm, case_sensitive)
    }) else {
        return Ok(NoteHistoryList {
            note_id: None,
            rel_path: norm,
            enabled: cfg.enabled,
            share_in_git: cfg.share_in_git,
            versions: Vec::new(),
            warning: cfg.warning,
        });
    };

    let note_id = index.entries[entry_idx].note_id.clone();
    let note_id_u64 = parse_note_id_hex(&note_id)?;
    let p_path = pack_path(&history_dir, &note_id)?;
    if !p_path.exists() {
        return Ok(NoteHistoryList {
            note_id: Some(note_id),
            rel_path: norm,
            enabled: cfg.enabled,
            share_in_git: cfg.share_in_git,
            versions: Vec::new(),
            warning: cfg.warning,
        });
    }

    match scan_pack_file(&p_path, note_id_u64, PackScanMode::FullVerify) {
        Ok(res) => {
            let actual_len = fs::metadata(&p_path).map(|m| m.len()).unwrap_or(0);
            if !res.truncated_tail
                && (index.entries[entry_idx].snapshot_count != res.records.len()
                    || index.entries[entry_idx].pack_bytes != actual_len)
            {
                index.entries[entry_idx].snapshot_count = res.records.len();
                index.entries[entry_idx].pack_bytes = actual_len;
                let _ = write_index(&history_dir, &index);
            }
            let mut versions: Vec<HistoryVersionMeta> = res
                .records
                .into_iter()
                .map(|r| HistoryVersionMeta {
                    record_id: r.record_id,
                    timestamp_ms: r.timestamp_ms,
                    trigger: r.trigger,
                    content_hash: format_hash_hex(r.content_hash),
                    byte_len: r.original_len as usize,
                    explicit: r.trigger.is_strong_checkpoint(),
                    deduplicated: (r.flags & FLAG_DEDUP_REF) != 0,
                })
                .collect();
            versions.reverse();
            let mut warnings = Vec::new();
            if let Some(w) = cfg.warning {
                warnings.push(w);
            }
            if res.truncated_tail {
                warnings.push(
                    "Recovered valid prefix after an interrupted trailing write.".to_string(),
                );
            }
            Ok(NoteHistoryList {
                note_id: Some(note_id),
                rel_path: norm,
                enabled: cfg.enabled,
                share_in_git: cfg.share_in_git,
                versions,
                warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
            })
        }
        Err(err) => {
            let mut warnings = Vec::new();
            if let Some(w) = cfg.warning {
                warnings.push(w);
            }
            warnings.push(err.to_string());
            Ok(NoteHistoryList {
                note_id: Some(note_id),
                rel_path: norm,
                enabled: cfg.enabled,
                share_in_git: cfg.share_in_git,
                versions: Vec::new(),
                warning: Some(warnings.join(" ")),
            })
        }
    }
}

pub fn list_deleted_notes(root: &Path) -> Result<Vec<DeletedNoteHistoryItem>, String> {
    list_recoverable_notes_with_limits(root, HistoryRetentionLimits::default())
}

pub fn list_recoverable_notes_with_limits(
    root: &Path,
    limits: HistoryRetentionLimits,
) -> Result<Vec<DeletedNoteHistoryItem>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    if !history_dir.is_dir() {
        return Ok(Vec::new());
    }

    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;
    if reconcile_missing_active_entries(&canon_root, &mut index, now_ms) {
        write_index(&history_dir, &index)?;
    }

    // Prune expired tombstones during deleted-note maintenance away from vault startup.
    let mut pruned_any = false;
    let mut retained = Vec::with_capacity(index.entries.len());
    for entry in index.entries.drain(..) {
        if let NoteHistoryStatus::Deleted { deleted_at_ms } = entry.status {
            if now_ms.saturating_sub(deleted_at_ms) >= limits.tombstone_retention_ms {
                let removed = match pack_path(&history_dir, &entry.note_id) {
                    Ok(p) => match fs::remove_file(&p) {
                        Ok(()) => true,
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
                        Err(_) => false,
                    },
                    Err(_) => true,
                };
                if removed {
                    pruned_any = true;
                    continue;
                }
            }
        }
        retained.push(entry);
    }
    index.entries = retained;
    if pruned_any {
        write_index(&history_dir, &index)?;
    }

    let before_reconcile = index.entries.clone();
    reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut index);
    if index.entries != before_reconcile {
        let _ = write_index(&history_dir, &index);
    }

    let mut items = Vec::new();
    for entry in &index.entries {
        match &entry.status {
            NoteHistoryStatus::Deleted { deleted_at_ms } => {
                if now_ms.saturating_sub(*deleted_at_ms) < limits.tombstone_retention_ms
                    && entry.snapshot_count > 0
                {
                    items.push(DeletedNoteHistoryItem {
                        note_id: entry.note_id.clone(),
                        last_rel_path: entry.rel_path.clone(),
                        status: entry.status.clone(),
                        deleted_at_ms: *deleted_at_ms,
                        last_updated_ms: entry.last_updated_ms,
                        snapshot_count: entry.snapshot_count,
                        pack_bytes: entry.pack_bytes,
                    });
                }
            }
            NoteHistoryStatus::Ambiguous { recorded_at_ms, .. } => {
                if entry.snapshot_count > 0 {
                    items.push(DeletedNoteHistoryItem {
                        note_id: entry.note_id.clone(),
                        last_rel_path: entry.rel_path.clone(),
                        status: entry.status.clone(),
                        deleted_at_ms: *recorded_at_ms,
                        last_updated_ms: entry.last_updated_ms,
                        snapshot_count: entry.snapshot_count,
                        pack_bytes: entry.pack_bytes,
                    });
                }
            }
            NoteHistoryStatus::Active => {}
        }
    }

    items.sort_by_key(|a| std::cmp::Reverse(a.deleted_at_ms));
    Ok(items)
}

pub fn list_versions_by_note_id(
    root: &Path,
    note_id: &str,
) -> Result<Vec<HistoryVersionMeta>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let note_id_u64 = parse_note_id_hex(note_id)?;
    let history_dir = history_dir_for_root(&canon_root);
    if history_dir.join(PRUNE_TXN_FILE_NAME).is_file() {
        let _lock = acquire_vault_write_lock(&canon_root)?;
        let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
        let mut index = read_index(&history_dir)?;
        let _ = reconcile_and_commit_journal_locked(
            &canon_root,
            &history_dir,
            &mut index,
            case_sensitive,
        )?;
    }
    let p_path = pack_path(&history_dir, note_id)?;
    if !p_path.exists() {
        return Ok(Vec::new());
    }
    let res = scan_pack_file(&p_path, note_id_u64, PackScanMode::FullVerify)
        .map_err(|e| e.to_string())?;
    let mut out: Vec<HistoryVersionMeta> = res
        .records
        .into_iter()
        .map(|r| HistoryVersionMeta {
            record_id: r.record_id,
            timestamp_ms: r.timestamp_ms,
            trigger: r.trigger,
            content_hash: format_hash_hex(r.content_hash),
            byte_len: r.original_len as usize,
            explicit: r.trigger.is_strong_checkpoint(),
            deduplicated: (r.flags & FLAG_DEDUP_REF) != 0,
        })
        .collect();
    out.reverse();
    Ok(out)
}

pub fn read_version_content(
    root: &Path,
    note_id: &str,
    record_id: u64,
) -> Result<HistorySnapshotContent, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let note_id_u64 = parse_note_id_hex(note_id)?;
    let history_dir = history_dir_for_root(&canon_root);
    if history_dir.join(PRUNE_TXN_FILE_NAME).is_file() {
        let _lock = acquire_vault_write_lock(&canon_root)?;
        let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
        let mut index = read_index(&history_dir)?;
        let _ = reconcile_and_commit_journal_locked(
            &canon_root,
            &history_dir,
            &mut index,
            case_sensitive,
        )?;
    }
    let p_path = pack_path(&history_dir, note_id)?;
    if !p_path.exists() {
        return Err(format!("History pack not found for note id {note_id}"));
    }
    let scan = scan_pack_file(&p_path, note_id_u64, PackScanMode::FullVerify)
        .map_err(|e| e.to_string())?;
    let meta = scan
        .records
        .iter()
        .find(|r| r.record_id == record_id)
        .ok_or_else(|| format!("History version {record_id} not found"))?;
    let content = read_single_record_text(&p_path, note_id_u64, meta, &scan.records)
        .map_err(|e| e.to_string())?;
    Ok(HistorySnapshotContent {
        note_id: note_id.to_string(),
        record_id,
        timestamp_ms: meta.timestamp_ms,
        trigger: meta.trigger,
        content_hash: format_hash_hex(meta.content_hash),
        content,
    })
}

/// Records the previously known disk bytes before applying an external hot reload.
pub fn record_external_reload_baseline(
    root: &Path,
    rel_path: &str,
    previous_md: &str,
) -> Result<CaptureOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm = normalize_rel_path(rel_path)?;
    let disk_now = super::notes::read_note(&canon_root, &norm).unwrap_or_default();
    let disk_hash = super::notes::content_hash(&disk_now);
    let (limits, _) = effective_retention_limits_for_root(&canon_root);
    let lock = acquire_vault_write_lock(&canon_root)?;
    capture_pre_write_locked(
        &canon_root,
        &lock,
        &norm,
        previous_md,
        &disk_hash,
        HistoryTrigger::ExternalReload,
        limits,
    )
}

pub fn record_external_reload_baseline_detailed(
    root: &Path,
    rel_path: &str,
    previous_md: &str,
) -> Result<ExternalReloadOutcome, String> {
    match record_external_reload_baseline(root, rel_path, previous_md) {
        Ok(CaptureOutcome::Captured { warning, .. }) => Ok(ExternalReloadOutcome {
            captured: true,
            disabled: false,
            warning,
        }),
        Ok(CaptureOutcome::Coalesced) => Ok(ExternalReloadOutcome {
            captured: true,
            disabled: false,
            warning: None,
        }),
        Ok(CaptureOutcome::Disabled) => Ok(ExternalReloadOutcome {
            captured: false,
            disabled: true,
            warning: None,
        }),
        Ok(CaptureOutcome::SkippedOverCap(reason)) => Ok(ExternalReloadOutcome {
            captured: false,
            disabled: false,
            warning: Some(reason),
        }),
        Err(err) => Ok(ExternalReloadOutcome {
            captured: false,
            disabled: false,
            warning: Some(err),
        }),
    }
}

/// Immediately tombstones any stale `Active` entries missing on disk when the watcher sees a coalesced burst.
pub fn reconcile_deleted_entries_if_present(root: &Path) -> Result<(), String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    if !history_index_exists(&canon_root) {
        return Ok(());
    }
    let history_dir = history_dir_for_root(&canon_root);
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let now_ms = now_unix_ms();
    let mut changed =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;
    if reconcile_missing_active_entries(&canon_root, &mut index, now_ms) {
        changed = true;
    }
    if changed {
        write_index(&history_dir, &index)?;
        let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
        if let Ok(mut map) = history_mem_map().lock() {
            if let Some(mem) = map.get_mut(&canon_root) {
                mem.index_stamp = idx_stamp;
                mem.coalesce.clear();
            }
        }
    }
    Ok(())
}

/// Restores a recorded snapshot either onto its active note (requiring a verified pre-restore
/// rollback checkpoint and matching `expected_current_hash`) or into a non-existent destination.
pub fn restore_history_version(
    root: &Path,
    note_id: &str,
    record_id: u64,
    target_rel_path: &str,
    expected_current_hash: Option<&str>,
) -> Result<RestoreHistoryOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (limits, _) = effective_retention_limits_for_root(&canon_root);
    restore_history_version_with_limits(
        &canon_root,
        note_id,
        record_id,
        target_rel_path,
        expected_current_hash,
        limits,
    )
}

pub fn restore_history_version_with_limits(
    root: &Path,
    note_id: &str,
    record_id: u64,
    target_rel_path: &str,
    expected_current_hash: Option<&str>,
    limits: HistoryRetentionLimits,
) -> Result<RestoreHistoryOutcome, String> {
    restore_history_version_checked(
        root,
        note_id,
        record_id,
        target_rel_path,
        expected_current_hash,
        false,
        limits,
    )
}

pub fn restore_history_version_checked(
    root: &Path,
    note_id: &str,
    record_id: u64,
    target_rel_path: &str,
    expected_current_hash: Option<&str>,
    create_only: bool,
    limits: HistoryRetentionLimits,
) -> Result<RestoreHistoryOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm_target = ensure_md_ext(&normalize_rel_path(target_rel_path)?);
    let note_id_u64 = parse_note_id_hex(note_id)?;
    let lock = acquire_vault_write_lock(&canon_root)?;

    let history_dir = history_dir_for_root(&canon_root);
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;

    let source_entry = index
        .entries
        .iter()
        .find(|e| e.note_id == note_id)
        .cloned()
        .ok_or_else(|| format!("History entry {note_id} no longer exists"))?;

    let p_path = pack_path(&history_dir, note_id)?;
    let scan = scan_pack_file(&p_path, note_id_u64, PackScanMode::FullVerify)
        .map_err(|e| e.to_string())?;
    let meta = scan
        .records
        .iter()
        .find(|r| r.record_id == record_id)
        .ok_or_else(|| format!("History version {record_id} not found"))?;
    let restored_content = read_single_record_text(&p_path, note_id_u64, meta, &scan.records)
        .map_err(|e| e.to_string())?;
    let restored_hash = super::notes::content_hash(&restored_content);

    let full_target = super::paths::resolve_vault_path(&canon_root, &norm_target)?;
    let target_exists = full_target.is_file();
    let expected_hash_trimmed = expected_current_hash
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if create_only {
        if full_target.symlink_metadata().is_ok() {
            return Err(format!(
                "Destination already exists: {norm_target}. Choose a different note path to restore this deleted version."
            ));
        }
        let created = super::notes::create_note_with_content_locked(
            &canon_root,
            &lock,
            &norm_target,
            &restored_content,
        )?;
        return Ok(RestoreHistoryOutcome {
            rel_path: created.rel_path,
            content_hash: created.content_hash,
            created_new: true,
            sidecar_error: created.sidecar_error,
            publish_warning: created.publish_warning,
            history_warning: None,
        });
    }

    let is_active_same_note = matches!(source_entry.status, NoteHistoryStatus::Active)
        && paths_match_for_history(
            &canon_root,
            &source_entry.rel_path,
            &norm_target,
            case_sensitive,
        );

    if !is_active_same_note {
        return Err(
            "Restore aborted: in-place restore only applies to an active note at its current path. Use explicit deleted-note recovery to create a new file."
                .to_string(),
        );
    }

    if !target_exists {
        return Err(
            "Target note was removed or moved after you opened history preview. Switch to Deleted Notes to recreate it explicitly."
                .to_string(),
        );
    }

    let Some(expected) = expected_hash_trimmed else {
        return Err(
            "Restore aborted: current note hash expectation is required before overwriting an active note."
                .to_string(),
        );
    };
    let disk_now = super::notes::read_note(&canon_root, &norm_target).map_err(|e| e.to_string())?;
    let current_hash = super::notes::content_hash(&disk_now);
    if current_hash != expected {
        return Err(
            "Note changed on disk after you opened history preview. Reopen history to review the latest version before restoring."
                .to_string(),
        );
    }
    // Require a verified pre-restore rollback checkpoint before overwriting disk.
    let cfg = read_config_from_dir(&history_dir);
    if !cfg.enabled {
        let reason = cfg
            .warning
            .unwrap_or_else(|| "version history capture is disabled".to_string());
        return Err(format!(
            "Restore aborted: {reason}, so a pre-restore rollback checkpoint cannot be recorded."
        ));
    }
    let mut history_warning = None;
    if disk_now != restored_content {
        match capture_pre_write_locked(
            &canon_root,
            &lock,
            &norm_target,
            &disk_now,
            &restored_hash,
            HistoryTrigger::PreRestore,
            limits,
        )? {
            CaptureOutcome::Captured {
                note_id: cap_note_id,
                record_id: cap_record_id,
                warning,
                ..
            } => {
                verify_captured_record_bytes(&canon_root, &cap_note_id, cap_record_id, &disk_now)?;
                history_warning = warning;
            }
            CaptureOutcome::SkippedOverCap(reason) => {
                return Err(format!(
                    "Restore aborted: could not record mandatory pre-restore checkpoint ({reason})"
                ));
            }
            CaptureOutcome::Disabled | CaptureOutcome::Coalesced => {
                return Err(
                    "Restore aborted: mandatory pre-restore checkpoint was not recorded."
                        .to_string(),
                );
            }
        }
    }
    let publish_outcome = write_atomic_durable_detailed(&full_target, restored_content.as_bytes())
        .map_err(|e| format!("Failed to restore {norm_target}: {e}"))?;
    super::cache::invalidate_vault_cache_entry(&canon_root, &norm_target);
    let sidecar_error = super::blocks::sync_note_block_sidecar_from_markdown(
        &canon_root,
        &norm_target,
        &restored_content,
    )
    .err();
    Ok(RestoreHistoryOutcome {
        rel_path: norm_target,
        content_hash: restored_hash,
        created_new: false,
        sidecar_error,
        publish_warning: publish_outcome.combined_warning(),
        history_warning,
    })
}

pub fn purge_note_history(
    root: &Path,
    note_id_or_rel: &str,
) -> Result<PurgeHistoryOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    if !history_dir.is_dir() {
        return Ok(PurgeHistoryOutcome {
            removed_packs: 0,
            removed_bytes: 0,
            warning: None,
        });
    }

    let _lock = acquire_vault_write_lock(&canon_root)?;
    let case_sensitive = detect_case_sensitive(&canon_root, &history_dir);
    let mut index = read_index(&history_dir)?;
    let _ =
        reconcile_and_commit_journal_locked(&canon_root, &history_dir, &mut index, case_sensitive)?;

    let is_id = parse_note_id_hex(note_id_or_rel).is_ok();
    let rel_norm = if is_id {
        None
    } else {
        normalize_rel_path(note_id_or_rel).ok()
    };

    let mut removed_packs = 0usize;
    let mut removed_bytes = 0u64;
    let mut warnings = Vec::new();
    let mut kept = Vec::with_capacity(index.entries.len());

    for entry in index.entries.drain(..) {
        let matched = if is_id {
            entry.note_id == note_id_or_rel
        } else {
            matches!(entry.status, NoteHistoryStatus::Active)
                && rel_norm.as_deref().is_some_and(|n| {
                    paths_match_for_history(&canon_root, &entry.rel_path, n, case_sensitive)
                })
        };
        if matched {
            if let Ok(p) = pack_path(&history_dir, &entry.note_id) {
                if p.exists() {
                    match fs::remove_file(&p) {
                        Ok(()) => {
                            removed_packs += 1;
                            removed_bytes = removed_bytes.saturating_add(entry.pack_bytes);
                        }
                        Err(err) => {
                            warnings.push(format!("Failed to remove {}: {err}", p.display()));
                            kept.push(entry);
                            continue;
                        }
                    }
                }
            }
        } else {
            kept.push(entry);
        }
    }

    index.entries = kept;
    write_index(&history_dir, &index)?;
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(&canon_root) {
            mem.index_stamp = idx_stamp;
            mem.coalesce.clear();
        }
    }

    Ok(PurgeHistoryOutcome {
        removed_packs,
        removed_bytes,
        warning: (!warnings.is_empty()).then(|| warnings.join("; ")),
    })
}

pub fn purge_vault_history(root: &Path) -> Result<PurgeHistoryOutcome, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let history_dir = history_dir_for_root(&canon_root);
    if !history_dir.is_dir() {
        return Ok(PurgeHistoryOutcome {
            removed_packs: 0,
            removed_bytes: 0,
            warning: None,
        });
    }

    let _lock = acquire_vault_write_lock(&canon_root)?;
    let mut removed_packs = 0usize;
    let mut removed_bytes = 0u64;
    let mut warnings = Vec::new();

    if let Ok(entries) = fs::read_dir(&history_dir) {
        for item in entries.flatten() {
            let path = item.path();
            let name = item.file_name().to_string_lossy().to_string();
            if name.ends_with(".swhst")
                || name.contains(".swtmp-")
                || name == JOURNAL_FILE_NAME
                || name == PRUNE_TXN_FILE_NAME
            {
                let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                match fs::remove_file(&path) {
                    Ok(()) => {
                        if name.ends_with(".swhst") {
                            removed_packs += 1;
                            removed_bytes = removed_bytes.saturating_add(len);
                        }
                    }
                    Err(err) => warnings.push(format!("Failed to delete {name}: {err}")),
                }
            }
        }
    }

    if warnings.is_empty() {
        write_index(&history_dir, &HistoryIndex::default())?;
    } else if let Ok(mut index) = read_index(&history_dir) {
        index.entries.retain(|e| {
            pack_path(&history_dir, &e.note_id)
                .map(|p| p.exists())
                .unwrap_or(false)
        });
        let _ = write_index(&history_dir, &index);
    }

    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        if let Some(mem) = map.get_mut(&canon_root) {
            mem.index_stamp = idx_stamp;
            mem.coalesce.clear();
        }
    }

    Ok(PurgeHistoryOutcome {
        removed_packs,
        removed_bytes,
        warning: (!warnings.is_empty()).then(|| warnings.join("; ")),
    })
}

pub(crate) fn try_fast_coalesced_hit_for_write(
    canon_root: &Path,
    rel_path: &str,
    previous_hash: &str,
    trigger: HistoryTrigger,
) -> Option<CaptureOutcome> {
    let norm = normalize_rel_path(rel_path).ok()?;
    let now_ms = now_unix_ms();
    try_fast_coalesced_hit(
        canon_root,
        &norm,
        previous_hash,
        trigger,
        now_ms,
        HistoryRetentionLimits::default(),
        None,
    )
}

pub(crate) fn current_unix_ms() -> u64 {
    now_unix_ms()
}

pub(crate) fn is_history_enabled(canon_root: &Path) -> bool {
    let history_dir = history_dir_for_root(canon_root);
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    let ret_stamp = file_stamp(&history_dir.join(RETENTION_FILE_NAME));
    if let (Some(stamp), Some(rstamp), Ok(map)) = (cfg_stamp, ret_stamp, history_mem_map().lock()) {
        if let Some(mem) = map.get(canon_root) {
            if mem.config_stamp == Some(stamp) && mem.retention_stamp == Some(rstamp) {
                if let Some(cfg) = mem.config.as_ref() {
                    return cfg.enabled;
                }
            }
        }
    }
    let cfg = read_config_from_dir(&history_dir);
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root.to_path_buf()).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = cfg_stamp;
        mem.retention_stamp = ret_stamp;
        if !cfg.enabled {
            mem.coalesce.clear();
        }
    }
    cfg.enabled
}

#[doc(hidden)]
pub fn clear_history_mem_cache_for_tests(root: &Path) {
    if let Ok(canon) = fs::canonicalize(root) {
        if let Ok(mut map) = history_mem_map().lock() {
            map.remove(&canon);
        }
        let history_dir = history_dir_for_root(&canon);
        if let Ok(mut pmap) = pack_format_cache().lock() {
            pmap.remove(&history_dir);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn fnv1a_hash_and_len_collision_does_not_dedup_in_prepare_or_rebuild() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_fnv_collision_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let pack_file = dir.join("0000000000000001.swhst");
        let note_id = 1u64;
        // Use the real FNV-1a digest of "alpha" so read_pack_file decodes rec1 cleanly,
        // and simulate a second record rec2_diff carrying a colliding (content_hash, original_len).
        let colliding_hash = fnv1a_64(b"alpha");

        let rec1 = DecodedPackRecord {
            record_id: 10,
            timestamp_ms: 1000,
            trigger: HistoryTrigger::ManualSave,
            flags: FLAG_EXPLICIT_CHECKPOINT,
            content_hash: colliding_hash,
            original_len: 5,
            ref_record_id: None,
            text: Some("alpha".to_string()),
        };
        let mut initial_bytes = Vec::new();
        initial_bytes.extend_from_slice(&encode_pack_header(note_id));
        initial_bytes.extend_from_slice(&encode_record_frame(&rec1).unwrap());
        fs::write(&pack_file, &initial_bytes).unwrap();

        // Same hash + length, DIFFERENT text -> must NOT deduplicate in prepare_note_pack_plan.
        let rec2_diff = DecodedPackRecord {
            record_id: 11,
            timestamp_ms: 2000,
            trigger: HistoryTrigger::ManualSave,
            flags: FLAG_EXPLICIT_CHECKPOINT,
            content_hash: colliding_hash,
            original_len: 5,
            ref_record_id: None,
            text: Some("omega".to_string()),
        };
        let plan_diff = prepare_note_pack_plan(
            &pack_file,
            note_id,
            rec2_diff.clone(),
            "omega",
            HistoryRetentionLimits::default(),
        )
        .unwrap();
        match plan_diff {
            PreparedNotePackPlan::AppendInPlace { deduped, .. } => {
                assert!(
                    !deduped,
                    "hash+len collision must not dedup differing bytes"
                );
            }
            other => panic!("unexpected plan for differing colliding bytes: {other:?}"),
        }

        // Under V1, matching bytes trigger WriteFullPack to collapse the duplicate row instead of appending FLAG_DEDUP_REF.
        let rec3_same = DecodedPackRecord {
            record_id: 12,
            timestamp_ms: 3000,
            trigger: HistoryTrigger::ManualSave,
            flags: FLAG_EXPLICIT_CHECKPOINT,
            content_hash: colliding_hash,
            original_len: 5,
            ref_record_id: None,
            text: Some("alpha".to_string()),
        };
        let plan_same = prepare_note_pack_plan(
            &pack_file,
            note_id,
            rec3_same.clone(),
            "alpha",
            HistoryRetentionLimits::default(),
        )
        .unwrap();
        match plan_same {
            PreparedNotePackPlan::WriteFullPack {
                deduped,
                new_snapshot_count,
                ..
            } => {
                assert!(
                    deduped,
                    "identical bytes with matching hash+len should dedup"
                );
                assert_eq!(new_snapshot_count, 1);
            }
            other => panic!("unexpected plan for matching bytes: {other:?}"),
        }

        // Also check rebuild_normalized_pack_bytes emits literal payloads on hash+len mismatch
        // and FLAG_DEDUP_REF only when exact bytes match.
        let rebuilt =
            rebuild_normalized_pack_bytes(note_id, &[rec1, rec2_diff, rec3_same], &HashMap::new())
                .unwrap();
        let mut cursor = SWHST_HEADER_LEN;
        let mut parsed_frames: Vec<(u8, Vec<u8>)> = Vec::new();
        while cursor < rebuilt.len() {
            let body_len =
                u32::from_le_bytes(rebuilt[cursor..cursor + 4].try_into().unwrap()) as usize;
            let body = &rebuilt[cursor + 4..cursor + 4 + body_len];
            let flags = body[18];
            let payload_len = u32::from_le_bytes(body[32..36].try_into().unwrap()) as usize;
            let payload = body[36..36 + payload_len].to_vec();
            parsed_frames.push((flags, payload));
            cursor += 4 + body_len;
        }
        assert_eq!(cursor, rebuilt.len());
        assert_eq!(parsed_frames.len(), 3);
        assert_eq!(parsed_frames[0].0 & FLAG_DEDUP_REF, 0);
        assert_eq!(parsed_frames[0].1.as_slice(), b"alpha");
        assert_eq!(parsed_frames[1].0 & FLAG_DEDUP_REF, 0);
        assert_eq!(parsed_frames[1].1.as_slice(), b"omega");
        assert_ne!(parsed_frames[2].0 & FLAG_DEDUP_REF, 0);
        assert_eq!(parsed_frames[2].1.as_slice(), &10u64.to_le_bytes());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn qa07_injected_write_index_failure_rolls_back_pack_and_preserves_cap() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_qa07_inject_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        update_history_settings(&root, true, false).unwrap();

        let limits = HistoryRetentionLimits {
            max_snapshots_per_note: 60,
            max_bytes_per_note: 4096,
            max_vault_bytes: 170,
            tombstone_retention_ms: 30_000,
            coalesce_window_ms: 0,
        };

        // 1. New pack WriteFullPack rollback when write_index fails.
        {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let err = with_injected_index_write_failure(|| {
                capture_pre_write_locked(
                    &root,
                    &lock,
                    "a.md",
                    "one",
                    &super::super::notes::content_hash("h1"),
                    HistoryTrigger::ManualSave,
                    limits,
                )
                .unwrap_err()
            });
            assert!(err.contains("injected write failure"));
        }
        assert!(list_note_versions(&root, "a.md")
            .unwrap()
            .versions
            .is_empty());

        // 2. Capture "one" cleanly, then fail AppendInPlace write_index -> truncates pack back cleanly.
        {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let a_id = match capture_pre_write_locked(
                &root,
                &lock,
                "a.md",
                "one",
                &super::super::notes::content_hash("h1"),
                HistoryTrigger::ManualSave,
                limits,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { note_id, .. } => note_id,
                other => panic!("expected Captured, got {other:?}"),
            };

            let p_a = pack_path(&history_dir_for_root(&root), &a_id).unwrap();
            let len_before = fs::metadata(&p_a).unwrap().len();

            let err2 = with_injected_index_write_failure(|| {
                capture_pre_write_locked(
                    &root,
                    &lock,
                    "a.md",
                    "second",
                    &super::super::notes::content_hash("h2"),
                    HistoryTrigger::ManualSave,
                    limits,
                )
                .unwrap_err()
            });
            assert!(err2.contains("injected write failure"));
            assert_eq!(fs::metadata(&p_a).unwrap().len(), len_before);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_stamp_matches_metadata_for_existing_and_missing_paths() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_file_stamp_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("sample.txt");
        fs::write(&file_path, b"hello stamp check\n").unwrap();

        assert_eq!(file_stamp(&file_path), file_stamp_metadata(&file_path));

        let missing_path = dir.join("does-not-exist.txt");
        assert_eq!(file_stamp(&missing_path), Some((0, 0)));
        assert_eq!(
            file_stamp(&missing_path),
            file_stamp_metadata(&missing_path)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn qa07_injected_write_index_failure_preserves_cross_note_pruned_and_compacted_snapshots() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_cross_prune_fail_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        update_history_settings(&root, true, false).unwrap();
        fs::write(root.join("a.md"), "seed-a").unwrap();
        fs::write(root.join("b.md"), "seed-b").unwrap();

        // Part 1: Full-removal prune plan of A must NOT delete A's pack when B's write_index fails.
        let cap_100 = HistoryRetentionLimits {
            max_snapshots_per_note: 60,
            max_bytes_per_note: 4096,
            max_vault_bytes: 100,
            tombstone_retention_ms: 30_000,
            coalesce_window_ms: 0,
        };
        let a_rec_1 = {
            let lock = acquire_vault_write_lock(&root).unwrap();
            match capture_pre_write_locked(
                &root,
                &lock,
                "a.md",
                "a-auto-1",
                &super::super::notes::content_hash("h-a1"),
                HistoryTrigger::AutoSave,
                cap_100,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { record_id, .. } => record_id,
                other => panic!("expected Captured, got {other:?}"),
            }
        };
        {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let err = with_injected_index_write_failure(|| {
                capture_pre_write_locked(
                    &root,
                    &lock,
                    "b.md",
                    "b-manual",
                    &super::super::notes::content_hash("h-b1"),
                    HistoryTrigger::ManualSave,
                    cap_100,
                )
                .unwrap_err()
            });
            assert!(err.contains("injected write failure"));
        }
        clear_history_mem_cache_for_tests(&root);
        let list_a = list_note_versions(&root, "a.md").unwrap();
        assert_eq!(list_a.versions.len(), 1);
        assert_eq!(
            read_version_content(&root, list_a.note_id.as_deref().unwrap(), a_rec_1)
                .unwrap()
                .content,
            "a-auto-1"
        );
        assert!(list_note_versions(&root, "b.md")
            .unwrap()
            .versions
            .is_empty());

        // Part 2: Compaction prune plan (A has 2 snapshots: 1 auto + 1 manual) preserves BOTH when B fails.
        let cap_comp = HistoryRetentionLimits {
            max_snapshots_per_note: 60,
            max_bytes_per_note: 4096,
            max_vault_bytes: 165,
            tombstone_retention_ms: 30_000,
            coalesce_window_ms: 0,
        };
        let a_rec_2 = {
            let lock = acquire_vault_write_lock(&root).unwrap();
            match capture_pre_write_locked(
                &root,
                &lock,
                "a.md",
                "a-manual",
                &super::super::notes::content_hash("h-a2"),
                HistoryTrigger::ManualSave,
                cap_comp,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { record_id, .. } => record_id,
                other => panic!("expected Captured, got {other:?}"),
            }
        };
        {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let err2 = with_injected_index_write_failure(|| {
                capture_pre_write_locked(
                    &root,
                    &lock,
                    "b.md",
                    "b-manual",
                    &super::super::notes::content_hash("h-b2"),
                    HistoryTrigger::ManualSave,
                    cap_comp,
                )
                .unwrap_err()
            });
            assert!(err2.contains("injected write failure"));
        }
        clear_history_mem_cache_for_tests(&root);
        let list_a2 = list_note_versions(&root, "a.md").unwrap();
        assert_eq!(list_a2.versions.len(), 2);
        let a_id2 = list_a2.note_id.as_deref().unwrap();
        assert_eq!(
            read_version_content(&root, a_id2, a_rec_1).unwrap().content,
            "a-auto-1"
        );
        assert_eq!(
            read_version_content(&root, a_id2, a_rec_2).unwrap().content,
            "a-manual"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn qa07_compaction_staging_error_returns_err_instead_of_skipped_over_cap() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_compaction_stage_err_{}_{}",
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        update_history_settings(&root, true, false).unwrap();
        fs::write(root.join("a.md"), "now").unwrap();
        fs::write(root.join("b.md"), "now").unwrap();

        let limits = HistoryRetentionLimits {
            max_vault_bytes: 175,
            ..Default::default()
        };
        let (rec_one, rec_two) = {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let r1 = match capture_pre_write_locked(
                &root,
                &lock,
                "a.md",
                "one",
                &super::super::notes::content_hash("now"),
                HistoryTrigger::AutoSave,
                limits,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { record_id, .. } => record_id,
                other => panic!("expected Captured, got {other:?}"),
            };
            let r2 = match capture_pre_write_locked(
                &root,
                &lock,
                "a.md",
                "two",
                &super::super::notes::content_hash("now"),
                HistoryTrigger::ManualSave,
                limits,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { record_id, .. } => record_id,
                other => panic!("expected Captured, got {other:?}"),
            };
            (r1, r2)
        };

        // Fault during compaction staging must surface Err rather than SkippedOverCap.
        {
            let lock = acquire_vault_write_lock(&root).unwrap();
            let err = with_injected_stage_pack_failure(|| {
                capture_pre_write_locked(
                    &root,
                    &lock,
                    "b.md",
                    "one",
                    &super::super::notes::content_hash("now"),
                    HistoryTrigger::ManualSave,
                    limits,
                )
                .unwrap_err()
            });
            assert!(err.contains("injected permission error"), "got {err}");
        }

        clear_history_mem_cache_for_tests(&root);
        let list_a = list_note_versions(&root, "a.md").unwrap();
        assert_eq!(list_a.versions.len(), 2);
        let a_id = list_a.note_id.as_deref().unwrap();
        assert_eq!(
            read_version_content(&root, a_id, rec_two).unwrap().content,
            "two"
        );
        assert_eq!(
            read_version_content(&root, a_id, rec_one).unwrap().content,
            "one"
        );
        assert!(list_note_versions(&root, "b.md")
            .unwrap()
            .versions
            .is_empty());

        // Without fault injection, compaction succeeds cleanly under the 175-byte cap.
        let b_rec = {
            let lock = acquire_vault_write_lock(&root).unwrap();
            match capture_pre_write_locked(
                &root,
                &lock,
                "b.md",
                "one",
                &super::super::notes::content_hash("now"),
                HistoryTrigger::ManualSave,
                limits,
            )
            .unwrap()
            {
                CaptureOutcome::Captured { record_id, .. } => record_id,
                other => panic!("expected Captured, got {other:?}"),
            }
        };
        let list_a2 = list_note_versions(&root, "a.md").unwrap();
        assert_eq!(list_a2.versions.len(), 1);
        assert_eq!(
            read_version_content(&root, list_a2.note_id.as_deref().unwrap(), rec_two)
                .unwrap()
                .content,
            "two"
        );
        let list_b2 = list_note_versions(&root, "b.md").unwrap();
        assert_eq!(list_b2.versions.len(), 1);
        assert_eq!(
            read_version_content(&root, list_b2.note_id.as_deref().unwrap(), b_rec)
                .unwrap()
                .content,
            "one"
        );
        assert!(sum_physical_swhst_bytes(&history_dir_for_root(&root)) <= 175);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn n2_pack_format_cache_skips_unchanged_and_detects_new_v2_pack() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_n2_cache_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        for i in 1u64..=100 {
            let hdr = encode_pack_header_with_version(i, SWHST_VERSION_V1);
            fs::write(dir.join(format!("{i:016x}.swhst")), hdr).unwrap();
        }

        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert!(!has_any_v2_pack(&dir));
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            100,
            "first scan should open all 100 packs"
        );

        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert!(!has_any_v2_pack(&dir));
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            0,
            "second scan must not reopen unchanged packs"
        );

        // Simulate a sync tool adding a format-v2 pack while the app runs.
        let v2_hdr = encode_pack_header_with_version(999, SWHST_VERSION_V2);
        fs::write(dir.join(format!("{:016x}.swhst", 999u64)), v2_hdr).unwrap();
        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert!(has_any_v2_pack(&dir), "new format-v2 pack must be detected");
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            1,
            "only the newly added pack should be opened"
        );

        let _ = fs::remove_dir_all(&dir);
        if let Ok(mut pmap) = pack_format_cache().lock() {
            pmap.remove(&dir);
        }
    }

    #[test]
    fn item8_plain_messages_for_corrupt_retention_and_config_and_config_repair() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("skillweaver_item8_{}_{nanos}", std::process::id()));
        let hist_dir = history_dir_for_root(&root);
        fs::create_dir_all(&hist_dir).unwrap();

        // Truncated retention.json
        fs::write(hist_dir.join(RETENTION_FILE_NAME), r#"{"version":1,"#).unwrap();
        match read_retention_from_dir(&hist_dir) {
            RetentionReadState::Broken(msg) => {
                assert_eq!(msg, RETENTION_UNREADABLE_WARN);
                assert!(!msg.contains("EOF"));
                assert!(!msg.contains("retention.json"));
            }
            other => panic!("expected Broken, got {other:?}"),
        }

        // Truncated config.json (alone)
        let _ = fs::remove_file(hist_dir.join(RETENTION_FILE_NAME));
        fs::write(hist_dir.join(CONFIG_FILE_NAME), r#"{"enabled":tr"#).unwrap();
        let cfg = read_config_from_dir(&hist_dir);
        assert!(cfg.config_error);
        assert!(!cfg.enabled);
        assert_eq!(cfg.warning.as_deref(), Some(CONFIG_UNREADABLE_WARN));
        assert!(!cfg.warning.as_deref().unwrap_or("").contains("EOF"));

        // Turning history back on repairs corrupted config.json
        let repaired = update_history_settings(&root, true, false).unwrap();
        assert!(!repaired.config_error);
        assert!(repaired.enabled);

        let _ = fs::remove_dir_all(&root);
    }

    fn build_test_pack_bytes(note_id_u64: u64, version: u16, texts: &[&str]) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(SWHST_HEADER_LEN + texts.len() * 64);
        bytes.extend_from_slice(&encode_pack_header_with_version(note_id_u64, version));
        for (idx, text) in texts.iter().enumerate() {
            let rec = DecodedPackRecord {
                record_id: (idx as u64) + 1,
                timestamp_ms: 1_700_000_000_000 + (idx as u64) * 1_000,
                trigger: HistoryTrigger::ManualSave,
                flags: 0,
                content_hash: fnv1a_64(text.as_bytes()),
                original_len: text.len() as u32,
                ref_record_id: None,
                text: Some((*text).to_string()),
            };
            bytes.extend_from_slice(&encode_record_frame(&rec).unwrap());
        }
        bytes
    }

    fn make_test_index_entry(
        note_id_u64: u64,
        rel_path: &str,
        count: usize,
        len: u64,
    ) -> NoteHistoryEntry {
        NoteHistoryEntry {
            note_id: format!("{note_id_u64:016x}"),
            rel_path: rel_path.to_string(),
            status: NoteHistoryStatus::Active,
            last_updated_ms: 1_700_000_000_000,
            last_content_hash: None,
            last_trigger: Some(HistoryTrigger::ManualSave),
            auto_window_start_ms: None,
            auto_window_last_ms: None,
            auto_window_record_id: None,
            snapshot_count: count,
            pack_bytes: len,
        }
    }

    fn seed_test_pack_vault(prefix: &str, count: u64) -> (PathBuf, PathBuf, HistoryIndex) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "skillweaver_{prefix}_{}_{nanos}",
            std::process::id()
        ));
        let hist_dir = history_dir_for_root(&root);
        fs::create_dir_all(&hist_dir).unwrap();
        let cfg_json = serde_json::to_string_pretty(&ConfigFileOnDisk {
            enabled: true,
            share_in_git: false,
        })
        .unwrap();
        fs::write(hist_dir.join(CONFIG_FILE_NAME), cfg_json).unwrap();

        let mut entries = Vec::with_capacity(count as usize);
        for i in 1u64..=count {
            let text = format!("note {i} snapshot body");
            let bytes = build_test_pack_bytes(i, SWHST_VERSION_V1, &[&text]);
            let len = bytes.len() as u64;
            fs::write(hist_dir.join(format!("{i:016x}.swhst")), &bytes).unwrap();
            entries.push(make_test_index_entry(i, &format!("n{i}.md"), 1, len));
        }
        let index = HistoryIndex {
            version: 1,
            entries,
        };
        write_index(&hist_dir, &index).unwrap();
        (root, hist_dir, index)
    }

    fn clear_pack_format_cache_for_dir(hist_dir: &Path) {
        if let Ok(mut pmap) = pack_format_cache().lock() {
            pmap.remove(hist_dir);
        }
    }

    #[test]
    fn first_look_uses_index_and_opens_zero_packs_for_settings_reads() {
        let (root, hist_dir, _index) = seed_test_pack_vault("1j_test_a", 300);
        let canon_root = fs::canonicalize(&root).unwrap();
        assert!(!hist_dir.join(RETENTION_FILE_NAME).exists());

        clear_history_mem_cache_for_tests(&root);
        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        let ws = read_history_settings_for_write(&canon_root);
        assert_eq!(ws.retention_state, RetentionReadState::DefaultLimit);
        assert!(!ws.cfg.retention_broken);
        assert!(ws.cfg.warning.is_none());
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            0,
            "read_history_settings_for_write should open 0 packs on cold first look"
        );

        clear_history_mem_cache_for_tests(&root);
        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        let cfg = get_history_settings(&root).unwrap();
        assert!(!cfg.retention_broken);
        assert_eq!(cfg.max_versions, Some(MAX_SNAPSHOTS_PER_NOTE));
        assert!(cfg.warning.is_none());
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            0,
            "get_history_settings should open 0 packs on cold first look"
        );

        clear_history_mem_cache_for_tests(&root);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn first_look_finds_v2_pack_across_all_index_mismatch_cases() {
        let (root, hist_dir, base_index) = seed_test_pack_vault("1j_test_b", 20);
        let v2_id = 500u64;
        let v2_bytes = build_test_pack_bytes(v2_id, SWHST_VERSION_V2, &["extended v2 body"]);
        let v2_len = v2_bytes.len() as u64;
        fs::write(hist_dir.join(format!("{v2_id:016x}.swhst")), &v2_bytes).unwrap();
        let assert_detected = |label: &str| {
            clear_pack_format_cache_for_dir(&hist_dir);
            let state = read_retention_from_dir(&hist_dir);
            match state {
                RetentionReadState::MissingWithV2Packs(msg) => {
                    assert_eq!(msg, RETENTION_UNREADABLE_WARN, "{label}: warning mismatch");
                }
                other => panic!("{label}: expected MissingWithV2Packs, got {other:?}"),
            }
        };

        // 1. Index says 11 or more versions (matching size)
        let mut idx = base_index.clone();
        idx.entries
            .push(make_test_index_entry(v2_id, "v2.md", 12, v2_len));
        write_index(&hist_dir, &idx).unwrap();
        assert_detected("snapshot_count>=11");

        // 2. V2 pack not in index.json
        write_index(&hist_dir, &base_index).unwrap();
        assert_detected("missing_from_index");

        // 3. Different size than pack_bytes in index.json
        let mut idx = base_index.clone();
        idx.entries
            .push(make_test_index_entry(v2_id, "v2.md", 5, v2_len - 1));
        write_index(&hist_dir, &idx).unwrap();
        assert_detected("size_mismatch");

        // 4. snapshot_count is 0 (matching size)
        let mut idx = base_index.clone();
        idx.entries
            .push(make_test_index_entry(v2_id, "v2.md", 0, v2_len));
        write_index(&hist_dir, &idx).unwrap();
        assert_detected("snapshot_count_zero");

        // 5. Two entries with the same note_id (both claiming normal count and matching size)
        let mut idx = base_index.clone();
        idx.entries
            .push(make_test_index_entry(v2_id, "v2a.md", 5, v2_len));
        idx.entries
            .push(make_test_index_entry(v2_id, "v2b.md", 5, v2_len));
        write_index(&hist_dir, &idx).unwrap();
        assert_detected("duplicate_note_id");

        // 6. No index.json
        fs::remove_file(hist_dir.join(INDEX_FILE_NAME)).unwrap();
        assert_detected("no_index");

        // 7. Broken index.json
        fs::write(
            hist_dir.join(INDEX_FILE_NAME),
            r#"{"version":1,"entries":["#,
        )
        .unwrap();
        assert_detected("broken_index");

        clear_pack_format_cache_for_dir(&hist_dir);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn real_saves_no_limit_missing_retention_preserves_all_versions_and_warns() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "skillweaver_1j_test_c_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let hist_dir = history_dir_for_root(&root);

        update_history_settings(&root, true, false).unwrap();
        set_history_retention_limit(&root, None).unwrap();
        crate::vault::create_note_with_content(&root, "note.md", "v0").unwrap();
        let mut prev = "v0".to_string();
        for i in 1..=12 {
            let next = format!("v{i}");
            let h = crate::vault::content_hash(&prev);
            crate::vault::write_note_with_history(
                &root,
                "note.md",
                &next,
                Some(&h),
                false,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap();
            prev = next;
        }
        assert_eq!(
            list_note_versions(&root, "note.md").unwrap().versions.len(),
            12
        );

        fs::remove_file(hist_dir.join(RETENTION_FILE_NAME)).unwrap();
        clear_history_mem_cache_for_tests(&root);

        let h = crate::vault::content_hash(&prev);
        let outcome = crate::vault::write_note_with_history(
            &root,
            "note.md",
            "v13",
            Some(&h),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        match outcome {
            crate::vault::CheckedWriteOutcome::Saved {
                history_warning, ..
            } => {
                assert_eq!(history_warning.as_deref(), Some(RETENTION_UNREADABLE_WARN));
            }
            other => panic!("expected Saved outcome, got {other:?}"),
        }
        assert_eq!(
            list_note_versions(&root, "note.md").unwrap().versions.len(),
            13
        );
        let cfg = get_history_settings(&root).unwrap();
        assert!(cfg.retention_broken);

        clear_history_mem_cache_for_tests(&root);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn real_saves_default_limit_keeps_ten_versions_without_warning() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "skillweaver_1j_test_d_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&root).unwrap();
        let hist_dir = history_dir_for_root(&root);

        update_history_settings(&root, true, false).unwrap();
        assert!(!hist_dir.join(RETENTION_FILE_NAME).exists());
        crate::vault::create_note_with_content(&root, "note.md", "v0").unwrap();
        let mut prev = "v0".to_string();
        for i in 1..=10 {
            let next = format!("v{i}");
            let h = crate::vault::content_hash(&prev);
            crate::vault::write_note_with_history(
                &root,
                "note.md",
                &next,
                Some(&h),
                false,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap();
            prev = next;
        }
        assert_eq!(
            list_note_versions(&root, "note.md").unwrap().versions.len(),
            10
        );
        assert!(!hist_dir.join(RETENTION_FILE_NAME).exists());

        clear_history_mem_cache_for_tests(&root);
        let h = crate::vault::content_hash(&prev);
        let outcome = crate::vault::write_note_with_history(
            &root,
            "note.md",
            "v11",
            Some(&h),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        match outcome {
            crate::vault::CheckedWriteOutcome::Saved {
                history_warning, ..
            } => {
                assert!(history_warning.is_none());
            }
            other => panic!("expected Saved outcome, got {other:?}"),
        }
        assert_eq!(
            list_note_versions(&root, "note.md").unwrap().versions.len(),
            10
        );

        clear_history_mem_cache_for_tests(&root);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_added_v2_pack_after_first_look_opens_only_new_file() {
        let (root, hist_dir, _index) = seed_test_pack_vault("1j_test_e", 50);
        clear_pack_format_cache_for_dir(&hist_dir);

        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert!(!has_any_v2_pack(&hist_dir));
        assert_eq!(HAS_V2_OPEN_COUNT.with(|c| c.get()), 0);

        let v2_id = 999u64;
        let v2_bytes = build_test_pack_bytes(v2_id, SWHST_VERSION_V2, &["synced v2 pack"]);
        fs::write(hist_dir.join(format!("{v2_id:016x}.swhst")), &v2_bytes).unwrap();

        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert!(has_any_v2_pack(&hist_dir));
        assert_eq!(HAS_V2_OPEN_COUNT.with(|c| c.get()), 1);
        assert!(matches!(
            read_retention_from_dir(&hist_dir),
            RetentionReadState::MissingWithV2Packs(_)
        ));

        clear_pack_format_cache_for_dir(&hist_dir);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_v1_pack_with_20_versions_is_opened_and_not_flagged_v2() {
        let (root, hist_dir, mut index) = seed_test_pack_vault("1j_test_f", 20);
        let legacy_id = 777u64;
        let texts: Vec<String> = (0..20).map(|i| format!("legacy v1.6.3 rev {i}")).collect();
        let text_refs: Vec<&str> = texts.iter().map(String::as_str).collect();
        let legacy_bytes = build_test_pack_bytes(legacy_id, SWHST_VERSION_V1, &text_refs);
        let legacy_len = legacy_bytes.len() as u64;
        fs::write(
            hist_dir.join(format!("{legacy_id:016x}.swhst")),
            &legacy_bytes,
        )
        .unwrap();
        index.entries.push(make_test_index_entry(
            legacy_id,
            "legacy.md",
            20,
            legacy_len,
        ));
        write_index(&hist_dir, &index).unwrap();

        clear_pack_format_cache_for_dir(&hist_dir);
        HAS_V2_OPEN_COUNT.with(|c| c.set(0));
        assert_eq!(
            read_retention_from_dir(&hist_dir),
            RetentionReadState::DefaultLimit
        );
        assert_eq!(
            HAS_V2_OPEN_COUNT.with(|c| c.get()),
            1,
            "legacy format-1 pack with 20 versions must be opened and verified"
        );

        clear_pack_format_cache_for_dir(&hist_dir);
        let _ = fs::remove_dir_all(&root);
    }
}
