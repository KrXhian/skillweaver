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

use crate::ai::{
    self, AiChatRequest, AiChatSession, AiChatSummary, AiListModelsRequest, AiPrefs, AiState,
    CachedModelList, ModelsCache, SaveSkillRequest, SkillEntry,
};
use crate::folder::{self, FolderOverview, FolderProperty, FolderTemplate};
use crate::markdown::{self, Block};
use crate::prefs::{self, UiPrefs};
use crate::terminal::{TerminalStartPayload, TerminalState};
use crate::vault::{
    self, BacklinkEntry, FileTreeNode, ResolvedBlockRef, VaultScan, VaultSearchHit, VaultSnapshot,
    VersionedVaultGraph,
};
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread::JoinHandle;
use tauri::{AppHandle, Manager, State};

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
}

#[derive(Debug, Serialize)]
pub struct SavePayload {
    pub raw_md: String,
    pub disk_hash: String,
    pub mtime_ms: Option<u64>,
    pub conflict: bool,
    pub disk_deleted: bool,
    pub disk_md: Option<String>,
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
}

#[derive(Debug, Serialize)]
pub struct CreateResult {
    pub rel_path: String,
    pub vault: VaultSnapshot,
}

#[derive(Debug, Serialize)]
pub struct RenameResult {
    pub new_rel: String,
    pub vault: VaultSnapshot,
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
        vault::purge_asset_trash(&root);
    }
}

fn active_root(state: &State<'_, AppState>) -> Result<PathBuf, String> {
    state
        .vault_root
        .lock()
        .map_err(|_| "App state lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "No folder is currently open".to_string())
}

fn note_title_from_rel(rel_path: &str) -> String {
    Path::new(rel_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| rel_path.to_string())
}

fn build_note_payload(root: &Path, rel_path: &str, raw_md: String) -> Result<NotePayload, String> {
    let disk_hash = vault::content_hash(&raw_md);
    let mtime_ms = vault::read_note_mtime_ms(root, rel_path);
    let blocks = markdown::parse_markdown(&raw_md);
    Ok(NotePayload {
        rel_path: rel_path.to_string(),
        title: note_title_from_rel(rel_path),
        raw_md,
        blocks,
        backlinks: Vec::new(),
        disk_hash,
        mtime_ms,
    })
}

fn open_folder_internal(
    app: &AppHandle,
    state: &State<'_, AppState>,
    watcher: &State<'_, VaultWatcherState>,
    folder: &Path,
    remembered_file: Option<&str>,
) -> Result<VaultSnapshot, String> {
    if !folder.is_dir() {
        return Err(format!("Folder does not exist: {}", folder.display()));
    }
    vault::purge_asset_trash(folder);
    let scan = vault::snapshot_vault_with_known(folder, remembered_file)?;
    {
        let mut guard = state
            .vault_root
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        if let Some(prev_root) = guard.as_ref() {
            vault::purge_asset_trash(prev_root);
        }
        *guard = Some(PathBuf::from(&scan.snapshot.root_path));
    }
    let mut ui_prefs = prefs::load_prefs();
    ui_prefs.last_folder = Some(scan.snapshot.root_path.clone());
    if remembered_file.is_none() {
        ui_prefs.last_file = scan.snapshot.initial_file.clone();
    }
    let _ = prefs::save_prefs(&ui_prefs);
    let _ = watcher.watch_folder_seeded_async(
        app,
        Path::new(&scan.snapshot.root_path),
        scan.known_pages,
        scan.known_dirs,
    );
    let prewarm_root = PathBuf::from(&scan.snapshot.root_path);
    std::thread::spawn(move || {
        vault::prewarm_vault_index(&prewarm_root);
    });
    Ok(scan.snapshot)
}

/// Pre-loads prefs, vault snapshot, and initial note on a background thread during startup.
pub fn prepare_startup_data() -> PrewarmedStartup {
    let mut ui_prefs = prefs::load_prefs();
    let Some(folder_str) = ui_prefs.last_folder.clone() else {
        return PrewarmedStartup {
            prefs: ui_prefs,
            vault: None,
            initial_note: None,
        };
    };

    let folder = PathBuf::from(&folder_str);
    if !folder.is_dir() {
        ui_prefs.last_folder = None;
        ui_prefs.last_file = None;
        let _ = prefs::save_prefs(&ui_prefs);
        return PrewarmedStartup {
            prefs: ui_prefs,
            vault: None,
            initial_note: None,
        };
    }

    vault::purge_asset_trash(&folder);
    let Ok(scan) = vault::snapshot_vault_with_known(&folder, ui_prefs.last_file.as_deref()) else {
        return PrewarmedStartup {
            prefs: ui_prefs,
            vault: None,
            initial_note: None,
        };
    };

    if ui_prefs.last_folder.as_deref() != Some(scan.snapshot.root_path.as_str()) {
        ui_prefs.last_folder = Some(scan.snapshot.root_path.clone());
        let _ = prefs::save_prefs(&ui_prefs);
    }

    let initial_note = scan.snapshot.initial_file.as_deref().and_then(|rel| {
        let root_path = Path::new(&scan.snapshot.root_path);
        let norm = vault::normalize_rel_path(rel).ok()?;
        let raw_md = vault::read_note(root_path, &norm).ok()?;
        build_note_payload(root_path, &norm, raw_md).ok()
    });

    PrewarmedStartup {
        prefs: ui_prefs,
        vault: Some(scan),
        initial_note,
    }
}

#[tauri::command(async)]
pub fn get_startup_state(
    app: AppHandle,
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
) -> Result<StartupPayload, String> {
    let handle_opt = state.prewarm_handle.lock().ok().and_then(|mut g| g.take());
    let prewarmed = match handle_opt {
        Some(handle) => handle.join().unwrap_or_else(|_| prepare_startup_data()),
        None => prepare_startup_data(),
    };

    let vault_snap = match prewarmed.vault {
        Some(scan) => {
            {
                let mut guard = state
                    .vault_root
                    .lock()
                    .map_err(|_| "App state lock poisoned".to_string())?;
                *guard = Some(PathBuf::from(&scan.snapshot.root_path));
            }
            let _ = watcher.watch_folder_seeded_async(
                &app,
                Path::new(&scan.snapshot.root_path),
                scan.known_pages,
                scan.known_dirs,
            );
            let prewarm_root = PathBuf::from(&scan.snapshot.root_path);
            std::thread::spawn(move || {
                vault::prewarm_vault_index(&prewarm_root);
            });
            Some(scan.snapshot)
        }
        None => None,
    };

    Ok(StartupPayload {
        prefs: prewarmed.prefs,
        vault: vault_snap,
        initial_note: prewarmed.initial_note,
    })
}

#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
) -> Result<Option<VaultSnapshot>, String> {
    let current = state.vault_root.lock().ok().and_then(|g| g.clone());

    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title("Open Markdown Folder");
        if let Some(dir) = current {
            if dir.is_dir() {
                dialog = dialog.set_directory(dir);
            }
        }
        dialog.pick_folder()
    })
    .await
    .map_err(|e| format!("Folder dialog failed: {e}"))?;

    match picked {
        Some(folder) => Ok(Some(open_folder_internal(
            &app, &state, &watcher, &folder, None,
        )?)),
        None => Ok(None),
    }
}

#[tauri::command(async)]
pub fn open_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    folder_path: String,
) -> Result<VaultSnapshot, String> {
    open_folder_internal(&app, &state, &watcher, Path::new(&folder_path), None)
}

#[tauri::command(async)]
pub fn refresh_vault(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
) -> Result<VaultSnapshot, String> {
    let root = active_root(&state)?;
    vault::mark_vault_needs_rescan(&root);
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(scan.snapshot)
}

#[tauri::command(async)]
pub fn open_note(state: State<'_, AppState>, rel_path: String) -> Result<NotePayload, String> {
    let root = active_root(&state)?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    let raw_md = vault::read_note(&root, &norm)?;

    let root_str = vault::display_path_string(&root);
    let norm_for_prefs = norm.clone();
    std::thread::spawn(move || {
        let mut ui_prefs = prefs::load_prefs();
        if ui_prefs.last_folder.as_deref() != Some(root_str.as_str())
            || ui_prefs.last_file.as_deref() != Some(norm_for_prefs.as_str())
        {
            ui_prefs.last_folder = Some(root_str);
            ui_prefs.last_file = Some(norm_for_prefs);
            let _ = prefs::save_prefs(&ui_prefs);
        }
    });

    build_note_payload(&root, &norm, raw_md)
}

#[tauri::command(async)]
pub fn check_note_on_disk(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<DiskNoteState, String> {
    let root = active_root(&state)?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    let full = vault::resolve_vault_path(&root, &norm)?;
    if !full.is_file() {
        return Ok(DiskNoteState {
            exists: false,
            rel_path: norm.clone(),
            title: note_title_from_rel(&norm),
            raw_md: None,
            blocks: None,
            backlinks: Vec::new(),
            disk_hash: String::new(),
            mtime_ms: None,
        });
    }
    let raw_md = vault::read_note(&root, &norm)?;
    let disk_hash = vault::content_hash(&raw_md);
    let mtime_ms = vault::read_note_mtime_ms(&root, &norm);
    let blocks = markdown::parse_markdown(&raw_md);
    let backlinks = vault::find_backlinks(&root, &norm).unwrap_or_default();
    Ok(DiskNoteState {
        exists: true,
        rel_path: norm.clone(),
        title: note_title_from_rel(&norm),
        raw_md: Some(raw_md),
        blocks: Some(blocks),
        backlinks,
        disk_hash,
        mtime_ms,
    })
}

enum SaveConflictCheck {
    Proceed,
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SaveConflictMode {
    Check,
    ForceOverwrite,
}

fn check_disk_before_save(
    root: &Path,
    norm_rel: &str,
    expected_hash: Option<&str>,
    conflict_mode: SaveConflictMode,
) -> Result<SaveConflictCheck, String> {
    if conflict_mode == SaveConflictMode::ForceOverwrite {
        return Ok(SaveConflictCheck::Proceed);
    }
    let Some(expected) = expected_hash else {
        return Ok(SaveConflictCheck::Proceed);
    };
    let full = vault::resolve_vault_path(root, norm_rel)?;
    if !full.is_file() {
        return Ok(SaveConflictCheck::DeletedOnDisk);
    }
    let disk_md = vault::read_note(root, norm_rel)?;
    let disk_hash = vault::content_hash(&disk_md);
    if disk_hash != expected {
        let mtime_ms = vault::read_note_mtime_ms(root, norm_rel);
        return Ok(SaveConflictCheck::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        });
    }
    Ok(SaveConflictCheck::Proceed)
}

#[tauri::command(async)]
pub fn save_note_blocks(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    blocks: Vec<Block>,
    expected_hash: Option<String>,
    force: Option<bool>,
) -> Result<SavePayload, String> {
    let root = active_root(&state)?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    let raw_md = markdown::serialize_markdown(&blocks);
    let conflict_mode = if force.unwrap_or(false) {
        SaveConflictMode::ForceOverwrite
    } else {
        SaveConflictMode::Check
    };

    match check_disk_before_save(&root, &norm, expected_hash.as_deref(), conflict_mode)? {
        SaveConflictCheck::Proceed => {}
        SaveConflictCheck::DeletedOnDisk => {
            return Ok(SavePayload {
                raw_md,
                disk_hash: String::new(),
                mtime_ms: None,
                conflict: true,
                disk_deleted: true,
                disk_md: None,
            });
        }
        SaveConflictCheck::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => {
            return Ok(SavePayload {
                raw_md,
                disk_hash,
                mtime_ms,
                conflict: true,
                disk_deleted: false,
                disk_md: Some(disk_md),
            });
        }
    }

    let new_hash = vault::content_hash(&raw_md);
    watcher.record_self_write(&norm, SelfWriteKind::ContentHash(new_hash.clone()));
    vault::write_note(&root, &norm, &raw_md)?;
    watcher.record_self_write(&norm, SelfWriteKind::ContentHash(new_hash.clone()));
    let mtime_ms = vault::read_note_mtime_ms(&root, &norm);

    Ok(SavePayload {
        raw_md,
        disk_hash: new_hash,
        mtime_ms,
        conflict: false,
        disk_deleted: false,
        disk_md: None,
    })
}

#[tauri::command(async)]
pub fn save_note_raw(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    raw_md: String,
    expected_hash: Option<String>,
    force: Option<bool>,
) -> Result<SaveRawPayload, String> {
    let root = active_root(&state)?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    let conflict_mode = if force.unwrap_or(false) {
        SaveConflictMode::ForceOverwrite
    } else {
        SaveConflictMode::Check
    };

    match check_disk_before_save(&root, &norm, expected_hash.as_deref(), conflict_mode)? {
        SaveConflictCheck::Proceed => {}
        SaveConflictCheck::DeletedOnDisk => {
            return Ok(SaveRawPayload {
                rel_path: norm,
                raw_md,
                backlinks: Vec::new(),
                disk_hash: String::new(),
                mtime_ms: None,
                conflict: true,
                disk_deleted: true,
                disk_md: None,
            });
        }
        SaveConflictCheck::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => {
            return Ok(SaveRawPayload {
                rel_path: norm,
                raw_md,
                backlinks: Vec::new(),
                disk_hash,
                mtime_ms,
                conflict: true,
                disk_deleted: false,
                disk_md: Some(disk_md),
            });
        }
    }

    let new_hash = vault::content_hash(&raw_md);
    watcher.record_self_write(&norm, SelfWriteKind::ContentHash(new_hash.clone()));
    vault::write_note(&root, &norm, &raw_md)?;
    watcher.record_self_write(&norm, SelfWriteKind::ContentHash(new_hash.clone()));
    let mtime_ms = vault::read_note_mtime_ms(&root, &norm);
    let backlinks = vault::find_backlinks(&root, &norm).unwrap_or_default();

    Ok(SaveRawPayload {
        rel_path: norm,
        raw_md,
        backlinks,
        disk_hash: new_hash,
        mtime_ms,
        conflict: false,
        disk_deleted: false,
        disk_md: None,
    })
}

#[tauri::command]
pub fn parse_raw_markdown(raw_md: String) -> Vec<Block> {
    markdown::parse_markdown(&raw_md)
}

#[tauri::command]
pub fn serialize_blocks_to_md(blocks: Vec<Block>) -> String {
    markdown::serialize_markdown(&blocks)
}

#[tauri::command(async)]
pub fn create_note(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
) -> Result<CreateResult, String> {
    let root = active_root(&state)?;
    let empty_hash = vault::content_hash("");
    let created = vault::create_note(&root, &rel_path)?;
    watcher.record_self_write(&created, SelfWriteKind::ContentHash(empty_hash));
    let scan = vault::snapshot_vault_with_known(&root, Some(&created))?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(CreateResult {
        rel_path: created,
        vault: scan.snapshot,
    })
}

#[tauri::command(async)]
pub fn create_folder(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
) -> Result<VaultSnapshot, String> {
    let root = active_root(&state)?;
    let norm = vault::create_folder(&root, &rel_path)?;
    watcher.record_self_write(&norm, SelfWriteKind::StructuralCreateOrUpdate);
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(scan.snapshot)
}

#[tauri::command(async)]
pub fn rename_entry(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    old_rel: String,
    new_rel: String,
) -> Result<RenameResult, String> {
    let root = active_root(&state)?;
    if let Ok(old_norm) = vault::normalize_rel_path(&old_rel) {
        watcher.record_self_write(&old_norm, SelfWriteKind::Delete);
    }
    let outcome = vault::rename_entry_tracked(&root, &old_rel, &new_rel)?;
    watcher.record_self_write(
        &outcome.new_rel_path,
        SelfWriteKind::StructuralCreateOrUpdate,
    );
    for item in outcome.rewritten_notes {
        watcher.record_self_write(
            &item.rel_path,
            SelfWriteKind::ContentHash(item.content_hash),
        );
    }
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(RenameResult {
        new_rel: outcome.new_rel_path,
        vault: scan.snapshot,
    })
}

#[tauri::command(async)]
pub fn delete_entry(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
) -> Result<VaultSnapshot, String> {
    let root = active_root(&state)?;
    if let Ok(norm) = vault::normalize_rel_path(&rel_path) {
        watcher.record_self_write(&norm, SelfWriteKind::Delete);
    }
    vault::delete_entry(&root, &rel_path)?;
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(scan.snapshot)
}

#[tauri::command(async)]
pub fn resolve_link(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    target: String,
) -> Result<Option<String>, String> {
    let root = active_root(&state)?;
    vault::resolve_link(&root, current_rel.as_deref(), &target)
}

#[tauri::command]
pub fn save_ui_prefs(state: State<'_, AppState>, mut prefs: UiPrefs) -> Result<(), String> {
    prefs.last_folder = prefs
        .last_folder
        .map(|f| prefs::clean_folder_path(&f))
        .filter(|f| !f.is_empty());

    if prefs.last_folder.is_none() {
        if let Ok(guard) = state.vault_root.lock() {
            if let Some(root) = guard.as_ref() {
                prefs.last_folder = Some(vault::display_path_string(root));
            }
        }
    }
    if prefs.last_folder.is_none() {
        prefs.last_folder = prefs::load_prefs().last_folder;
    }
    prefs.zoom_percent = prefs::sanitize_zoom_percent(prefs.zoom_percent);

    prefs::save_prefs(&prefs)
}

#[tauri::command]
pub fn set_window_zoom(webview: tauri::WebviewWindow, zoom_percent: u32) -> Result<u32, String> {
    let clamped = prefs::sanitize_zoom_percent(zoom_percent);
    let factor = (clamped as f64) / 100.0;
    webview
        .set_zoom(factor)
        .map_err(|e| format!("Failed to set window zoom: {e}"))?;
    Ok(clamped)
}

#[tauri::command(async)]
pub fn save_pasted_image(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    data_url: String,
) -> Result<SavedImagePayload, String> {
    let root = active_root(&state)?;
    let saved = vault::save_pasted_image(&root, current_rel.as_deref(), &data_url)?;
    let tree = vault::build_tree(&root).unwrap_or_default();
    Ok(SavedImagePayload {
        src: saved.markdown_src,
        data_url: saved.data_url,
        tree,
    })
}

#[tauri::command(async)]
pub fn trash_unused_asset(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    src: String,
) -> Result<AssetTrashPayload, String> {
    let root = active_root(&state)?;
    let changed = vault::trash_unused_asset(&root, current_rel.as_deref(), &src)?;
    let tree = if changed {
        Some(vault::build_tree(&root)?)
    } else {
        None
    };
    Ok(AssetTrashPayload { changed, tree })
}

#[tauri::command(async)]
pub fn restore_trashed_asset(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    src: String,
) -> Result<AssetTrashPayload, String> {
    let root = active_root(&state)?;
    let changed = vault::restore_trashed_asset(&root, current_rel.as_deref(), &src)?;
    let tree = if changed {
        Some(vault::build_tree(&root)?)
    } else {
        None
    };
    Ok(AssetTrashPayload { changed, tree })
}

#[tauri::command(async)]
pub fn read_image_data_url(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    src: String,
) -> Result<String, String> {
    let root = active_root(&state)?;
    vault::read_image_data_url(&root, current_rel.as_deref(), &src)
}

#[tauri::command]
pub fn terminal_start(
    app: AppHandle,
    app_state: State<'_, AppState>,
    term_state: State<'_, TerminalState>,
) -> Result<TerminalStartPayload, String> {
    let fallback = app_state.vault_root.lock().ok().and_then(|g| g.clone());
    term_state.ensure_started(&app, fallback.as_deref())
}

#[tauri::command]
pub fn terminal_run(
    app: AppHandle,
    app_state: State<'_, AppState>,
    term_state: State<'_, TerminalState>,
    input: String,
) -> Result<(), String> {
    let fallback = app_state.vault_root.lock().ok().and_then(|g| g.clone());
    term_state.run_input(&app, fallback.as_deref(), &input)
}

#[tauri::command(async)]
pub fn terminal_interrupt(
    app: AppHandle,
    app_state: State<'_, AppState>,
    term_state: State<'_, TerminalState>,
) -> Result<TerminalStartPayload, String> {
    let fallback = app_state.vault_root.lock().ok().and_then(|g| g.clone());
    term_state.interrupt(&app, fallback.as_deref())
}

#[tauri::command]
pub fn terminal_set_cwd(
    app: AppHandle,
    term_state: State<'_, TerminalState>,
    folder_path: String,
) -> Result<Option<String>, String> {
    term_state.sync_cwd(&app, Path::new(&folder_path))
}

#[tauri::command]
pub fn terminal_complete_path(
    term_state: State<'_, TerminalState>,
    partial: String,
) -> Result<Vec<String>, String> {
    term_state.complete_path(&partial)
}

#[tauri::command(async)]
pub fn get_ai_prefs() -> AiPrefs {
    ai::load_ai_prefs()
}

#[tauri::command(async)]
pub fn save_ai_prefs(mut prefs: AiPrefs) -> Result<AiPrefs, String> {
    ai::normalize_ai_prefs(&mut prefs);
    ai::save_ai_prefs(&prefs)?;
    Ok(prefs)
}

#[tauri::command]
pub fn ai_chat_stream(
    app: AppHandle,
    ai_state: State<'_, AiState>,
    request: AiChatRequest,
) -> Result<(), String> {
    ai::start_chat_stream(app, &ai_state, &request)
}

#[tauri::command]
pub fn ai_cancel_stream(ai_state: State<'_, AiState>) -> Result<(), String> {
    ai::cancel_stream(&ai_state);
    Ok(())
}

#[tauri::command(async)]
pub fn get_cached_models() -> ModelsCache {
    ai::load_models_cache()
}

#[tauri::command]
pub async fn ai_list_models(request: AiListModelsRequest) -> Result<CachedModelList, String> {
    ai::list_models(&request).await
}

#[tauri::command(async)]
pub fn ai_list_chats() -> Vec<AiChatSummary> {
    ai::list_chats()
}

#[tauri::command(async)]
pub fn ai_load_chat(chat_id: String) -> Result<AiChatSession, String> {
    ai::load_chat(&chat_id)
}

#[tauri::command(async)]
pub fn ai_save_chat(session: AiChatSession) -> Result<Vec<AiChatSummary>, String> {
    ai::save_chat(&session)
}

#[tauri::command(async)]
pub fn ai_update_chat_meta(
    chat_id: String,
    title: Option<String>,
    pinned: Option<bool>,
) -> Result<Vec<AiChatSummary>, String> {
    ai::update_chat_meta(&chat_id, title, pinned)
}

#[tauri::command(async)]
pub fn ai_delete_chat(chat_id: String) -> Result<Vec<AiChatSummary>, String> {
    ai::delete_chat(&chat_id)
}

#[tauri::command(async)]
pub fn ai_list_skills(state: State<'_, AppState>) -> Vec<SkillEntry> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());
    ai::list_skills(root.as_deref())
}

#[tauri::command(async)]
pub fn ai_save_skill(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    request: SaveSkillRequest,
) -> Result<SkillEntry, String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());

    if let (Some(ref r), Some(orig_id)) = (&root, request.original_id.as_deref()) {
        if orig_id.starts_with("vault:") {
            if let Some(existing) = ai::list_skills(Some(r.as_path()))
                .into_iter()
                .find(|s| s.id == orig_id)
            {
                if let Some(old_rel) = existing.rel_path {
                    watcher.record_self_write(&old_rel, SelfWriteKind::Delete);
                }
            }
        }
    }

    let saved = ai::save_skill(root.as_deref(), &request)?;
    if let (Some(ref r), Some(ref rel)) = (&root, &saved.rel_path) {
        watcher.record_self_write("skills", SelfWriteKind::StructuralCreateOrUpdate);
        watcher.record_self_write(
            &format!("skills/{}", saved.slug),
            SelfWriteKind::StructuralCreateOrUpdate,
        );
        let kind = vault::read_note(r, rel)
            .ok()
            .map(|c| SelfWriteKind::ContentHash(vault::content_hash(&c)))
            .unwrap_or(SelfWriteKind::StructuralCreateOrUpdate);
        watcher.record_self_write(rel, kind);
        watcher.sync_known_vault(r);
    }

    Ok(saved)
}

#[tauri::command(async)]
pub fn ai_delete_skill(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    skill_id: String,
) -> Result<Vec<SkillEntry>, String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());

    if let Some(ref r) = root {
        if skill_id.starts_with("vault:") {
            if let Some(existing) = ai::list_skills(Some(r.as_path()))
                .into_iter()
                .find(|s| s.id == skill_id)
            {
                if let Some(old_rel) = existing.rel_path {
                    watcher.record_self_write(&old_rel, SelfWriteKind::Delete);
                }
            }
        }
    }

    let removed_rel = ai::delete_skill(root.as_deref(), &skill_id)?;
    if let (Some(ref r), Some(ref rel)) = (&root, &removed_rel) {
        watcher.record_self_write(rel, SelfWriteKind::Delete);
        watcher.sync_known_vault(r);
    }

    Ok(ai::list_skills(root.as_deref()))
}

#[tauri::command(async)]
pub fn search_vault(
    state: State<'_, AppState>,
    query: String,
    exclude_rel: Option<String>,
    max_files: Option<usize>,
) -> Result<Vec<VaultSearchHit>, String> {
    let root = active_root(&state)?;
    vault::search_vault(
        &root,
        &query,
        exclude_rel.as_deref(),
        max_files.unwrap_or(5),
    )
}

#[tauri::command(async)]
pub fn resolve_block_reference(
    state: State<'_, AppState>,
    current_rel: Option<String>,
    target_ref: String,
) -> Result<Option<ResolvedBlockRef>, String> {
    let root = active_root(&state)?;
    vault::resolve_block_reference(&root, current_rel.as_deref(), &target_ref)
}

#[tauri::command(async)]
pub fn get_vault_graph(
    state: State<'_, AppState>,
    known_generation: Option<u64>,
) -> Result<VersionedVaultGraph, String> {
    let root = active_root(&state)?;
    vault::build_vault_graph_if_changed(&root, known_generation)
}

#[tauri::command(async)]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        || !(trimmed.starts_with("https://") || trimmed.starts_with("http://"))
    {
        return Err("Only clean http(s) URLs are supported".to_string());
    }

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open browser: {e}"))?;
        Ok(())
    }
}

#[tauri::command(async)]
pub fn get_git_branch(state: State<'_, AppState>) -> Option<String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone())?;
    vault::read_git_branch(&root)
}

#[tauri::command(async)]
pub fn get_backlinks(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<Vec<BacklinkEntry>, String> {
    let root = active_root(&state)?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    vault::find_backlinks(&root, &norm)
}

#[tauri::command(async)]
pub fn get_folder_overview(
    state: State<'_, AppState>,
    folder_rel: String,
) -> Result<FolderOverview, String> {
    let root = active_root(&state)?;
    folder::get_folder_overview(&root, &folder_rel)
}

#[tauri::command(async)]
pub fn save_folder_properties(
    state: State<'_, AppState>,
    folder_rel: String,
    properties: Vec<FolderProperty>,
) -> Result<Vec<FolderProperty>, String> {
    let root = active_root(&state)?;
    let (_, folder_dir, _) = folder::resolve_folder_dir(&root, &folder_rel)?;
    folder::save_folder_properties(&folder_dir, properties)
}

#[tauri::command(async)]
pub fn save_folder_template(
    state: State<'_, AppState>,
    folder_rel: String,
    file_name: Option<String>,
    name: String,
    description: String,
    body: String,
) -> Result<FolderTemplate, String> {
    let root = active_root(&state)?;
    let (norm_rel, folder_dir, _) = folder::resolve_folder_dir(&root, &folder_rel)?;
    folder::save_folder_template(
        &folder_dir,
        &norm_rel,
        file_name.as_deref(),
        &name,
        &description,
        &body,
    )
}

#[tauri::command(async)]
pub fn delete_folder_template(
    state: State<'_, AppState>,
    folder_rel: String,
    file_name: String,
) -> Result<(), String> {
    let root = active_root(&state)?;
    let (_, folder_dir, _) = folder::resolve_folder_dir(&root, &folder_rel)?;
    folder::delete_folder_template(&folder_dir, &file_name)
}

#[tauri::command(async)]
pub fn create_note_from_template(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    folder_rel: String,
    note_name: String,
    template_file_name: Option<String>,
) -> Result<CreateResult, String> {
    let root = active_root(&state)?;
    let created = folder::create_note_from_template(
        &root,
        &folder_rel,
        &note_name,
        template_file_name.as_deref(),
    )?;
    let disk_content = vault::read_note(&root, &created).unwrap_or_default();
    let hash = vault::content_hash(&disk_content);
    watcher.record_self_write(&created, SelfWriteKind::ContentHash(hash));
    let scan = vault::snapshot_vault_with_known(&root, Some(&created))?;
    watcher.sync_known_vault_from_scan(scan.known_pages, scan.known_dirs);
    Ok(CreateResult {
        rel_path: created,
        vault: scan.snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_cmd_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn check_disk_before_save_detects_external_mod_and_deletion_unless_forced() {
        let root = temp_dir("conflict");
        vault::create_note(&root, "note").unwrap();
        vault::write_note(&root, "note.md", "initial").unwrap();
        let initial_hash = vault::content_hash("initial");

        assert!(matches!(
            check_disk_before_save(
                &root,
                "note.md",
                Some(&initial_hash),
                SaveConflictMode::Check
            )
            .unwrap(),
            SaveConflictCheck::Proceed
        ));

        vault::write_note(&root, "note.md", "external edit").unwrap();
        match check_disk_before_save(
            &root,
            "note.md",
            Some(&initial_hash),
            SaveConflictMode::Check,
        )
        .unwrap()
        {
            SaveConflictCheck::ModifiedOnDisk {
                disk_md, disk_hash, ..
            } => {
                assert_eq!(disk_md, "external edit");
                assert_eq!(disk_hash, vault::content_hash("external edit"));
            }
            _ => panic!("expected ModifiedOnDisk conflict"),
        }

        assert!(matches!(
            check_disk_before_save(
                &root,
                "note.md",
                Some(&initial_hash),
                SaveConflictMode::ForceOverwrite
            )
            .unwrap(),
            SaveConflictCheck::Proceed
        ));

        vault::delete_entry(&root, "note.md").unwrap();
        assert!(matches!(
            check_disk_before_save(
                &root,
                "note.md",
                Some(&initial_hash),
                SaveConflictMode::Check
            )
            .unwrap(),
            SaveConflictCheck::DeletedOnDisk
        ));

        let _ = fs::remove_dir_all(&root);
    }
}
