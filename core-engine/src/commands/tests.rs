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

use super::notes::{check_disk_before_save, SaveConflictCheck, SaveConflictMode};
use crate::vault;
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
