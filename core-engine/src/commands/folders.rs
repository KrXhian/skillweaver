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

use super::{active_root, AppState, CreateResult};
use crate::folder::{self, FolderOverview, FolderProperty, FolderTemplate};
use crate::vault;
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use tauri::State;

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
    expected_vault_root: Option<String>,
) -> Result<CreateResult, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    let created = folder::create_note_from_template(
        &root,
        &folder_rel,
        &note_name,
        template_file_name.as_deref(),
    )?;
    let disk_content = vault::read_note(&root, &created).unwrap_or_default();
    let hash = vault::content_hash(&disk_content);
    watcher.record_self_write(&root, &created, SelfWriteKind::ContentHash(hash));
    let scan = vault::snapshot_vault_with_known(&root, Some(&created))?;
    watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
    Ok(CreateResult {
        rel_path: created,
        vault: scan.snapshot,
        sidecar_error: None,
    })
}
