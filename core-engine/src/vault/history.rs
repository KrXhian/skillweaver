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
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const HISTORY_SUBDIR: &str = ".skillweaver/history";
const VAULT_META_DIR: &str = ".skillweaver";
const CONFIG_FILE_NAME: &str = "config.json";
const INDEX_FILE_NAME: &str = "index.json";
const JOURNAL_FILE_NAME: &str = "journal.json";
const PRUNE_TXN_FILE_NAME: &str = "prune-txn.json";
const LOCK_FILE_NAME: &str = "vault.lock";
const GITIGNORE_FILE_NAME: &str = ".gitignore";
const GITIGNORE_BLOCK_BEGIN: &str = "# >>> Skillweaver managed history ignore >>>";
const GITIGNORE_BLOCK_END: &str = "# <<< Skillweaver managed history ignore <<<";

const SWHST_MAGIC: &[u8; 8] = b"SWHST001";
const SWHST_VERSION: u16 = 1;
const SWHST_ENDIAN_LITTLE: u8 = 1;
const SWHST_HEADER_LEN: usize = 24;
const ENCODING_UTF8_FULL: u8 = 1;
const FLAG_EXPLICIT_CHECKPOINT: u8 = 0x01;
const FLAG_DEDUP_REF: u8 = 0x02;
const RECORD_META_LEN: usize = 36;
const RECORD_CHECKSUM_LEN: usize = 8;
const MIN_RECORD_BODY_LEN: usize = RECORD_META_LEN + RECORD_CHECKSUM_LEN;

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

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct VaultHistoryConfig {
    pub enabled: bool,
    pub share_in_git: bool,
    #[serde(default, skip_serializing, skip_deserializing)]
    pub warning: Option<String>,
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
    valid_prefix_len: usize,
    truncated_tail: bool,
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

#[derive(Default)]
struct VaultHistoryMemState {
    config: Option<VaultHistoryConfig>,
    config_stamp: Option<(u128, u64)>,
    index_stamp: Option<(u128, u64)>,
    case_sensitive: Option<bool>,
    coalesce: HashMap<String, CoalesceEntry>,
}

struct InProcessGate {
    held: Mutex<bool>,
    cvar: Condvar,
}

static HISTORY_MEM_STATE: OnceLock<Mutex<HashMap<PathBuf, VaultHistoryMemState>>> = OnceLock::new();
static IN_PROCESS_VAULT_GATES: OnceLock<Mutex<HashMap<PathBuf, Arc<InProcessGate>>>> =
    OnceLock::new();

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

fn read_config_from_dir(history_dir: &Path) -> VaultHistoryConfig {
    if history_dir.exists() && !history_dir.is_dir() {
        return VaultHistoryConfig {
            enabled: false,
            share_in_git: false,
            warning: Some(
                "Version history directory .skillweaver/history is blocked by a non-directory entry; capture is disabled."
                    .to_string(),
            ),
        };
    }
    let path = history_dir.join(CONFIG_FILE_NAME);
    match fs::read_to_string(&path) {
        Ok(raw) => match serde_json::from_str::<VaultHistoryConfig>(&raw) {
            Ok(mut cfg) => {
                cfg.warning = None;
                cfg
            }
            Err(err) => VaultHistoryConfig {
                enabled: false,
                share_in_git: false,
                warning: Some(format!(
                    "History settings file is corrupted ({err}); capture is disabled until repaired."
                )),
            },
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => VaultHistoryConfig::default(),
        Err(err) => VaultHistoryConfig {
            enabled: false,
            share_in_git: false,
            warning: Some(format!(
                "History settings file is unreadable ({err}); capture is disabled until repaired."
            )),
        },
    }
}

fn save_config_to_dir(history_dir: &Path, config: &VaultHistoryConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(config)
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

fn encode_pack_header(note_id: u64) -> [u8; SWHST_HEADER_LEN] {
    let mut header = [0u8; SWHST_HEADER_LEN];
    header[0..8].copy_from_slice(SWHST_MAGIC);
    header[8..10].copy_from_slice(&SWHST_VERSION.to_le_bytes());
    header[10] = SWHST_ENDIAN_LITTLE;
    header[11] = 0;
    header[12..20].copy_from_slice(&note_id.to_le_bytes());
    let csum = (fnv1a_64(&header[0..20]) & 0xffff_ffff) as u32;
    header[20..24].copy_from_slice(&csum.to_le_bytes());
    header
}

fn validate_pack_header(bytes: &[u8], expected_note_id: u64) -> Result<(), PackError> {
    if bytes.len() < SWHST_HEADER_LEN {
        return Err(PackError::CorruptHeader(
            "Header shorter than 24 bytes".to_string(),
        ));
    }
    if &bytes[0..8] != SWHST_MAGIC {
        return Err(PackError::CorruptHeader("Invalid magic bytes".to_string()));
    }
    let version = u16::from_le_bytes([bytes[8], bytes[9]]);
    if version == 0 || version > SWHST_VERSION {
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
    Ok(())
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

    Ok(PackReadResult {
        records,
        valid_prefix_len: cursor,
        truncated_tail,
    })
}

fn read_pack_file(path: &Path, note_id: u64) -> Result<PackReadResult, PackError> {
    let meta = fs::metadata(path).map_err(PackError::Io)?;
    if meta.len() > MAX_BYTES_PER_NOTE.saturating_mul(2) {
        return Err(PackError::CorruptHeader(
            "Pack file exceeds safety allocation bound".to_string(),
        ));
    }
    let bytes = fs::read(path).map_err(PackError::Io)?;
    decode_pack_bytes(&bytes, note_id)
}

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
    Ok(out)
}

type RetainedPackSelection = (Vec<DecodedPackRecord>, Vec<u8>);

fn select_retained_records_with_incoming(
    mut records: Vec<DecodedPackRecord>,
    limits: HistoryRetentionLimits,
    note_id: u64,
    incoming_record_id: Option<u64>,
) -> Result<Option<RetainedPackSelection>, String> {
    let full_texts = resolve_all_records_full_text(&records);
    records.retain(|r| r.text.is_some() || full_texts.contains_key(&r.record_id));
    let incoming_is_explicit = incoming_record_id.is_some_and(|inc| {
        records
            .iter()
            .any(|r| r.record_id == inc && (r.flags & FLAG_EXPLICIT_CHECKPOINT) != 0)
    });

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
            return Ok(Some((records, encoded)));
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
            return Ok(Some((records, encoded)));
        }
        // Prefer pruning the oldest automatic snapshot while keeping explicit checkpoints.
        // If all slots are explicit and the incoming record is explicit, evict the oldest other explicit checkpoint.
        let prune_idx = records
            .iter()
            .position(|r| (r.flags & FLAG_EXPLICIT_CHECKPOINT) == 0)
            .or_else(|| {
                if incoming_is_explicit {
                    records
                        .iter()
                        .position(|r| Some(r.record_id) != incoming_record_id)
                } else {
                    Some(0)
                }
            })
            .unwrap_or(0);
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
    if (encoded_bytes.len() as u64) > limits.max_bytes_per_note.saturating_add(64 * 1024) {
        return Err("Compacted history pack exceeds staging byte bound".to_string());
    }
    let guard = create_exclusive_sibling_temp(history_dir, encoded_bytes, true)
        .map_err(|e| format!("Failed to stage history pack: {e}"))?;
    let staged_res = read_pack_file(&guard.path, note_id)
        .map_err(|e| format!("Staged history pack validation failed: {e}"))?;
    if staged_res.truncated_tail {
        return Err("Staged history pack failed completeness check".to_string());
    }
    Ok(guard)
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
    let mut effective_rec = new_rec;

    // Content deduplication: match FNV-1a hash + length AND verify exact candidate bytes.
    let dedup_base_id = records.iter().find_map(|r| {
        if (r.flags & FLAG_DEDUP_REF) == 0
            && r.content_hash == effective_rec.content_hash
            && r.original_len == effective_rec.original_len
            && r.text.as_deref() == Some(previous_bytes)
        {
            Some(r.record_id)
        } else {
            None
        }
    });
    let deduped = dedup_base_id.is_some();
    if let Some(base_id) = dedup_base_id {
        effective_rec.flags |= FLAG_DEDUP_REF;
        effective_rec.ref_record_id = Some(base_id);
        effective_rec.text = None;
    }

    let frame = encode_record_frame(&effective_rec)?;
    let projected_bytes = (read_res.valid_prefix_len as u64) + (frame.len() as u64);
    let need_compact = read_res.truncated_tail
        || records.len() + 1 > limits.max_snapshots_per_note
        || projected_bytes > limits.max_bytes_per_note;

    if !need_compact {
        return Ok(PreparedNotePackPlan::AppendInPlace {
            seek_offset: read_res.valid_prefix_len as u64,
            frame,
            new_snapshot_count: records.len() + 1,
            projected_pack_bytes: projected_bytes,
            deduped,
        });
    }

    records.push(effective_rec);
    let Some((retained, encoded)) =
        select_retained_records_with_incoming(records, limits, note_id, Some(incoming_id))?
    else {
        return Ok(PreparedNotePackPlan::Skipped(
            "Per-note snapshot limit reached with explicit checkpoints".to_string(),
        ));
    };
    let projected_pack_bytes = encoded.len() as u64;
    Ok(PreparedNotePackPlan::WriteFullPack {
        encoded,
        new_snapshot_count: retained.len(),
        projected_pack_bytes,
        deduped,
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
                        match read_pack_file(&p, id_u64) {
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
        let read_res = read_pack_file(&p, note_id_u64).map_err(|e| {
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
            ops: Vec::new(),
        }));
    }

    let mut any_index_change = false;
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
            let Some(p_idx) = candidate_records
                .iter()
                .position(|r| (r.flags & FLAG_EXPLICIT_CHECKPOINT) == 0)
            else {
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
        }
    }

    if other_total(&next_index).saturating_add(projected_target_bytes) <= limits.max_vault_bytes {
        next_index.entries.retain(|e| {
            !matches!(e.status, NoteHistoryStatus::Deleted { .. }) || e.snapshot_count > 0
        });
        return Ok(Some(VaultPrunePlan {
            next_index,
            changed: any_index_change,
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
        let target_res = read_pack_file(&target_pack, target_u64).map_err(|e| {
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
                            read_pack_file(&staged_path, note_id_u64).map_err(|e| {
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
                    let dest_res = read_pack_file(&dest_pack, note_id_u64).map_err(|e| {
                        format!(
                            "Compacted history pack {} decode failed during recovery: {e}",
                            dest_pack.display()
                        )
                    })?;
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
    let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME))?;
    let (note_pack, expected_pack_stamp, key_for_update) = {
        let map = history_mem_map().lock().ok()?;
        let mem = map.get(canon_root)?;
        if mem.config_stamp != Some(cfg_stamp) || mem.index_stamp != Some(idx_stamp) {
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

fn update_mem_coalesce_after_write(
    canon_root: &Path,
    rel_path: &str,
    case_sensitive: bool,
    cfg: &VaultHistoryConfig,
    config_stamp: Option<(u128, u64)>,
    index_stamp: Option<(u128, u64)>,
    entry: CoalesceEntry,
) {
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root.to_path_buf()).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = config_stamp;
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
    _lock: &VaultWriteLock,
    rel_path: &str,
    previous_bytes: &str,
    new_disk_hash: &str,
    trigger: HistoryTrigger,
    limits: HistoryRetentionLimits,
) -> Result<CaptureOutcome, String> {
    let norm = normalize_rel_path(rel_path)?;
    let now_ms = now_unix_ms();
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
    let cfg = read_config_from_dir(&history_dir);
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    if !cfg.enabled {
        let idx_stamp = file_stamp(&history_dir.join(INDEX_FILE_NAME));
        if let Ok(mut map) = history_mem_map().lock() {
            let mem = map.entry(canon_root.to_path_buf()).or_default();
            mem.config = Some(cfg.clone());
            mem.config_stamp = cfg_stamp;
            mem.index_stamp = idx_stamp;
            mem.coalesce.clear();
        }
        if let Some(warn) = cfg.warning {
            return Err(warn);
        }
        return Ok(CaptureOutcome::Disabled);
    }

    if previous_bytes.len() > MAX_RECORD_PAYLOAD_BYTES
        || (previous_bytes.len() as u64) + (SWHST_HEADER_LEN + MIN_RECORD_BODY_LEN) as u64
            > limits.max_bytes_per_note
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
                    if let Ok(res) = read_pack_file(&p_path, id_u64) {
                        if resolve_record_text(&res.records, expected_baseline_id).is_some() {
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

    let existing_records = if pack_existed_before {
        match read_pack_file(&pack_file, note_id_u64) {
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

    let record_id = allocate_record_id(&existing_records, now_ms);
    let mut flags = 0u8;
    if trigger.is_explicit_checkpoint() {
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
    let (projected_pack_bytes, planned_snap_count, deduped) = match &plan {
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
        }
        | PreparedNotePackPlan::WriteFullPack {
            projected_pack_bytes,
            new_snapshot_count,
            deduped,
            ..
        } => (*projected_pack_bytes, *new_snapshot_count, *deduped),
    };

    let orphan_bytes = reconcile_physical_pack_bytes_and_orphans(&history_dir, &mut index);
    let quick_other_sum: u64 = index
        .entries
        .iter()
        .filter(|e| e.note_id != note_id_str)
        .map(|e| e.pack_bytes)
        .sum::<u64>()
        .saturating_add(orphan_bytes);
    let mut prune_plan: Option<VaultPrunePlan> = None;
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
    if let PreparedNotePackPlan::WriteFullPack { .. } = &plan {
        if pack_existed_before {
            let prev = fs::read(&pack_file).ok();
            if prune_plan.is_some() {
                if let Some(ref bytes) = prev {
                    target_backup_guard = Some(
                        create_exclusive_sibling_temp(&history_dir, bytes, true)
                            .map_err(|e| format!("Failed to stage target backup: {e}"))?,
                    );
                }
            }
            target_prev_bytes = prev;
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
        idx_stamp,
        CoalesceEntry {
            pack_path: pack_file,
            pack_stamp,
            window_start_ms: now_ms,
            last_trigger: trigger,
            last_saved_hash: new_disk_hash.to_string(),
        },
    );

    Ok(CaptureOutcome::Captured {
        note_id: note_id_str,
        record_id,
        deduplicated: deduped,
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
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = cfg_stamp;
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
    let cfg = VaultHistoryConfig {
        enabled,
        share_in_git,
        warning: None,
    };
    save_config_to_dir(&history_dir, &cfg)?;
    let cfg_stamp = file_stamp(&history_dir.join(CONFIG_FILE_NAME));
    if let Ok(mut map) = history_mem_map().lock() {
        let mem = map.entry(canon_root).or_default();
        mem.config = Some(cfg.clone());
        mem.config_stamp = cfg_stamp;
        if !enabled {
            mem.coalesce.clear();
        }
    }
    Ok(cfg)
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

    let Some(entry) = index.entries.iter().find(|e| {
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

    let note_id_u64 = parse_note_id_hex(&entry.note_id)?;
    let p_path = pack_path(&history_dir, &entry.note_id)?;
    if !p_path.exists() {
        return Ok(NoteHistoryList {
            note_id: Some(entry.note_id.clone()),
            rel_path: norm,
            enabled: cfg.enabled,
            share_in_git: cfg.share_in_git,
            versions: Vec::new(),
            warning: cfg.warning,
        });
    }

    match read_pack_file(&p_path, note_id_u64) {
        Ok(res) => {
            let mut versions: Vec<HistoryVersionMeta> = res
                .records
                .into_iter()
                .map(|r| HistoryVersionMeta {
                    record_id: r.record_id,
                    timestamp_ms: r.timestamp_ms,
                    trigger: r.trigger,
                    content_hash: format_hash_hex(r.content_hash),
                    byte_len: r.original_len as usize,
                    explicit: (r.flags & FLAG_EXPLICIT_CHECKPOINT) != 0,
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
                note_id: Some(entry.note_id.clone()),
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
                note_id: Some(entry.note_id.clone()),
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
    let res = read_pack_file(&p_path, note_id_u64).map_err(|e| e.to_string())?;
    let mut out: Vec<HistoryVersionMeta> = res
        .records
        .into_iter()
        .map(|r| HistoryVersionMeta {
            record_id: r.record_id,
            timestamp_ms: r.timestamp_ms,
            trigger: r.trigger,
            content_hash: format_hash_hex(r.content_hash),
            byte_len: r.original_len as usize,
            explicit: (r.flags & FLAG_EXPLICIT_CHECKPOINT) != 0,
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
    let read_res = read_pack_file(&p_path, note_id_u64).map_err(|e| e.to_string())?;
    let meta = read_res
        .records
        .iter()
        .find(|r| r.record_id == record_id)
        .ok_or_else(|| format!("History version {record_id} not found"))?
        .clone();
    let content = resolve_record_text(&read_res.records, record_id)
        .ok_or_else(|| format!("Failed to decode history version {record_id}"))?;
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
    let lock = acquire_vault_write_lock(&canon_root)?;
    capture_pre_write_locked(
        &canon_root,
        &lock,
        &norm,
        previous_md,
        &disk_hash,
        HistoryTrigger::ExternalReload,
        HistoryRetentionLimits::default(),
    )
}

pub fn record_external_reload_baseline_detailed(
    root: &Path,
    rel_path: &str,
    previous_md: &str,
) -> Result<ExternalReloadOutcome, String> {
    match record_external_reload_baseline(root, rel_path, previous_md) {
        Ok(CaptureOutcome::Captured { .. } | CaptureOutcome::Coalesced) => {
            Ok(ExternalReloadOutcome {
                captured: true,
                disabled: false,
                warning: None,
            })
        }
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
    restore_history_version_with_limits(
        root,
        note_id,
        record_id,
        target_rel_path,
        expected_current_hash,
        HistoryRetentionLimits::default(),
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
    let read_res = read_pack_file(&p_path, note_id_u64).map_err(|e| e.to_string())?;
    let restored_content = resolve_record_text(&read_res.records, record_id)
        .ok_or_else(|| format!("History version {record_id} not found"))?;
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
                ..
            } => {
                verify_captured_record_bytes(&canon_root, &cap_note_id, cap_record_id, &disk_now)?;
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
        history_warning: None,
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
    if let (Some(stamp), Ok(map)) = (cfg_stamp, history_mem_map().lock()) {
        if let Some(mem) = map.get(canon_root) {
            if mem.config_stamp == Some(stamp) {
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
        if !cfg.enabled {
            mem.coalesce.clear();
        }
    }
    cfg.enabled
}

pub(crate) fn read_history_config_for_root(canon_root: &Path) -> VaultHistoryConfig {
    let history_dir = history_dir_for_root(canon_root);
    read_config_from_dir(&history_dir)
}

#[doc(hidden)]
pub fn clear_history_mem_cache_for_tests(root: &Path) {
    if let Ok(canon) = fs::canonicalize(root) {
        if let Ok(mut map) = history_mem_map().lock() {
            map.remove(&canon);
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

        // Same hash + length + identical text -> MUST deduplicate cleanly against pack_file.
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
            PreparedNotePackPlan::AppendInPlace { deduped, .. } => {
                assert!(
                    deduped,
                    "identical bytes with matching hash+len should dedup"
                );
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
}
