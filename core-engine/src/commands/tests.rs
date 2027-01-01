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

#[test]
fn point2a_registering_another_active_note_must_not_evict_previous_active_note() {
    let mut cache = super::BlockBaseCache::default();
    let id_a = cache.register("note A\n".to_string());
    let id_c = cache.register("note C\n".to_string());
    let id_b = cache.register("note B\n".to_string());
    assert_eq!(
        cache.get(id_a).as_deref().map(String::as_str),
        Some("note A\n")
    );
    assert_eq!(
        cache.get(id_c).as_deref().map(String::as_str),
        Some("note C\n")
    );
    assert_eq!(
        cache.get(id_b).as_deref().map(String::as_str),
        Some("note B\n")
    );
}

#[test]
fn point2b_repeated_pending_checks_of_same_text_reuse_id_and_do_not_evict() {
    let mut cache = super::BlockBaseCache::default();
    let id_ext = cache.register("external change\n".to_string());
    let initial_bytes = cache.total_bytes();
    let initial_len = cache.len();
    for _ in 0..20 {
        let id_again = cache.register("external change\n".to_string());
        assert_eq!(id_again, id_ext, "identical text must return the same id");
    }
    assert_eq!(cache.len(), initial_len);
    assert_eq!(cache.total_bytes(), initial_bytes);
    assert_eq!(
        cache.get(id_ext).as_deref().map(String::as_str),
        Some("external change\n")
    );
}

#[test]
fn point2c_missing_base_id_refuses_without_disk_or_serialize_fallback() {
    use super::notes::{
        save_note_blocks_with_cache, serialize_blocks_to_md_with_cache, BASE_ID_MISSING_ERR,
    };
    use crate::markdown::{parse_markdown, Block};
    use std::sync::Mutex;

    let root = temp_dir("base_missing");
    let orig =
        "\u{FEFF}# Title\r\n\r\nalpha\r\n\r\n* star bullet\r\n\r\n~~~js\r\nlet a = 1;\r\n~~~\r\n";
    vault::create_note(&root, "note").unwrap();
    vault::write_note(&root, "note.md", orig).unwrap();
    let watcher = VaultWatcherState::default();
    let cache = Mutex::new(super::BlockBaseCache::default());

    let mut blocks = parse_markdown(orig);
    if let Block::Paragraph { content, .. } = &mut blocks[1] {
        *content = "alpha edited".to_string();
    }
    let expected_hash = vault::content_hash(orig);

    // Normal save with unknown base_id writes nothing and returns base_missing: true.
    let res = save_note_blocks_with_cache(
        &root,
        &watcher,
        &cache,
        "note.md",
        blocks.clone(),
        Some(&expected_hash),
        Some(false),
        Some(false),
        None,
        None,
        None,
        None,
        Some(999),
    )
    .unwrap();
    assert!(res.base_missing);
    assert!(!res.conflict);
    assert_eq!(vault::read_note(&root, "note.md").unwrap(), orig);

    // Force overwrite with unknown base_id also refuses instead of calling serialize_markdown.
    let res_force = save_note_blocks_with_cache(
        &root,
        &watcher,
        &cache,
        "note.md",
        blocks.clone(),
        None,
        Some(false),
        Some(true),
        None,
        None,
        None,
        None,
        Some(999),
    )
    .unwrap();
    assert!(res_force.base_missing);
    assert!(!res_force.conflict);
    assert_eq!(vault::read_note(&root, "note.md").unwrap(), orig);

    // serialize_blocks_to_md with unknown base_id returns BASE_ID_MISSING error.
    let err = serialize_blocks_to_md_with_cache(
        Some(&root),
        &cache,
        &blocks,
        Some("note.md"),
        None,
        Some(999),
    )
    .unwrap_err();
    assert_eq!(err, BASE_ID_MISSING_ERR);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn point2_recreate_and_save_after_eviction_preserves_other_bytes() {
    use super::notes::save_note_blocks_with_cache;
    use crate::markdown::{parse_markdown, Block};
    use std::sync::Mutex;

    let root = temp_dir("recreate_after_evict");
    let orig = "\u{FEFF}alpha\r\n\r\n\r\n* keep star\r\n\r\n| A   | B   |\r\n| --- | --- |\r\n| 1   | 2   |\r\n\r\n~~~js\r\nlet x = 1;\r\n~~~\r\n";
    vault::create_note(&root, "note").unwrap();
    vault::write_note(&root, "note.md", orig).unwrap();
    let watcher = VaultWatcherState::default();
    let cache = Mutex::new(super::BlockBaseCache::default());
    let lost_id = cache.lock().unwrap().register(orig.to_string());
    // Delete the file on disk and evict the cached base id.
    vault::delete_entry(&root, "note.md").unwrap();
    {
        let mut c = cache.lock().unwrap();
        for i in 0..super::MAX_BLOCK_BASE_ENTRIES {
            c.register(format!("filler {i}\n"));
        }
        assert!(c.get(lost_id).is_none());
    }

    let mut blocks = parse_markdown(orig);
    if let Block::Paragraph { content, .. } = &mut blocks[0] {
        *content = "alpha edited".to_string();
    }

    // Attempt 1 (lost base_id): refuses, file stays absent.
    let first = save_note_blocks_with_cache(
        &root,
        &watcher,
        &cache,
        "note.md",
        blocks.clone(),
        None,
        Some(true),
        Some(false),
        None,
        None,
        None,
        None,
        Some(lost_id),
    )
    .unwrap();
    assert!(first.base_missing);
    assert!(vault::read_note(&root, "note.md").is_err());

    // Attempt 2 (UI retries with loadedBaseMd): recreates note changing ONLY the edited block.
    let second = save_note_blocks_with_cache(
        &root,
        &watcher,
        &cache,
        "note.md",
        blocks,
        None,
        Some(true),
        Some(false),
        None,
        None,
        None,
        Some(orig.to_string()),
        None,
    )
    .unwrap();
    assert!(!second.base_missing);
    assert!(!second.conflict);
    assert!(second.base_id.is_some());
    let expected = orig.replacen("alpha", "alpha edited", 1);
    assert_eq!(vault::read_note(&root, "note.md").unwrap(), expected);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn point2_memory_cap_with_10mb_note() {
    let mut cache = super::BlockBaseCache::default();
    let ten_mb = 10 * 1024 * 1024;
    let mut n1 = "A".repeat(ten_mb);
    n1.push('1');
    let mut n2 = "B".repeat(ten_mb);
    n2.push('2');
    let mut n3 = "C".repeat(ten_mb);
    n3.push('3');

    let id1 = cache.register(n1.clone());
    assert_eq!(cache.len(), 1);
    assert_eq!(cache.total_bytes(), n1.len());

    // Re-registering the same 10 MB note keeps exact same id and byte count.
    assert_eq!(cache.register(n1), id1);
    assert_eq!(cache.len(), 1);
    assert_eq!(cache.total_bytes(), ten_mb + 1);

    // Two distinct 10 MB notes fit under 24 MiB cap.
    let id2 = cache.register(n2);
    assert_eq!(cache.len(), 2);
    assert!(cache.total_bytes() <= super::MAX_BLOCK_BASE_BYTES);
    assert!(cache.get(id1).is_some());
    assert!(cache.get(id2).is_some());

    // Third distinct 10 MB note evicts oldest (id1 was promoted to MRU by get above, so id2? wait: get(id2) made id2 MRU, so id1 evicted).
    let id3 = cache.register(n3);
    assert_eq!(cache.len(), 2);
    assert!(cache.total_bytes() <= super::MAX_BLOCK_BASE_BYTES);
    assert!(cache.get(id1).is_none());
    assert!(cache.get(id2).is_some());
    assert!(cache.get(id3).is_some());
}
