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
    active_root, build_note_payload, note_title_from_rel, AppState, CreateResult, DiskNoteState,
    NotePayload, RenameResult, SavePayload, SaveRawPayload,
};
use crate::markdown::{self, Block};
use crate::prefs;
use crate::vault::{self, VaultSnapshot};
use crate::watcher::{SelfWriteKind, VaultWatcherState};
use std::path::Path;
use tauri::State;

pub(super) enum SaveConflictCheck {
    Proceed,
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SaveConflictMode {
    Check,
    ForceOverwrite,
}

enum SavedMarkdownOutcome {
    Saved {
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
    DeletedOnDisk,
    ModifiedOnDisk {
        disk_md: String,
        disk_hash: String,
        mtime_ms: Option<u64>,
    },
}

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

fn save_note_markdown_checked(
    root: &Path,
    watcher: &VaultWatcherState,
    norm_rel: &str,
    raw_md: &str,
    expected_hash: Option<&str>,
    force: Option<bool>,
) -> Result<SavedMarkdownOutcome, String> {
    let conflict_mode = if force.unwrap_or(false) {
        SaveConflictMode::ForceOverwrite
    } else {
        SaveConflictMode::Check
    };

    match check_disk_before_save(root, norm_rel, expected_hash, conflict_mode)? {
        SaveConflictCheck::Proceed => {}
        SaveConflictCheck::DeletedOnDisk => return Ok(SavedMarkdownOutcome::DeletedOnDisk),
        SaveConflictCheck::ModifiedOnDisk {
            disk_md,
            disk_hash,
            mtime_ms,
        } => {
            return Ok(SavedMarkdownOutcome::ModifiedOnDisk {
                disk_md,
                disk_hash,
                mtime_ms,
            });
        }
    }

    let new_hash = vault::content_hash(raw_md);
    watcher.record_self_write(norm_rel, SelfWriteKind::ContentHash(new_hash.clone()));
    vault::write_note(root, norm_rel, raw_md)?;
    watcher.record_self_write(norm_rel, SelfWriteKind::ContentHash(new_hash.clone()));
    let mtime_ms = vault::read_note_mtime_ms(root, norm_rel);

    Ok(SavedMarkdownOutcome::Saved {
        disk_hash: new_hash,
        mtime_ms,
    })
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

    match save_note_markdown_checked(
        &root,
        &watcher,
        &norm,
        &raw_md,
        expected_hash.as_deref(),
        force,
    )? {
        SavedMarkdownOutcome::DeletedOnDisk => Ok(SavePayload {
            raw_md,
            disk_hash: String::new(),
            mtime_ms: None,
            conflict: true,
            disk_deleted: true,
            disk_md: None,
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
        }),
        SavedMarkdownOutcome::Saved {
            disk_hash,
            mtime_ms,
        } => Ok(SavePayload {
            raw_md,
            disk_hash,
            mtime_ms,
            conflict: false,
            disk_deleted: false,
            disk_md: None,
        }),
    }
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

    match save_note_markdown_checked(
        &root,
        &watcher,
        &norm,
        &raw_md,
        expected_hash.as_deref(),
        force,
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
        }),
        SavedMarkdownOutcome::Saved {
            disk_hash,
            mtime_ms,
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
            })
        }
    }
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
