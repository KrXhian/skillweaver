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

use super::{active_root, AppState};
use crate::vault::{
    self, DeletedNoteHistoryItem, ExternalReloadOutcome, HistoryRetentionPreview,
    HistoryRetentionUpdateOutcome, HistorySnapshotContent, HistoryVersionMeta, NoteHistoryList,
    PurgeHistoryOutcome, RestoreHistoryOutcome, VaultHistoryConfig,
};
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use tauri::State;

#[tauri::command(async)]
pub fn history_get_settings(state: State<'_, AppState>) -> Result<VaultHistoryConfig, String> {
    let root = active_root(&state)?;
    vault::get_history_settings(&root)
}

#[tauri::command(async)]
pub fn history_update_settings(
    state: State<'_, AppState>,
    enabled: bool,
    share_in_git: bool,
    expected_vault_root: Option<String>,
) -> Result<VaultHistoryConfig, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::update_history_settings(&root, enabled, share_in_git)
}

#[tauri::command(async)]
pub fn history_preview_retention_limit(
    state: State<'_, AppState>,
    max_versions: Option<usize>,
    expected_vault_root: Option<String>,
) -> Result<HistoryRetentionPreview, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::preview_history_retention_limit(&root, max_versions)
}

#[tauri::command(async)]
pub fn history_set_retention_limit(
    state: State<'_, AppState>,
    max_versions: Option<usize>,
    expected_vault_root: Option<String>,
) -> Result<HistoryRetentionUpdateOutcome, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::set_history_retention_limit(&root, max_versions)
}

#[tauri::command(async)]
pub fn history_list_note_versions(
    state: State<'_, AppState>,
    rel_path: String,
) -> Result<NoteHistoryList, String> {
    let root = active_root(&state)?;
    vault::list_note_versions(&root, &rel_path)
}

#[tauri::command(async)]
pub fn history_list_deleted_notes(
    state: State<'_, AppState>,
) -> Result<Vec<DeletedNoteHistoryItem>, String> {
    let root = active_root(&state)?;
    vault::list_deleted_notes(&root)
}

#[tauri::command(async)]
pub fn history_list_versions_by_id(
    state: State<'_, AppState>,
    note_id: String,
) -> Result<Vec<HistoryVersionMeta>, String> {
    let root = active_root(&state)?;
    vault::list_versions_by_note_id(&root, &note_id)
}

#[tauri::command(async)]
pub fn history_read_version(
    state: State<'_, AppState>,
    note_id: String,
    record_id: u64,
) -> Result<HistorySnapshotContent, String> {
    let root = active_root(&state)?;
    vault::read_version_content(&root, &note_id, record_id)
}

pub(crate) fn history_restore_version_checked_ipc(
    root: &std::path::Path,
    note_id: &str,
    record_id: u64,
    target_rel_path: &str,
    expected_current_hash: Option<&str>,
    expected_vault_root: Option<&str>,
    create_only: Option<bool>,
) -> Result<RestoreHistoryOutcome, String> {
    super::notes::verify_expected_vault_root(root, expected_vault_root)?;
    let cfg = vault::get_history_settings(root)?;
    let limits = match (cfg.retention_broken, cfg.max_versions) {
        (true, _) | (false, None) => vault::HistoryRetentionLimits {
            max_snapshots_per_note: usize::MAX,
            max_bytes_per_note: u64::MAX,
            max_vault_bytes: u64::MAX,
            ..vault::HistoryRetentionLimits::default()
        },
        (false, Some(n)) => vault::HistoryRetentionLimits {
            max_snapshots_per_note: n,
            ..vault::HistoryRetentionLimits::default()
        },
    };
    vault::restore_history_version_checked(
        root,
        note_id,
        record_id,
        target_rel_path,
        expected_current_hash,
        create_only.unwrap_or(false),
        limits,
    )
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn history_restore_version(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    note_id: String,
    record_id: u64,
    target_rel_path: String,
    expected_current_hash: Option<String>,
    expected_vault_root: Option<String>,
    create_only: Option<bool>,
) -> Result<RestoreHistoryOutcome, String> {
    let root = active_root(&state)?;
    let outcome = history_restore_version_checked_ipc(
        &root,
        &note_id,
        record_id,
        &target_rel_path,
        expected_current_hash.as_deref(),
        expected_vault_root.as_deref(),
        create_only,
    )?;
    watcher.record_self_write(
        &root,
        &outcome.rel_path,
        SelfWriteKind::ContentHash(outcome.content_hash.clone()),
    );
    if outcome.created_new {
        if let Ok(scan) = vault::snapshot_vault_with_known(&root, Some(&outcome.rel_path)) {
            watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
        }
    }
    Ok(outcome)
}

#[tauri::command(async)]
pub fn history_record_external_reload(
    state: State<'_, AppState>,
    rel_path: String,
    previous_md: String,
    expected_vault_root: Option<String>,
) -> Result<ExternalReloadOutcome, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::record_external_reload_baseline_detailed(&root, &rel_path, &previous_md)
}

#[tauri::command(async)]
pub fn history_purge_note(
    state: State<'_, AppState>,
    note_id_or_rel: String,
    expected_vault_root: Option<String>,
) -> Result<PurgeHistoryOutcome, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::purge_note_history(&root, &note_id_or_rel)
}

#[tauri::command(async)]
pub fn history_purge_vault(
    state: State<'_, AppState>,
    expected_vault_root: Option<String>,
) -> Result<PurgeHistoryOutcome, String> {
    let root = active_root(&state)?;
    super::notes::verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::purge_vault_history(&root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn qa02_ipc_restore_rejects_deleted_target_when_create_only_is_false() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_cmd_hist_qa02_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let root = fs::canonicalize(&dir).unwrap();
        vault::update_history_settings(&root, true, false).unwrap();
        vault::create_note_with_content(&root, "note.md", "v1").unwrap();
        vault::write_note_with_history(
            &root,
            "note.md",
            "v2",
            Some(&vault::content_hash("v1")),
            false,
            vault::HistoryTrigger::ManualSave,
            vault::HistoryRequirement::BestEffort,
        )
        .unwrap();
        let list = vault::list_note_versions(&root, "note.md").unwrap();
        let note_id = list.note_id.unwrap();
        let rec_id = list.versions[0].record_id;

        fs::remove_file(root.join("note.md")).unwrap();
        let err = history_restore_version_checked_ipc(
            &root,
            &note_id,
            rec_id,
            "note.md",
            None,
            Some(&root.to_string_lossy()),
            Some(false),
        )
        .unwrap_err();
        assert!(!err.is_empty());
        assert!(!root.join("note.md").exists());

        let created = history_restore_version_checked_ipc(
            &root,
            &note_id,
            rec_id,
            "note.md",
            None,
            Some(&root.to_string_lossy()),
            Some(true),
        )
        .unwrap();
        assert!(created.created_new);
        assert_eq!(vault::read_note(&root, "note.md").unwrap(), "v1");

        let _ = fs::remove_dir_all(&dir);
    }
}
