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

use super::notes::{
    check_disk_before_save, create_note_for_vault, delete_entry_for_vault, rename_entry_for_vault,
    save_note_markdown_checked, verify_expected_vault_root, SaveConflictCheck, SaveConflictMode,
    SavedMarkdownOutcome,
};
use crate::vault;
use crate::watcher::VaultWatcherState;
use std::fs;
use std::path::PathBuf;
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
fn f2_app_state_close_flags_default_and_reset_cleanly() {
    use std::sync::atomic::Ordering;
    let state = super::AppState::default();
    assert!(!state.quitting.load(Ordering::SeqCst));
    assert!(!state.allow_close.load(Ordering::SeqCst));
    assert_eq!(state.pending_close_request_ms.load(Ordering::SeqCst), 0);

    state.quitting.store(true, Ordering::SeqCst);
    state.allow_close.store(true, Ordering::SeqCst);
    state
        .pending_close_request_ms
        .store(12345, Ordering::SeqCst);

    // Same reset performed by cancel_window_close when a Quit is cancelled.
    state.quitting.store(false, Ordering::SeqCst);
    state.allow_close.store(false, Ordering::SeqCst);
    state.pending_close_request_ms.store(0, Ordering::SeqCst);

    assert!(!state.quitting.load(Ordering::SeqCst));
    assert!(!state.allow_close.load(Ordering::SeqCst));
    assert_eq!(state.pending_close_request_ms.load(Ordering::SeqCst), 0);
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

#[test]
fn qa03_save_note_markdown_checked_reports_sidecar_failure_after_committing_markdown() {
    let root = temp_dir("qa03_sidecar_fail");
    vault::create_note(&root, "Alpha").unwrap();
    vault::write_note(&root, "Alpha.md", "Initial paragraph. ^anchor1\n").unwrap();
    let initial_hash = vault::content_hash("Initial paragraph. ^anchor1\n");

    // Force sidecar sync failure by replacing `.skillweaver/blocks` directory with a regular file.
    let blocks_path = root.join(".skillweaver").join("blocks");
    if blocks_path.exists() {
        let _ = fs::remove_dir_all(&blocks_path);
    }
    fs::create_dir_all(root.join(".skillweaver")).unwrap();
    fs::write(&blocks_path, "not a directory").unwrap();

    let watcher = VaultWatcherState::default();
    let updated_md = "Updated paragraph. ^anchor1\n";
    let outcome = save_note_markdown_checked(
        &root,
        &watcher,
        "Alpha.md",
        updated_md,
        Some(&initial_hash),
        Some(false),
    )
    .unwrap();

    match outcome {
        SavedMarkdownOutcome::Saved {
            disk_hash,
            sidecar_error,
            ..
        } => {
            assert_eq!(disk_hash, vault::content_hash(updated_md));
            assert!(
                sidecar_error.is_some(),
                "expected sidecar error when .skillweaver/blocks is a regular file"
            );
        }
        _ => panic!("expected Saved outcome with sidecar_error"),
    }

    assert_eq!(vault::read_note(&root, "Alpha.md").unwrap(), updated_md);
    // Subsequent stale-hash save must be rejected as ModifiedOnDisk.
    assert!(matches!(
        check_disk_before_save(
            &root,
            "Alpha.md",
            Some(&initial_hash),
            SaveConflictMode::Check
        )
        .unwrap(),
        SaveConflictCheck::ModifiedOnDisk { .. }
    ));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn verify_expected_vault_root_blocks_cross_vault_writes() {
    let vault_a = temp_dir("vault_a");
    let vault_b = temp_dir("vault_b");
    vault::write_note(&vault_a, "Shared.md", "same content").unwrap();
    vault::write_note(&vault_b, "Shared.md", "same content").unwrap();

    let display_a = vault::display_path_string(&vault_a);
    let display_b = vault::display_path_string(&vault_b);

    // Matching vault root succeeds, including trailing slashes and None (backwards compatibility).
    assert!(verify_expected_vault_root(&vault_a, None).is_ok());
    assert!(verify_expected_vault_root(&vault_a, Some(&display_a)).is_ok());
    assert!(verify_expected_vault_root(&vault_a, Some(&format!("{display_a}/"))).is_ok());

    #[cfg(windows)]
    {
        let extended_upper = format!(r"\\?\{}", display_a.to_uppercase());
        assert!(verify_expected_vault_root(&vault_a, Some(&extended_upper)).is_ok());
    }

    // Blank expected vault or mismatched active vault must abort before any disk write occurs.
    assert!(verify_expected_vault_root(&vault_b, Some("")).is_err());
    assert!(verify_expected_vault_root(&vault_b, Some("   ")).is_err());
    let err = verify_expected_vault_root(&vault_b, Some(&display_a)).unwrap_err();
    assert!(
        err.contains("Active folder changed before save completed"),
        "unexpected error: {err}"
    );
    assert_ne!(display_a, display_b);
    assert_eq!(
        vault::read_note(&vault_b, "Shared.md").unwrap(),
        "same content"
    );

    let _ = fs::remove_dir_all(&vault_a);
    let _ = fs::remove_dir_all(&vault_b);
}

#[test]
fn create_note_for_vault_writes_initial_content_and_blocks_wrong_vault() {
    let vault_a = temp_dir("create_note_vault_a");
    let vault_b = temp_dir("create_note_vault_b");
    vault::write_note(&vault_b, "Shared copy.md", "existing B note").unwrap();

    let display_a = vault::display_path_string(&vault_a);
    let watcher = VaultWatcherState::default();

    let created = create_note_for_vault(
        &vault_a,
        &watcher,
        "Shared copy.md",
        Some("copied body\n"),
        Some(&display_a),
    )
    .unwrap();
    assert_eq!(created.rel_path, "Shared copy.md");
    assert_eq!(
        vault::read_note(&vault_a, "Shared copy.md").unwrap(),
        "copied body\n"
    );

    let err = create_note_for_vault(
        &vault_b,
        &watcher,
        "Shared copy.md",
        Some("overwritten from A"),
        Some(&display_a),
    )
    .unwrap_err();
    assert!(
        err.contains("Active folder changed before save completed"),
        "unexpected error: {err}"
    );
    assert_eq!(
        vault::read_note(&vault_b, "Shared copy.md").unwrap(),
        "existing B note"
    );

    let _ = fs::remove_dir_all(&vault_a);
    let _ = fs::remove_dir_all(&vault_b);
}

#[test]
fn delete_and_rename_entry_for_vault_block_wrong_vault() {
    let vault_a = temp_dir("delete_vault_a");
    let vault_b = temp_dir("delete_vault_b");
    vault::write_note(&vault_a, "Shared.md", "A body").unwrap();
    vault::write_note(&vault_b, "Shared.md", "B body").unwrap();

    let display_a = vault::display_path_string(&vault_a);
    let watcher = VaultWatcherState::default();

    let del_err =
        delete_entry_for_vault(&vault_b, &watcher, "Shared.md", Some(&display_a)).unwrap_err();
    assert!(
        del_err.contains("Active folder changed before save completed"),
        "unexpected error: {del_err}"
    );
    assert_eq!(vault::read_note(&vault_b, "Shared.md").unwrap(), "B body");

    let ren_err = rename_entry_for_vault(
        &vault_b,
        &watcher,
        "Shared.md",
        "Renamed.md",
        Some(&display_a),
    )
    .unwrap_err();
    assert!(
        ren_err.contains("Active folder changed before save completed"),
        "unexpected error: {ren_err}"
    );
    assert_eq!(vault::read_note(&vault_b, "Shared.md").unwrap(), "B body");

    delete_entry_for_vault(&vault_a, &watcher, "Shared.md", Some(&display_a)).unwrap();
    assert!(!vault_a.join("Shared.md").exists());
    assert_eq!(vault::read_note(&vault_b, "Shared.md").unwrap(), "B body");

    let _ = fs::remove_dir_all(&vault_a);
    let _ = fs::remove_dir_all(&vault_b);
}

#[test]
fn create_note_for_vault_handles_252_char_name_and_surfaces_sidecar_error() {
    let root = temp_dir("long_copy_sidecar");
    let display = vault::display_path_string(&root);
    let watcher = VaultWatcherState::default();
    let long_name = format!("{}.md", "b".repeat(249));
    assert_eq!(long_name.len(), 252);

    let ok_res = create_note_for_vault(
        &root,
        &watcher,
        &long_name,
        Some("Copied 252-char body\n"),
        Some(&display),
    )
    .unwrap();
    assert_eq!(ok_res.rel_path, long_name);
    assert!(ok_res.sidecar_error.is_none());
    assert_eq!(
        vault::read_note(&root, &long_name).unwrap(),
        "Copied 252-char body\n"
    );

    // Force sidecar failure by replacing `.skillweaver/blocks` directory with a regular file.
    let blocks_path = root.join(".skillweaver").join("blocks");
    if blocks_path.exists() {
        let _ = fs::remove_dir_all(&blocks_path);
    }
    fs::create_dir_all(root.join(".skillweaver")).unwrap();
    fs::write(&blocks_path, "not a directory").unwrap();

    let warn_res = create_note_for_vault(
        &root,
        &watcher,
        "WarnCopy.md",
        Some("Markdown content ^anc1\n"),
        Some(&display),
    )
    .unwrap();
    assert!(warn_res.sidecar_error.is_some());
    assert_eq!(
        vault::read_note(&root, "WarnCopy.md").unwrap(),
        "Markdown content ^anc1\n"
    );

    let _ = fs::remove_dir_all(&root);
}
