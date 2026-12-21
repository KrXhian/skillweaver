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

use super::{active_root, AppState, AssetTrashPayload, SavedImagePayload};
use crate::vault;
use tauri::State;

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
pub async fn fetch_remote_image(url: String) -> Result<vault::RemoteImagePayload, String> {
    vault::fetch_remote_image(&url).await
}
