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

use serde_json::{json, Value};
use skillweaver_lib::folder::create_note_from_template_detailed;
use skillweaver_lib::fs_util::{
    create_file_atomic_durable_with_stage_hook, write_atomic_durable_with_stage_hook,
};
use skillweaver_lib::mcp::{handle_jsonrpc_line_with_options, McpOptions};
use skillweaver_lib::vault::{
    acquire_vault_write_lock, clear_history_mem_cache_for_tests, content_hash,
    create_note_with_content, create_note_with_content_locked, list_note_versions, read_note,
    rename_entry_tracked, update_history_settings, write_note_with_history, HistoryRequirement,
    HistoryTrigger,
};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Barrier};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_vault(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "skillweaver_durability_{name}_{}_{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}

#[test]
fn crash_before_and_after_publication_via_subprocess_termination() {
    if let Ok(stage) = std::env::var("SW_DURABILITY_CHILD_STAGE") {
        let target = PathBuf::from(std::env::var("SW_DURABILITY_CHILD_TARGET").unwrap());
        let body = std::env::var("SW_DURABILITY_CHILD_BODY").unwrap();
        let _ = create_file_atomic_durable_with_stage_hook(&target, body.as_bytes(), |s| {
            if s == stage {
                std::process::exit(99);
            }
        });
        return;
    }

    let root = temp_vault("proc_term");
    let exe = std::env::current_exe().unwrap();
    let body = "Complete durable markdown body.\nSecond line.\n";

    // 1. Process terminated right before publication: destination must be absent.
    let before_target = root.join("before_publish.md");
    let before_out = Command::new(&exe)
        .args([
            "--exact",
            "crash_before_and_after_publication_via_subprocess_termination",
            "--nocapture",
        ])
        .env("SW_DURABILITY_CHILD_STAGE", "before_publish")
        .env("SW_DURABILITY_CHILD_TARGET", &before_target)
        .env("SW_DURABILITY_CHILD_BODY", body)
        .output()
        .unwrap();
    assert_eq!(before_out.status.code(), Some(99));
    assert!(
        !before_target.exists(),
        "destination should be absent if process exits before publication"
    );

    // 2. Process terminated right after publication: destination must contain the complete body.
    let after_target = root.join("after_publish.md");
    let after_out = Command::new(&exe)
        .args([
            "--exact",
            "crash_before_and_after_publication_via_subprocess_termination",
            "--nocapture",
        ])
        .env("SW_DURABILITY_CHILD_STAGE", "after_publish")
        .env("SW_DURABILITY_CHILD_TARGET", &after_target)
        .env("SW_DURABILITY_CHILD_BODY", body)
        .output()
        .unwrap();
    assert_eq!(after_out.status.code(), Some(99));
    assert!(
        after_target.is_file(),
        "destination should exist if process exits after publication"
    );
    assert_eq!(fs::read_to_string(&after_target).unwrap(), body);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn note_creation_routes_atomically_across_vault_templates_and_mcp_without_overwrite() {
    let root = temp_vault("routes");

    // 1. Concurrent note creation race: only one succeeds and existing note is untouched.
    let barrier = Arc::new(Barrier::new(6));
    let handles: Vec<_> = (0..6)
        .map(|i| {
            let b = Arc::clone(&barrier);
            let r = root.clone();
            std::thread::spawn(move || {
                b.wait();
                let body = format!("# Race {i}\nBody {i}\n");
                create_note_with_content(&r, "concurrent-note.md", &body).map(|o| (o, body))
            })
        })
        .collect();

    let mut winners = Vec::new();
    let mut errors = Vec::new();
    for h in handles {
        match h.join().unwrap() {
            Ok((outcome, body)) => winners.push((outcome, body)),
            Err(err) => errors.push(err),
        }
    }
    assert_eq!(winners.len(), 1);
    assert_eq!(errors.len(), 5);
    assert_eq!(
        read_note(&root, "concurrent-note.md").unwrap(),
        winners[0].1
    );

    // 2. Template creation with properties + 252-char name commits atomically and refuses overwrite.
    let meta_dir = root.join(".skillweaver");
    let tpl_dir = meta_dir.join("templates");
    fs::create_dir_all(&tpl_dir).unwrap();
    fs::write(meta_dir.join("frontmatter.yml"), "status: draft\n").unwrap();
    fs::write(
        tpl_dir.join("spec.md"),
        "---\nname: Spec\ndescription: Spec template\n---\n\n# {{title}}\n",
    )
    .unwrap();

    let tpl_res =
        create_note_from_template_detailed(&root, "", "Project Spec", Some("spec.md")).unwrap();
    assert_eq!(tpl_res.rel_path, "Project Spec.md");
    let tpl_body = read_note(&root, "Project Spec.md").unwrap();
    assert!(tpl_body.contains("status: draft"));
    assert!(tpl_body.contains("# Project Spec"));
    assert_eq!(tpl_res.content_hash, content_hash(&tpl_body));
    assert!(
        create_note_from_template_detailed(&root, "", "Project Spec", Some("spec.md")).is_err()
    );

    let long_stem = "c".repeat(249);
    let long_tpl = create_note_from_template_detailed(&root, "", &long_stem, None).unwrap();
    assert_eq!(long_tpl.rel_path.len(), 252);
    assert!(read_note(&root, &long_tpl.rel_path).is_ok());

    // 3. MCP create_note uses atomic creation and preserves partial_write on sidecar failure.
    let opts = McpOptions { read_only: false };
    let mcp_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": "create_note",
            "arguments": {
                "rel_path": "mcp-atomic.md",
                "content": "# MCP\n\nAtomic body. ^m1\n"
            }
        }
    });
    let mcp_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(&root, &mcp_req.to_string(), opts).unwrap(),
    )
    .unwrap();
    assert_eq!(mcp_resp["result"]["isError"], false);
    assert_eq!(
        read_note(&root, "mcp-atomic.md").unwrap(),
        "# MCP\n\nAtomic body. ^m1\n"
    );

    // Same-name MCP creation refuses overwrite and preserves original content.
    let dup_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": {
            "name": "create_note",
            "arguments": {
                "rel_path": "mcp-atomic.md",
                "content": "OVERWRITTEN"
            }
        }
    });
    let dup_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(&root, &dup_req.to_string(), opts).unwrap(),
    )
    .unwrap();
    assert_eq!(dup_resp["result"]["isError"], true);
    assert_eq!(
        read_note(&root, "mcp-atomic.md").unwrap(),
        "# MCP\n\nAtomic body. ^m1\n"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn rename_entry_tracked_refuses_to_overwrite_concurrent_create_in_both_orders() {
    let root = temp_vault("rename_vs_create_race");
    update_history_settings(&root, true, false).unwrap();

    // Case 1: Deterministic lock ordering where create lands first while rename is waiting.
    create_note_with_content(&root, "source-first.md", "original source body\n").unwrap();
    let dest_first = "dest-first.md";
    let lock = acquire_vault_write_lock(&root).unwrap();
    let root_for_rename = root.clone();
    let rename_handle = std::thread::spawn(move || {
        rename_entry_tracked(&root_for_rename, "source-first.md", dest_first)
    });
    std::thread::sleep(std::time::Duration::from_millis(30));
    create_note_with_content_locked(&root, &lock, dest_first, "winning create body\n").unwrap();
    drop(lock);
    let rename_err = rename_handle.join().unwrap().unwrap_err();
    assert!(
        !rename_err.is_empty(),
        "rename must fail when create lands first: {rename_err}"
    );
    assert_eq!(
        read_note(&root, "source-first.md").unwrap(),
        "original source body\n"
    );
    assert_eq!(
        read_note(&root, dest_first).unwrap(),
        "winning create body\n"
    );

    // Case 2: Repeated Barrier races between rename_entry_tracked and create_note_with_content / MCP create_note.
    for round in 0..16 {
        let src = format!("race-src-{round}.md");
        let dst = format!("race-dst-{round}.md");
        let seed_body = format!("seed body round {round}\n");
        let src_body = format!("source body round {round}\n");
        let dst_body = format!("created body round {round}\n");
        create_note_with_content(&root, &src, &seed_body).unwrap();
        write_note_with_history(
            &root,
            &src,
            &src_body,
            Some(&content_hash(&seed_body)),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();

        let barrier = Arc::new(Barrier::new(2));
        let b1 = barrier.clone();
        let b2 = barrier.clone();
        let r1 = root.clone();
        let r2 = root.clone();
        let src_c = src.clone();
        let dst_c1 = dst.clone();
        let dst_c2 = dst.clone();
        let dst_body_c = dst_body.clone();

        let t_rename = std::thread::spawn(move || {
            b1.wait();
            rename_entry_tracked(&r1, &src_c, &dst_c1)
        });
        let t_create = std::thread::spawn(move || {
            b2.wait();
            if round % 2 == 0 {
                create_note_with_content(&r2, &dst_c2, &dst_body_c).map(|_| ())
            } else {
                let req = json!({
                    "jsonrpc": "2.0",
                    "id": round,
                    "method": "tools/call",
                    "params": {
                        "name": "create_note",
                        "arguments": {
                            "rel_path": dst_c2,
                            "content": dst_body_c
                        }
                    }
                });
                let resp: Value = serde_json::from_str(
                    &handle_jsonrpc_line_with_options(
                        &r2,
                        &req.to_string(),
                        McpOptions { read_only: false },
                    )
                    .unwrap(),
                )
                .unwrap();
                if resp["result"]["isError"] == json!(false) {
                    Ok(())
                } else {
                    Err(resp["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap_or("mcp create failed")
                        .to_string())
                }
            }
        });

        let rename_res = t_rename.join().unwrap();
        let create_res = t_create.join().unwrap();
        assert_ne!(
            rename_res.is_ok(),
            create_res.is_ok(),
            "round {round}: exactly one of rename/create must win (rename={rename_res:?}, create={create_res:?})"
        );
        if rename_res.is_ok() {
            assert!(!root.join(&src).exists());
            assert_eq!(read_note(&root, &dst).unwrap(), src_body);
            assert_eq!(list_note_versions(&root, &dst).unwrap().versions.len(), 1);
        } else {
            assert_eq!(read_note(&root, &src).unwrap(), src_body);
            assert_eq!(read_note(&root, &dst).unwrap(), dst_body);
            assert_eq!(list_note_versions(&root, &src).unwrap().versions.len(), 1);
            assert_eq!(list_note_versions(&root, &dst).unwrap().versions.len(), 0);
        }
    }

    #[cfg(unix)]
    {
        // On case-sensitive directories (Linux/Unix CI), A.md and a.md are distinct entries.
        create_note_with_content(&root, "A.md", "upper body\n").unwrap();
        if !root.join("a.md").exists() {
            create_note_with_content(&root, "a.md", "lower body\n").unwrap();
            assert!(rename_entry_tracked(&root, "A.md", "a.md").is_err());
            assert_eq!(read_note(&root, "A.md").unwrap(), "upper body\n");
            assert_eq!(read_note(&root, "a.md").unwrap(), "lower body\n");
        }
    }

    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn rename_entry_tracked_preserves_competing_external_saves_on_windows_and_reopen_identity() {
    use std::os::windows::fs::OpenOptionsExt;

    // 1. Competing external atomic replacement of source while rename is blocked on share_mode(3):
    // neither original nor external replacement may be deleted by pathname.
    let root1 = temp_vault("qa01_win_race_source");
    update_history_settings(&root1, true, false).unwrap();
    create_note_with_content(&root1, "a.md", "seed-a\n").unwrap();
    write_note_with_history(
        &root1,
        "a.md",
        "original",
        Some(&content_hash("seed-a\n")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let a1 = root1.join("a.md");
    let b1 = root1.join("b.md");
    let new_tmp1 = root1.join("new.tmp");
    fs::write(&new_tmp1, b"external editor save").unwrap();

    // Hold a.md allowing read/write (share_mode = 3) while denying deletion.
    let handle1 = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a1)
        .unwrap();
    let r1 = root1.clone();
    let worker1 = std::thread::spawn(move || rename_entry_tracked(&r1, "a.md", "b.md"));
    std::thread::sleep(std::time::Duration::from_millis(80));
    drop(handle1);
    // Atomically replace a.md immediately after releasing lock.
    skillweaver_lib::fs_util::rename_with_transient_retry(&new_tmp1, &a1).unwrap();
    let _res1 = worker1.join().unwrap();

    // Whichever order executed, the competing `external editor save` MUST survive on disk.
    let a1_body = fs::read_to_string(&a1).ok();
    let b1_body = fs::read_to_string(&b1).ok();
    assert!(
        a1_body.as_deref() == Some("external editor save")
            || b1_body.as_deref() == Some("external editor save"),
        "competing external save was lost! a.md={a1_body:?}, b.md={b1_body:?}"
    );
    let _ = fs::remove_dir_all(&root1);

    // 2. Competing external atomic creation of destination b.md while a.md denies deletion:
    // rename MUST fail cleanly, keeping a.md="original" and b.md="external editor save".
    let root2 = temp_vault("qa01_win_race_dest");
    update_history_settings(&root2, true, false).unwrap();
    create_note_with_content(&root2, "a.md", "seed-a\n").unwrap();
    write_note_with_history(
        &root2,
        "a.md",
        "original",
        Some(&content_hash("seed-a\n")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let a2 = root2.join("a.md");
    let b2 = root2.join("b.md");
    let new_tmp2 = root2.join("new.tmp");
    fs::write(&new_tmp2, b"external editor save").unwrap();

    let handle2 = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a2)
        .unwrap();
    let r2 = root2.clone();
    let worker2 = std::thread::spawn(move || rename_entry_tracked(&r2, "a.md", "b.md"));
    std::thread::sleep(std::time::Duration::from_millis(80));
    // Create b.md atomically while a.md is still held open denying deletion.
    skillweaver_lib::fs_util::rename_with_transient_retry(&new_tmp2, &b2).unwrap();
    let err2 = worker2.join().unwrap().unwrap_err();
    drop(handle2);

    assert!(
        err2.contains("already exists") || err2.contains("AlreadyExists") || !err2.is_empty(),
        "expected rename refusal, got {err2}"
    );
    assert_eq!(read_note(&root2, "a.md").unwrap(), "original");
    assert_eq!(read_note(&root2, "b.md").unwrap(), "external editor save");
    let _ = fs::remove_dir_all(&root2);

    // 3. Pre-existing destination refuses cleanly, and uncontested rename preserves history ID across reopen.
    let root3 = temp_vault("qa01_uncontested_and_preexisting");
    update_history_settings(&root3, true, false).unwrap();
    create_note_with_content(&root3, "one.md", "v0").unwrap();
    write_note_with_history(
        &root3,
        "one.md",
        "v1",
        Some(&content_hash("v0")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let orig_id = list_note_versions(&root3, "one.md")
        .unwrap()
        .note_id
        .unwrap();

    create_note_with_content(&root3, "occupied.md", "keep me").unwrap();
    assert!(rename_entry_tracked(&root3, "one.md", "occupied.md").is_err());
    assert_eq!(read_note(&root3, "one.md").unwrap(), "v1");
    assert_eq!(read_note(&root3, "occupied.md").unwrap(), "keep me");

    rename_entry_tracked(&root3, "one.md", "renamed.md").unwrap();
    assert!(!root3.join("one.md").exists());
    assert_eq!(read_note(&root3, "renamed.md").unwrap(), "v1");
    let reopened = list_note_versions(&root3, "renamed.md").unwrap();
    assert_eq!(reopened.note_id.as_deref(), Some(orig_id.as_str()));
    assert_eq!(reopened.versions.len(), 1);
    let _ = fs::remove_dir_all(&root3);
}

#[test]
fn rename_entry_tracked_rejects_hard_link_alias_preserves_case_only_and_assets() {
    // 1. Hard-link alias a.md <-> b.md MUST be rejected cleanly, never taking case-only overwrite.
    let root = temp_vault("qa01_hard_link_alias");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "seed").unwrap();
    write_note_with_history(
        &root,
        "a.md",
        "old",
        Some(&content_hash("seed")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let orig_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let a_path = root.join("a.md");
    let b_path = root.join("b.md");
    if fs::hard_link(&a_path, &b_path).is_ok() {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;

            let tmp = root.join("ext.tmp");
            fs::write(&tmp, b"other save").unwrap();
            let handle = fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&a_path)
                .unwrap();
            let r_bg = root.clone();
            let worker = std::thread::spawn(move || rename_entry_tracked(&r_bg, "a.md", "b.md"));
            std::thread::sleep(std::time::Duration::from_millis(80));
            drop(handle);
            skillweaver_lib::fs_util::rename_with_transient_retry(&tmp, &b_path).unwrap();
            let err = worker.join().unwrap().unwrap_err();
            assert!(
                err.contains("already exists"),
                "expected existing-destination refusal for hard-link alias, got {err}"
            );
            assert_eq!(read_note(&root, "a.md").unwrap(), "old");
            assert_eq!(read_note(&root, "b.md").unwrap(), "other save");
        }

        #[cfg(not(windows))]
        {
            let err = rename_entry_tracked(&root, "a.md", "b.md").unwrap_err();
            assert!(err.contains("already exists"), "got {err}");
            assert_eq!(read_note(&root, "a.md").unwrap(), "old");
            assert_eq!(read_note(&root, "b.md").unwrap(), "old");
        }

        clear_history_mem_cache_for_tests(&root);
        let reopened_a = list_note_versions(&root, "a.md").unwrap();
        assert_eq!(reopened_a.note_id.as_deref(), Some(orig_id.as_str()));
        assert_eq!(reopened_a.versions.len(), 1);
    }

    fn exact_dir_entries(dir: &std::path::Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect()
    }

    // 2. Genuine case-only note rename succeeds on case-insensitive FS, updates disk casing, and keeps history ID.
    create_note_with_content(&root, "CaseNote.md", "case seed").unwrap();
    write_note_with_history(
        &root,
        "CaseNote.md",
        "case body",
        Some(&content_hash("case seed")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let case_id = list_note_versions(&root, "CaseNote.md")
        .unwrap()
        .note_id
        .unwrap();
    rename_entry_tracked(&root, "CaseNote.md", "casenote.md").unwrap();
    assert_eq!(read_note(&root, "casenote.md").unwrap(), "case body");
    let entries_after_note = exact_dir_entries(&root);
    assert!(entries_after_note.iter().any(|n| n == "casenote.md"));
    assert!(!entries_after_note.iter().any(|n| n == "CaseNote.md"));
    clear_history_mem_cache_for_tests(&root);
    let reopened_case = list_note_versions(&root, "casenote.md").unwrap();
    assert_eq!(reopened_case.note_id.as_deref(), Some(case_id.as_str()));
    assert_eq!(reopened_case.versions.len(), 1);

    // 3. Independent markdown files refuse overwrite.
    create_note_with_content(&root, "x.md", "x body").unwrap();
    create_note_with_content(&root, "y.md", "y body").unwrap();
    assert!(rename_entry_tracked(&root, "x.md", "y.md").is_err());
    assert_eq!(read_note(&root, "x.md").unwrap(), "x body");
    assert_eq!(read_note(&root, "y.md").unwrap(), "y body");

    // 4. Non-markdown assets: hard-link alias refused, genuine rename succeeds, case-only updates exact disk casing.
    fs::create_dir_all(root.join("assets")).unwrap();
    let pic1 = root.join("assets/pic.bin");
    let pic2 = root.join("assets/pic2.bin");
    fs::write(&pic1, b"asset-one").unwrap();
    if fs::hard_link(&pic1, &pic2).is_ok() {
        assert!(rename_entry_tracked(&root, "assets/pic.bin", "assets/pic2.bin").is_err());
        assert_eq!(fs::read(&pic1).unwrap(), b"asset-one");
        assert_eq!(fs::read(&pic2).unwrap(), b"asset-one");
    }
    rename_entry_tracked(&root, "assets/pic.bin", "assets/PicOne.bin").unwrap();
    rename_entry_tracked(&root, "assets/PicOne.bin", "assets/picone.bin").unwrap();
    rename_entry_tracked(&root, "assets/picone.bin", "assets/Pic.BIN").unwrap();
    let asset_entries = exact_dir_entries(&root.join("assets"));
    assert!(asset_entries.iter().any(|n| n == "Pic.BIN"));
    assert!(!asset_entries
        .iter()
        .any(|n| n == "picone.bin" || n == "PicOne.bin"));
    assert_eq!(fs::read(root.join("assets/Pic.BIN")).unwrap(), b"asset-one");

    // 5. Case-only folder rename updates exact disk spelling, child history, and wikilinks.
    create_note_with_content(&root, "Folder/child.md", "child v0").unwrap();
    write_note_with_history(
        &root,
        "Folder/child.md",
        "child v1",
        Some(&content_hash("child v0")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let child_id = list_note_versions(&root, "Folder/child.md")
        .unwrap()
        .note_id
        .unwrap();
    create_note_with_content(&root, "linker.md", "See [[Folder/child]]\n").unwrap();
    rename_entry_tracked(&root, "Folder", "folder").unwrap();
    let root_entries = exact_dir_entries(&root);
    assert!(root_entries.iter().any(|n| n == "folder"));
    assert!(!root_entries.iter().any(|n| n == "Folder"));
    assert_eq!(read_note(&root, "folder/child.md").unwrap(), "child v1");
    assert!(read_note(&root, "linker.md")
        .unwrap()
        .contains("[[folder/child]]"));
    clear_history_mem_cache_for_tests(&root);
    let reopened_child = list_note_versions(&root, "folder/child.md").unwrap();
    assert_eq!(reopened_child.note_id.as_deref(), Some(child_id.as_str()));
    assert_eq!(reopened_child.versions.len(), 1);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn d2_overwrite_crash_before_and_after_publication_via_subprocess_termination() {
    if let Ok(stage) = std::env::var("SW_OVERWRITE_CHILD_STAGE") {
        let target = PathBuf::from(std::env::var("SW_OVERWRITE_CHILD_TARGET").unwrap());
        let body = std::env::var("SW_OVERWRITE_CHILD_BODY").unwrap();
        let _ = write_atomic_durable_with_stage_hook(&target, body.as_bytes(), |s| {
            if s == stage {
                std::process::exit(98);
            }
        });
        return;
    }

    let root = temp_vault("proc_term_overwrite");
    let exe = std::env::current_exe().unwrap();

    // 1. Crash before replace publication: original content remains intact, temp file may be orphan on crash
    //    but destination is never torn.
    let before_target = root.join("overwrite_before.md");
    fs::write(&before_target, "original intact body\n").unwrap();
    let before_out = Command::new(&exe)
        .args([
            "--exact",
            "d2_overwrite_crash_before_and_after_publication_via_subprocess_termination",
            "--nocapture",
        ])
        .env("SW_OVERWRITE_CHILD_STAGE", "before_publish")
        .env("SW_OVERWRITE_CHILD_TARGET", &before_target)
        .env("SW_OVERWRITE_CHILD_BODY", "new replacement body\n")
        .output()
        .unwrap();
    assert_eq!(before_out.status.code(), Some(98));
    assert_eq!(
        fs::read_to_string(&before_target).unwrap(),
        "original intact body\n"
    );

    // 2. Crash right after visibility: destination holds complete new body.
    let after_target = root.join("overwrite_after.md");
    fs::write(&after_target, "old body\n").unwrap();
    let after_out = Command::new(&exe)
        .args([
            "--exact",
            "d2_overwrite_crash_before_and_after_publication_via_subprocess_termination",
            "--nocapture",
        ])
        .env("SW_OVERWRITE_CHILD_STAGE", "after_publish")
        .env("SW_OVERWRITE_CHILD_TARGET", &after_target)
        .env("SW_OVERWRITE_CHILD_BODY", "complete durable overwrite\n")
        .output()
        .unwrap();
    assert_eq!(after_out.status.code(), Some(98));
    assert_eq!(
        fs::read_to_string(&after_target).unwrap(),
        "complete durable overwrite\n"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
mod d4_windows_save_retry {
    use super::temp_vault;
    use skillweaver_lib::vault::{
        append_to_note_with_history_with_retry_hook, content_hash, create_note_with_content,
        read_note, update_history_settings, write_note_with_history_with_retry_hook,
        AppendNoteOutcome, CheckedWriteOutcome, HistoryRequirement, HistoryTrigger,
    };
    use std::fs::{self, OpenOptions};
    use std::io::{Seek, SeekFrom, Write};
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::Path;
    use std::sync::{Arc, Mutex};

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;

    fn open_no_delete_rw(path: &Path) -> fs::File {
        OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(path)
            .unwrap()
    }

    fn assert_no_swtmp_leftovers(dir: &Path) {
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".swtmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files: {leftovers:?}");
    }

    #[test]
    fn d4_control_unchanged_handle_release_succeeds_and_exhaustion_errors() {
        let root = temp_vault("d4_control");
        create_note_with_content(&root, "note.md", "base").unwrap();
        let note_path = root.join("note.md");
        let base_hash = content_hash("base");

        // 1. Release handle without modifying: save succeeds.
        let holder = Arc::new(Mutex::new(Some(open_no_delete_rw(&note_path))));
        let holder_cb = Arc::clone(&holder);
        let outcome = write_note_with_history_with_retry_hook(
            &root,
            "note.md",
            "ours",
            Some(&base_hash),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
            move |_attempt| {
                let _ = holder_cb.lock().unwrap().take();
            },
        )
        .unwrap();
        assert!(matches!(outcome, CheckedWriteOutcome::Saved { .. }));
        assert_eq!(read_note(&root, "note.md").unwrap(), "ours");
        assert_no_swtmp_leftovers(&root);

        // 2. Hold handle through retry exhaustion: returns Err and leaves bytes intact.
        let _held = open_no_delete_rw(&note_path);
        let ours_hash = content_hash("ours");
        let err = write_note_with_history_with_retry_hook(
            &root,
            "note.md",
            "exhausted",
            Some(&ours_hash),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
            |_attempt| {},
        )
        .unwrap_err();
        assert!(err.contains("rename"), "unexpected error: {err}");
        assert_eq!(read_note(&root, "note.md").unwrap(), "ours");
        assert_no_swtmp_leftovers(&root);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn d4_external_edit_during_retry_returns_conflict_and_preserves_competing_bytes() {
        for (label, enable_history, requirement, trigger) in [
            (
                "history_off_auto",
                false,
                HistoryRequirement::BestEffort,
                HistoryTrigger::AutoSave,
            ),
            (
                "history_on_auto",
                true,
                HistoryRequirement::BestEffort,
                HistoryTrigger::AutoSave,
            ),
            (
                "history_on_required_rollback",
                true,
                HistoryRequirement::RequiredRollback,
                HistoryTrigger::PreAiEdit,
            ),
        ] {
            let root = temp_vault(&format!("d4_conflict_{label}"));
            if enable_history {
                update_history_settings(&root, true, false).unwrap();
            }
            create_note_with_content(&root, "note.md", "base").unwrap();
            let note_path = root.join("note.md");
            let base_hash = content_hash("base");

            let holder = Arc::new(Mutex::new(Some(open_no_delete_rw(&note_path))));
            let holder_cb = Arc::clone(&holder);
            let outcome = write_note_with_history_with_retry_hook(
                &root,
                "note.md",
                "ours",
                Some(&base_hash),
                false,
                trigger,
                requirement,
                move |_attempt| {
                    if let Some(mut f) = holder_cb.lock().unwrap().take() {
                        f.set_len(0).unwrap();
                        f.seek(SeekFrom::Start(0)).unwrap();
                        f.write_all(b"external-change").unwrap();
                        f.sync_all().unwrap();
                    }
                },
            )
            .unwrap();

            match outcome {
                CheckedWriteOutcome::ModifiedOnDisk {
                    disk_md, disk_hash, ..
                } => {
                    assert_eq!(disk_md, "external-change", "{label}");
                    assert_eq!(disk_hash, content_hash("external-change"), "{label}");
                }
                other => panic!("{label}: expected ModifiedOnDisk, got {other:?}"),
            }
            assert_eq!(
                read_note(&root, "note.md").unwrap(),
                "external-change",
                "{label}"
            );
            assert_no_swtmp_leftovers(&root);
            let _ = fs::remove_dir_all(&root);
        }
    }

    #[test]
    fn d4_external_delete_and_mcp_append_conflict_during_retry() {
        // 1. Destination deleted during backoff must return DeletedOnDisk without recreating.
        let root = temp_vault("d4_delete_during_retry");
        create_note_with_content(&root, "note.md", "base").unwrap();
        let note_path = root.join("note.md");
        let base_hash = content_hash("base");
        let note_path_cb = note_path.clone();

        let holder = Arc::new(Mutex::new(Some(open_no_delete_rw(&note_path))));
        let holder_cb = Arc::clone(&holder);
        let outcome = write_note_with_history_with_retry_hook(
            &root,
            "note.md",
            "ours",
            Some(&base_hash),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
            move |_attempt| {
                let _ = holder_cb.lock().unwrap().take();
                let _ = fs::remove_file(&note_path_cb);
            },
        )
        .unwrap();
        assert!(matches!(outcome, CheckedWriteOutcome::DeletedOnDisk));
        assert!(!note_path.exists());
        assert_no_swtmp_leftovers(&root);
        let _ = fs::remove_dir_all(&root);

        // 2. MCP append encountering external edit during retry returns Conflict.
        let root = temp_vault("d4_mcp_append_conflict");
        update_history_settings(&root, true, false).unwrap();
        create_note_with_content(&root, "note.md", "base").unwrap();
        let note_path = root.join("note.md");
        let base_hash = content_hash("base");

        let holder = Arc::new(Mutex::new(Some(open_no_delete_rw(&note_path))));
        let holder_cb = Arc::clone(&holder);
        let outcome = append_to_note_with_history_with_retry_hook(
            &root,
            "note.md",
            "agent-addition",
            Some(&base_hash),
            move |_attempt| {
                if let Some(mut f) = holder_cb.lock().unwrap().take() {
                    f.set_len(0).unwrap();
                    f.seek(SeekFrom::Start(0)).unwrap();
                    f.write_all(b"external-change").unwrap();
                    f.sync_all().unwrap();
                }
            },
        )
        .unwrap();
        assert!(matches!(outcome, AppendNoteOutcome::Conflict));
        assert_eq!(read_note(&root, "note.md").unwrap(), "external-change");
        assert_no_swtmp_leftovers(&root);
        let _ = fs::remove_dir_all(&root);
    }
}
