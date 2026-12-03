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

use super::AppState;
use crate::terminal::{TerminalStartPayload, TerminalState};
use std::path::Path;
use tauri::{AppHandle, State};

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
