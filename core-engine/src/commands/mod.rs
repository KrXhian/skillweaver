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

//! Tauri IPC command handlers grouped by domain.

#[cfg(not(test))]
pub(crate) mod ai;
#[cfg(not(test))]
pub(crate) mod assets;
#[cfg(not(test))]
pub(crate) mod folders;
#[cfg(not(test))]
pub(crate) mod history;
pub(crate) mod notes;
#[cfg(not(test))]
pub(crate) mod terminal;
#[cfg(not(test))]
pub(crate) mod updater;
#[cfg(not(test))]
pub(crate) mod vault;

use crate::markdown::{self, Block};
use crate::prefs::UiPrefs;
use crate::vault::{self as vault_mod, BacklinkEntry, FileTreeNode, VaultScan, VaultSnapshot};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tauri::{AppHandle, Manager, State};

pub const MAX_BLOCK_BASE_ENTRIES: usize = 16;
/// Maximum retained byte budget for cached loaded Markdown bases (24 MiB).
/// With a 10 MB note, the cache holds at most two 10 MB copies (20 MB).
pub const MAX_BLOCK_BASE_BYTES: usize = 24 * 1024 * 1024;

struct BlockBaseEntry {
    id: u64,
    hash: u64,
    md: Arc<String>,
}

fn hash_base_md(md: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    md.hash(&mut hasher);
    hasher.finish()
}

/// Bounded LRU cache holding the original Markdown text from which block lists were built.
/// Identical text is deduplicated and returns the same ID. Patching against the loaded base
/// instead of the last-saved file guarantees that Undo/Redo always returns byte-for-byte
/// identical Markdown without resending large payloads over IPC on every save.
#[derive(Default)]
pub struct BlockBaseCache {
    next_id: u64,
    entries: VecDeque<BlockBaseEntry>,
    total_bytes: usize,
}

impl BlockBaseCache {
    pub fn register(&mut self, md: String) -> u64 {
        self.register_arc(Arc::new(md))
    }

    pub fn register_arc(&mut self, md: Arc<String>) -> u64 {
        let hash = hash_base_md(md.as_str());
        if let Some(pos) = self
            .entries
            .iter()
            .position(|e| e.hash == hash && e.md.as_str() == md.as_str())
        {
            if let Some(entry) = self.entries.remove(pos) {
                let id = entry.id;
                self.entries.push_back(entry);
                return id;
            }
        }
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let id = self.next_id;
        let len = md.len();
        self.entries.push_back(BlockBaseEntry { id, hash, md });
        self.total_bytes = self.total_bytes.saturating_add(len);
        while self.entries.len() > MAX_BLOCK_BASE_ENTRIES
            || (self.entries.len() > 1 && self.total_bytes > MAX_BLOCK_BASE_BYTES)
        {
            if let Some(evicted) = self.entries.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.md.len());
            } else {
                break;
            }
        }
        id
    }

    pub fn get(&mut self, id: u64) -> Option<Arc<String>> {
        let pos = self.entries.iter().position(|e| e.id == id)?;
        let entry = self.entries.remove(pos)?;
        let md = Arc::clone(&entry.md);
        self.entries.push_back(entry);
        Some(md)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

#[cfg(not(test))]
pub use vault::prepare_startup_data_with_prefs;

/// Pre-computed startup snapshot & initial note prepared asynchronously while WebView2 initializes.
pub struct PrewarmedStartup {
    pub prefs: UiPrefs,
    pub vault: Option<VaultScan>,
    pub initial_note: Option<NotePayload>,
}

/// Shared application state holding the currently opened vault folder and startup pre-warm handle.
#[derive(Default)]
pub struct AppState {
    pub vault_root: Mutex<Option<PathBuf>>,
    pub prewarm_handle: Mutex<Option<JoinHandle<PrewarmedStartup>>>,
    pub block_bases: Mutex<BlockBaseCache>,
    pub allow_close: AtomicBool,
    pub close_guard_ready: AtomicBool,
    pub quitting: AtomicBool,
    pub pending_close_request_ms: AtomicU64,
    pub minimized_hidden: AtomicBool,
    pub just_updated_to: Mutex<Option<String>>,
}

#[derive(Debug, Serialize)]
pub struct StartupPayload {
    pub prefs: UiPrefs,
    pub vault: Option<VaultSnapshot>,
    pub initial_note: Option<NotePayload>,
}

#[derive(Debug, Serialize)]
pub struct NotePayload {
    pub rel_path: String,
    pub title: String,
    pub raw_md: String,
    pub blocks: Vec<Block>,
    pub backlinks: Vec<BacklinkEntry>,
    pub disk_hash: String,
    pub mtime_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_id: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct SavePayload {
    pub raw_md: String,
    pub disk_hash: String,
    pub mtime_ms: Option<u64>,
    pub conflict: bool,
    pub disk_deleted: bool,
    pub disk_md: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidecar_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_id: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub base_missing: bool,
}

#[derive(Debug, Serialize)]
pub struct SaveRawPayload {
    pub rel_path: String,
    pub raw_md: String,
    pub backlinks: Vec<BacklinkEntry>,
    pub disk_hash: String,
    pub mtime_ms: Option<u64>,
    pub conflict: bool,
    pub disk_deleted: bool,
    pub disk_md: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidecar_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_warning: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DiskNoteState {
    pub exists: bool,
    pub rel_path: String,
    pub title: String,
    pub raw_md: Option<String>,
    pub blocks: Option<Vec<Block>>,
    pub backlinks: Vec<BacklinkEntry>,
    pub disk_hash: String,
    pub mtime_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_id: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct CreateResult {
    pub rel_path: String,
    pub vault: VaultSnapshot,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidecar_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_warning: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RenameResult {
    pub new_rel: String,
    pub vault: VaultSnapshot,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DeleteResult {
    #[serde(flatten)]
    pub vault: VaultSnapshot,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trash_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SavedImagePayload {
    pub src: String,
    pub data_url: String,
    pub tree: Vec<FileTreeNode>,
}

#[derive(Debug, Serialize)]
pub struct AssetTrashPayload {
    pub changed: bool,
    pub tree: Option<Vec<FileTreeNode>>,
}

/// Purges `.skillweaver/.trash/` for whichever vault folder is currently active.
pub fn purge_active_vault_trash(app: &AppHandle) {
    let root_opt = app
        .state::<AppState>()
        .vault_root
        .lock()
        .ok()
        .and_then(|g| g.clone());
    if let Some(root) = root_opt {
        vault_mod::purge_asset_trash(&root);
    }
}

pub(super) fn active_root(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    state
        .vault_root
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "No folder is currently open".to_string())
}

pub(super) fn note_title_from_rel(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| rel_path.to_string())
}

pub(super) fn build_note_payload(
    root: &Path,
    rel_path: &str,
    raw_md: String,
) -> Result<NotePayload, String> {
    let disk_hash = vault_mod::content_hash(&raw_md);
    let mtime_ms = vault_mod::read_note_mtime_ms(root, rel_path);
    let blocks = markdown::parse_markdown(&raw_md);
    Ok(NotePayload {
        rel_path: rel_path.to_string(),
        title: note_title_from_rel(rel_path),
        raw_md,
        blocks,
        backlinks: Vec::new(),
        disk_hash,
        mtime_ms,
        base_id: None,
    })
}

#[cfg(test)]
mod tests;
