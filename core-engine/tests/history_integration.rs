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
use skillweaver_lib::mcp::{handle_jsonrpc_line, handle_jsonrpc_line_with_options, McpOptions};
use skillweaver_lib::vault::{
    acquire_vault_write_lock, begin_journal_op_locked, capture_pre_write_locked,
    capture_pre_write_locked_at, clear_history_mem_cache_for_tests, content_hash,
    create_note_with_content, delete_entry, delete_entry_with_options, get_history_settings,
    hash_note_streaming, history_dir_for_root, list_deleted_notes, list_note_versions,
    list_recoverable_notes_with_limits, list_versions_by_note_id, mark_paths_deleted_on_disk,
    notify_vault_fs_changes, purge_note_history, purge_vault_history, read_note,
    read_version_content, reconcile_deleted_entries_if_present,
    record_external_reload_baseline_detailed, rename_entry_tracked, restore_history_version,
    restore_history_version_checked, restore_history_version_with_limits, search_vault,
    snapshot_vault, update_history_settings, write_note_with_history, CaptureOutcome,
    CheckedWriteOutcome, ExternalReloadOutcome, HistoryRequirement, HistoryRetentionLimits,
    HistoryTrigger, PendingJournalOp, MAX_SNAPSHOTS_PER_NOTE,
};
use skillweaver_lib::watcher::should_ignore_rel_path;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn temp_vault(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "skillweaver_history_{name}_{}_{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

#[test]
fn hash_note_streaming_matches_content_hash_across_sizes_and_rejects_escape() {
    let root = temp_vault("stream_hash");
    create_note_with_content(&root, "empty.md", "").unwrap();
    assert_eq!(
        hash_note_streaming(&root, "empty.md").unwrap(),
        content_hash("")
    );

    let big = format!(
        "Header\r\n{}\nUnicode: \u{2728}\r\n",
        "line-chunk-0123456789\r\n".repeat(2500)
    );
    assert!(big.len() > 40_000);
    create_note_with_content(&root, "big.md", &big).unwrap();
    assert_eq!(
        hash_note_streaming(&root, "big.md").unwrap(),
        content_hash(&big)
    );

    assert!(hash_note_streaming(&root, "../outside.md").is_err());
    assert!(hash_note_streaming(&root, "missing.md").is_err());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn history_round_trip_corrupt_tail_malformed_len_and_unsupported_version() {
    let root = temp_vault("pack_codec");
    update_history_settings(&root, true, false).unwrap();
    let body_crlf = "# Title\r\nLine two\r\n\u{03B1} + \u{03B2}\r\n";
    let body_lf = "# Title\nLine two edited\n";

    create_note_with_content(&root, "crlf.md", body_crlf).unwrap();
    let h0 = content_hash(body_crlf);
    write_note_with_history(
        &root,
        "crlf.md",
        body_lf,
        Some(&h0),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let h1 = content_hash(body_lf);
    write_note_with_history(
        &root,
        "crlf.md",
        "# Title\nLine three\n",
        Some(&h1),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let list = list_note_versions(&root, "crlf.md").unwrap();
    assert_eq!(list.versions.len(), 2);
    let note_id = list.note_id.clone().unwrap();
    let oldest_id = list.versions.last().unwrap().record_id;
    let snap = read_version_content(&root, &note_id, oldest_id).unwrap();
    assert_eq!(snap.content, body_crlf);

    // 1. Corrupt trailing bytes (truncated append) -> valid prefix recovered + warning.
    let pack_path = history_dir_for_root(&root).join(format!("{note_id}.swhst"));
    {
        let mut f = OpenOptions::new().append(true).open(&pack_path).unwrap();
        f.write_all(&[0x12, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef])
            .unwrap();
    }
    let recovered = list_note_versions(&root, "crlf.md").unwrap();
    assert_eq!(recovered.versions.len(), 2);
    assert!(recovered.warning.is_some());

    // Subsequent write truncates/compacts cleanly over the bad tail.
    let h2 = content_hash("# Title\nLine three\n");
    write_note_with_history(
        &root,
        "crlf.md",
        "# Title\nLine four\n",
        Some(&h2),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let clean_after = list_note_versions(&root, "crlf.md").unwrap();
    assert_eq!(clean_after.versions.len(), 3);
    assert!(clean_after.warning.is_none());

    // 2. Malformed huge record_body_len at tail is rejected without OOM/panic.
    {
        let mut f = OpenOptions::new().append(true).open(&pack_path).unwrap();
        f.write_all(&u32::MAX.to_le_bytes()).unwrap();
        f.write_all(&[1, 2, 3, 4]).unwrap();
    }
    let huge_len_res = list_note_versions(&root, "crlf.md").unwrap();
    assert_eq!(huge_len_res.versions.len(), 3);
    assert!(huge_len_res.warning.is_some());

    // 3. Unsupported future pack version is never rewritten or clobbered.
    let mut raw_pack = fs::read(&pack_path).unwrap();
    raw_pack[8..10].copy_from_slice(&99u16.to_le_bytes());
    let header_csum = (fnv1a_64(&raw_pack[0..20]) & 0xffff_ffff) as u32;
    raw_pack[20..24].copy_from_slice(&header_csum.to_le_bytes());
    fs::write(&pack_path, &raw_pack).unwrap();

    let unsupported_list = list_note_versions(&root, "crlf.md").unwrap();
    assert!(unsupported_list.versions.is_empty());
    assert!(unsupported_list
        .warning
        .as_deref()
        .is_some_and(|w| w.contains("version 99")));
    assert_eq!(fs::read(&pack_path).unwrap(), raw_pack);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn history_coalescing_dedup_failure_modes_and_caps() {
    let root = temp_vault("coalesce_caps");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "doc.md", "v0").unwrap();

    // Consecutive AutoSave within 3 minutes coalesces and keeps v0 baseline.
    let mut prev_hash = content_hash("v0");
    for step in ["v1", "v2", "v3"] {
        match write_note_with_history(
            &root,
            "doc.md",
            step,
            Some(&prev_hash),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => prev_hash = content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        }
    }
    let list_auto = list_note_versions(&root, "doc.md").unwrap();
    assert_eq!(list_auto.versions.len(), 1);
    let note_id = list_auto.note_id.clone().unwrap();
    assert_eq!(
        read_version_content(&root, &note_id, list_auto.versions[0].record_id)
            .unwrap()
            .content,
        "v0"
    );

    // Source change (ManualSave) starts a new checkpoint, and repeating identical bytes ("v0") dedups.
    write_note_with_history(
        &root,
        "doc.md",
        "v0",
        Some(&prev_hash),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    write_note_with_history(
        &root,
        "doc.md",
        "v4",
        Some(&content_hash("v0")),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    )
    .unwrap();

    // Under V1, saving "v0" again as PreAiEdit collapses the earlier "v0" row and preserves PreAiEdit.
    let list_dedup = list_note_versions(&root, "doc.md").unwrap();
    assert_eq!(list_dedup.versions.len(), 2);
    assert_eq!(list_dedup.versions[0].trigger, HistoryTrigger::PreAiEdit);
    assert!(!list_dedup.versions[0].deduplicated);
    assert_eq!(
        read_version_content(&root, &note_id, list_dedup.versions[0].record_id)
            .unwrap()
            .content,
        "v0"
    );

    // When history is disabled: ordinary BestEffort save succeeds, RequiredRollback aborts before write.
    update_history_settings(&root, false, false).unwrap();
    let h_v4 = content_hash("v4");
    assert!(matches!(
        write_note_with_history(
            &root,
            "doc.md",
            "v5-best-effort",
            Some(&h_v4),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap(),
        CheckedWriteOutcome::Saved { .. }
    ));
    assert_eq!(read_note(&root, "doc.md").unwrap(), "v5-best-effort");

    let h_v5 = content_hash("v5-best-effort");
    assert!(write_note_with_history(
        &root,
        "doc.md",
        "should-not-write",
        Some(&h_v5),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    )
    .is_err());
    assert_eq!(read_note(&root, "doc.md").unwrap(), "v5-best-effort");

    // Re-enable and verify tight caps follow gap-based eviction with fixed timestamps.
    update_history_settings(&root, true, false).unwrap();
    let tight_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 4,
        max_bytes_per_note: 4096,
        max_vault_bytes: 8192,
        tombstone_retention_ms: 1000,
        coalesce_window_ms: 0,
    };
    let base_ts: u64 = 1_000_000_000;

    // Case (a): ManualSave has a long gap (60,000 ms) while AutoSaves are close together (100 ms);
    // both ManualSave and PreAiEdit stay.
    create_note_with_content(&root, "caps_keep.md", "seed").unwrap();
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_keep.md",
            "m-base",
            &content_hash("m-base-next"),
            HistoryTrigger::ManualSave,
            tight_limits,
            base_ts,
        )
        .unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_keep.md",
            "ai-base",
            &content_hash("ai-base-next"),
            HistoryTrigger::PreAiEdit,
            tight_limits,
            base_ts + 60_000,
        )
        .unwrap();
        for i in 0..5u64 {
            let txt = format!("auto-snap-{i}");
            let _ = capture_pre_write_locked_at(
                &root,
                &lock,
                "caps_keep.md",
                &txt,
                &content_hash(&txt),
                HistoryTrigger::AutoSave,
                tight_limits,
                base_ts + 60_100 + i * 100,
            )
            .unwrap();
        }
        // Oversized snapshot (> max_bytes_per_note) must report SkippedOverCap without exceeding cap.
        let huge = "x".repeat(5000);
        let over = capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_keep.md",
            &huge,
            &content_hash(&huge),
            HistoryTrigger::AutoSave,
            tight_limits,
            base_ts + 61_000,
        )
        .unwrap();
        assert!(matches!(over, CaptureOutcome::SkippedOverCap(_)));
    }
    let after_keep = list_note_versions(&root, "caps_keep.md").unwrap();
    assert!(after_keep.versions.len() <= 4);
    assert!(after_keep
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::ManualSave));
    assert!(after_keep
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::PreAiEdit));

    // Case (b): ManualSave has the shortest gap (10 ms) while AutoSaves are far apart (10,000 ms);
    // ManualSave is evicted and PreAiEdit stays.
    create_note_with_content(&root, "caps_drop.md", "seed").unwrap();
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_drop.md",
            "m-base",
            &content_hash("m-base-next"),
            HistoryTrigger::ManualSave,
            tight_limits,
            base_ts,
        )
        .unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_drop.md",
            "ai-base",
            &content_hash("ai-base-next"),
            HistoryTrigger::PreAiEdit,
            tight_limits,
            base_ts + 10,
        )
        .unwrap();
        for i in 0..5u64 {
            let txt = format!("auto-snap-{i}");
            let _ = capture_pre_write_locked_at(
                &root,
                &lock,
                "caps_drop.md",
                &txt,
                &content_hash(&txt),
                HistoryTrigger::AutoSave,
                tight_limits,
                base_ts + 10_000 + i * 10_000,
            )
            .unwrap();
        }
        // Oversized snapshot (> max_bytes_per_note) must report SkippedOverCap without exceeding cap.
        let huge = "x".repeat(5000);
        let over = capture_pre_write_locked_at(
            &root,
            &lock,
            "caps_drop.md",
            &huge,
            &content_hash(&huge),
            HistoryTrigger::AutoSave,
            tight_limits,
            base_ts + 70_000,
        )
        .unwrap();
        assert!(matches!(over, CaptureOutcome::SkippedOverCap(_)));
    }
    let after_drop = list_note_versions(&root, "caps_drop.md").unwrap();
    assert!(after_drop.versions.len() <= 4);
    assert!(!after_drop
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::ManualSave));
    assert!(after_drop
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::PreAiEdit));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn history_lifecycle_rename_delete_restore_git_isolation_and_mcp_concurrency() {
    let root = temp_vault("lifecycle");

    // Before opting in, history defaults to disabled (QA-11) and no packs exist.
    assert!(!history_dir_for_root(&root).exists());
    let cfg0 = get_history_settings(&root).unwrap();
    assert!(!cfg0.enabled);
    assert!(!cfg0.share_in_git);
    assert!(cfg0.warning.is_none());
    update_history_settings(&root, true, false).unwrap();

    create_note_with_content(&root, "alpha.md", "# Alpha v1\nLink [[beta]].\n").unwrap();
    create_note_with_content(&root, "beta.md", "# Beta\n").unwrap();

    write_note_with_history(
        &root,
        "alpha.md",
        "# Alpha v2\nLink [[beta]].\n",
        Some(&content_hash("# Alpha v1\nLink [[beta]].\n")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let gitignore_path = history_dir_for_root(&root).join(".gitignore");
    assert!(gitignore_path.is_file());
    assert!(fs::read_to_string(&gitignore_path)
        .unwrap()
        .contains("\n*\n"));

    // Toggle share_in_git updates only managed .gitignore.
    update_history_settings(&root, true, true).unwrap();
    assert!(!fs::read_to_string(&gitignore_path)
        .unwrap()
        .contains("\n*\n"));
    update_history_settings(&root, true, false).unwrap();
    assert!(fs::read_to_string(&gitignore_path)
        .unwrap()
        .contains("\n*\n"));

    let alpha_id = list_note_versions(&root, "alpha.md")
        .unwrap()
        .note_id
        .unwrap();

    // Rename beta.md -> sub/gamma.md updates lookup for gamma AND captures WikilinkRewrite on alpha.
    rename_entry_tracked(&root, "beta.md", "sub/gamma.md").unwrap();
    assert!(read_note(&root, "alpha.md")
        .unwrap()
        .contains("[[sub/gamma]]"));
    let alpha_versions = list_note_versions(&root, "alpha.md").unwrap();
    assert_eq!(alpha_versions.note_id.as_deref(), Some(alpha_id.as_str()));
    assert_eq!(
        alpha_versions.versions[0].trigger,
        HistoryTrigger::WikilinkRewrite
    );

    // Rename alpha.md -> moved/alpha.md preserves note_id.
    rename_entry_tracked(&root, "alpha.md", "moved/alpha.md").unwrap();
    let moved_versions = list_note_versions(&root, "moved/alpha.md").unwrap();
    assert_eq!(moved_versions.note_id.as_deref(), Some(alpha_id.as_str()));

    // Restore stale hash must fail; valid hash restores byte-for-byte and adds PreRestore checkpoint.
    let target_rec = moved_versions.versions.last().unwrap().record_id;
    assert!(restore_history_version(
        &root,
        &alpha_id,
        target_rec,
        "moved/alpha.md",
        Some("0000000000000000"),
    )
    .is_err());

    let cur_hash = content_hash(&read_note(&root, "moved/alpha.md").unwrap());
    let restored = restore_history_version(
        &root,
        &alpha_id,
        target_rec,
        "moved/alpha.md",
        Some(&cur_hash),
    )
    .unwrap();
    assert!(!restored.created_new);
    assert_eq!(
        read_note(&root, "moved/alpha.md").unwrap(),
        "# Alpha v1\nLink [[beta]].\n"
    );

    // Delete moved/alpha.md -> creates tombstone; creating new file at same path gets fresh ID.
    delete_entry(&root, "moved/alpha.md").unwrap();
    let deleted_list = list_deleted_notes(&root).unwrap();
    assert!(deleted_list.iter().any(|d| d.note_id == alpha_id));

    create_note_with_content(&root, "moved/alpha.md", "# Brand New Alpha\n").unwrap();
    write_note_with_history(
        &root,
        "moved/alpha.md",
        "# Brand New Alpha v2\n",
        Some(&content_hash("# Brand New Alpha\n")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let new_id = list_note_versions(&root, "moved/alpha.md")
        .unwrap()
        .note_id
        .unwrap();
    assert_ne!(new_id, alpha_id);

    // Restoring deleted alpha_id to occupied path must be refused; in-place (create_only=false)
    // must also refuse recreating missing target; explicit create_only=true succeeds at new path.
    // Under V1, PreDelete deduplicated the restored "# Alpha v1" row to a newer record_id.
    let deleted_versions = list_versions_by_note_id(&root, &alpha_id).unwrap();
    let recover_rec = deleted_versions
        .iter()
        .find(|v| {
            read_version_content(&root, &alpha_id, v.record_id)
                .unwrap()
                .content
                == "# Alpha v1\nLink [[beta]].\n"
        })
        .unwrap()
        .record_id;
    assert!(
        restore_history_version(&root, &alpha_id, recover_rec, "moved/alpha.md", None).is_err()
    );
    assert!(restore_history_version(
        &root,
        &alpha_id,
        recover_rec,
        "recovered/alpha-restored.md",
        None,
    )
    .is_err());
    let recovered_new = restore_history_version_checked(
        &root,
        &alpha_id,
        recover_rec,
        "recovered/alpha-restored.md",
        None,
        true,
        HistoryRetentionLimits::default(),
    )
    .unwrap();
    assert!(recovered_new.created_new);
    assert_eq!(
        read_note(&root, "recovered/alpha-restored.md").unwrap(),
        "# Alpha v1\nLink [[beta]].\n"
    );

    // Journal reconciliation for interrupted rename.
    fs::rename(
        root.join("recovered/alpha-restored.md"),
        root.join("recovered/alpha-reconciled.md"),
    )
    .unwrap();
    write_note_with_history(
        &root,
        "recovered/alpha-reconciled.md",
        "seed",
        None,
        true,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    fs::rename(
        root.join("recovered/alpha-reconciled.md"),
        root.join("recovered/alpha-final.md"),
    )
    .unwrap();
    {
        let _lock = acquire_vault_write_lock(&root).unwrap();
        begin_journal_op_locked(
            &root,
            &PendingJournalOp::Rename {
                pairs: vec![(
                    "recovered/alpha-reconciled.md".to_string(),
                    "recovered/alpha-final.md".to_string(),
                )],
                recorded_at_ms: 1_700_000_000_000,
            },
        )
        .unwrap();
    }
    let reconciled_hist = list_note_versions(&root, "recovered/alpha-final.md").unwrap();
    assert_eq!(reconciled_hist.versions.len(), 1);

    // Watcher, sidebar, BM25 search, and MCP read tools must ignore .skillweaver/history/.
    assert!(should_ignore_rel_path(".skillweaver/history/index.json"));
    let snap = snapshot_vault(&root, None).unwrap();
    assert!(!snap
        .pages
        .iter()
        .any(|p| p.rel_path.contains(".skillweaver")));
    let hits = search_vault(&root, "SWHST001", None, 10).unwrap();
    assert!(hits.is_empty());

    let mcp_read = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": "read_note", "arguments": { "rel_path": ".skillweaver/history/index.json" } }
    });
    let mcp_resp: Value =
        serde_json::from_str(&handle_jsonrpc_line(&root, &mcp_read.to_string()).unwrap()).unwrap();
    assert_eq!(mcp_resp["result"]["isError"], true);

    // Concurrent MCP writer and app writer serialize cleanly.
    create_note_with_content(&root, "shared.md", "Base").unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let r1 = root.clone();
    let b1 = Arc::clone(&barrier);
    let t_app = std::thread::spawn(move || {
        b1.wait();
        for i in 0..8 {
            let _ = write_note_with_history(
                &r1,
                "shared.md",
                &format!("App write {i}"),
                None,
                true,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap();
        }
    });

    let r2 = root.clone();
    let b2 = Arc::clone(&barrier);
    let t_mcp = std::thread::spawn(move || {
        let opts = McpOptions { read_only: false };
        b2.wait();
        for i in 0..8 {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 100 + i,
                "method": "tools/call",
                "params": {
                    "name": "append_to_note",
                    "arguments": {
                        "rel_path": "shared.md",
                        "content": format!("MCP line {i}")
                    }
                }
            });
            let resp: Value = serde_json::from_str(
                &handle_jsonrpc_line_with_options(&r2, &req.to_string(), opts).unwrap(),
            )
            .unwrap();
            assert_eq!(resp["result"]["isError"], false);
        }
    });
    t_app.join().unwrap();
    t_mcp.join().unwrap();

    let shared_hist = list_note_versions(&root, "shared.md").unwrap();
    assert_eq!(shared_hist.versions.len(), MAX_SNAPSHOTS_PER_NOTE);
    assert!(shared_hist
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::McpWrite));
    assert!(shared_hist
        .versions
        .iter()
        .any(|v| v.trigger == HistoryTrigger::ManualSave));

    // Purge per-note and purge vault.
    let shared_id = shared_hist.note_id.unwrap();
    let p_note = purge_note_history(&root, &shared_id).unwrap();
    assert_eq!(p_note.removed_packs, 1);
    assert!(list_versions_by_note_id(&root, &shared_id)
        .unwrap()
        .is_empty());

    let p_vault = purge_vault_history(&root).unwrap();
    assert!(p_vault.removed_packs >= 1);
    assert!(list_deleted_notes(&root).unwrap().is_empty());

    // Expired tombstone (>30 days) is pruned when vault maintenance runs.
    let old_limits = HistoryRetentionLimits {
        tombstone_retention_ms: 0,
        ..HistoryRetentionLimits::default()
    };
    let _ = list_recoverable_notes_with_limits(&root, old_limits).unwrap();
    let _ = restore_history_version_with_limits;

    let _ = fs::remove_dir_all(&root);
}

fn total_pack_bytes(root: &std::path::Path) -> u64 {
    let dir = history_dir_for_root(root);
    let Ok(rd) = fs::read_dir(&dir) else {
        return 0;
    };
    let mut sum = 0u64;
    for entry in rd.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("swhst") {
            sum += fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        }
    }
    sum
}

fn percentile_ms(samples: &mut [f64]) -> (f64, f64) {
    samples.sort_by(|a, b| a.total_cmp(b));
    let med = samples[samples.len() / 2];
    let p95 = samples[(samples.len() * 95) / 100];
    (med, p95)
}

#[test]
fn history_bench_autosave_overhead() {
    // Vault 1: history disabled (20 sequential saves, 0 snapshots, 0 pack bytes).
    let root_disabled = temp_vault("bench_disabled");
    create_note_with_content(&root_disabled, "bench.md", "# Benchmark\n\nSeed\n").unwrap();
    let mut hash_dis = content_hash("# Benchmark\n\nSeed\n");
    let mut disabled_ms = Vec::new();
    for i in 1..=20 {
        let body = format!("# Benchmark\n\nDisabled {i}\n");
        let t = Instant::now();
        match write_note_with_history(
            &root_disabled,
            "bench.md",
            &body,
            Some(&hash_dis),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => hash_dis = content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        }
        disabled_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    assert_eq!(
        list_note_versions(&root_disabled, "bench.md")
            .unwrap()
            .versions
            .len(),
        0
    );
    assert_eq!(total_pack_bytes(&root_disabled), 0);

    // Vault 2: warm coalesced autosaves (1 baseline snapshot, constant pack bytes across 20 edits)
    // plus isolated capture_pre_write_locked < 0.5 ms median verification.
    let root_coalesced = temp_vault("bench_coalesced");
    update_history_settings(&root_coalesced, true, false).unwrap();
    create_note_with_content(&root_coalesced, "bench.md", "# Benchmark\n\nSeed\n").unwrap();
    let mut hash_coa = content_hash("# Benchmark\n\nSeed\n");
    match write_note_with_history(
        &root_coalesced,
        "bench.md",
        "# Benchmark\n\nEdit 0\n",
        Some(&hash_coa),
        false,
        HistoryTrigger::AutoSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap()
    {
        CheckedWriteOutcome::Saved { content_hash, .. } => hash_coa = content_hash,
        other => panic!("unexpected outcome: {other:?}"),
    }
    let bytes_before_coalesce = total_pack_bytes(&root_coalesced);
    assert!(bytes_before_coalesce > 0);
    assert_eq!(
        list_note_versions(&root_coalesced, "bench.md")
            .unwrap()
            .versions
            .len(),
        1
    );

    let mut coalesced_ms = Vec::new();
    for i in 1..=20 {
        let body = format!("# Benchmark\n\nEdit {i}\n");
        let t = Instant::now();
        match write_note_with_history(
            &root_coalesced,
            "bench.md",
            &body,
            Some(&hash_coa),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => hash_coa = content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        }
        coalesced_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    assert_eq!(
        list_note_versions(&root_coalesced, "bench.md")
            .unwrap()
            .versions
            .len(),
        1
    );
    assert_eq!(total_pack_bytes(&root_coalesced), bytes_before_coalesce);

    for i in 21..=23 {
        let next = format!("# Benchmark\n\nEdit {i}\n");
        let next_hash = content_hash(&next);
        let lock = acquire_vault_write_lock(&root_coalesced).unwrap();
        let outcome = capture_pre_write_locked(
            &root_coalesced,
            &lock,
            "bench.md",
            &format!("# Benchmark\n\nEdit {}\n", i - 1),
            &next_hash,
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits::default(),
        )
        .unwrap();
        assert!(matches!(outcome, CaptureOutcome::Coalesced));
    }

    let mut isolated_ms = Vec::new();
    for i in 24..=48 {
        let next = format!("# Benchmark\n\nEdit {i}\n");
        let next_hash = content_hash(&next);
        let t = Instant::now();
        {
            let lock = acquire_vault_write_lock(&root_coalesced).unwrap();
            let outcome = capture_pre_write_locked(
                &root_coalesced,
                &lock,
                "bench.md",
                &format!("# Benchmark\n\nEdit {}\n", i - 1),
                &next_hash,
                HistoryTrigger::AutoSave,
                HistoryRetentionLimits::default(),
            )
            .unwrap();
            assert!(matches!(outcome, CaptureOutcome::Coalesced));
        }
        isolated_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }

    // Vault 3: explicit new checkpoints (15 ManualSave writes -> capped at MAX_SNAPSHOTS_PER_NOTE = 10).
    let root_cp = temp_vault("bench_checkpoint");
    update_history_settings(&root_cp, true, false).unwrap();
    create_note_with_content(&root_cp, "bench.md", "# Benchmark\n\nCP 0\n").unwrap();
    let mut hash_cp = content_hash("# Benchmark\n\nCP 0\n");
    let mut checkpoint_ms = Vec::new();
    for i in 1..=15 {
        let body = format!("# Benchmark\n\nCP {i}\n");
        let t = Instant::now();
        match write_note_with_history(
            &root_cp,
            "bench.md",
            &body,
            Some(&hash_cp),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => hash_cp = content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        }
        checkpoint_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    assert_eq!(
        list_note_versions(&root_cp, "bench.md")
            .unwrap()
            .versions
            .len(),
        MAX_SNAPSHOTS_PER_NOTE
    );
    assert!(total_pack_bytes(&root_cp) > bytes_before_coalesce);

    // Vault 4: compaction benchmark (cap=4, coalesce=0 -> stays bounded at 4 snapshots).
    let root_compact = temp_vault("bench_compact");
    update_history_settings(&root_compact, true, false).unwrap();
    create_note_with_content(&root_compact, "bench.md", "# Compact\n\nSeed\n").unwrap();
    let compact_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 4,
        coalesce_window_ms: 0,
        ..HistoryRetentionLimits::default()
    };
    let mut compact_ms = Vec::new();
    for i in 0..10 {
        let body = format!("compact-snap-{i:02}");
        let t = Instant::now();
        {
            let lock = acquire_vault_write_lock(&root_compact).unwrap();
            let outcome = capture_pre_write_locked(
                &root_compact,
                &lock,
                "bench.md",
                &body,
                &content_hash(&body),
                HistoryTrigger::AutoSave,
                compact_limits,
            )
            .unwrap();
            assert!(matches!(outcome, CaptureOutcome::Captured { .. }));
        }
        compact_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    assert_eq!(
        list_note_versions(&root_compact, "bench.md")
            .unwrap()
            .versions
            .len(),
        4
    );
    assert!(total_pack_bytes(&root_compact) > 0);

    let (med_dis, p95_dis) = percentile_ms(&mut disabled_ms);
    let (med_coa, p95_coa) = percentile_ms(&mut coalesced_ms);
    let (med_cp, p95_cp) = percentile_ms(&mut checkpoint_ms);
    let (med_cmp, p95_cmp) = percentile_ms(&mut compact_ms);
    let (med_isolated, p95_isolated) = percentile_ms(&mut isolated_ms);

    eprintln!(
        "HISTORY_BENCH disabled=(med={med_dis:.3},p95={p95_dis:.3}) coalesced=(med={med_coa:.3},p95={p95_coa:.3}) checkpoint=(med={med_cp:.3},p95={p95_cp:.3}) compaction=(med={med_cmp:.3},p95={p95_cmp:.3}) isolated_coalesced=(med={med_isolated:.3},p95={p95_isolated:.3})"
    );

    let _ = fs::remove_dir_all(&root_disabled);
    let _ = fs::remove_dir_all(&root_coalesced);
    let _ = fs::remove_dir_all(&root_cp);
    let _ = fs::remove_dir_all(&root_compact);
}

#[ignore = "Isolated wall-clock timing gate sensitive to concurrent builds/parallel tests; run with --ignored --test-threads=1"]
#[test]
fn history_bench_autosave_overhead_timing_gate() {
    let root_coalesced = temp_vault("bench_timing_gate");
    update_history_settings(&root_coalesced, true, false).unwrap();
    create_note_with_content(&root_coalesced, "bench.md", "# Benchmark\n\nEdit 0\n").unwrap();
    let mut hash_coa = content_hash("# Benchmark\n\nEdit 0\n");

    let first = write_note_with_history(
        &root_coalesced,
        "bench.md",
        "# Benchmark\n\nEdit 1\n",
        Some(&hash_coa),
        false,
        HistoryTrigger::AutoSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    match first {
        CheckedWriteOutcome::Saved { content_hash, .. } => hash_coa = content_hash,
        other => panic!("unexpected outcome: {other:?}"),
    }
    let _ = hash_coa;

    for i in 2..=6 {
        let next = format!("# Benchmark\n\nEdit {i}\n");
        let next_hash = content_hash(&next);
        let lock = acquire_vault_write_lock(&root_coalesced).unwrap();
        let outcome = capture_pre_write_locked(
            &root_coalesced,
            &lock,
            "bench.md",
            &format!("# Benchmark\n\nEdit {}\n", i - 1),
            &next_hash,
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits::default(),
        )
        .unwrap();
        assert!(matches!(outcome, CaptureOutcome::Coalesced));
    }

    let mut lock_ms = Vec::new();
    let mut capture_ms = Vec::new();
    let mut combined_ms = Vec::new();
    for i in 7..=46 {
        let next = format!("# Benchmark\n\nEdit {i}\n");
        let next_hash = content_hash(&next);
        let t_total = Instant::now();
        let t_lock = Instant::now();
        let lock = acquire_vault_write_lock(&root_coalesced).unwrap();
        let lock_elapsed = t_lock.elapsed().as_secs_f64() * 1000.0;
        let t_cap = Instant::now();
        let outcome = capture_pre_write_locked(
            &root_coalesced,
            &lock,
            "bench.md",
            &format!("# Benchmark\n\nEdit {}\n", i - 1),
            &next_hash,
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits::default(),
        )
        .unwrap();
        let cap_elapsed = t_cap.elapsed().as_secs_f64() * 1000.0;
        assert!(matches!(outcome, CaptureOutcome::Coalesced));
        drop(lock);
        combined_ms.push(t_total.elapsed().as_secs_f64() * 1000.0);
        lock_ms.push(lock_elapsed);
        capture_ms.push(cap_elapsed);
    }

    let (med_lock, p95_lock) = percentile_ms(&mut lock_ms);
    let (med_cap, p95_cap) = percentile_ms(&mut capture_ms);
    let (med_comb, p95_comb) = percentile_ms(&mut combined_ms);
    eprintln!(
        "HISTORY_TIMING_GATE lock=(med={med_lock:.3},p95={p95_lock:.3}) capture=(med={med_cap:.3},p95={p95_cap:.3}) combined=(med={med_comb:.3},p95={p95_comb:.3})"
    );
    assert!(
        med_comb < 0.5,
        "isolated warm coalesced history overhead exceeded 0.5 ms target: {med_comb:.3} ms"
    );

    let _ = fs::remove_dir_all(&root_coalesced);
}

#[test]
fn qa02_restore_guards_against_missing_hash_stale_hash_external_delete_and_occupied_create_only() {
    let root = temp_vault("qa02_restore_guards");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "v1 baseline").unwrap();
    write_note_with_history(
        &root,
        "note.md",
        "v2 modified",
        Some(&content_hash("v1 baseline")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let list = list_note_versions(&root, "note.md").unwrap();
    let note_id = list.note_id.unwrap();
    let v1_id = list.versions.last().unwrap().record_id;
    let limits = HistoryRetentionLimits::default();

    // 1. Active in-place restore rejects missing expected_current_hash and stale hash.
    assert!(restore_history_version_checked(
        &root, &note_id, v1_id, "note.md", None, false, limits
    )
    .is_err());
    assert!(restore_history_version_checked(
        &root,
        &note_id,
        v1_id,
        "note.md",
        Some(&content_hash("wrong-hash")),
        false,
        limits,
    )
    .is_err());
    assert_eq!(read_note(&root, "note.md").unwrap(), "v2 modified");

    // 2. Active restore refuses both None hash and stale/old hash if note.md was externally deleted.
    fs::remove_file(root.join("note.md")).unwrap();
    assert!(restore_history_version_checked(
        &root, &note_id, v1_id, "note.md", None, false, limits
    )
    .is_err());
    assert!(restore_history_version_checked(
        &root,
        &note_id,
        v1_id,
        "note.md",
        Some(&content_hash("v2 modified")),
        false,
        limits,
    )
    .is_err());
    assert!(!root.join("note.md").exists());

    // 3. Deleted note create_only=true succeeds into an unoccupied path and refuses occupied path.
    create_note_with_content(&root, "occupied.md", "existing content").unwrap();
    assert!(restore_history_version_checked(
        &root,
        &note_id,
        v1_id,
        "occupied.md",
        None,
        true,
        limits,
    )
    .is_err());
    assert_eq!(read_note(&root, "occupied.md").unwrap(), "existing content");

    let created = restore_history_version_checked(
        &root,
        &note_id,
        v1_id,
        "recovered-copy.md",
        None,
        true,
        limits,
    )
    .unwrap();
    assert_eq!(created.rel_path, "recovered-copy.md");
    assert_eq!(
        read_note(&root, "recovered-copy.md").unwrap(),
        "v1 baseline"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa04_case_folding_unicode_and_external_delete_resurrection_lineage() {
    let root = temp_vault("qa04_lineage");
    update_history_settings(&root, true, false).unwrap();

    // 1. External delete on disk closes active entry cleanly and subsequent recreate gets a new note_id.
    create_note_with_content(&root, "ephemeral.md", "first life v1").unwrap();
    write_note_with_history(
        &root,
        "ephemeral.md",
        "first life v2",
        Some(&content_hash("first life v1")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let old_list = list_note_versions(&root, "ephemeral.md").unwrap();
    let old_id = old_list.note_id.unwrap();

    fs::remove_file(root.join("ephemeral.md")).unwrap();
    notify_vault_fs_changes(&root, true, &["ephemeral.md".to_string()]);
    mark_paths_deleted_on_disk(&root, &["ephemeral.md".to_string()]).unwrap();
    let deleted = list_deleted_notes(&root).unwrap();
    assert!(deleted.iter().any(|d| d.note_id == old_id));

    // Recreate same path on disk directly -> reconciles as new active entry after save.
    fs::write(root.join("ephemeral.md"), "second life v1").unwrap();
    reconcile_deleted_entries_if_present(&root).unwrap();
    write_note_with_history(
        &root,
        "ephemeral.md",
        "second life v2",
        Some(&content_hash("second life v1")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let new_list = list_note_versions(&root, "ephemeral.md").unwrap();
    let new_id = new_list.note_id.unwrap();
    assert_ne!(new_id, old_id);
    assert_eq!(new_list.versions.len(), 1);
    assert_eq!(
        read_version_content(&root, &new_id, new_list.versions[0].record_id)
            .unwrap()
            .content,
        "second life v1"
    );
    assert_eq!(list_versions_by_note_id(&root, &old_id).unwrap().len(), 1);

    // 2. Unicode case-folding ("\u{00C9}cole.md" vs "\u{00E9}cole.md") shares one lineage on case-insensitive dirs.
    create_note_with_content(&root, "\u{00C9}cole.md", "bonjour 1").unwrap();
    write_note_with_history(
        &root,
        "\u{00C9}cole.md",
        "bonjour 2",
        Some(&content_hash("bonjour 1")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    if root.join("\u{00E9}cole.md").exists() {
        write_note_with_history(
            &root,
            "\u{00E9}cole.md",
            "bonjour 3",
            Some(&content_hash("bonjour 2")),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        let l_upper = list_note_versions(&root, "\u{00C9}cole.md").unwrap();
        let l_lower = list_note_versions(&root, "\u{00E9}cole.md").unwrap();
        assert_eq!(l_upper.note_id, l_lower.note_id);
        assert_eq!(l_lower.versions.len(), 2);
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa05_non_utf8_note_fails_closed_for_required_rollback_and_warns_best_effort() {
    let root = temp_vault("qa05_non_utf8");
    update_history_settings(&root, true, false).unwrap();
    let raw_path = root.join("binary.md");
    let bad_bytes = [0xFFu8, 0xFE, 0x41, 0x00];
    fs::write(&raw_path, bad_bytes).unwrap();

    // RequiredRollback fails closed before touching disk.
    let rollback_res = write_note_with_history(
        &root,
        "binary.md",
        "overwritten text",
        None,
        true,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    );
    assert!(rollback_res.is_err());
    assert_eq!(fs::read(&raw_path).unwrap(), bad_bytes);

    // BestEffort succeeds with a history_warning explaining why backup failed.
    let best_res = write_note_with_history(
        &root,
        "binary.md",
        "clean utf8 replacement",
        None,
        true,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    match best_res {
        CheckedWriteOutcome::Saved {
            history_warning, ..
        } => {
            assert!(
                history_warning.is_some(),
                "BestEffort save over non-UTF-8 note must report history_warning"
            );
        }
        other => panic!("expected Saved, got {other:?}"),
    }
    assert_eq!(
        read_note(&root, "binary.md").unwrap(),
        "clean utf8 replacement"
    );

    let _ = fs::remove_dir_all(&root);
}

fn set_index_write_blocked(
    history_dir: &std::path::Path,
    index_path: &std::path::Path,
    blocked: bool,
) {
    #[cfg(windows)]
    {
        let _ = history_dir;
        let mut perms = fs::metadata(index_path).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(blocked);
        fs::set_permissions(index_path, perms).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = index_path;
        let mode = if blocked { 0o555 } else { 0o755 };
        fs::set_permissions(history_dir, fs::Permissions::from_mode(mode)).unwrap();
    }
}

#[test]
fn qa06_journal_recovery_preserves_pending_ops_on_write_error_and_corrupt_journal() {
    let root = temp_vault("qa06_journal");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "alpha.md", "alpha v1").unwrap();
    write_note_with_history(
        &root,
        "alpha.md",
        "alpha v2",
        Some(&content_hash("alpha v1")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();

    let dir = history_dir_for_root(&root);
    let index_path = dir.join("index.json");
    let journal_path = dir.join("journal.json");

    // 1. Write a pending Rename journal entry while holding write lock, then make index.json readonly.
    {
        let _lock = acquire_vault_write_lock(&root).unwrap();
        begin_journal_op_locked(
            &root,
            &PendingJournalOp::Rename {
                pairs: vec![("alpha.md".to_string(), "beta.md".to_string())],
                recorded_at_ms: 123_456,
            },
        )
        .unwrap();
    }
    assert!(journal_path.is_file());
    fs::rename(root.join("alpha.md"), root.join("beta.md")).unwrap();

    set_index_write_blocked(&dir, &index_path, true);

    // Recovery fails because index.json cannot be replaced, so journal.json MUST stay on disk.
    assert!(list_note_versions(&root, "beta.md").is_err());
    assert!(
        journal_path.is_file(),
        "journal.json must not be deleted if write_index fails"
    );

    // Restore writability -> next read reconciles the pending journal cleanly and deletes journal.json.
    set_index_write_blocked(&dir, &index_path, false);

    let beta_versions = list_note_versions(&root, "beta.md").unwrap();
    assert_eq!(beta_versions.versions.len(), 1);
    assert!(!journal_path.exists());

    // 2. Second begin_journal_op_locked auto-commits prior valid pending journal before writing new op.
    {
        let _lock = acquire_vault_write_lock(&root).unwrap();
        begin_journal_op_locked(
            &root,
            &PendingJournalOp::Rename {
                pairs: vec![("beta.md".to_string(), "gamma.md".to_string())],
                recorded_at_ms: 123_457,
            },
        )
        .unwrap();
        fs::rename(root.join("beta.md"), root.join("gamma.md")).unwrap();
        begin_journal_op_locked(
            &root,
            &PendingJournalOp::Rename {
                pairs: vec![("gamma.md".to_string(), "delta.md".to_string())],
                recorded_at_ms: 123_458,
            },
        )
        .unwrap();
        fs::rename(root.join("gamma.md"), root.join("delta.md")).unwrap();
    }
    assert_eq!(
        list_note_versions(&root, "delta.md")
            .unwrap()
            .versions
            .len(),
        1
    );

    // 3. Corrupt journal.json fails closed and remains preserved on disk for inspection.
    fs::write(&journal_path, b"{not valid json").unwrap();
    assert!(list_note_versions(&root, "delta.md").is_err());
    assert!(
        journal_path.is_file(),
        "corrupt journal.json must stay preserved"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa07_vault_cap_accounts_for_pack_header_and_incoming_record_before_publish() {
    let root = temp_vault("qa07_vault_cap");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "one.md", "v0").unwrap();
    create_note_with_content(&root, "two.md", "v0").unwrap();

    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: HistoryRetentionLimits::default().max_bytes_per_note,
        max_vault_bytes: 100,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        // 1st write (strong checkpoint) fits inside 100 bytes (24-byte header + 44-byte record + payload <= 100).
        let first = capture_pre_write_locked(
            &root,
            &lock,
            "one.md",
            "cap-body-0001",
            &content_hash("next-1"),
            HistoryTrigger::PreAiEdit,
            limits,
        )
        .unwrap();
        assert!(matches!(first, CaptureOutcome::Captured { .. }));
    }
    let after_first = total_pack_bytes(&root);
    assert!(after_first > 0 && after_first <= 100);

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        // 2nd & 3rd writes exceed max_vault_bytes=100 -> skip before publish, keeping disk bytes intact.
        let second = capture_pre_write_locked(
            &root,
            &lock,
            "two.md",
            "cap-body-0002",
            &content_hash("next-2"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
        assert!(matches!(second, CaptureOutcome::SkippedOverCap(_)));

        let third = capture_pre_write_locked(
            &root,
            &lock,
            "one.md",
            "cap-body-0003-longer",
            &content_hash("next-3"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
        assert!(matches!(third, CaptureOutcome::SkippedOverCap(_)));
    }

    assert_eq!(total_pack_bytes(&root), after_first);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa08_note_cap_refusal_keeps_explicit_checkpoints_and_no_coalesce_window() {
    let root = temp_vault("qa08_note_cap");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "full.md", "init").unwrap();

    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: MAX_SNAPSHOTS_PER_NOTE,
        max_bytes_per_note: 512 * 1024,
        max_vault_bytes: 1024 * 1024,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 180_000,
    };

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        for i in 0..MAX_SNAPSHOTS_PER_NOTE {
            let txt = format!("strong-checkpoint-{i:02}");
            let out = capture_pre_write_locked(
                &root,
                &lock,
                "full.md",
                &txt,
                &content_hash(&format!("next-exp-{i}")),
                HistoryTrigger::PreAiEdit,
                limits,
            )
            .unwrap();
            assert!(matches!(out, CaptureOutcome::Captured { .. }));
        }

        // Under V2, up to floor(10/2)=5 newest strong checkpoints are protected; incoming AutoSave
        // captures cleanly (not Coalesced) and preserves the newest 5 strong checkpoints.
        let cap1 = capture_pre_write_locked(
            &root,
            &lock,
            "full.md",
            "auto-1",
            &content_hash("next-auto-1"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        assert!(matches!(cap1, CaptureOutcome::Captured { .. }));
    }

    assert_eq!(
        list_note_versions(&root, "full.md").unwrap().versions.len(),
        MAX_SNAPSHOTS_PER_NOTE
    );
    let list_after = list_note_versions(&root, "full.md").unwrap();
    let nid = list_after.note_id.unwrap();
    let texts: Vec<String> = list_after
        .versions
        .iter()
        .map(|v| {
            read_version_content(&root, &nid, v.record_id)
                .unwrap()
                .content
        })
        .collect();
    for expected in 5..10 {
        assert!(texts.contains(&format!("strong-checkpoint-{expected:02}")));
    }

    // With zero snapshot limit on a fresh note, AutoSave returns SkippedOverCap rather than Coalesced.
    create_note_with_content(&root, "zero.md", "init").unwrap();
    let zero_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 0,
        ..limits
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let skipped = capture_pre_write_locked(
            &root,
            &lock,
            "zero.md",
            "unsaved-zero",
            &content_hash("next-zero"),
            HistoryTrigger::AutoSave,
            zero_limits,
        )
        .unwrap();
        assert!(matches!(skipped, CaptureOutcome::SkippedOverCap(_)));
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa10_history_dir_conflict_warns_best_effort_blocks_rollback_and_external_config_invalidates_cache(
) {
    let root = temp_vault("qa10_conflict_and_cache");
    create_note_with_content(&root, "note.md", "v1").unwrap();

    // 1. Place a regular file where .skillweaver/history directory belongs.
    let sw_dir = root.join(".skillweaver");
    fs::create_dir_all(&sw_dir).unwrap();
    fs::write(sw_dir.join("history"), b"blocker file").unwrap();

    let cfg_blocked = get_history_settings(&root).unwrap();
    assert!(!cfg_blocked.enabled);
    assert!(cfg_blocked.warning.is_some());

    // BestEffort succeeds with conflict checking AND surfaces history_warning; RequiredRollback fails closed.
    let saved = write_note_with_history(
        &root,
        "note.md",
        "v2",
        Some(&content_hash("v1")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    match &saved {
        CheckedWriteOutcome::Saved {
            history_warning, ..
        } => {
            assert!(
                history_warning.is_some(),
                "BestEffort save with file blocking .skillweaver/history must surface history_warning"
            );
        }
        other => panic!("unexpected outcome: {other:?}"),
    }
    let mcp_warn_req = json!({
        "jsonrpc": "2.0",
        "id": 21,
        "method": "tools/call",
        "params": {
            "name": "append_to_note",
            "arguments": {
                "rel_path": "note.md",
                "content": "mcp-append",
                "expected_hash": content_hash("v2")
            }
        }
    });
    let mcp_warn_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(
            &root,
            &mcp_warn_req.to_string(),
            McpOptions { read_only: false },
        )
        .unwrap(),
    )
    .unwrap();
    let mcp_warn_payload: Value = serde_json::from_str(
        mcp_warn_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert!(
        mcp_warn_payload.get("history_warning").and_then(|v| v.as_str()).is_some(),
        "MCP append_to_note must include history_warning when .skillweaver/history is blocked: {mcp_warn_payload:?}"
    );
    assert!(write_note_with_history(
        &root,
        "note.md",
        "v3",
        Some(&content_hash(&read_note(&root, "note.md").unwrap())),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    )
    .is_err());

    // Remove blocker file and test external config.json writes invalidating in-process cache.
    fs::remove_file(sw_dir.join("history")).unwrap();
    let cfg_path = history_dir_for_root(&root).join("config.json");
    let v_cur = read_note(&root, "note.md").unwrap();
    write_note_with_history(
        &root,
        "note.md",
        "v2",
        Some(&content_hash(&v_cur)),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    update_history_settings(&root, true, false).unwrap();
    assert!(get_history_settings(&root).unwrap().enabled);

    // Externally flip enabled -> false on disk directly (simulating another process).
    fs::write(&cfg_path, r#"{"enabled":false,"share_in_git":false}"#).unwrap();
    assert!(!get_history_settings(&root).unwrap().enabled);
    assert!(write_note_with_history(
        &root,
        "note.md",
        "v3-blocked",
        Some(&content_hash("v2")),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    )
    .is_err());

    // Externally flip enabled -> true on disk directly -> RequiredRollback now succeeds!
    fs::write(&cfg_path, r#"{"enabled":true,"share_in_git":false}"#).unwrap();
    assert!(get_history_settings(&root).unwrap().enabled);
    let ok = write_note_with_history(
        &root,
        "note.md",
        "v3-allowed",
        Some(&content_hash("v2")),
        false,
        HistoryTrigger::PreAiEdit,
        HistoryRequirement::RequiredRollback,
    )
    .unwrap();
    assert!(matches!(ok, CheckedWriteOutcome::Saved { .. }));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa11_corrupt_config_fails_closed_gitignore_preserves_custom_rules_and_default_disabled() {
    let root = temp_vault("qa11_config_gitignore");

    // 1. Fresh vault healthy opt-out defaults to disabled, creates zero packs, and emits no warning.
    create_note_with_content(&root, "fresh.md", "v1").unwrap();
    let opt_out_res = write_note_with_history(
        &root,
        "fresh.md",
        "v2",
        Some(&content_hash("v1")),
        false,
        HistoryTrigger::AutoSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    match opt_out_res {
        CheckedWriteOutcome::Saved {
            history_warning, ..
        } => {
            assert!(
                history_warning.is_none(),
                "Healthy opt-out should not emit history_warning"
            );
        }
        other => panic!("unexpected outcome: {other:?}"),
    }
    assert!(!get_history_settings(&root).unwrap().enabled);
    assert_eq!(total_pack_bytes(&root), 0);

    // 2. Corrupt config.json fails closed to enabled=false with warning even if history snapshots exist,
    // and surfaces history_warning on BestEffort desktop/MCP saves.
    update_history_settings(&root, true, false).unwrap();
    write_note_with_history(
        &root,
        "fresh.md",
        "v3",
        Some(&content_hash("v2")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let dir = history_dir_for_root(&root);
    fs::write(dir.join("config.json"), b"{").unwrap();
    let bad = get_history_settings(&root).unwrap();
    assert!(!bad.enabled);
    assert!(bad.warning.is_some());
    assert!(!list_note_versions(&root, "fresh.md")
        .unwrap()
        .versions
        .is_empty());

    let corrupt_save = write_note_with_history(
        &root,
        "fresh.md",
        "v4",
        Some(&content_hash("v3")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    match corrupt_save {
        CheckedWriteOutcome::Saved {
            history_warning, ..
        } => {
            assert!(
                history_warning.is_some(),
                "Corrupt config.json must surface history_warning on BestEffort save"
            );
        }
        other => panic!("unexpected outcome: {other:?}"),
    }
    let mcp_corrupt_req = json!({
        "jsonrpc": "2.0",
        "id": 22,
        "method": "tools/call",
        "params": {
            "name": "append_to_note",
            "arguments": {
                "rel_path": "fresh.md",
                "content": "mcp-corrupt-line",
                "expected_hash": content_hash("v4")
            }
        }
    });
    let mcp_corrupt_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(
            &root,
            &mcp_corrupt_req.to_string(),
            McpOptions { read_only: false },
        )
        .unwrap(),
    )
    .unwrap();
    let mcp_corrupt_payload: Value = serde_json::from_str(
        mcp_corrupt_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert!(
        mcp_corrupt_payload
            .get("history_warning")
            .and_then(|v| v.as_str())
            .is_some(),
        "MCP append_to_note must surface history_warning on corrupt config.json: {mcp_corrupt_payload:?}"
    );

    // 3. .gitignore preserves user custom rules across share_in_git off -> on -> off.
    let gitignore = dir.join(".gitignore");
    fs::write(&gitignore, "custom.rule\n").unwrap();
    update_history_settings(&root, true, false).unwrap();
    let gi_private = fs::read_to_string(&gitignore).unwrap();
    assert!(gi_private.contains("custom.rule"));
    assert!(gi_private.contains("\n*\n"));

    update_history_settings(&root, true, true).unwrap();
    let gi_shared = fs::read_to_string(&gitignore).unwrap();
    assert!(gi_shared.contains("custom.rule"));
    assert!(!gi_shared.contains("\n*\n"));

    update_history_settings(&root, true, false).unwrap();
    let gi_private_again = fs::read_to_string(&gitignore).unwrap();
    assert!(gi_private_again.contains("custom.rule"));
    assert!(gi_private_again.contains("\n*\n"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa12_delete_large_unbacked_note_requires_confirmation_when_history_enabled() {
    let root = temp_vault("qa12_delete_confirm");
    update_history_settings(&root, true, false).unwrap();

    // > 4 MiB body exceeds max_bytes_per_note default (4 MiB), so pre-delete backup returns SkippedOverCap.
    let large_body = "z".repeat(4 * 1024 * 1024 + 256);
    create_note_with_content(&root, "huge.md", &large_body).unwrap();

    let blocked = delete_entry_with_options(&root, "huge.md", false).unwrap_err();
    assert!(
        blocked.starts_with("DELETE_MISSING_HISTORY:"),
        "expected DELETE_MISSING_HISTORY prefix, got: {blocked}"
    );
    assert!(root.join("huge.md").is_file());

    // Passing allow_missing_history=true proceeds cleanly and returns a warning.
    let outcome = delete_entry_with_options(&root, "huge.md", true).unwrap();
    assert!(!root.join("huge.md").exists());
    assert!(!outcome.warnings.is_empty());

    // Also inspect ExternalReloadOutcome when enabled vs disabled.
    update_history_settings(&root, false, false).unwrap();
    create_note_with_content(&root, "ext.md", "disk baseline").unwrap();
    let ext_disabled: ExternalReloadOutcome =
        record_external_reload_baseline_detailed(&root, "ext.md", "prior baseline").unwrap();
    assert!(ext_disabled.disabled && !ext_disabled.captured);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa07_failed_index_write_and_stale_index_reconciliation_enforce_vault_cap() {
    let root = temp_vault("qa07_failed_index_cap");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "seed-a").unwrap();
    create_note_with_content(&root, "b.md", "seed-b").unwrap();

    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 170,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };

    // 1. Capture "one" for A (~75 bytes <= 170).
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let c1 = capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("a-next-1"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
        assert!(matches!(c1, CaptureOutcome::Captured { .. }));
    }
    let bytes_after_a = total_pack_bytes(&root);
    assert!(bytes_after_a > 0 && bytes_after_a <= 170);

    // 2. Make index.json unreplaceable, attempt "second" for A -> must fail and roll back A pack bytes.
    let hist_dir = history_dir_for_root(&root);
    let index_path = hist_dir.join("index.json");
    set_index_write_blocked(&hist_dir, &index_path, true);
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let err = capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "second",
            &content_hash("a-next-2"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }
    assert_eq!(total_pack_bytes(&root), bytes_after_a);

    // 3. Restore writability and capture "one" for B -> physical packs must stay <= 170.
    set_index_write_blocked(&hist_dir, &index_path, false);

    clear_history_mem_cache_for_tests(&root);
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out_b = capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "one",
            &content_hash("b-next-1"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
        assert!(matches!(
            out_b,
            CaptureOutcome::Captured { .. } | CaptureOutcome::SkippedOverCap(_)
        ));
    }
    assert!(
        total_pack_bytes(&root) <= 170,
        "physical packs exceeded max_vault_bytes=170: {}",
        total_pack_bytes(&root)
    );

    // Every reported retained snapshot for A and B must read back cleanly.
    for rel in ["a.md", "b.md"] {
        let l = list_note_versions(&root, rel).unwrap();
        if let Some(nid) = l.note_id.as_deref() {
            for v in &l.versions {
                assert!(read_version_content(&root, nid, v.record_id).is_ok());
            }
        }
    }

    // 4. Stale index pack_bytes must be reconciled from physical disk size before capping C.
    let mut index_json: Value =
        serde_json::from_str(&fs::read_to_string(&index_path).unwrap()).unwrap();
    for entry in index_json["entries"].as_array_mut().unwrap() {
        entry["pack_bytes"] = json!(10);
    }
    fs::write(
        &index_path,
        serde_json::to_string_pretty(&index_json).unwrap(),
    )
    .unwrap();
    clear_history_mem_cache_for_tests(&root);
    create_note_with_content(&root, "c.md", "seed-c").unwrap();
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out_c = capture_pre_write_locked(
            &root,
            &lock,
            "c.md",
            "one",
            &content_hash("c-next-1"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
        assert!(matches!(
            out_c,
            CaptureOutcome::Captured { .. } | CaptureOutcome::SkippedOverCap(_)
        ));
    }
    assert!(
        total_pack_bytes(&root) <= 170,
        "stale pack_bytes allowed physical packs over max_vault_bytes=170: {}",
        total_pack_bytes(&root)
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa08_pruned_or_purged_autosave_baseline_never_falsely_coalesces() {
    // 1. Tight 100-byte vault cap: manual B prunes A's autosave baseline; A must NOT return Coalesced.
    let root = temp_vault("qa08_pruned_coalesce");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "one").unwrap();
    create_note_with_content(&root, "b.md", "one").unwrap();

    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 100,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 180_000,
    };

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let a1 = capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        assert!(matches!(a1, CaptureOutcome::Captured { .. }));
    }
    assert_eq!(list_note_versions(&root, "a.md").unwrap().versions.len(), 1);

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let b1 = capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "one",
            &content_hash("b-next"),
            HistoryTrigger::PreAiEdit,
            limits,
        )
        .unwrap();
        assert!(matches!(b1, CaptureOutcome::Captured { .. }));
    }
    assert!(list_note_versions(&root, "a.md")
        .unwrap()
        .versions
        .is_empty());

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let a2 = capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "now",
            &content_hash("after-now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        assert!(
            matches!(a2, CaptureOutcome::SkippedOverCap(_)),
            "pruned autosave must return SkippedOverCap rather than Coalesced, got {a2:?}"
        );
    }
    let _ = fs::remove_dir_all(&root);

    // 2. Purge + simulated restart: next AutoSave establishes a fresh readable baseline rather than Coalesced.
    let root2 = temp_vault("qa08_purge_restart");
    update_history_settings(&root2, true, false).unwrap();
    create_note_with_content(&root2, "a.md", "v0").unwrap();
    let cap_ok = HistoryRetentionLimits::default();

    {
        let lock = acquire_vault_write_lock(&root2).unwrap();
        let first = capture_pre_write_locked(
            &root2,
            &lock,
            "a.md",
            "v0",
            &content_hash("v1"),
            HistoryTrigger::AutoSave,
            cap_ok,
        )
        .unwrap();
        assert!(matches!(first, CaptureOutcome::Captured { .. }));
    }
    let a_id = list_note_versions(&root2, "a.md").unwrap().note_id.unwrap();
    purge_note_history(&root2, &a_id).unwrap();
    assert!(list_note_versions(&root2, "a.md")
        .unwrap()
        .versions
        .is_empty());

    // Simulate process restart and verify replacement capture records cleanly.
    clear_history_mem_cache_for_tests(&root2);
    {
        let lock = acquire_vault_write_lock(&root2).unwrap();
        let next = capture_pre_write_locked(
            &root2,
            &lock,
            "a.md",
            "v1",
            &content_hash("v2"),
            HistoryTrigger::AutoSave,
            cap_ok,
        )
        .unwrap();
        match next {
            CaptureOutcome::Captured {
                note_id, record_id, ..
            } => {
                assert_eq!(
                    read_version_content(&root2, &note_id, record_id)
                        .unwrap()
                        .content,
                    "v1"
                );
            }
            other => panic!("expected fresh Captured baseline after purge, got {other:?}"),
        }
    }
    let _ = fs::remove_dir_all(&root2);
}

#[test]
fn qa18_expired_tombstone_pruning_uses_real_retention_boundary() {
    let root = temp_vault("qa18_tombstone_expiry");
    update_history_settings(&root, true, false).unwrap();

    create_note_with_content(&root, "old-del.md", "old tombstone body").unwrap();
    write_note_with_history(
        &root,
        "old-del.md",
        "old tombstone v2",
        Some(&content_hash("old tombstone body")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let old_id = list_note_versions(&root, "old-del.md")
        .unwrap()
        .note_id
        .unwrap();
    delete_entry(&root, "old-del.md").unwrap();

    create_note_with_content(&root, "fresh-del.md", "fresh tombstone body").unwrap();
    write_note_with_history(
        &root,
        "fresh-del.md",
        "fresh tombstone v2",
        Some(&content_hash("fresh tombstone body")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let fresh_id = list_note_versions(&root, "fresh-del.md")
        .unwrap()
        .note_id
        .unwrap();
    delete_entry(&root, "fresh-del.md").unwrap();

    // Deterministically backdate only old-del.md beyond the real 30-day cutoff (zero sleep).
    let index_path = history_dir_for_root(&root).join("index.json");
    let mut index_json: Value =
        serde_json::from_str(&fs::read_to_string(&index_path).unwrap()).unwrap();
    let thirty_one_days_ago_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis()
        .saturating_sub(31 * 86_400_000) as u64;
    for entry in index_json["entries"].as_array_mut().unwrap() {
        if entry["note_id"].as_str() == Some(old_id.as_str()) {
            entry["status"]["deleted_at_ms"] = json!(thirty_one_days_ago_ms);
        }
    }
    fs::write(
        &index_path,
        serde_json::to_string_pretty(&index_json).unwrap(),
    )
    .unwrap();
    clear_history_mem_cache_for_tests(&root);

    let remaining =
        list_recoverable_notes_with_limits(&root, HistoryRetentionLimits::default()).unwrap();
    assert!(!remaining.iter().any(|r| r.last_rel_path == "old-del.md"));
    assert!(remaining.iter().any(|r| r.last_rel_path == "fresh-del.md"));

    let hist_dir = history_dir_for_root(&root);
    assert!(!hist_dir.join(format!("{old_id}.swhst")).exists());
    assert!(hist_dir.join(format!("{fresh_id}.swhst")).is_file());
    assert_eq!(list_versions_by_note_id(&root, &fresh_id).unwrap().len(), 2);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa18_restore_tight_cap_failure_preserves_disk_bytes() {
    let root = temp_vault("qa18_restore_tight_cap");
    update_history_settings(&root, true, false).unwrap();

    create_note_with_content(&root, "restore-target.md", "snapshot-before-long").unwrap();
    write_note_with_history(
        &root,
        "restore-target.md",
        &"L".repeat(200),
        Some(&content_hash("snapshot-before-long")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let rt_list = list_note_versions(&root, "restore-target.md").unwrap();
    let rt_id = rt_list.note_id.unwrap();
    let rt_snap_id = rt_list.versions.last().unwrap().record_id;
    let tight_restore_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 80,
        max_vault_bytes: 80,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    assert!(restore_history_version_with_limits(
        &root,
        &rt_id,
        rt_snap_id,
        "restore-target.md",
        Some(&content_hash(&"L".repeat(200))),
        tight_restore_limits,
    )
    .is_err());
    assert_eq!(
        read_note(&root, "restore-target.md").unwrap(),
        "L".repeat(200)
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa18_two_process_contention_and_process_exit_lock_release() {
    // Subprocess dispatcher for real two-process OS lock contention tests.
    if let Ok(mode) = std::env::var("SW_QA18_CHILD_MODE") {
        let root = PathBuf::from(std::env::var("SW_QA18_VAULT").unwrap());
        if mode == "RACE_WRITE" {
            let ready_file = PathBuf::from(std::env::var("SW_QA18_READY_FILE").unwrap());
            let out_file = PathBuf::from(std::env::var("SW_QA18_OUT_FILE").unwrap());
            let body = std::env::var("SW_QA18_BODY").unwrap();
            let expected = std::env::var("SW_QA18_EXPECTED").unwrap();
            while !ready_file.exists() {
                std::thread::yield_now();
            }
            let tag = match write_note_with_history(
                &root,
                "race.md",
                &body,
                Some(&expected),
                false,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap()
            {
                CheckedWriteOutcome::Saved { .. } => "RESULT=SAVED",
                CheckedWriteOutcome::ModifiedOnDisk { .. } => "RESULT=CONFLICT",
                CheckedWriteOutcome::DeletedOnDisk => "RESULT=DELETED",
            };
            fs::write(&out_file, tag).unwrap();
            std::process::exit(0);
        } else if mode == "LOCK_AND_EXIT" {
            let locked_flag = PathBuf::from(std::env::var("SW_QA18_LOCKED_FLAG").unwrap());
            let lock = acquire_vault_write_lock(&root).unwrap();
            std::mem::forget(lock);
            fs::write(&locked_flag, "1").unwrap();
            std::thread::sleep(Duration::from_millis(80));
            // Process exit closes OS file handle without running Drop -> lock must release for peers.
            std::process::exit(0);
        }
        std::process::exit(2);
    }

    let root = temp_vault("qa18_multiproc");
    update_history_settings(&root, true, false).unwrap();

    let exe = std::env::current_exe().unwrap();
    for round in 0..4 {
        let initial = format!("race-init-{round}");
        if round == 0 {
            create_note_with_content(&root, "race.md", &initial).unwrap();
        } else {
            let cur = read_note(&root, "race.md").unwrap();
            write_note_with_history(
                &root,
                "race.md",
                &initial,
                Some(&content_hash(&cur)),
                false,
                HistoryTrigger::ManualSave,
                HistoryRequirement::BestEffort,
            )
            .unwrap();
        }
        let expected_hash = content_hash(&initial);
        let ready_file = root.join(format!("ready_{round}.flag"));
        let out_file_1 = root.join(format!("out_a_{round}.txt"));
        let out_file_2 = root.join(format!("out_b_{round}.txt"));

        let h1 = Command::new(&exe)
            .args([
                "--exact",
                "qa18_two_process_contention_and_process_exit_lock_release",
            ])
            .env("SW_QA18_CHILD_MODE", "RACE_WRITE")
            .env("SW_QA18_VAULT", &root)
            .env("SW_QA18_READY_FILE", &ready_file)
            .env("SW_QA18_OUT_FILE", &out_file_1)
            .env("SW_QA18_BODY", format!("proc-a-{round}"))
            .env("SW_QA18_EXPECTED", &expected_hash)
            .spawn()
            .unwrap();
        let h2 = Command::new(&exe)
            .args([
                "--exact",
                "qa18_two_process_contention_and_process_exit_lock_release",
            ])
            .env("SW_QA18_CHILD_MODE", "RACE_WRITE")
            .env("SW_QA18_VAULT", &root)
            .env("SW_QA18_READY_FILE", &ready_file)
            .env("SW_QA18_OUT_FILE", &out_file_2)
            .env("SW_QA18_BODY", format!("proc-b-{round}"))
            .env("SW_QA18_EXPECTED", &expected_hash)
            .spawn()
            .unwrap();

        std::thread::sleep(Duration::from_millis(25));
        fs::write(&ready_file, "go").unwrap();
        let st1 = h1.wait_with_output().unwrap();
        let st2 = h2.wait_with_output().unwrap();
        assert!(st1.status.success());
        assert!(st2.status.success());
        let s1 = fs::read_to_string(&out_file_1).unwrap();
        let s2 = fs::read_to_string(&out_file_2).unwrap();
        let wins = [s1.contains("RESULT=SAVED"), s2.contains("RESULT=SAVED")]
            .into_iter()
            .filter(|b| *b)
            .count();
        let conflicts = [
            s1.contains("RESULT=CONFLICT"),
            s2.contains("RESULT=CONFLICT"),
        ]
        .into_iter()
        .filter(|b| *b)
        .count();
        assert_eq!(wins, 1, "expected 1 winner, got s1={s1:?}, s2={s2:?}");
        assert_eq!(
            conflicts, 1,
            "expected 1 conflict, got s1={s1:?}, s2={s2:?}"
        );
    }

    // Lock-and-exit without Drop releases OS lock for parent recovery.
    let locked_flag = root.join("child_locked.flag");
    let mut lock_child = Command::new(&exe)
        .args([
            "--exact",
            "qa18_two_process_contention_and_process_exit_lock_release",
        ])
        .env("SW_QA18_CHILD_MODE", "LOCK_AND_EXIT")
        .env("SW_QA18_VAULT", &root)
        .env("SW_QA18_LOCKED_FLAG", &locked_flag)
        .spawn()
        .unwrap();
    while !locked_flag.exists() {
        std::thread::yield_now();
    }
    assert!(lock_child.wait().unwrap().success());
    let _relock = acquire_vault_write_lock(&root).unwrap();

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa08_damaged_pack_invalidates_warm_and_cold_coalescing_and_recovers() {
    // 1. Warm cache: truncating .swhst to 25 bytes (24-byte header + 1 partial byte) without
    // changing index.json must invalidate fast coalescing and capture a fresh valid snapshot.
    for clear_cache in [false, true] {
        let root = temp_vault(if clear_cache {
            "qa08_damaged_pack_cold"
        } else {
            "qa08_damaged_pack_warm"
        });
        update_history_settings(&root, true, false).unwrap();
        create_note_with_content(&root, "n.md", "first").unwrap();
        let h2 = match write_note_with_history(
            &root,
            "n.md",
            "second",
            Some(&content_hash("first")),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        };
        let listed1 = list_note_versions(&root, "n.md").unwrap();
        assert_eq!(listed1.versions.len(), 1);
        let note_id = listed1.note_id.unwrap();
        let pack_file = history_dir_for_root(&root).join(format!("{note_id}.swhst"));
        let bytes = fs::read(&pack_file).unwrap();
        assert!(bytes.len() > 25);
        fs::write(&pack_file, &bytes[..25]).unwrap();
        if clear_cache {
            clear_history_mem_cache_for_tests(&root);
        }

        match write_note_with_history(
            &root,
            "n.md",
            "third",
            Some(&h2),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved {
                history_warning, ..
            } => assert!(
                history_warning.is_none(),
                "unexpected warning: {history_warning:?}"
            ),
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(read_note(&root, "n.md").unwrap(), "third");
        let listed2 = list_note_versions(&root, "n.md").unwrap();
        assert!(
            listed2.warning.is_none(),
            "recovered pack should not carry trailing-corruption warning: {:?}",
            listed2.warning
        );
        assert_eq!(listed2.versions.len(), 1);
        assert_eq!(
            read_version_content(&root, &note_id, listed2.versions[0].record_id)
                .unwrap()
                .content,
            "second"
        );
        let _ = fs::remove_dir_all(&root);
    }

    // 2. Warm & cold cache: valid frame + 5-byte corrupt tail falls back from warm cache,
    // preserves readable baseline, and repairs the pack cleanly on next capture.
    for clear_cache in [false, true] {
        let root = temp_vault(if clear_cache {
            "qa08_corrupt_tail_cold"
        } else {
            "qa08_corrupt_tail_warm"
        });
        update_history_settings(&root, true, false).unwrap();
        create_note_with_content(&root, "n.md", "v1").unwrap();
        let h2 = match write_note_with_history(
            &root,
            "n.md",
            "v2",
            Some(&content_hash("v1")),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        };
        let listed = list_note_versions(&root, "n.md").unwrap();
        let note_id = listed.note_id.unwrap();
        let orig_rec_id = listed.versions[0].record_id;
        let pack_file = history_dir_for_root(&root).join(format!("{note_id}.swhst"));
        let mut damaged = fs::read(&pack_file).unwrap();
        damaged.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF, 0x01]);
        fs::write(&pack_file, &damaged).unwrap();
        if clear_cache {
            clear_history_mem_cache_for_tests(&root);
        }

        // First frame is still intact and readable; autosave within window preserves it.
        let h3 = match write_note_with_history(
            &root,
            "n.md",
            "v3",
            Some(&h2),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        };
        assert_eq!(
            read_version_content(&root, &note_id, orig_rec_id)
                .unwrap()
                .content,
            "v1"
        );

        // Next explicit save rewrites via WriteFullPack, clearing the trailing corruption cleanly.
        write_note_with_history(
            &root,
            "n.md",
            "v4",
            Some(&h3),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap();
        let listed_after = list_note_versions(&root, "n.md").unwrap();
        assert!(listed_after.warning.is_none());
        assert_eq!(listed_after.versions.len(), 2);
        assert_eq!(
            read_version_content(&root, &note_id, orig_rec_id)
                .unwrap()
                .content,
            "v1"
        );
        let _ = fs::remove_dir_all(&root);
    }
}

#[test]
fn qa07_failed_capture_preserves_other_notes_pruned_snapshots() {
    let root = temp_vault("qa07_failed_capture_other_note");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "seed-a").unwrap();
    create_note_with_content(&root, "b.md", "seed-b").unwrap();

    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 100,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };

    // 1. Capture one ~75-byte automatic snapshot for A.
    let a_rec = {
        let lock = acquire_vault_write_lock(&root).unwrap();
        match capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("a-next"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        }
    };
    assert_eq!(list_note_versions(&root, "a.md").unwrap().versions.len(), 1);

    // 2. Make index.json unreplaceable and capture manual version for B -> fails (OS error 5 / EACCES).
    let hist_dir = history_dir_for_root(&root);
    let index_path = hist_dir.join("index.json");
    set_index_write_blocked(&hist_dir, &index_path, true);
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let err = capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "two",
            &content_hash("b-next"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }

    // 3. Restore permissions & clear cache (restart): A's snapshot MUST survive intact!
    set_index_write_blocked(&hist_dir, &index_path, false);
    clear_history_mem_cache_for_tests(&root);

    let list_a = list_note_versions(&root, "a.md").unwrap();
    assert_eq!(
        list_a.versions.len(),
        1,
        "A's snapshot was lost: {list_a:?}"
    );
    let a_id = list_a.note_id.unwrap();
    assert_eq!(
        read_version_content(&root, &a_id, a_rec).unwrap().content,
        "one"
    );
    assert!(list_note_versions(&root, "b.md")
        .unwrap()
        .versions
        .is_empty());
    assert_eq!(read_note(&root, "a.md").unwrap(), "seed-a");
    assert_eq!(read_note(&root, "b.md").unwrap(), "seed-b");

    // 4. Writable index.json allows B's capture to succeed while enforcing the 100-byte vault cap.
    let b_rec = {
        let lock = acquire_vault_write_lock(&root).unwrap();
        match capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "two",
            &content_hash("b-next"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        }
    };
    assert!(total_pack_bytes(&root) <= 100);
    let list_b = list_note_versions(&root, "b.md").unwrap();
    assert_eq!(list_b.versions.len(), 1);
    assert_eq!(
        read_version_content(&root, list_b.note_id.as_deref().unwrap(), b_rec)
            .unwrap()
            .content,
        "two"
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_locked_pack_commit_failure_rolls_back_and_enforces_cap() {
    use std::os::windows::fs::OpenOptionsExt;

    // 1. Row 1: One AutoSave record on A under 100-byte limit; locking A denies remove and rolls back B.
    let root1 = temp_vault("qa07_locked_remove");
    update_history_settings(&root1, true, false).unwrap();
    create_note_with_content(&root1, "a.md", "now").unwrap();
    create_note_with_content(&root1, "b.md", "now").unwrap();
    let lim100 = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 100,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let a1_rec = {
        let lock = acquire_vault_write_lock(&root1).unwrap();
        match capture_pre_write_locked(
            &root1,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            lim100,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        }
    };
    let a1_id = list_note_versions(&root1, "a.md").unwrap().note_id.unwrap();
    let a1_pack = history_dir_for_root(&root1).join(format!("{a1_id}.swhst"));

    let handle1 = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a1_pack)
        .unwrap();
    {
        let lock = acquire_vault_write_lock(&root1).unwrap();
        let err = capture_pre_write_locked(
            &root1,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            lim100,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }
    assert!(
        total_pack_bytes(&root1) <= 100,
        "locked remove exceeded 100-byte cap: {}",
        total_pack_bytes(&root1)
    );
    drop(handle1);
    clear_history_mem_cache_for_tests(&root1);

    let la1 = list_note_versions(&root1, "a.md").unwrap();
    assert_eq!(la1.versions.len(), 1);
    assert_eq!(
        read_version_content(&root1, &a1_id, a1_rec)
            .unwrap()
            .content,
        "one"
    );
    assert!(list_note_versions(&root1, "b.md")
        .unwrap()
        .versions
        .is_empty());

    // Retry after unlock succeeds and enforces <= 100 bytes.
    let b1_rec = {
        let lock = acquire_vault_write_lock(&root1).unwrap();
        match capture_pre_write_locked(
            &root1,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            lim100,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured after unlock, got {other:?}"),
        }
    };
    assert!(total_pack_bytes(&root1) <= 100);
    let lb1 = list_note_versions(&root1, "b.md").unwrap();
    assert_eq!(lb1.versions.len(), 1);
    assert_eq!(
        read_version_content(&root1, lb1.note_id.as_deref().unwrap(), b1_rec)
            .unwrap()
            .content,
        "one"
    );
    let _ = fs::remove_dir_all(&root1);

    // 2. Row 2: Compaction replacement on A under 175-byte limit; locking A rejects B and preserves both A versions.
    let root2 = temp_vault("qa07_locked_replace");
    update_history_settings(&root2, true, false).unwrap();
    create_note_with_content(&root2, "a.md", "now").unwrap();
    create_note_with_content(&root2, "b.md", "now").unwrap();
    let lim175 = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 175,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let (a2_rec1, a2_rec2) = {
        let lock = acquire_vault_write_lock(&root2).unwrap();
        let r1 = match capture_pre_write_locked(
            &root2,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            lim175,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        };
        let r2 = match capture_pre_write_locked(
            &root2,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            lim175,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        };
        (r1, r2)
    };
    let a2_id = list_note_versions(&root2, "a.md").unwrap().note_id.unwrap();
    let a2_pack = history_dir_for_root(&root2).join(format!("{a2_id}.swhst"));

    let handle2 = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a2_pack)
        .unwrap();
    {
        let lock = acquire_vault_write_lock(&root2).unwrap();
        let err = capture_pre_write_locked(
            &root2,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            lim175,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }
    assert!(
        total_pack_bytes(&root2) <= 175,
        "locked replace exceeded 175-byte cap: {}",
        total_pack_bytes(&root2)
    );
    drop(handle2);
    clear_history_mem_cache_for_tests(&root2);

    let la2 = list_note_versions(&root2, "a.md").unwrap();
    assert_eq!(la2.versions.len(), 2);
    assert_eq!(
        read_version_content(&root2, &a2_id, a2_rec1)
            .unwrap()
            .content,
        "one"
    );
    assert_eq!(
        read_version_content(&root2, &a2_id, a2_rec2)
            .unwrap()
            .content,
        "two"
    );
    assert!(list_note_versions(&root2, "b.md")
        .unwrap()
        .versions
        .is_empty());
    let _ = fs::remove_dir_all(&root2);

    // 3. Partial completion across multiple packs: A1 unlocked (pruned first), A2 locked (fails);
    // A1 MUST be restored cleanly alongside A2, and cap stays respected.
    let root3 = temp_vault("qa07_partial_multi_pack");
    update_history_settings(&root3, true, false).unwrap();
    create_note_with_content(&root3, "a1.md", "now").unwrap();
    create_note_with_content(&root3, "a2.md", "now").unwrap();
    create_note_with_content(&root3, "b.md", "now").unwrap();
    let lim_seed = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 300,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let (r_a1, r_a2) = {
        let lock = acquire_vault_write_lock(&root3).unwrap();
        let r1 = match capture_pre_write_locked(
            &root3,
            &lock,
            "a1.md",
            "alpha",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            lim_seed,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        };
        std::thread::sleep(std::time::Duration::from_millis(5));
        let r2 = match capture_pre_write_locked(
            &root3,
            &lock,
            "a2.md",
            "bravo",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            lim_seed,
        )
        .unwrap()
        {
            CaptureOutcome::Captured { record_id, .. } => record_id,
            other => panic!("expected Captured, got {other:?}"),
        };
        (r1, r2)
    };
    let a1_id3 = list_note_versions(&root3, "a1.md")
        .unwrap()
        .note_id
        .unwrap();
    let a2_id3 = list_note_versions(&root3, "a2.md")
        .unwrap()
        .note_id
        .unwrap();
    let a2_pack3 = history_dir_for_root(&root3).join(format!("{a2_id3}.swhst"));
    let pre_bytes3 = total_pack_bytes(&root3);

    let lim110 = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        max_bytes_per_note: 4096,
        max_vault_bytes: 110,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let handle3 = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a2_pack3)
        .unwrap();
    {
        let lock = acquire_vault_write_lock(&root3).unwrap();
        let err = capture_pre_write_locked(
            &root3,
            &lock,
            "b.md",
            "charlie",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            lim110,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }
    drop(handle3);
    clear_history_mem_cache_for_tests(&root3);

    assert_eq!(total_pack_bytes(&root3), pre_bytes3);
    assert_eq!(
        read_version_content(&root3, &a1_id3, r_a1).unwrap().content,
        "alpha"
    );
    assert_eq!(
        read_version_content(&root3, &a2_id3, r_a2).unwrap().content,
        "bravo"
    );
    assert!(list_note_versions(&root3, "b.md")
        .unwrap()
        .versions
        .is_empty());
    let _ = fs::remove_dir_all(&root3);
}

#[test]
fn qa08_missing_active_baseline_record_with_surviving_older_record_recovers() {
    for clear_cache in [false, true] {
        let root = temp_vault(if clear_cache {
            "qa08_missing_baseline_cold"
        } else {
            "qa08_missing_baseline_warm"
        });
        update_history_settings(&root, true, false).unwrap();
        create_note_with_content(&root, "n.md", "first").unwrap();

        // 1. Manual save "second" -> creates 1st record ("first"); measure pack length.
        let h_second = match write_note_with_history(
            &root,
            "n.md",
            "second",
            Some(&content_hash("first")),
            false,
            HistoryTrigger::ManualSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        };
        let listed_manual = list_note_versions(&root, "n.md").unwrap();
        assert_eq!(listed_manual.versions.len(), 1);
        let note_id = listed_manual.note_id.unwrap();
        let pack_file = history_dir_for_root(&root).join(format!("{note_id}.swhst"));
        let pack_len_after_manual = fs::metadata(&pack_file).unwrap().len();

        // 2. Autosave "third" -> adds 2nd record ("second") and opens autosave coalescing window.
        let h_third = match write_note_with_history(
            &root,
            "n.md",
            "third",
            Some(&h_second),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
            other => panic!("unexpected outcome: {other:?}"),
        };
        assert_eq!(list_note_versions(&root, "n.md").unwrap().versions.len(), 2);
        let pack_bytes_two = fs::read(&pack_file).unwrap();
        assert!(pack_bytes_two.len() as u64 > pack_len_after_manual);

        // 3. Truncate pack back to manual-only length, dropping active autosave baseline ("second")
        // while keeping older manual record ("first") intact.
        fs::write(
            &pack_file,
            &pack_bytes_two[..pack_len_after_manual as usize],
        )
        .unwrap();
        if clear_cache {
            clear_history_mem_cache_for_tests(&root);
        }

        // 4. Autosave "fourth" inside the coalesce window MUST capture "third" cleanly.
        match write_note_with_history(
            &root,
            "n.md",
            "fourth",
            Some(&h_third),
            false,
            HistoryTrigger::AutoSave,
            HistoryRequirement::BestEffort,
        )
        .unwrap()
        {
            CheckedWriteOutcome::Saved {
                history_warning, ..
            } => assert!(
                history_warning.is_none(),
                "unexpected warning after recovery capture: {history_warning:?}"
            ),
            other => panic!("unexpected outcome: {other:?}"),
        }

        assert_eq!(read_note(&root, "n.md").unwrap(), "fourth");
        let after = list_note_versions(&root, "n.md").unwrap();
        assert_eq!(after.versions.len(), 2);
        let mut texts: Vec<String> = after
            .versions
            .iter()
            .map(|v| {
                read_version_content(&root, &note_id, v.record_id)
                    .unwrap()
                    .content
            })
            .collect();
        texts.sort();
        assert_eq!(texts, vec!["first".to_string(), "third".to_string()]);

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(windows)]
#[test]
fn qa07_interrupted_compaction_recovers_durably_within_cap() {
    use std::os::windows::fs::OpenOptionsExt;

    const CAP: u64 = 175;
    if let Some(child_root) = std::env::var_os("SW_QA07_INTERRUPT_CHILD_ROOT") {
        let r = std::path::PathBuf::from(child_root);
        let lock = acquire_vault_write_lock(&r).unwrap();
        let _ = capture_pre_write_locked(
            &r,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            HistoryRetentionLimits {
                max_vault_bytes: CAP,
                ..Default::default()
            },
        );
        return;
    }

    let root = temp_vault("qa07_interrupted_compaction");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let limits = HistoryRetentionLimits {
        max_vault_bytes: CAP,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let a_pack = hist_dir.join(format!("{a_id}.swhst"));

    // Seed an unrelated foreign temp file that recovery must never touch.
    let foreign_tmp = hist_dir.join(".swtmp-foreign-keep");
    fs::write(&foreign_tmp, b"keep-foreign").unwrap();

    let hold = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a_pack)
        .unwrap();
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "qa07_interrupted_compaction_recovers_durably_within_cap",
        ])
        .env("SW_QA07_INTERRUPT_CHILD_ROOT", &root)
        .spawn()
        .unwrap();

    let begin = std::time::Instant::now();
    loop {
        if fs::read_to_string(hist_dir.join("index.json"))
            .unwrap_or_default()
            .contains("b.md")
        {
            break;
        }
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not publish index.json within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    std::thread::sleep(std::time::Duration::from_millis(220));
    assert!(worker.try_wait().unwrap().is_none());
    worker.kill().unwrap();
    worker.wait().unwrap();

    // While hold is still open, recovery cannot replace A's pack yet and preserves txn for retry.
    assert!(list_note_versions(&root, "a.md").is_err());
    assert!(hist_dir.join("prune-txn.json").is_file());

    drop(hold);
    clear_history_mem_cache_for_tests(&root);

    // First reopen completes interrupted compaction cleanly inside the vault cap.
    let la1 = list_note_versions(&root, "a.md").unwrap();
    let lb1 = list_note_versions(&root, "b.md").unwrap();
    assert!(la1.warning.is_none());
    assert!(lb1.warning.is_none());
    assert_eq!(la1.versions.len(), 1);
    assert_eq!(lb1.versions.len(), 1);
    let b_id = lb1.note_id.unwrap();
    assert_eq!(
        read_version_content(&root, &a_id, la1.versions[0].record_id)
            .unwrap()
            .content,
        "two"
    );
    assert_eq!(
        read_version_content(&root, &b_id, lb1.versions[0].record_id)
            .unwrap()
            .content,
        "one"
    );
    assert!(total_pack_bytes(&root) <= CAP);
    assert!(!hist_dir.join("prune-txn.json").exists());
    assert!(foreign_tmp.is_file());
    let leftover_tx_tmps: Vec<_> = fs::read_dir(&hist_dir)
        .unwrap()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            (name.starts_with(".swtmp-") && name != ".swtmp-foreign-keep").then_some(name)
        })
        .collect();
    assert!(
        leftover_tx_tmps.is_empty(),
        "unexpected leftover tx temp files: {leftover_tx_tmps:?}"
    );

    // Second reopen is strictly idempotent.
    clear_history_mem_cache_for_tests(&root);
    let la2 = list_note_versions(&root, "a.md").unwrap();
    let lb2 = list_note_versions(&root, "b.md").unwrap();
    assert_eq!(la2.versions.len(), 1);
    assert_eq!(lb2.versions.len(), 1);
    assert!(total_pack_bytes(&root) <= CAP);

    // Follow-up capture respects cap without exceeding CAP or altering Markdown.
    let follow = {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "other",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap()
    };
    // Under V2, ManualSave is unprotected and vault-cap pruning follows count-prune order,
    // so the new AutoSave on b.md captures by evicting the unprotected older version within CAP.
    assert!(
        matches!(follow, CaptureOutcome::Captured { .. }),
        "expected Captured under V2 eviction order, got {follow:?}"
    );
    assert!(total_pack_bytes(&root) <= CAP);
    assert_eq!(read_note(&root, "a.md").unwrap(), "now");
    assert_eq!(read_note(&root, "b.md").unwrap(), "now");

    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
fn maybe_run_qa07_matrix_child() -> bool {
    let Some(child_root) = std::env::var_os("SW_QA07_MATRIX_CHILD_ROOT") else {
        return false;
    };
    let cap: u64 = std::env::var("SW_QA07_MATRIX_CAP")
        .expect("SW_QA07_MATRIX_CAP")
        .parse()
        .expect("valid CAP");
    let note_rel = std::env::var("SW_QA07_MATRIX_NOTE").unwrap_or_else(|_| "b.md".to_string());
    let prev_text = std::env::var("SW_QA07_MATRIX_PREV").unwrap_or_else(|_| "one".to_string());
    let disk_marker = std::env::var("SW_QA07_MATRIX_DISK").unwrap_or_else(|_| "now".to_string());
    let trigger = match std::env::var("SW_QA07_MATRIX_TRIGGER").as_deref() {
        Ok("auto") => HistoryTrigger::AutoSave,
        _ => HistoryTrigger::ManualSave,
    };
    let expect_err = std::env::var("SW_QA07_MATRIX_EXPECT_ERR").as_deref() == Ok("1");

    let r = std::path::PathBuf::from(child_root);
    let lock = acquire_vault_write_lock(&r).unwrap();
    let res = capture_pre_write_locked(
        &r,
        &lock,
        &note_rel,
        &prev_text,
        &content_hash(&disk_marker),
        trigger,
        HistoryRetentionLimits {
            max_vault_bytes: cap,
            ..Default::default()
        },
    );
    if expect_err {
        assert!(
            res.is_err(),
            "expected capture_pre_write_locked to fail cleanly, got {res:?}"
        );
    }
    true
}

#[cfg(windows)]
fn open_windows_lock_with_retry(path: &std::path::Path, share_mode: u32) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match fs::OpenOptions::new()
            .read(true)
            .share_mode(share_mode)
            .open(path)
        {
            Ok(f) => return f,
            Err(err) if err.raw_os_error() == Some(32) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(err) => panic!("failed to lock {}: {err}", path.display()),
        }
    }
}

#[cfg(windows)]
fn assert_no_extra_swtmp_except_foreign(hist_dir: &std::path::Path) {
    assert!(hist_dir.join(".swtmp-foreign-keep").is_file());
    let leftover_tx_tmps: Vec<_> = fs::read_dir(hist_dir)
        .unwrap()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            (name.starts_with(".swtmp-") && name != ".swtmp-foreign-keep").then_some(name)
        })
        .collect();
    assert!(
        leftover_tx_tmps.is_empty(),
        "unexpected leftover tx temp files: {leftover_tx_tmps:?}"
    );
}

#[cfg(windows)]
fn assert_qa07_reopen_idempotent_and_followup(
    root: &std::path::Path,
    cap: u64,
    expected_a: &[&str],
    expected_b: &[&str],
    expected_b_pack_bytes: Option<(&std::path::Path, u64)>,
    expect_followup_captured: bool,
) {
    let hist_dir = history_dir_for_root(root);

    // First reopen recovers cleanly within cap.
    clear_history_mem_cache_for_tests(root);
    let la1 = list_note_versions(root, "a.md").unwrap();
    let lb1 = list_note_versions(root, "b.md").unwrap();
    assert!(la1.warning.is_none());
    assert!(lb1.warning.is_none());
    assert_eq!(la1.versions.len(), expected_a.len());
    assert_eq!(lb1.versions.len(), expected_b.len());
    if !expected_a.is_empty() {
        let a_id = la1.note_id.clone().unwrap();
        for (i, exp) in expected_a.iter().enumerate() {
            assert_eq!(
                read_version_content(root, &a_id, la1.versions[i].record_id)
                    .unwrap()
                    .content,
                *exp
            );
        }
    }
    if !expected_b.is_empty() {
        let b_id = lb1.note_id.clone().unwrap();
        for (i, exp) in expected_b.iter().enumerate() {
            assert_eq!(
                read_version_content(root, &b_id, lb1.versions[i].record_id)
                    .unwrap()
                    .content,
                *exp
            );
        }
    }
    if let Some((b_pack, exp_len)) = expected_b_pack_bytes {
        assert_eq!(fs::metadata(b_pack).unwrap().len(), exp_len);
    }
    let bytes_after_first = total_pack_bytes(root);
    assert!(
        bytes_after_first <= cap,
        "bytes {bytes_after_first} > cap {cap}"
    );
    assert!(!hist_dir.join("prune-txn.json").exists());
    assert_no_extra_swtmp_except_foreign(&hist_dir);

    // Second reopen is strictly idempotent.
    clear_history_mem_cache_for_tests(root);
    let la2 = list_note_versions(root, "a.md").unwrap();
    let lb2 = list_note_versions(root, "b.md").unwrap();
    assert!(la2.warning.is_none());
    assert!(lb2.warning.is_none());
    assert_eq!(la2.versions.len(), expected_a.len());
    assert_eq!(lb2.versions.len(), expected_b.len());
    assert_eq!(total_pack_bytes(root), bytes_after_first);

    // Follow-up capture respects cap without exceeding it or altering Markdown.
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    let follow = {
        let lock = acquire_vault_write_lock(root).unwrap();
        capture_pre_write_locked(
            root,
            &lock,
            "b.md",
            "other",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap()
    };
    if expect_followup_captured {
        assert!(
            matches!(follow, CaptureOutcome::Captured { .. }),
            "expected follow-up capture to succeed cleanly within cap {cap}, got {follow:?}"
        );
    }
    assert!(total_pack_bytes(root) <= cap);
    assert_eq!(read_note(root, "a.md").unwrap(), "now");
    assert_eq!(read_note(root, "b.md").unwrap(), "now");
}

#[cfg(windows)]
#[test]
fn qa07_rollback_double_lock_recovers_cleanly() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_double_lock");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let a_pack = hist_dir.join(format!("{a_id}.swhst"));
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_a = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a_pack)
        .unwrap();
    let marker = "double-lock-marker";
    let marker_hash = content_hash(marker);
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "qa07_rollback_double_lock_recovers_cleanly"])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .env("SW_QA07_MATRIX_DISK", marker)
        .env("SW_QA07_MATRIX_EXPECT_ERR", "1")
        .spawn()
        .unwrap();

    let begin = std::time::Instant::now();
    while !fs::read_to_string(hist_dir.join("index.json"))
        .unwrap_or_default()
        .contains(&marker_hash)
    {
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not publish index.json within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    // Lock index.json while apply_ops_checked is stalled on hold_a so index rollback fails too.
    let hold_index = open_windows_lock_with_retry(&hist_dir.join("index.json"), 3);
    let status = worker.wait().unwrap();
    assert!(status.success(), "child assertion failed: {status:?}");

    // While locks remain held, prune-txn.json is preserved and reopen refuses corrupt access.
    assert!(hist_dir.join("prune-txn.json").is_file());
    clear_history_mem_cache_for_tests(&root);
    assert!(list_note_versions(&root, "a.md").is_err());

    drop(hold_index);
    drop(hold_a);

    assert_qa07_reopen_idempotent_and_followup(&root, cap, &["two", "one"], &[], None, true);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_rollback_target_lock_new_pack_recovers_cleanly() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_target_lock_new");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let a_pack = hist_dir.join(format!("{a_id}.swhst"));
    let orig_bytes = total_pack_bytes(&root);
    assert_eq!(orig_bytes, 126);
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_a = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a_pack)
        .unwrap();
    let marker = "target-lock-new-marker";
    let marker_hash = content_hash(marker);
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "qa07_rollback_target_lock_new_pack_recovers_cleanly",
        ])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .env("SW_QA07_MATRIX_DISK", marker)
        .env("SW_QA07_MATRIX_EXPECT_ERR", "1")
        .spawn()
        .unwrap();

    let begin = std::time::Instant::now();
    loop {
        let txn_exists = hist_dir.join("prune-txn.json").is_file();
        let idx_has = fs::read_to_string(hist_dir.join("index.json"))
            .unwrap_or_default()
            .contains(&marker_hash);
        if txn_exists && idx_has && total_pack_bytes(&root) > cap {
            break;
        }
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not create new B.swhst and publish index.json within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    let b_pack = fs::read_dir(&hist_dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .find(|p| p.extension().is_some_and(|s| s == "swhst") && *p != a_pack)
        .expect("newly created B.swhst pack");
    let hold_b = open_windows_lock_with_retry(&b_pack, 3);
    let status = worker.wait().unwrap();
    assert!(status.success(), "child assertion failed: {status:?}");

    assert!(hist_dir.join("prune-txn.json").is_file());
    clear_history_mem_cache_for_tests(&root);
    assert!(list_note_versions(&root, "a.md").is_err());

    drop(hold_b);
    drop(hold_a);

    assert_qa07_reopen_idempotent_and_followup(&root, cap, &["two", "one"], &[], None, true);
    assert!(total_pack_bytes(&root) <= cap);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_rollback_target_lock_recovers_cleanly() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_target_lock");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let seed_limits = HistoryRetentionLimits::default();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one_padding_text_to_prune_cleanly",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            seed_limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            seed_limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "b0",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            seed_limits,
        )
        .unwrap();
    }

    let cap = total_pack_bytes(&root);
    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let b_id = list_note_versions(&root, "b.md").unwrap().note_id.unwrap();
    let a_pack = hist_dir.join(format!("{a_id}.swhst"));
    let b_pack = hist_dir.join(format!("{b_id}.swhst"));
    let b_orig_len = fs::metadata(&b_pack).unwrap().len();
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_a = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a_pack)
        .unwrap();
    let marker = "target-lock-marker";
    let marker_hash = content_hash(marker);
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "qa07_rollback_target_lock_recovers_cleanly"])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .env("SW_QA07_MATRIX_NOTE", "b.md")
        .env("SW_QA07_MATRIX_PREV", "b1")
        .env("SW_QA07_MATRIX_DISK", marker)
        .env("SW_QA07_MATRIX_TRIGGER", "manual")
        .env("SW_QA07_MATRIX_EXPECT_ERR", "1")
        .spawn()
        .unwrap();

    let begin = std::time::Instant::now();
    while !fs::read_to_string(hist_dir.join("index.json"))
        .unwrap_or_default()
        .contains(&marker_hash)
    {
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not publish index.json within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    // Lock b.swhst without write sharing while apply_ops_checked is stalled on hold_a.
    let hold_b = open_windows_lock_with_retry(&b_pack, 1);
    let status = worker.wait().unwrap();
    assert!(status.success(), "child assertion failed: {status:?}");

    assert!(hist_dir.join("prune-txn.json").is_file());
    clear_history_mem_cache_for_tests(&root);
    assert!(list_note_versions(&root, "b.md").is_err());

    drop(hold_b);
    drop(hold_a);

    assert_qa07_reopen_idempotent_and_followup(
        &root,
        cap,
        &["two", "one_padding_text_to_prune_cleanly"],
        &["b0"],
        Some((&b_pack, b_orig_len)),
        false,
    );
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_rollback_interrupted_mid_undo_recovers_cleanly() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_interrupt_mid_undo");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let a_pack = hist_dir.join(format!("{a_id}.swhst"));
    let original_bytes = total_pack_bytes(&root);
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_a = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(&a_pack)
        .unwrap();
    let marker = "interrupt-rollback-marker";
    let marker_hash = content_hash(marker);
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "qa07_rollback_interrupted_mid_undo_recovers_cleanly",
        ])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .env("SW_QA07_MATRIX_DISK", marker)
        .spawn()
        .unwrap();

    let begin = std::time::Instant::now();
    while !fs::read_to_string(hist_dir.join("index.json"))
        .unwrap_or_default()
        .contains(&marker_hash)
    {
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not publish index.json within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }

    let hold_index = open_windows_lock_with_retry(&hist_dir.join("index.json"), 3);

    // Poll until R2 deletes B.swhst (bytes return to original_bytes) while index.json rollback is stalled.
    let rb_begin = std::time::Instant::now();
    loop {
        let txn_raw = fs::read_to_string(hist_dir.join("prune-txn.json")).unwrap_or_default();
        if txn_raw.contains("rolling_back") && total_pack_bytes(&root) <= original_bytes {
            break;
        }
        if rb_begin.elapsed().as_secs() > 6 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not complete target rollback before index restore within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(hist_dir.join("prune-txn.json").is_file());
    assert!(worker.try_wait().unwrap().is_none());
    worker.kill().unwrap();
    worker.wait().unwrap();

    drop(hold_index);
    drop(hold_a);

    assert_qa07_reopen_idempotent_and_followup(&root, cap, &["two", "one"], &[], None, true);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_rollback_interrupted_before_index_new_target_leaves_no_residue() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_pre_new");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_index = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(hist_dir.join("index.json"))
        .unwrap();
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "qa07_rollback_interrupted_before_index_new_target_leaves_no_residue",
        ])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .spawn()
        .unwrap();

    // Wait until child has written prune-txn.json + created new b.swhst and is retrying index.json.
    let begin = std::time::Instant::now();
    loop {
        let swhst_count = fs::read_dir(&hist_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("swhst"))
            .count();
        if hist_dir.join("prune-txn.json").is_file() && swhst_count >= 2 {
            break;
        }
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not reach pre-index publish window within timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    std::thread::sleep(std::time::Duration::from_millis(150));
    assert!(worker.try_wait().unwrap().is_none());
    worker.kill().unwrap();
    worker.wait().unwrap();

    drop(hold_index);

    assert_qa07_reopen_idempotent_and_followup(&root, cap, &["two", "one"], &[], None, true);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_rollback_interrupted_before_index_append_target_leaves_no_residue() {
    use std::os::windows::fs::OpenOptionsExt;

    if maybe_run_qa07_matrix_child() {
        return;
    }

    let root = temp_vault("qa07_rollback_pre_append");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 235;
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let seed_limits = HistoryRetentionLimits {
            max_vault_bytes: cap,
            ..Default::default()
        };
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            seed_limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            seed_limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "old",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            seed_limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let b_id = list_note_versions(&root, "b.md").unwrap().note_id.unwrap();
    let b_pack = hist_dir.join(format!("{b_id}.swhst"));
    let b_orig_len = fs::metadata(&b_pack).unwrap().len();
    fs::write(hist_dir.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();

    let hold_index = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(hist_dir.join("index.json"))
        .unwrap();
    let mut worker = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "qa07_rollback_interrupted_before_index_append_target_leaves_no_residue",
        ])
        .env("SW_QA07_MATRIX_CHILD_ROOT", &root)
        .env("SW_QA07_MATRIX_CAP", cap.to_string())
        .env("SW_QA07_MATRIX_NOTE", "b.md")
        .env("SW_QA07_MATRIX_PREV", "one")
        .env("SW_QA07_MATRIX_TRIGGER", "manual")
        .spawn()
        .unwrap();

    // Wait until child has appended to b.swhst and is retrying publish_staged_index.
    let begin = std::time::Instant::now();
    loop {
        let b_len = fs::metadata(&b_pack).map(|m| m.len()).unwrap_or(0);
        if hist_dir.join("prune-txn.json").is_file() && b_len > b_orig_len {
            break;
        }
        if begin.elapsed().as_secs() > 5 {
            let _ = worker.kill();
            let _ = worker.wait();
            panic!("child did not append b.swhst before index publish timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    std::thread::sleep(std::time::Duration::from_millis(150));
    assert!(worker.try_wait().unwrap().is_none());
    worker.kill().unwrap();
    worker.wait().unwrap();

    drop(hold_index);

    assert_qa07_reopen_idempotent_and_followup(
        &root,
        cap,
        &["two", "one"],
        &["old"],
        Some((&b_pack, b_orig_len)),
        true,
    );
    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn qa07_recovers_already_stranded_missing_target_when_pre_commit_packs_verified() {
    let root = temp_vault("qa07_stranded_missing_target");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let pre_index_raw = fs::read_to_string(hist_dir.join("index.json")).unwrap();
    let pre_index: serde_json::Value = serde_json::from_str(&pre_index_raw).unwrap();
    let mut committed_index = pre_index.clone();
    let b_id_hex = "000000000000dead";
    committed_index["entries"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({
            "note_id": b_id_hex,
            "rel_path": "b.md",
            "status": { "kind": "active" },
            "last_updated_ms": 1_u64,
            "last_content_hash": content_hash("now"),
            "last_trigger": "manual_save",
            "auto_window_start_ms": null,
            "auto_window_last_ms": null,
            "auto_window_record_id": null,
            "snapshot_count": 1_usize,
            "pack_bytes": 68_u64
        }));

    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let staged_name = ".swtmp-999-1-0";
    fs::write(hist_dir.join(staged_name), b"orphaned-staged").unwrap();
    let foreign_tmp = hist_dir.join(".swtmp-foreign-keep");
    fs::write(&foreign_tmp, b"keep-foreign").unwrap();

    let txn = serde_json::json!({
        "version": 1,
        "phase": "committing",
        "max_vault_bytes": cap,
        "target_note_id": b_id_hex,
        "target_pack_created": true,
        "target_prev_len": null,
        "target_backup_file_name": null,
        "staged_index_file_name": null,
        "ops": [{
            "kind": "replace_pack",
            "note_id": a_id,
            "staged_file_name": staged_name
        }],
        "pre_commit_index": pre_index,
        "committed_index": committed_index
    });
    fs::write(
        hist_dir.join("index.json"),
        serde_json::to_vec_pretty(&committed_index).unwrap(),
    )
    .unwrap();
    fs::write(
        hist_dir.join("prune-txn.json"),
        serde_json::to_vec_pretty(&txn).unwrap(),
    )
    .unwrap();

    // B.swhst is absent while index.json has committed_index and A.swhst is intact.
    assert_qa07_reopen_idempotent_and_followup(&root, cap, &["two", "one"], &[], None, true);

    // Subcase: appended B.swhst already truncated back to 1 snapshot while committed_index claims 2.
    let trunc_root = temp_vault("qa07_stranded_truncated_target");
    update_history_settings(&trunc_root, true, false).unwrap();
    create_note_with_content(&trunc_root, "a.md", "now").unwrap();
    create_note_with_content(&trunc_root, "b.md", "now").unwrap();
    let cap_trunc: u64 = 235;
    {
        let lock = acquire_vault_write_lock(&trunc_root).unwrap();
        let limits_trunc = HistoryRetentionLimits {
            max_vault_bytes: cap_trunc,
            ..Default::default()
        };
        capture_pre_write_locked(
            &trunc_root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits_trunc,
        )
        .unwrap();
        capture_pre_write_locked(
            &trunc_root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits_trunc,
        )
        .unwrap();
        capture_pre_write_locked(
            &trunc_root,
            &lock,
            "b.md",
            "old",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits_trunc,
        )
        .unwrap();
    }
    let trunc_hist = history_dir_for_root(&trunc_root);
    let pre_trunc_raw = fs::read_to_string(trunc_hist.join("index.json")).unwrap();
    let pre_trunc_idx: serde_json::Value = serde_json::from_str(&pre_trunc_raw).unwrap();
    let mut committed_trunc = pre_trunc_idx.clone();
    let ta_id = list_note_versions(&trunc_root, "a.md")
        .unwrap()
        .note_id
        .unwrap();
    let tb_id = list_note_versions(&trunc_root, "b.md")
        .unwrap()
        .note_id
        .unwrap();
    for entry in committed_trunc["entries"].as_array_mut().unwrap() {
        if entry["note_id"] == ta_id {
            entry["snapshot_count"] = serde_json::json!(1_usize);
        } else if entry["note_id"] == tb_id {
            entry["snapshot_count"] = serde_json::json!(2_usize);
        }
    }
    let trunc_staged = ".swtmp-888-1-0";
    fs::write(trunc_hist.join(trunc_staged), b"orphaned-staged").unwrap();
    fs::write(trunc_hist.join(".swtmp-foreign-keep"), b"keep-foreign").unwrap();
    let b_trunc_pack = trunc_hist.join(format!("{tb_id}.swhst"));
    let b_trunc_orig_len = fs::metadata(&b_trunc_pack).unwrap().len();
    let trunc_txn = serde_json::json!({
        "version": 1,
        "phase": "committing",
        "max_vault_bytes": cap_trunc,
        "target_note_id": tb_id,
        "target_pack_created": false,
        "target_prev_len": b_trunc_orig_len,
        "target_backup_file_name": null,
        "staged_index_file_name": null,
        "ops": [{
            "kind": "replace_pack",
            "note_id": ta_id,
            "staged_file_name": trunc_staged
        }],
        "pre_commit_index": pre_trunc_idx,
        "committed_index": committed_trunc
    });
    fs::write(
        trunc_hist.join("index.json"),
        serde_json::to_vec_pretty(&committed_trunc).unwrap(),
    )
    .unwrap();
    fs::write(
        trunc_hist.join("prune-txn.json"),
        serde_json::to_vec_pretty(&trunc_txn).unwrap(),
    )
    .unwrap();
    assert_qa07_reopen_idempotent_and_followup(
        &trunc_root,
        cap_trunc,
        &["two", "one"],
        &["old"],
        Some((&b_trunc_pack, b_trunc_orig_len)),
        true,
    );
    let _ = fs::remove_dir_all(&trunc_root);

    // Negative check: if pre-commit pack is missing too, recovery fails loudly and preserves txn.
    let neg_root = temp_vault("qa07_stranded_missing_precommit");
    update_history_settings(&neg_root, true, false).unwrap();
    create_note_with_content(&neg_root, "a.md", "now").unwrap();
    let neg_hist = history_dir_for_root(&neg_root);
    fs::write(
        neg_hist.join("index.json"),
        serde_json::to_vec_pretty(&committed_index).unwrap(),
    )
    .unwrap();
    fs::write(
        neg_hist.join("prune-txn.json"),
        serde_json::to_vec_pretty(&txn).unwrap(),
    )
    .unwrap();
    clear_history_mem_cache_for_tests(&neg_root);
    assert!(list_note_versions(&neg_root, "a.md").is_err());
    assert!(neg_hist.join("prune-txn.json").is_file());

    let _ = fs::remove_dir_all(&neg_root);
    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn qa07_compaction_unwritable_dir_returns_err_not_skipped_over_cap() {
    let root = temp_vault("qa07_compaction_unwritable_dir");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();

    let cap: u64 = 175;
    let limits = HistoryRetentionLimits {
        max_vault_bytes: cap,
        ..Default::default()
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::AutoSave,
            limits,
        )
        .unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "a.md",
            "two",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap();
    }

    let hist_dir = history_dir_for_root(&root);
    let index_path = hist_dir.join("index.json");
    set_index_write_blocked(&hist_dir, &index_path, true);
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let err = capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }
    set_index_write_blocked(&hist_dir, &index_path, false);

    clear_history_mem_cache_for_tests(&root);
    let la1 = list_note_versions(&root, "a.md").unwrap();
    assert_eq!(la1.versions.len(), 2);
    assert!(list_note_versions(&root, "b.md")
        .unwrap()
        .versions
        .is_empty());

    let out = {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "b.md",
            "one",
            &content_hash("now"),
            HistoryTrigger::ManualSave,
            limits,
        )
        .unwrap()
    };
    assert!(matches!(out, CaptureOutcome::Captured { .. }));
    assert!(total_pack_bytes(&root) <= cap);
    assert_eq!(list_note_versions(&root, "a.md").unwrap().versions.len(), 1);
    assert_eq!(list_note_versions(&root, "b.md").unwrap().versions.len(), 1);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn h2_over_limit_v163_packs_stay_intact_on_open_preview_and_trim_lazily_on_capture() {
    assert_eq!(MAX_SNAPSHOTS_PER_NOTE, 10);
    let root = temp_vault("h2_migration");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "now").unwrap();
    create_note_with_content(&root, "b.md", "now").unwrap();
    create_note_with_content(&root, "prot.md", "now").unwrap();

    let legacy_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 60,
        coalesce_window_ms: 0,
        ..HistoryRetentionLimits::default()
    };

    // Seed retention.json explicitly to 10 because 12-version packs use format v2.
    fs::write(
        history_dir_for_root(&root).join("retention.json"),
        r#"{"version":1,"max_versions":10}"#,
    )
    .unwrap();

    // Seed 12 mixed revisions for a.md and b.md (10 auto + 2 strong checkpoints), plus 12 protected for prot.md,
    // using fixed equal-spaced timestamps so tie-breaking ("drop older on tie") is deterministic.
    let base_ts: u64 = 1_700_000_000_000;
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        for i in 0..12 {
            let ts = base_ts + (i as u64) * 1_000;
            let trig = if i >= 10 {
                HistoryTrigger::PreAiEdit
            } else {
                HistoryTrigger::AutoSave
            };
            for note in ["a.md", "b.md"] {
                let body = format!("{note}-rev-{i:02}");
                let next = format!("{note}-next-{i:02}");
                capture_pre_write_locked_at(
                    &root,
                    &lock,
                    note,
                    &body,
                    &content_hash(&next),
                    trig,
                    legacy_limits,
                    ts,
                )
                .unwrap();
            }
            let prot_body = format!("prot-rev-{i:02}");
            capture_pre_write_locked_at(
                &root,
                &lock,
                "prot.md",
                &prot_body,
                &content_hash(&format!("prot-next-{i:02}")),
                HistoryTrigger::PreAiEdit,
                legacy_limits,
                ts,
            )
            .unwrap();
        }
    }

    let hist_dir = history_dir_for_root(&root);
    let a_id = list_note_versions(&root, "a.md").unwrap().note_id.unwrap();
    let b_id = list_note_versions(&root, "b.md").unwrap().note_id.unwrap();
    let p_id = list_note_versions(&root, "prot.md")
        .unwrap()
        .note_id
        .unwrap();
    let pack_hash = |id: &str| {
        content_hash(&String::from_utf8_lossy(
            &fs::read(hist_dir.join(format!("{id}.swhst"))).unwrap(),
        ))
    };
    let a_pack_before = pack_hash(&a_id);
    let b_pack_before = pack_hash(&b_id);
    let p_pack_before = pack_hash(&p_id);

    // Listing and previewing under default v1.6.4 limits must NOT eagerly trim any pack.
    clear_history_mem_cache_for_tests(&root);
    let la = list_note_versions(&root, "a.md").unwrap();
    let lb = list_note_versions(&root, "b.md").unwrap();
    let lp = list_note_versions(&root, "prot.md").unwrap();
    assert_eq!(la.versions.len(), 12);
    assert_eq!(lb.versions.len(), 12);
    assert_eq!(lp.versions.len(), 12);
    assert_eq!(
        read_version_content(&root, &a_id, la.versions.last().unwrap().record_id)
            .unwrap()
            .content,
        "a.md-rev-00"
    );
    assert_eq!(pack_hash(&a_id), a_pack_before);
    assert_eq!(pack_hash(&b_id), b_pack_before);
    assert_eq!(pack_hash(&p_id), p_pack_before);

    // Capturing 1 new version in a.md trims a.md to 10 (evicting oldest automatic revisions), leaving b.md untouched at 12.
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out = capture_pre_write_locked_at(
            &root,
            &lock,
            "a.md",
            "a.md-rev-12",
            &content_hash("a.md-next-12"),
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits {
                coalesce_window_ms: 0,
                ..HistoryRetentionLimits::default()
            },
            base_ts + 12_000,
        )
        .unwrap();
        assert!(matches!(out, CaptureOutcome::Captured { .. }));
    }
    let la_after = list_note_versions(&root, "a.md").unwrap();
    assert_eq!(la_after.versions.len(), 10);
    assert_eq!(
        list_note_versions(&root, "b.md").unwrap().versions.len(),
        12
    );
    assert_eq!(pack_hash(&b_id), b_pack_before);
    // Exact 10 retained for a.md: rev-03..rev-12 (newest first). Oldest automatic rev-00..rev-02 are gone.
    let a_texts: Vec<String> = la_after
        .versions
        .iter()
        .map(|v| {
            read_version_content(&root, &a_id, v.record_id)
                .unwrap()
                .content
        })
        .collect();
    assert!(!a_texts.contains(&"a.md-rev-00".to_string()));
    assert!(!a_texts.contains(&"a.md-rev-01".to_string()));
    assert!(!a_texts.contains(&"a.md-rev-02".to_string()));
    let expected_a: Vec<String> = (3..=12).rev().map(|i| format!("a.md-rev-{i:02}")).collect();
    assert_eq!(a_texts, expected_a);

    // Over-limit protected pack (12 strong checkpoints): under V2, up to floor(10/2)=5 newest are
    // strongly protected; on equal 1s gaps, the oldest unprotected rows drop first.
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let auto_cap = capture_pre_write_locked_at(
            &root,
            &lock,
            "prot.md",
            "prot-auto",
            &content_hash("prot-auto-next"),
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits {
                coalesce_window_ms: 0,
                ..HistoryRetentionLimits::default()
            },
            base_ts + 12_000,
        )
        .unwrap();
        assert!(matches!(auto_cap, CaptureOutcome::Captured { .. }));

        let prot_cap = capture_pre_write_locked_at(
            &root,
            &lock,
            "prot.md",
            "prot-rev-12",
            &content_hash("prot-next-12"),
            HistoryTrigger::PreAiEdit,
            HistoryRetentionLimits::default(),
            base_ts + 13_000,
        )
        .unwrap();
        assert!(matches!(prot_cap, CaptureOutcome::Captured { .. }));
    }
    let lp_after = list_note_versions(&root, "prot.md").unwrap();
    assert_eq!(lp_after.versions.len(), 10);
    let p_texts: Vec<String> = lp_after
        .versions
        .iter()
        .map(|v| {
            read_version_content(&root, &p_id, v.record_id)
                .unwrap()
                .content
        })
        .collect();
    // Exact 10 retained for prot.md (newest first): rev-12, prot-auto, rev-11..rev-04.
    let mut expected_p = vec!["prot-rev-12".to_string(), "prot-auto".to_string()];
    expected_p.extend((4..=11).rev().map(|i| format!("prot-rev-{i:02}")));
    assert_eq!(p_texts, expected_p);
    let oldest_retained =
        read_version_content(&root, &p_id, lp_after.versions.last().unwrap().record_id)
            .unwrap()
            .content;
    assert_eq!(oldest_retained, "prot-rev-04");
    assert_eq!(
        read_version_content(&root, &p_id, lp_after.versions[0].record_id)
            .unwrap()
            .content,
        "prot-rev-12"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn h3_ten_revision_eviction_order_coalescing_and_incompressible_byte_caps() {
    let root = temp_vault("h3_retention");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "mix.md", "v0").unwrap();

    // 1. Coalescing inside 3-minute window vs beyond 3 minutes, plus explicit checkpoint mix.
    let mut h = content_hash("v0");
    let mut saved_ids = Vec::new();
    let capture_mix = |text: &str, trig: HistoryTrigger, next: &str| -> CaptureOutcome {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked(
            &root,
            &lock,
            "mix.md",
            text,
            &content_hash(next),
            trig,
            HistoryRetentionLimits::default(),
        )
        .unwrap()
    };

    // First AutoSave captures baseline "v0" and opens 3-min window.
    let first = capture_mix("v0", HistoryTrigger::AutoSave, "v1");
    assert!(matches!(first, CaptureOutcome::Captured { .. }));
    // Second AutoSave within 3 min coalesces with post-write hash matching "v1".
    let coalesced = capture_mix("v1", HistoryTrigger::AutoSave, "v2");
    assert!(matches!(coalesced, CaptureOutcome::Coalesced));

    // With coalesce=0 (simulating elapsed > 3 min), capture mixed triggers up to 10:
    // keep ManualSave, PreAiEdit, PreRestore, PreDelete + 6 AutoSave = 10 total.
    let no_coalesce = HistoryRetentionLimits {
        coalesce_window_ms: 0,
        ..HistoryRetentionLimits::default()
    };
    let seq_triggers = [
        ("v2", HistoryTrigger::ManualSave),
        ("v3", HistoryTrigger::AutoSave),
        ("v4", HistoryTrigger::PreAiEdit),
        ("v5", HistoryTrigger::AutoSave),
        ("v6", HistoryTrigger::PreRestore),
        ("v7", HistoryTrigger::AutoSave),
        ("v8", HistoryTrigger::PreDelete),
        ("v9", HistoryTrigger::AutoSave),
        ("v10", HistoryTrigger::AutoSave),
    ];
    for (idx, (txt, trig)) in seq_triggers.iter().enumerate() {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out = capture_pre_write_locked(
            &root,
            &lock,
            "mix.md",
            txt,
            &content_hash(&format!("next-{idx}")),
            *trig,
            no_coalesce,
        )
        .unwrap();
        if let CaptureOutcome::Captured { record_id, .. } = out {
            saved_ids.push((record_id, txt.to_string(), *trig));
        } else {
            panic!("expected capture for {txt}, got {out:?}");
        }
    }
    assert_eq!(
        list_note_versions(&root, "mix.md").unwrap().versions.len(),
        10
    );

    // 11th AutoSave must evict oldest automatic ("v0"), keeping all 4 explicit checkpoints!
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out = capture_pre_write_locked(
            &root,
            &lock,
            "mix.md",
            "v11",
            &content_hash("next-11"),
            HistoryTrigger::AutoSave,
            no_coalesce,
        )
        .unwrap();
        assert!(matches!(out, CaptureOutcome::Captured { .. }));
    }
    let mix_list = list_note_versions(&root, "mix.md").unwrap();
    let mix_id = mix_list.note_id.unwrap();
    assert_eq!(mix_list.versions.len(), 10);
    let contents: Vec<String> = mix_list
        .versions
        .iter()
        .map(|v| {
            read_version_content(&root, &mix_id, v.record_id)
                .unwrap()
                .content
        })
        .collect();
    // Under V2, all 3 strong checkpoints (v4 PreAiEdit, v6 PreRestore, v8 PreDelete) survive.
    for expected_protected in ["v4", "v6", "v8"] {
        assert!(contents.contains(&expected_protected.to_string()));
    }
    let _ = h;
    h = content_hash("v11");
    let _ = h;

    // 2. Byte cap with incompressible pseudo-random ASCII leaves fewer than 10 snapshots and stays bounded.
    create_note_with_content(&root, "incomp.md", "seed").unwrap();
    let tight_limits = HistoryRetentionLimits {
        max_snapshots_per_note: 10,
        max_bytes_per_note: 1200,
        max_vault_bytes: 250 * 1024 * 1024,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    for step in 0..8 {
        let mut s = String::with_capacity(260);
        for _ in 0..260 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let ch = (b'A' + (state % 26) as u8) as char;
            s.push(ch);
        }
        let lock = acquire_vault_write_lock(&root).unwrap();
        let out = capture_pre_write_locked(
            &root,
            &lock,
            "incomp.md",
            &s,
            &content_hash(&format!("inc-next-{step}")),
            HistoryTrigger::ManualSave,
            tight_limits,
        )
        .unwrap();
        assert!(matches!(out, CaptureOutcome::Captured { .. }));
    }
    let incomp_id = list_note_versions(&root, "incomp.md")
        .unwrap()
        .note_id
        .unwrap();
    let incomp_pack_len =
        fs::metadata(history_dir_for_root(&root).join(format!("{incomp_id}.swhst")))
            .unwrap()
            .len();
    assert!(incomp_pack_len <= 1200);
    assert!(
        list_note_versions(&root, "incomp.md")
            .unwrap()
            .versions
            .len()
            < 10
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn h6_mcp_append_burst_preserves_exact_pre_agent_revision_within_ten_slots() {
    use skillweaver_lib::vault::{
        append_to_note_with_history, restore_history_version, AppendNoteOutcome,
        CheckedWriteOutcome,
    };

    let root = temp_vault("h6_mcp_burst");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "human.md", "manual-before").unwrap();

    // 1. Manual save produces an explicit checkpoint holding "manual-before" and disk holds "human-latest".
    let save_res = write_note_with_history(
        &root,
        "human.md",
        "human-latest",
        Some(&content_hash("manual-before")),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let mut cur_hash = match save_res {
        CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
        other => panic!("expected Saved, got {other:?}"),
    };

    // Helper to read all retained snapshot texts for human.md.
    let retained_texts = |r: &std::path::Path| -> Vec<String> {
        let list = list_note_versions(r, "human.md").unwrap();
        let note_id = list.note_id.unwrap();
        list.versions
            .iter()
            .map(|v| {
                read_version_content(r, &note_id, v.record_id)
                    .unwrap()
                    .content
            })
            .collect()
    };

    let texts0 = retained_texts(&root);
    assert!(texts0.contains(&"manual-before".to_string()));

    // 2. Issue 12 distinct MCP appends within 3 minutes (cold cache mid-burst simulates restart).
    for i in 1..=12 {
        if i == 6 {
            clear_history_mem_cache_for_tests(&root);
        }
        match append_to_note_with_history(
            &root,
            "human.md",
            &format!("agent-append-{i:02}"),
            Some(&cur_hash),
        )
        .unwrap()
        {
            AppendNoteOutcome::Appended {
                content_hash,
                history_warning,
                ..
            } => {
                assert!(
                    history_warning.is_none(),
                    "unexpected history warning on append {i}: {history_warning:?}"
                );
                cur_hash = content_hash;
            }
            other => panic!("append {i} failed: {other:?}"),
        }
        if matches!(i, 1 | 9 | 10 | 12) {
            let list = list_note_versions(&root, "human.md").unwrap();
            assert!(
                list.versions.len() <= MAX_SNAPSHOTS_PER_NOTE,
                "after append {i}: {} > {}",
                list.versions.len(),
                MAX_SNAPSHOTS_PER_NOTE
            );
            let texts = retained_texts(&root);
            assert!(
                texts.contains(&"manual-before".to_string()),
                "after append {i}: missing explicit manual-before"
            );
            assert!(
                texts.contains(&"human-latest".to_string()),
                "after append {i}: missing exact human-latest (got {texts:?})"
            );
        }
    }

    // 3. Failed append (stale hash) must not corrupt the window; next valid append still keeps exact human-latest.
    assert!(matches!(
        append_to_note_with_history(&root, "human.md", "bad", Some("deadbeef")).unwrap(),
        AppendNoteOutcome::Conflict
    ));
    let texts_after_fail = retained_texts(&root);
    assert!(texts_after_fail.contains(&"human-latest".to_string()));

    // 4. Intervening human save resets the MCP burst window so the next burst preserves the new human text.
    let disk_now = read_note(&root, "human.md").unwrap();
    let human2 = "human-after-burst";
    let human2_res = write_note_with_history(
        &root,
        "human.md",
        human2,
        Some(&content_hash(&disk_now)),
        false,
        HistoryTrigger::ManualSave,
        HistoryRequirement::BestEffort,
    )
    .unwrap();
    let mut hash2 = match human2_res {
        CheckedWriteOutcome::Saved { content_hash, .. } => content_hash,
        other => panic!("expected Saved, got {other:?}"),
    };
    for i in 1..=3 {
        match append_to_note_with_history(&root, "human.md", &format!("burst2-{i}"), Some(&hash2))
            .unwrap()
        {
            AppendNoteOutcome::Appended { content_hash, .. } => hash2 = content_hash,
            other => panic!("burst2 append {i} failed: {other:?}"),
        }
    }
    let texts_after_burst2 = retained_texts(&root);
    assert!(texts_after_burst2.contains(&human2.to_string()));

    // 5. External edit breaks hash chain so the next MCP append starts a fresh baseline.
    let ext_body = "external-before-burst3";
    fs::write(root.join("human.md"), ext_body).unwrap();
    let ext_hash = content_hash(ext_body);
    assert!(matches!(
        append_to_note_with_history(&root, "human.md", "burst3-1", Some(&ext_hash)).unwrap(),
        AppendNoteOutcome::Appended { .. }
    ));
    assert!(retained_texts(&root).contains(&ext_body.to_string()));

    // 6. Expired window (coalesce_window_ms = 0) captures a new McpWrite baseline cleanly.
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let disk_pre_exp = read_note(&root, "human.md").unwrap();
        let exp_limits = HistoryRetentionLimits {
            coalesce_window_ms: 0,
            ..HistoryRetentionLimits::default()
        };
        let exp_out = capture_pre_write_locked(
            &root,
            &lock,
            "human.md",
            &disk_pre_exp,
            &content_hash("after-expiry"),
            HistoryTrigger::McpWrite,
            exp_limits,
        )
        .unwrap();
        assert!(matches!(exp_out, CaptureOutcome::Captured { .. }));
    }

    // 7. Reopen and restore exact "human-latest" byte-for-byte.
    clear_history_mem_cache_for_tests(&root);
    let list_final = list_note_versions(&root, "human.md").unwrap();
    let note_id = list_final.note_id.unwrap();
    let target_rec = list_final
        .versions
        .iter()
        .find(|v| {
            read_version_content(&root, &note_id, v.record_id)
                .unwrap()
                .content
                == "human-latest"
        })
        .expect("human-latest revision must remain restorable")
        .record_id;
    let cur_disk_hash = content_hash(&read_note(&root, "human.md").unwrap());
    restore_history_version(
        &root,
        &note_id,
        target_rec,
        "human.md",
        Some(&cur_disk_hash),
    )
    .unwrap();
    assert_eq!(read_note(&root, "human.md").unwrap(), "human-latest");

    // 8. When all 10 slots hold ManualSave versions with fixed past timestamps (1,000 ms gaps),
    // MCP append succeeds cleanly without warning, keeps 10 versions, and retains checkpoint-09 and checkpoint-10.
    create_note_with_content(&root, "full.md", "checkpoint-10").unwrap();
    let full_hash = content_hash("checkpoint-10");
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        let limits = HistoryRetentionLimits::default();
        let seed_ts: u64 = 1_000_000;
        for i in 0..10u64 {
            let prev = if i == 0 {
                "init".to_string()
            } else {
                format!("checkpoint-{i:02}")
            };
            let next = format!("checkpoint-{:02}", i + 1);
            capture_pre_write_locked_at(
                &root,
                &lock,
                "full.md",
                &prev,
                &content_hash(&next),
                HistoryTrigger::ManualSave,
                limits,
                seed_ts + i * 1_000,
            )
            .unwrap();
        }
    }
    let before_full: Vec<String> = {
        let l = list_note_versions(&root, "full.md").unwrap();
        let nid = l.note_id.unwrap();
        assert_eq!(l.versions.len(), 10);
        l.versions
            .iter()
            .map(|v| {
                read_version_content(&root, &nid, v.record_id)
                    .unwrap()
                    .content
            })
            .collect()
    };
    // Under V2, 10 ManualSave slots are NOT strong checkpoints, so MCP append succeeds cleanly
    // while keeping 10 versions total.
    match append_to_note_with_history(&root, "full.md", "mcp-overflow", Some(&full_hash)).unwrap() {
        AppendNoteOutcome::Appended {
            history_warning, ..
        } => {
            assert!(
                history_warning.is_none(),
                "unexpected warning when evicting non-strong ManualSave slots: {history_warning:?}"
            );
        }
        other => panic!("expected Appended, got {other:?}"),
    }
    let after_full: Vec<String> = {
        let l = list_note_versions(&root, "full.md").unwrap();
        let nid = l.note_id.unwrap();
        assert_eq!(l.versions.len(), 10);
        l.versions
            .iter()
            .map(|v| {
                read_version_content(&root, &nid, v.record_id)
                    .unwrap()
                    .content
            })
            .collect()
    };
    assert!(after_full.contains(&before_full[0]));
    assert!(after_full.contains(&"checkpoint-10".to_string()));

    let _ = fs::remove_dir_all(&root);
}
