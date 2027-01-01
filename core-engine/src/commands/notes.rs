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

use super::{
    active_root, build_note_payload, note_title_from_rel, AppState, BlockBaseCache, CreateResult,
    DeleteResult, DiskNoteState, NotePayload, RenameResult, SavePayload, SaveRawPayload,
};
use crate::markdown::{self, Block};
use crate::prefs;
use crate::vault::{self, HistoryRequirement, HistoryTrigger, VaultSnapshot};
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::State;

pub(super) const BASE_ID_MISSING_ERR: &str = "BASE_ID_MISSING";

#[cfg(test)]
pub(super) enum SaveConflictCheck {
    Proceed,
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SaveConflictMode {
    Check,
    ForceOverwrite,
}

pub(super) enum SavedMarkdownOutcome {
    Saved {
        disk_hash: String,
        mtime_ms: Option<u64>,
        sidecar_error: Option<String>,
        publish_warning: Option<String>,
        history_warning: Option<String>,
    },
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

fn normalize_vault_identity(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut s = vault::display_path_string(&canonical);
    if let Some(unc) = s.strip_prefix("//?/UNC/") {
        s = format!(r"\\{unc}");
    } else if let Some(stripped) = s.strip_prefix("//?/") {
        s = stripped.to_string();
    }
    #[cfg(windows)]
    {
        s = s.replace('/', "\\").to_lowercase();
    }
    let trimmed = s.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() && !s.is_empty() {
        s
    } else {
        trimmed.to_string()
    }
}

pub(super) fn verify_expected_vault_root(
    active_root: &Path,
    expected_vault_root: Option<&str>,
) -> Result<(), String> {
    let Some(expected) = expected_vault_root else {
        return Ok(());
    };
    let expected_trimmed = expected.trim();
    if expected_trimmed.is_empty()
        || normalize_vault_identity(active_root)
            != normalize_vault_identity(Path::new(expected_trimmed))
    {
        return Err(
            "Active folder changed before save completed; save aborted to prevent writing to the wrong folder."
                .to_string(),
        );
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn check_disk_before_save(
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
    match vault::hash_note_streaming(root, norm_rel) {
        Ok(stream_hash) if stream_hash == expected => Ok(SaveConflictCheck::Proceed),
        Ok(_) => {
            let disk_md = match vault::read_note(root, norm_rel) {
                Ok(txt) => txt,
                Err(err) if err.is_not_found() => return Ok(SaveConflictCheck::DeletedOnDisk),
                Err(err) => return Err(err.to_string()),
            };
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
        Err(err) if err.is_not_found() => Ok(SaveConflictCheck::DeletedOnDisk),
        Err(err) => Err(err.to_string()),
    }
}

pub(super) struct SaveTriggerOpts {
    pub trigger: HistoryTrigger,
    pub requirement: HistoryRequirement,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn save_note_markdown_checked_with_trigger(
    root: &Path,
    watcher: &VaultWatcherState,
    norm_rel: &str,
    raw_md: &str,
    expected_hash: Option<&str>,
    expect_absent: bool,
    force: Option<bool>,
    trigger_opts: SaveTriggerOpts,
) -> Result<SavedMarkdownOutcome, String> {
    let SaveTriggerOpts {
        trigger,
        requirement,
    } = trigger_opts;
    let expected_new_hash = vault::content_hash(raw_md);
    watcher.record_self_write(
        root,
        norm_rel,
        SelfWriteKind::ContentHash(expected_new_hash),
    );
    let outcome = vault::write_note_with_history_checked(
        root,
        norm_rel,
        raw_md,
        expected_hash,
        expect_absent,
        force.unwrap_or(false),
        trigger,
        requirement,
    )?;

    match outcome {
        vault::CheckedWriteOutcome::DeletedOnDisk => Ok(SavedMarkdownOutcome::DeletedOnDisk),
        vault::CheckedWriteOutcome::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => Ok(SavedMarkdownOutcome::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        }),
        vault::CheckedWriteOutcome::Saved {
            content_hash,
            mtime_ms,
            sidecar_error,
            publish_warning,
            history_warning,
        } => {
            watcher.record_self_write(
                root,
                norm_rel,
                SelfWriteKind::ContentHash(content_hash.clone()),
            );
            Ok(SavedMarkdownOutcome::Saved {
                disk_hash: content_hash,
                mtime_ms,
                sidecar_error,
                publish_warning,
                history_warning,
            })
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn save_note_markdown_checked(
    root: &Path,
    watcher: &VaultWatcherState,
    norm_rel: &str,
    raw_md: &str,
    expected_hash: Option<&str>,
    force: Option<bool>,
) -> Result<SavedMarkdownOutcome, String> {
    save_note_markdown_checked_with_trigger(
        root,
        watcher,
        norm_rel,
        raw_md,
        expected_hash,
        false,
        force,
        SaveTriggerOpts {
            trigger: HistoryTrigger::AutoSave,
            requirement: HistoryRequirement::BestEffort,
        },
    )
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

    let mut payload = build_note_payload(&root, &norm, raw_md)?;
    if let Ok(mut cache) = state.block_bases.lock() {
        payload.base_id = Some(cache.register(payload.raw_md.clone()));
    }
    Ok(payload)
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
        let _ = vault::mark_paths_deleted_on_disk(&root, std::slice::from_ref(&norm));
        return Ok(DiskNoteState {
            exists: false,
            rel_path: norm.clone(),
            title: note_title_from_rel(&norm),
            raw_md: None,
            blocks: None,
            backlinks: Vec::new(),
            disk_hash: String::new(),
            mtime_ms: None,
            base_id: None,
        });
    }
    let raw_md = vault::read_note(&root, &norm)?;
    let disk_hash = vault::content_hash(&raw_md);
    let mtime_ms = vault::read_note_mtime_ms(&root, &norm);
    let blocks = markdown::parse_markdown(&raw_md);
    let backlinks = vault::find_backlinks(&root, &norm).unwrap_or_default();
    let base_id = state
        .block_bases
        .lock()
        .ok()
        .map(|mut cache| cache.register(raw_md.clone()));
    Ok(DiskNoteState {
        exists: true,
        rel_path: norm.clone(),
        title: note_title_from_rel(&norm),
        raw_md: Some(raw_md),
        blocks: Some(blocks),
        backlinks,
        disk_hash,
        mtime_ms,
        base_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn save_note_blocks_with_cache(
    root: &Path,
    watcher: &VaultWatcherState,
    block_bases: &Mutex<BlockBaseCache>,
    rel_path: &str,
    blocks: Vec<Block>,
    expected_hash: Option<&str>,
    expect_absent: Option<bool>,
    force: Option<bool>,
    expected_vault_root: Option<&str>,
    save_trigger: Option<&str>,
    require_rollback: Option<bool>,
    base_md: Option<String>,
    base_id: Option<u64>,
) -> Result<SavePayload, String> {
    verify_expected_vault_root(root, expected_vault_root)?;
    let norm = vault::normalize_rel_path(rel_path)?;
    let expect_absent_flag = expect_absent.unwrap_or(false);
    let mut resolved_base_id = base_id;
    let cached_base = if let Some(base) = base_md {
        let base_arc = Arc::new(base);
        if let Ok(mut cache) = block_bases.lock() {
            resolved_base_id = Some(cache.register_arc(Arc::clone(&base_arc)));
        }
        Some(base_arc)
    } else if let Some(id) = base_id {
        let found = block_bases.lock().ok().and_then(|mut cache| cache.get(id));
        if found.is_none() {
            // Never guess from disk or re-serialize the whole note when the loaded base is missing.
            // Ask the UI to retry once with its in-memory `loadedBaseMd`.
            return Ok(SavePayload {
                raw_md: String::new(),
                disk_hash: String::new(),
                mtime_ms: None,
                conflict: false,
                disk_deleted: false,
                disk_md: None,
                sidecar_error: None,
                publish_warning: None,
                history_warning: None,
                base_id: None,
                base_missing: true,
            });
        }
        found
    } else {
        None
    };

    let raw_md = if let Some(base) = cached_base.as_deref() {
        markdown::patch_markdown(base.as_str(), &blocks)
    } else if !force.unwrap_or(false) && !expect_absent_flag {
        if let Some(expected) = expected_hash {
            match vault::read_note(root, &norm) {
                Ok(disk_md) => {
                    let disk_hash = vault::content_hash(&disk_md);
                    if disk_hash != expected {
                        let mtime_ms = vault::read_note_mtime_ms(root, &norm);
                        return Ok(SavePayload {
                            raw_md: String::new(),
                            disk_hash,
                            mtime_ms,
                            conflict: true,
                            disk_deleted: false,
                            disk_md: Some(disk_md),
                            sidecar_error: None,
                            publish_warning: None,
                            history_warning: None,
                            base_id: resolved_base_id,
                            base_missing: false,
                        });
                    }
                    markdown::patch_markdown(&disk_md, &blocks)
                }
                Err(err) if err.is_not_found() => {
                    return Ok(SavePayload {
                        raw_md: String::new(),
                        disk_hash: String::new(),
                        mtime_ms: None,
                        conflict: true,
                        disk_deleted: true,
                        disk_md: None,
                        sidecar_error: None,
                        publish_warning: None,
                        history_warning: None,
                        base_id: resolved_base_id,
                        base_missing: false,
                    });
                }
                Err(err) => return Err(err.to_string()),
            }
        } else {
            markdown::serialize_markdown(&blocks)
        }
    } else {
        markdown::serialize_markdown(&blocks)
    };
    let (trigger, base_req) = HistoryTrigger::from_wire(save_trigger);
    let requirement = if require_rollback.unwrap_or(false) {
        HistoryRequirement::RequiredRollback
    } else {
        base_req
    };

    match save_note_markdown_checked_with_trigger(
        root,
        watcher,
        &norm,
        &raw_md,
        expected_hash,
        expect_absent_flag,
        force,
        SaveTriggerOpts {
            trigger,
            requirement,
        },
    )? {
        SavedMarkdownOutcome::DeletedOnDisk => Ok(SavePayload {
            raw_md,
            disk_hash: String::new(),
            mtime_ms: None,
            conflict: true,
            disk_deleted: true,
            disk_md: None,
            sidecar_error: None,
            publish_warning: None,
            history_warning: None,
            base_id: resolved_base_id,
            base_missing: false,
        }),
        SavedMarkdownOutcome::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => Ok(SavePayload {
            raw_md,
            disk_hash,
            mtime_ms,
            conflict: true,
            disk_deleted: false,
            disk_md: Some(disk_md),
            sidecar_error: None,
            publish_warning: None,
            history_warning: None,
            base_id: resolved_base_id,
            base_missing: false,
        }),
        SavedMarkdownOutcome::Saved {
            disk_hash,
            mtime_ms,
            sidecar_error,
            publish_warning,
            history_warning,
        } => Ok(SavePayload {
            raw_md,
            disk_hash,
            mtime_ms,
            conflict: false,
            disk_deleted: false,
            disk_md: None,
            sidecar_error,
            publish_warning,
            history_warning,
            base_id: resolved_base_id,
            base_missing: false,
        }),
    }
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn save_note_blocks(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    blocks: Vec<Block>,
    expected_hash: Option<String>,
    expect_absent: Option<bool>,
    force: Option<bool>,
    expected_vault_root: Option<String>,
    save_trigger: Option<String>,
    require_rollback: Option<bool>,
    base_md: Option<String>,
    base_id: Option<u64>,
) -> Result<SavePayload, String> {
    let root = active_root(&state)?;
    save_note_blocks_with_cache(
        &root,
        &watcher,
        &state.block_bases,
        &rel_path,
        blocks,
        expected_hash.as_deref(),
        expect_absent,
        force,
        expected_vault_root.as_deref(),
        save_trigger.as_deref(),
        require_rollback,
        base_md,
        base_id,
    )
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn save_note_raw(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    raw_md: String,
    expected_hash: Option<String>,
    expect_absent: Option<bool>,
    force: Option<bool>,
    expected_vault_root: Option<String>,
    save_trigger: Option<String>,
    require_rollback: Option<bool>,
) -> Result<SaveRawPayload, String> {
    let root = active_root(&state)?;
    verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    let norm = vault::normalize_rel_path(&rel_path)?;
    let (trigger, base_req) = HistoryTrigger::from_wire(save_trigger.as_deref());
    let requirement = if require_rollback.unwrap_or(false) {
        HistoryRequirement::RequiredRollback
    } else {
        base_req
    };

    match save_note_markdown_checked_with_trigger(
        &root,
        &watcher,
        &norm,
        &raw_md,
        expected_hash.as_deref(),
        expect_absent.unwrap_or(false),
        force,
        SaveTriggerOpts {
            trigger,
            requirement,
        },
    )? {
        SavedMarkdownOutcome::DeletedOnDisk => Ok(SaveRawPayload {
            rel_path: norm,
            raw_md,
            backlinks: Vec::new(),
            disk_hash: String::new(),
            mtime_ms: None,
            conflict: true,
            disk_deleted: true,
            disk_md: None,
            sidecar_error: None,
            publish_warning: None,
            history_warning: None,
        }),
        SavedMarkdownOutcome::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => Ok(SaveRawPayload {
            rel_path: norm,
            raw_md,
            backlinks: Vec::new(),
            disk_hash,
            mtime_ms,
            conflict: true,
            disk_deleted: false,
            disk_md: Some(disk_md),
            sidecar_error: None,
            publish_warning: None,
            history_warning: None,
        }),
        SavedMarkdownOutcome::Saved {
            disk_hash,
            mtime_ms,
            sidecar_error,
            publish_warning,
            history_warning,
        } => {
            let backlinks = vault::find_backlinks(&root, &norm).unwrap_or_default();
            Ok(SaveRawPayload {
                rel_path: norm,
                raw_md,
                backlinks,
                disk_hash,
                mtime_ms,
                conflict: false,
                disk_deleted: false,
                disk_md: None,
                sidecar_error,
                publish_warning,
                history_warning,
            })
        }
    }
}

#[tauri::command]
pub fn parse_raw_markdown(raw_md: String) -> Vec<Block> {
    markdown::parse_markdown(&raw_md)
}

pub(super) fn serialize_blocks_to_md_with_cache(
    root: Option<&Path>,
    block_bases: &Mutex<BlockBaseCache>,
    blocks: &[Block],
    rel_path: Option<&str>,
    base_md: Option<String>,
    base_id: Option<u64>,
) -> Result<String, String> {
    if let Some(base) = base_md {
        let base_arc = Arc::new(base);
        if let Ok(mut cache) = block_bases.lock() {
            cache.register_arc(Arc::clone(&base_arc));
        }
        return Ok(markdown::patch_markdown(base_arc.as_str(), blocks));
    }
    if let Some(id) = base_id {
        let found = block_bases.lock().ok().and_then(|mut cache| cache.get(id));
        if let Some(base) = found {
            return Ok(markdown::patch_markdown(base.as_str(), blocks));
        }
        // Never fall back to disk or serialize_markdown when the requested base ID is unknown.
        return Err(BASE_ID_MISSING_ERR.to_string());
    }
    if let (Some(rel), Some(root_path)) = (rel_path, root) {
        if let Ok(norm) = vault::normalize_rel_path(rel) {
            if let Ok(disk_md) = vault::read_note(root_path, &norm) {
                return Ok(markdown::patch_markdown(&disk_md, blocks));
            }
        }
    }
    Ok(markdown::serialize_markdown(blocks))
}

#[tauri::command]
pub fn serialize_blocks_to_md(
    state: State<'_, AppState>,
    blocks: Vec<Block>,
    rel_path: Option<String>,
    base_md: Option<String>,
    base_id: Option<u64>,
) -> Result<String, String> {
    let root = active_root(&state).ok();
    serialize_blocks_to_md_with_cache(
        root.as_deref(),
        &state.block_bases,
        &blocks,
        rel_path.as_deref(),
        base_md,
        base_id,
    )
}

pub(super) fn create_note_for_vault(
    root: &Path,
    watcher: &VaultWatcherState,
    rel_path: &str,
    initial_md: Option<&str>,
    expected_vault_root: Option<&str>,
) -> Result<CreateResult, String> {
    verify_expected_vault_root(root, expected_vault_root)?;
    let outcome = vault::create_note_with_content(root, rel_path, initial_md.unwrap_or(""))?;
    watcher.record_self_write(
        root,
        &outcome.rel_path,
        SelfWriteKind::ContentHash(outcome.content_hash),
    );
    let scan = vault::snapshot_vault_with_known(root, Some(&outcome.rel_path))?;
    watcher.sync_known_vault_from_scan(root, scan.known_pages, scan.known_dirs);
    Ok(CreateResult {
        rel_path: outcome.rel_path,
        vault: scan.snapshot,
        sidecar_error: outcome.sidecar_error,
        publish_warning: outcome.publish_warning,
    })
}

#[tauri::command(async)]
pub fn create_note(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    initial_md: Option<String>,
    expected_vault_root: Option<String>,
) -> Result<CreateResult, String> {
    let root = active_root(&state)?;
    create_note_for_vault(
        &root,
        &watcher,
        &rel_path,
        initial_md.as_deref(),
        expected_vault_root.as_deref(),
    )
}

#[tauri::command(async)]
pub fn create_folder(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    expected_vault_root: Option<String>,
) -> Result<VaultSnapshot, String> {
    let root = active_root(&state)?;
    verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    let norm = vault::create_folder(&root, &rel_path)?;
    watcher.record_self_write(&root, &norm, SelfWriteKind::StructuralCreateOrUpdate);
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
    Ok(scan.snapshot)
}

pub(super) fn rename_entry_for_vault(
    root: &Path,
    watcher: &VaultWatcherState,
    old_rel: &str,
    new_rel: &str,
    expected_vault_root: Option<&str>,
) -> Result<RenameResult, String> {
    verify_expected_vault_root(root, expected_vault_root)?;
    if let Ok(old_norm) = vault::normalize_rel_path(old_rel) {
        watcher.record_self_write(root, &old_norm, SelfWriteKind::Delete);
    }
    let outcome = vault::rename_entry_tracked(root, old_rel, new_rel)?;
    watcher.record_self_write(
        root,
        &outcome.new_rel_path,
        SelfWriteKind::StructuralCreateOrUpdate,
    );
    for item in outcome.rewritten_notes {
        watcher.record_self_write(
            root,
            &item.rel_path,
            SelfWriteKind::ContentHash(item.content_hash),
        );
    }
    let scan = vault::snapshot_vault_with_known(root, None)?;
    watcher.sync_known_vault_from_scan(root, scan.known_pages, scan.known_dirs);
    Ok(RenameResult {
        new_rel: outcome.new_rel_path,
        vault: scan.snapshot,
        warnings: outcome.warnings,
    })
}

#[tauri::command(async)]
pub fn rename_entry(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    old_rel: String,
    new_rel: String,
    expected_vault_root: Option<String>,
) -> Result<RenameResult, String> {
    let root = active_root(&state)?;
    rename_entry_for_vault(
        &root,
        &watcher,
        &old_rel,
        &new_rel,
        expected_vault_root.as_deref(),
    )
}

pub(super) fn delete_entry_for_vault_with_options(
    root: &Path,
    watcher: &VaultWatcherState,
    rel_path: &str,
    expected_vault_root: Option<&str>,
    allow_missing_history: bool,
) -> Result<DeleteResult, String> {
    verify_expected_vault_root(root, expected_vault_root)?;
    let outcome = vault::delete_entry_with_options(root, rel_path, allow_missing_history)?;
    if let Ok(norm) = vault::normalize_rel_path(rel_path) {
        watcher.record_self_write(root, &norm, SelfWriteKind::Delete);
    }
    let scan = vault::snapshot_vault_with_known(root, None)?;
    watcher.sync_known_vault_from_scan(root, scan.known_pages, scan.known_dirs);
    Ok(DeleteResult {
        vault: scan.snapshot,
        warnings: outcome.warnings,
        trash_id: outcome.trash_id,
    })
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn delete_entry_for_vault(
    root: &Path,
    watcher: &VaultWatcherState,
    rel_path: &str,
    expected_vault_root: Option<&str>,
) -> Result<crate::vault::VaultSnapshot, String> {
    delete_entry_for_vault_with_options(root, watcher, rel_path, expected_vault_root, true)
        .map(|res| res.vault)
}

#[tauri::command(async)]
pub fn delete_entry(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    rel_path: String,
    expected_vault_root: Option<String>,
    allow_missing_history: Option<bool>,
) -> Result<DeleteResult, String> {
    let root = active_root(&state)?;
    delete_entry_for_vault_with_options(
        &root,
        &watcher,
        &rel_path,
        expected_vault_root.as_deref(),
        allow_missing_history.unwrap_or(false),
    )
}

#[tauri::command(async)]
pub fn list_trashed_entries(
    state: State<'_, AppState>,
) -> Result<Vec<vault::TrashedEntryMeta>, String> {
    let root = active_root(&state)?;
    vault::list_trashed_entries(&root)
}

#[tauri::command(async)]
pub fn read_trashed_entry_preview(
    state: State<'_, AppState>,
    trash_id: String,
) -> Result<String, String> {
    let root = active_root(&state)?;
    vault::read_trashed_entry_preview(&root, &trash_id)
}

#[derive(Debug, serde::Serialize)]
pub struct RestoreTrashResult {
    pub restored_rel: String,
    pub original_rel: String,
    pub is_dir: bool,
    pub renamed_due_to_conflict: bool,
    pub vault: VaultSnapshot,
}

#[tauri::command(async)]
pub fn restore_trashed_entry(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    trash_id: String,
    expected_vault_root: Option<String>,
) -> Result<RestoreTrashResult, String> {
    let root = active_root(&state)?;
    verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    let outcome = vault::restore_trashed_entry(&root, &trash_id)?;
    watcher.record_self_write(
        &root,
        &outcome.restored_rel,
        SelfWriteKind::StructuralCreateOrUpdate,
    );
    let scan = vault::snapshot_vault_with_known(&root, None)?;
    watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
    Ok(RestoreTrashResult {
        restored_rel: outcome.restored_rel,
        original_rel: outcome.original_rel,
        is_dir: outcome.is_dir,
        renamed_due_to_conflict: outcome.renamed_due_to_conflict,
        vault: scan.snapshot,
    })
}

#[tauri::command(async)]
pub fn delete_trashed_entry_forever(
    state: State<'_, AppState>,
    trash_id: String,
    expected_vault_root: Option<String>,
) -> Result<(), String> {
    let root = active_root(&state)?;
    verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    vault::delete_trashed_entry_forever(&root, &trash_id)
}

#[tauri::command(async)]
pub fn count_folder_notes(state: State<'_, AppState>, rel_path: String) -> Result<usize, String> {
    let root = active_root(&state)?;
    vault::count_notes_in_folder(&root, &rel_path)
}

#[tauri::command(async)]
pub fn save_recovery_snapshot(
    vault_root: String,
    rel_path: String,
    reason: String,
    content: String,
) -> Result<crate::recovery::RecoverySnapshotInfo, String> {
    crate::recovery::save_recovery_snapshot(&vault_root, &rel_path, &reason, &content)
}

#[tauri::command(async)]
pub fn list_recovery_snapshots(
    vault_root: String,
) -> Result<Vec<crate::recovery::RecoverySnapshotEntry>, String> {
    crate::recovery::list_recovery_snapshots(&vault_root)
}

#[tauri::command(async)]
pub fn recover_recovery_snapshot_as_new_note(
    state: State<'_, AppState>,
    watcher: State<'_, VaultWatcherState>,
    file_name: String,
    expected_vault_root: Option<String>,
) -> Result<CreateResult, String> {
    let root = active_root(&state)?;
    verify_expected_vault_root(&root, expected_vault_root.as_deref())?;
    let root_str = vault::display_path_string(&root);
    let (entry, content) = crate::recovery::read_recovery_snapshot(&root_str, &file_name)?;
    let norm_orig = entry.rel_path.replace('\\', "/");
    let (parent_rel, base_name) = match norm_orig.rsplit_once('/') {
        Some((p, n)) => (p, n),
        None => ("", norm_orig.as_str()),
    };
    let stem =
        if base_name.len() > 3 && base_name[base_name.len() - 3..].eq_ignore_ascii_case(".md") {
            &base_name[..base_name.len() - 3]
        } else {
            base_name
        };
    let outcome =
        vault::create_unique_note_with_content(&root, parent_rel, stem, "Conflict Copy", &content)?;
    watcher.record_self_write(
        &root,
        &outcome.rel_path,
        SelfWriteKind::ContentHash(outcome.content_hash),
    );
    let scan = vault::snapshot_vault_with_known(&root, Some(&outcome.rel_path))?;
    watcher.sync_known_vault_from_scan(&root, scan.known_pages, scan.known_dirs);
    Ok(CreateResult {
        rel_path: outcome.rel_path,
        vault: scan.snapshot,
        sidecar_error: outcome.sidecar_error,
        publish_warning: outcome.publish_warning,
    })
}

#[tauri::command(async)]
pub fn save_recovery_draft(
    vault_root: String,
    rel_path: String,
    reason: String,
    content: String,
    draft_id: Option<String>,
) -> Result<(), String> {
    crate::recovery::save_recovery_draft(
        &vault_root,
        &rel_path,
        &reason,
        &content,
        draft_id.as_deref(),
    )
}

#[tauri::command(async)]
pub fn clear_recovery_draft(
    vault_root: String,
    rel_path: String,
    draft_id: Option<String>,
) -> Result<(), String> {
    crate::recovery::clear_recovery_draft(&vault_root, &rel_path, draft_id.as_deref())
}

#[tauri::command(async)]
pub fn list_recovery_drafts(
    vault_root: String,
) -> Result<Vec<crate::recovery::RecoveryDraft>, String> {
    crate::recovery::list_recovery_drafts(&vault_root)
}
