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

use crate::autostart;
use crate::commands::AppState;
use crate::updater::{self, UpdateCheckResult, UpdateEnvironment, UpdaterState};
use tauri::{AppHandle, State};

#[tauri::command]
pub fn get_launch_at_login() -> Result<bool, String> {
    Ok(autostart::is_launch_at_login_enabled())
}

#[tauri::command]
pub fn set_launch_at_login(enabled: bool) -> Result<bool, String> {
    autostart::set_launch_at_login(enabled)
}

#[tauri::command]
pub fn get_update_environment(app_state: State<'_, AppState>) -> Result<UpdateEnvironment, String> {
    let just_updated_to = app_state
        .just_updated_to
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    Ok(UpdateEnvironment {
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        is_installed: updater::is_installed_build(),
        has_active_mcp: updater::has_active_mcp_sessions_for_current_exe(),
        just_updated_to,
    })
}

#[tauri::command(async)]
pub async fn check_for_updates(
    app: AppHandle,
    updater_state: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    updater::check_for_updates(&app, &updater_state).await
}

#[tauri::command(async)]
pub async fn updater_download_update(
    app: AppHandle,
    updater_state: State<'_, UpdaterState>,
) -> Result<(), String> {
    updater::download_update(&app, &updater_state).await
}

#[tauri::command]
pub fn updater_has_active_mcp() -> Result<bool, String> {
    Ok(updater::has_active_mcp_sessions_for_current_exe())
}

#[tauri::command]
pub fn updater_install_downloaded_update(
    updater_state: State<'_, UpdaterState>,
) -> Result<(), String> {
    updater::install_downloaded_update(&updater_state)
}
