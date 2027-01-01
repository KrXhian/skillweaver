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

use super::{active_root, build_note_payload, AppState, PrewarmedStartup, StartupPayload};
use crate::prefs::{self, UiPrefs};
use crate::vault::{
    self, BacklinkEntry, CompactVersionedVaultGraph, LocalNoteGraph, ResolvedBlockRef,
    VaultSearchHit, VaultSnapshot,
};
use crate::watcher::VaultWatcherState;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, State};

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
    let mut ui_prefs = prefs::load_prefs();
    let folder_key = prefs::workspace_key(&folder.to_string_lossy());
    let effective_remembered = remembered_file.or_else(|| {
        ui_prefs
            .last_files_by_workspace
            .get(&folder_key)
            .map(String::as_str)
    });
    vault::purge_asset_trash(folder);
    let scan = vault::snapshot_vault_with_known(folder, effective_remembered)?;
    let new_root = PathBuf::from(&scan.snapshot.root_path);
    let prev_root = {
        let mut guard = state
            .vault_root
            .lock()
            .map_err(|_| "App state lock poisoned".to_string())?;
        guard.replace(new_root.clone())
    };
    if let Some(prev_root) = prev_root {
        vault::purge_asset_trash(&prev_root);
    }
    vault::evict_other_vault_caches(&new_root);
    prefs::touch_workspace(&mut ui_prefs, &scan.snapshot.root_path);
    ui_prefs.last_folder = Some(scan.snapshot.root_path.clone());
    if remembered_file.is_none() || ui_prefs.last_file.is_none() {
        ui_prefs.last_file.clone_from(&scan.snapshot.initial_file);
    }
    let root_key = prefs::workspace_key(&scan.snapshot.root_path);
    if let Some(ref rel) = scan.snapshot.initial_file {
        ui_prefs
            .last_files_by_workspace
            .insert(root_key, rel.clone());
    }
    let _ = prefs::save_prefs(&ui_prefs);
    let _ = watcher.watch_folder_seeded_async(
        app,
        Path::new(&scan.snapshot.root_path),
        scan.known_pages,
        scan.known_dirs,
    );
    let prewarm_root = PathBuf::from(&scan.snapshot.root_path);
    let app_prewarm = app.clone();
    std::thread::spawn(move || {
        vault::prewarm_vault_index_with_progress(&prewarm_root, move |progress| {
            let _ = app_prewarm.emit("vault:index-progress", progress);
        });
    });
    Ok(scan.snapshot)
}

/// Pre-loads prefs, vault snapshot, and initial note on a background thread during startup.
pub fn prepare_startup_data() -> PrewarmedStartup {
    prepare_startup_data_with_prefs(prefs::load_prefs_and_migrate())
}

/// Pre-loads vault snapshot and initial note using already-loaded preferences.
pub fn prepare_startup_data_with_prefs(mut ui_prefs: UiPrefs) -> PrewarmedStartup {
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

    let prev_workspaces = ui_prefs.workspaces.clone();
    prefs::touch_workspace(&mut ui_prefs, &scan.snapshot.root_path);
    if ui_prefs.last_folder.as_deref() != Some(scan.snapshot.root_path.as_str())
        || ui_prefs.workspaces != prev_workspaces
    {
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
    state.close_guard_ready.store(true, Ordering::SeqCst);
    prefs::mark_graphics_boot_ok();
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
            let app_prewarm = app.clone();
            std::thread::spawn(move || {
                vault::prewarm_vault_index_with_progress(&prewarm_root, move |progress| {
                    let _ = app_prewarm.emit("vault:index-progress", progress);
                });
            });
            Some(scan.snapshot)
        }
        None => None,
    };

    let mut initial_note = prewarmed.initial_note;
    if let Some(ref mut note) = initial_note {
        if let Ok(mut cache) = state.block_bases.lock() {
            note.base_id = Some(cache.register(note.raw_md.clone()));
        }
    }

    Ok(StartupPayload {
        prefs: prewarmed.prefs,
        vault: vault_snap,
        initial_note,
    })
}

#[tauri::command]
pub async fn pick_folder_path(state: State<'_, AppState>) -> Result<Option<String>, String> {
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

    Ok(picked.map(|folder| vault::display_path_string(&folder)))
}

#[tauri::command]
pub fn confirm_window_close(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.pending_close_request_ms.store(0, Ordering::SeqCst);
    state.allow_close.store(true, Ordering::SeqCst);
    window
        .close()
        .map_err(|e| format!("Failed to close window: {e}"))
}

#[tauri::command]
pub fn confirm_hide_to_tray(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.quitting.store(false, Ordering::SeqCst);
    state.pending_close_request_ms.store(0, Ordering::SeqCst);
    state.minimized_hidden.store(false, Ordering::SeqCst);
    window
        .hide()
        .map_err(|e| format!("Failed to hide window: {e}"))?;
    #[cfg(windows)]
    {
        crate::set_webview_visible(&app, false);
        crate::force_memory_hint_low(&app);
    }
    #[cfg(not(windows))]
    {
        let _ = &app;
    }
    Ok(())
}

#[tauri::command]
pub fn cancel_window_close(state: State<'_, AppState>) -> Result<(), String> {
    state.quitting.store(false, Ordering::SeqCst);
    state.allow_close.store(false, Ordering::SeqCst);
    state.pending_close_request_ms.store(0, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn ack_window_close_request(state: State<'_, AppState>) -> Result<(), String> {
    state.pending_close_request_ms.store(0, Ordering::SeqCst);
    Ok(())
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

/// Creates a fresh local notes folder outside OneDrive/Documents, adds an empty
/// `Untitled.md`, opens it, and returns the snapshot so newcomers reach a blank
/// note in one click without overwriting or reusing an existing folder.
#[tauri::command(async)]
pub fn create_default_notes_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
) -> Result<VaultSnapshot, String> {
    let home =
        dirs::home_dir().ok_or_else(|| "Could not determine your home folder".to_string())?;
    let mut candidate = home.join("Skillweaver Notes");
    let mut suffix = 2u32;
    while candidate.exists() {
        let is_empty = std::fs::read_dir(&candidate)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if candidate.is_dir() && is_empty {
            break;
        }
        candidate = home.join(format!("Skillweaver Notes {suffix}"));
        suffix += 1;
        if suffix > 1000 {
            return Err("Could not pick a fresh notes folder name".to_string());
        }
    }
    std::fs::create_dir_all(&candidate)
        .map_err(|e| format!("Failed to create notes folder: {e}"))?;
    let starter = candidate.join("Untitled.md");
    if !starter.exists() {
        crate::fs_util::write_atomic(&starter, b"")
            .map_err(|e| format!("Failed to create starter note: {e}"))?;
    }
    open_folder_internal(&app, &state, &watcher, &candidate, Some("Untitled.md"))
}

#[tauri::command(async)]
pub fn refresh_vault(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
) -> Result<VaultSnapshot, String> {
    let root = active_root(&state)?;
    vault::mark_vault_needs_rescan(&root);
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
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
    prefs.theme = prefs::normalize_theme(&prefs.theme).to_string();
    prefs.zoom_percent = prefs::sanitize_zoom_percent(prefs.zoom_percent);
    prefs.zoom_schema_version = prefs::ZOOM_SCHEMA_VERSION;
    prefs.graphics_mode = prefs::normalize_graphics_mode(&prefs.graphics_mode).to_string();
    prefs.workspaces = prefs::sanitize_workspaces(prefs.workspaces, prefs.last_folder.as_deref());
    prefs.last_files_by_workspace =
        prefs::sanitize_last_files_by_workspace(prefs.last_files_by_workspace);

    prefs::save_prefs(&prefs)
}

#[tauri::command]
pub fn set_window_zoom(webview: tauri::WebviewWindow, zoom_percent: u32) -> Result<u32, String> {
    let clamped = prefs::sanitize_zoom_percent(zoom_percent);
    // Keep the WebView pinned at the 100% baseline scale; zoom is scoped to notes & terminal in CSS.
    webview
        .set_zoom(prefs::ZOOM_BASE_SCALE)
        .map_err(|e| format!("Failed to set window zoom: {e}"))?;
    Ok(clamped)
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
pub fn get_note_local_graph(
    state: State<'_, AppState>,
    rel_path: String,
    max_neighbors: Option<usize>,
) -> Result<LocalNoteGraph, String> {
    let root = active_root(&state)?;
    vault::build_note_local_graph(&root, &rel_path, max_neighbors.unwrap_or(150))
}

#[tauri::command(async)]
pub fn get_vault_graph(
    state: State<'_, AppState>,
    known_generation: Option<u64>,
) -> Result<CompactVersionedVaultGraph, String> {
    let root = active_root(&state)?;
    vault::build_compact_vault_graph_if_changed(&root, known_generation)
}

#[tauri::command(async)]
pub fn get_vault_graph_binary(
    state: State<'_, AppState>,
    known_generation: Option<u64>,
    cluster_mode: Option<bool>,
) -> Result<tauri::ipc::Response, String> {
    let root = active_root(&state)?;
    let bytes = vault::encode_compact_vault_graph_binary(
        &root,
        known_generation,
        cluster_mode.unwrap_or(false),
    )?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command(async)]
pub fn get_graph_layout_binary(
    state: State<'_, AppState>,
    cluster_mode: bool,
) -> Result<tauri::ipc::Response, String> {
    let root = active_root(&state)?;
    let bytes = vault::encode_graph_layout_binary(&root, cluster_mode)?;
    Ok(tauri::ipc::Response::new(bytes))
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
pub fn list_dir_children(
    state: State<'_, AppState>,
    rel_dir: String,
) -> Result<Vec<vault::FileTreeNode>, String> {
    let root = active_root(&state)?;
    vault::list_dir_children(&root, &rel_dir)
}

#[tauri::command(async)]
pub fn search_pages_quick(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<vault::PageEntry>, String> {
    let root = active_root(&state)?;
    vault::search_pages_quick(&root, &query, limit.unwrap_or(25))
}

#[tauri::command(async)]
pub fn notify_graph_closed(state: State<'_, AppState>) -> Result<(), String> {
    let root = state.vault_root.lock().ok().and_then(|g| g.clone());
    if let Some(root) = root {
        vault::notify_graph_closed(&root);
    }
    Ok(())
}
