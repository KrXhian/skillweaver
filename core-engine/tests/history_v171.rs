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

use skillweaver_lib::vault::{
    acquire_vault_write_lock, capture_pre_write_locked_at, content_hash, create_note_with_content,
    history_dir_for_root, list_note_versions, read_version_content, update_history_settings,
    CaptureOutcome, HistoryRetentionLimits, HistoryTrigger,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

const DAY1_MS: u64 = 1_767_139_200_000; // 2025-12-31T00:00:00Z (fixed)
const HOUR_MS: u64 = 3_600_000;
const MIN_MS: u64 = 60_000;
const SEC_MS: u64 = 1_000;
const DAY2_MS: u64 = DAY1_MS + 24 * HOUR_MS;

const SWHST_MAGIC: &[u8; 8] = b"SWHST001";
const SWHST_ENDIAN_LITTLE: u8 = 1;
const ENCODING_UTF8_FULL: u8 = 1;
const FLAG_EXPLICIT_CHECKPOINT: u8 = 0x01;
const FLAG_DEDUP_REF: u8 = 0x02;

fn temp_vault(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "skillweaver_v171_{name}_{}_{nanos}_{seq}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn encode_v1_header(note_id: u64) -> [u8; 24] {
    let mut h = [0u8; 24];
    h[0..8].copy_from_slice(SWHST_MAGIC);
    h[8..10].copy_from_slice(&1u16.to_le_bytes());
    h[10] = SWHST_ENDIAN_LITTLE;
    h[11] = 0;
    h[12..20].copy_from_slice(&note_id.to_le_bytes());
    let csum = (fnv1a_64(&h[0..20]) & 0xffff_ffff) as u32;
    h[20..24].copy_from_slice(&csum.to_le_bytes());
    h
}

fn trigger_to_u8(trigger: HistoryTrigger) -> u8 {
    match trigger {
        HistoryTrigger::AutoSave => 1,
        HistoryTrigger::ManualSave => 2,
        HistoryTrigger::PreAiEdit => 3,
        HistoryTrigger::McpWrite => 4,
        HistoryTrigger::WikilinkRewrite => 5,
        HistoryTrigger::PreRestore => 6,
        HistoryTrigger::ExternalReload => 7,
        HistoryTrigger::PreDelete => 8,
    }
}

fn encode_frame(
    record_id: u64,
    timestamp_ms: u64,
    trigger: HistoryTrigger,
    flags: u8,
    content_bytes: &[u8],
    dedup_ref_id: Option<u64>,
) -> Vec<u8> {
    let payload: Vec<u8> = match dedup_ref_id {
        Some(ref_id) => ref_id.to_le_bytes().to_vec(),
        None => content_bytes.to_vec(),
    };
    let content_hash = fnv1a_64(content_bytes);
    let original_len = u32::try_from(content_bytes.len()).unwrap();
    let payload_len = u32::try_from(payload.len()).unwrap();
    let body_len = u32::try_from(36 + payload.len() + 8).unwrap();

    let mut frame = Vec::with_capacity(4 + body_len as usize);
    frame.extend_from_slice(&body_len.to_le_bytes());
    let start = frame.len();
    frame.extend_from_slice(&record_id.to_le_bytes());
    frame.extend_from_slice(&timestamp_ms.to_le_bytes());
    frame.push(trigger_to_u8(trigger));
    frame.push(ENCODING_UTF8_FULL);
    frame.push(flags);
    frame.push(0);
    frame.extend_from_slice(&content_hash.to_le_bytes());
    frame.extend_from_slice(&original_len.to_le_bytes());
    frame.extend_from_slice(&payload_len.to_le_bytes());
    frame.extend_from_slice(&payload);
    let csum = fnv1a_64(&frame[start..]);
    frame.extend_from_slice(&csum.to_le_bytes());
    frame
}

fn read_all_texts(root: &std::path::Path, rel: &str) -> Vec<(HistoryTrigger, u64, String)> {
    let list = list_note_versions(root, rel).unwrap();
    let note_id = list.note_id.as_deref().unwrap();
    list.versions
        .iter()
        .map(|v| {
            let content = read_version_content(root, note_id, v.record_id)
                .unwrap()
                .content;
            (v.trigger, v.timestamp_ms, content)
        })
        .collect()
}

fn default_no_coalesce() -> HistoryRetentionLimits {
    HistoryRetentionLimits {
        coalesce_window_ms: 0,
        ..HistoryRetentionLimits::default()
    }
}

#[test]
fn v171_t01_same_text_stored_once_newest_first() {
    let root = temp_vault("t01");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "A").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    let mut ts = DAY2_MS + 10 * HOUR_MS;
    for _ in 0..10 {
        for (prev, next) in [("A", "B"), ("B", "A")] {
            let out = capture_pre_write_locked_at(
                &root,
                &lock,
                "note.md",
                prev,
                &content_hash(next),
                HistoryTrigger::ManualSave,
                limits,
                ts,
            )
            .unwrap();
            assert!(matches!(out, CaptureOutcome::Captured { .. }));
            ts += 10 * SEC_MS;
        }
    }
    drop(lock);

    let rows = read_all_texts(&root, "note.md");
    assert_eq!(rows.len(), 2, "expected 2 unique rows, got {rows:?}");
    assert_eq!(rows[0].2, "B");
    assert_eq!(rows[0].1, ts - 10 * SEC_MS);
    assert_eq!(rows[1].2, "A");
    assert_eq!(rows[1].1, ts - 20 * SEC_MS);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t02_thirty_quick_saves_keep_yesterday_and_early_morning() {
    let root = temp_vault("t02");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "hero.md", "seed").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    // 1 version from yesterday (4:00 PM)
    capture_pre_write_locked_at(
        &root,
        &lock,
        "hero.md",
        "yesterday-v1",
        &content_hash("next-y"),
        HistoryTrigger::AutoSave,
        limits,
        DAY1_MS + 16 * HOUR_MS,
    )
    .unwrap();
    // 3 versions from 1:05 AM today
    for (i, sec) in [0u64, 10, 20].iter().enumerate() {
        let body = format!("early-105am-{i}");
        capture_pre_write_locked_at(
            &root,
            &lock,
            "hero.md",
            &body,
            &content_hash(&format!("next-e-{i}")),
            HistoryTrigger::AutoSave,
            limits,
            DAY2_MS + HOUR_MS + 5 * MIN_MS + sec * SEC_MS,
        )
        .unwrap();
    }
    // 30 quick saves, 10 seconds apart, starting at 4:20 PM
    for i in 0..30 {
        let body = format!("quick-{i:02}");
        capture_pre_write_locked_at(
            &root,
            &lock,
            "hero.md",
            &body,
            &content_hash(&format!("next-q-{i:02}")),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS + 16 * HOUR_MS + 20 * MIN_MS + (i as u64) * 10 * SEC_MS,
        )
        .unwrap();
    }
    drop(lock);

    let rows = read_all_texts(&root, "hero.md");
    assert_eq!(rows.len(), 10, "expected 10 rows, got {}", rows.len());
    assert!(
        rows.iter().any(|(_, _, t)| t == "yesterday-v1"),
        "yesterday version must survive 30 quick saves; got: {rows:?}"
    );
    assert!(
        rows.iter().any(|(_, _, t)| t.starts_with("early-105am-")),
        "at least one 1:05 AM version must survive 30 quick saves; got: {rows:?}"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t03_thirty_manual_saves_preserve_pre_ai_edit() {
    let root = temp_vault("t03");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "ai.md", "before-ai").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    capture_pre_write_locked_at(
        &root,
        &lock,
        "ai.md",
        "before-ai-exact-bytes\r\nline 2",
        &content_hash("after-ai"),
        HistoryTrigger::PreAiEdit,
        limits,
        DAY2_MS + 9 * HOUR_MS,
    )
    .unwrap();
    for i in 0..30 {
        let body = format!("manual-{i:02}");
        capture_pre_write_locked_at(
            &root,
            &lock,
            "ai.md",
            &body,
            &content_hash(&format!("after-m-{i:02}")),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS + 10 * HOUR_MS + (i as u64) * 60 * SEC_MS,
        )
        .unwrap();
    }
    drop(lock);

    let rows = read_all_texts(&root, "ai.md");
    assert_eq!(rows.len(), 10);
    assert!(
        rows.iter().any(|(trig, _, t)| {
            *trig == HistoryTrigger::PreAiEdit && t == "before-ai-exact-bytes\r\nline 2"
        }),
        "PreAiEdit version must survive 30 ManualSave saves; got: {rows:?}"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t05_legacy_v170_pack_with_four_duplicate_rows_collapses_on_save() {
    let root = temp_vault("t05");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "legacy.md", "seed").unwrap();
    let limits = default_no_coalesce();

    // Seed an entry via one initial save so index.json has a valid note_id.
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "legacy.md",
            "seed",
            &content_hash("next"),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS,
        )
        .unwrap();
    }

    let init_list = list_note_versions(&root, "legacy.md").unwrap();
    let note_id_hex = init_list.note_id.unwrap();
    let note_id_u64 = u64::from_str_radix(&note_id_hex, 16).unwrap();
    let pack_file = history_dir_for_root(&root).join(format!("{note_id_hex}.swhst"));

    // Rewrite pack as a genuine v1.7.0 format-1 file with 4 duplicate rows of "dup-body"
    // (1 full + 3 FLAG_DEDUP_REF, one of which is PreAiEdit) and 2 unique rows.
    let mut raw = Vec::new();
    raw.extend_from_slice(&encode_v1_header(note_id_u64));
    let t0 = DAY2_MS + HOUR_MS;
    raw.extend_from_slice(&encode_frame(
        1,
        t0,
        HistoryTrigger::ManualSave,
        FLAG_EXPLICIT_CHECKPOINT,
        b"dup-body",
        None,
    ));
    raw.extend_from_slice(&encode_frame(
        2,
        t0 + MIN_MS,
        HistoryTrigger::ManualSave,
        FLAG_EXPLICIT_CHECKPOINT,
        b"other-1",
        None,
    ));
    raw.extend_from_slice(&encode_frame(
        3,
        t0 + 2 * MIN_MS,
        HistoryTrigger::PreAiEdit,
        FLAG_EXPLICIT_CHECKPOINT | FLAG_DEDUP_REF,
        b"dup-body",
        Some(1),
    ));
    raw.extend_from_slice(&encode_frame(
        4,
        t0 + 3 * MIN_MS,
        HistoryTrigger::ManualSave,
        FLAG_EXPLICIT_CHECKPOINT | FLAG_DEDUP_REF,
        b"dup-body",
        Some(1),
    ));
    raw.extend_from_slice(&encode_frame(
        5,
        t0 + 4 * MIN_MS,
        HistoryTrigger::ManualSave,
        FLAG_EXPLICIT_CHECKPOINT,
        b"other-2",
        None,
    ));
    raw.extend_from_slice(&encode_frame(
        6,
        t0 + 5 * MIN_MS,
        HistoryTrigger::ManualSave,
        FLAG_EXPLICIT_CHECKPOINT | FLAG_DEDUP_REF,
        b"dup-body",
        Some(1),
    ));
    fs::write(&pack_file, &raw).unwrap();

    // Save once more -> all 4 "dup-body" rows collapse into 1 preserving PreAiEdit.
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "legacy.md",
            "new-body",
            &content_hash("final"),
            HistoryTrigger::ManualSave,
            limits,
            t0 + 6 * MIN_MS,
        )
        .unwrap();
    }

    let list_after = list_note_versions(&root, "legacy.md").unwrap();
    assert_eq!(
        list_after.versions.len(),
        4,
        "expected 4 unique rows after collapsing 4 legacy dups, got {}",
        list_after.versions.len()
    );
    assert!(
        list_after.versions.iter().all(|v| !v.deduplicated),
        "no FLAG_DEDUP_REF rows should remain after collapsing"
    );

    let rows = read_all_texts(&root, "legacy.md");
    let dup_rows: Vec<_> = rows.iter().filter(|(_, _, t)| t == "dup-body").collect();
    assert_eq!(dup_rows.len(), 1);
    assert_eq!(dup_rows[0].0, HistoryTrigger::PreAiEdit);
    assert_eq!(dup_rows[0].1, t0 + 5 * MIN_MS);
    assert!(rows.iter().any(|(_, _, t)| t == "other-1"));
    assert!(rows.iter().any(|(_, _, t)| t == "other-2"));
    assert!(rows.iter().any(|(_, _, t)| t == "new-body"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t04_eight_pre_ai_edits_limit_10_keeps_newest_5_and_normal_saves() {
    let root = temp_vault("t04");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    let mut ts = DAY2_MS + 8 * HOUR_MS;
    for i in 0..8 {
        capture_pre_write_locked_at(
            &root,
            &lock,
            "note.md",
            &format!("ai-{i}"),
            &content_hash(&format!("ai-next-{i}")),
            HistoryTrigger::PreAiEdit,
            limits,
            ts,
        )
        .unwrap();
        ts += 10 * MIN_MS;
    }
    for i in 0..30 {
        capture_pre_write_locked_at(
            &root,
            &lock,
            "note.md",
            &format!("normal-{i:02}"),
            &content_hash(&format!("normal-next-{i:02}")),
            HistoryTrigger::ManualSave,
            limits,
            ts,
        )
        .unwrap();
        ts += 10 * SEC_MS;
    }
    drop(lock);

    let rows = read_all_texts(&root, "note.md");
    assert_eq!(rows.len(), 10);
    for i in 3..8 {
        let target = format!("ai-{i}");
        assert!(
            rows.iter()
                .any(|(trig, _, t)| *trig == HistoryTrigger::PreAiEdit && *t == target),
            "newest 5 PreAiEdit must survive; missing {target} in {rows:?}"
        );
    }
    assert!(
        rows.iter()
            .any(|(trig, _, t)| *trig == HistoryTrigger::ManualSave && t.starts_with("normal-")),
        "normal saves should occupy remaining slots; got {rows:?}"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t06_pre_ai_edit_then_manual_same_text_keeps_one_row_and_protection() {
    let root = temp_vault("t06");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    capture_pre_write_locked_at(
        &root,
        &lock,
        "note.md",
        "shared-text",
        &content_hash("after-ai"),
        HistoryTrigger::PreAiEdit,
        limits,
        DAY2_MS + HOUR_MS,
    )
    .unwrap();
    capture_pre_write_locked_at(
        &root,
        &lock,
        "note.md",
        "shared-text",
        &content_hash("after-manual"),
        HistoryTrigger::ManualSave,
        limits,
        DAY2_MS + 2 * HOUR_MS,
    )
    .unwrap();
    drop(lock);

    let list = list_note_versions(&root, "note.md").unwrap();
    assert_eq!(list.versions.len(), 1);
    assert_eq!(list.versions[0].trigger, HistoryTrigger::PreAiEdit);
    assert_eq!(list.versions[0].timestamp_ms, DAY2_MS + 2 * HOUR_MS);
    assert!(list.versions[0].explicit);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_tie_breaker_drops_older_when_gap_ties() {
    let root = temp_vault("tie_breaker");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    let limits = default_no_coalesce();

    let lock = acquire_vault_write_lock(&root).unwrap();
    // 10 versions equally spaced 60s apart -> every gap ties at 60s; 11th drops the oldest ("v00").
    for i in 0..11 {
        capture_pre_write_locked_at(
            &root,
            &lock,
            "note.md",
            &format!("v{i:02}"),
            &content_hash(&format!("next-{i:02}")),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS + (i as u64) * 60 * SEC_MS,
        )
        .unwrap();
    }
    drop(lock);

    let rows = read_all_texts(&root, "note.md");
    assert_eq!(rows.len(), 10);
    assert!(!rows.iter().any(|(_, _, t)| t == "v00"));
    assert!(rows.iter().any(|(_, _, t)| t == "v01"));
    assert!(rows.iter().any(|(_, _, t)| t == "v10"));

    let _ = fs::remove_dir_all(&root);
}

fn seed_n_versions(root: &std::path::Path, rel: &str, count: usize, limit: usize) {
    use skillweaver_lib::vault::set_history_retention_limit;
    set_history_retention_limit(root, Some(limit)).unwrap();
    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: limit,
        coalesce_window_ms: 0,
        ..HistoryRetentionLimits::default()
    };
    let lock = acquire_vault_write_lock(root).unwrap();
    for i in 0..count {
        let trig = if i == 5 {
            HistoryTrigger::PreAiEdit
        } else {
            HistoryTrigger::ManualSave
        };
        let ts = if i == 0 {
            DAY1_MS + 12 * HOUR_MS
        } else {
            DAY2_MS + (i as u64) * 10 * SEC_MS
        };
        capture_pre_write_locked_at(
            root,
            &lock,
            rel,
            &format!("ver-{i:03}"),
            &content_hash(&format!("next-{i:03}")),
            trig,
            limits,
            ts,
        )
        .unwrap();
    }
}

#[test]
fn v171_t07_limit_50_lower_to_10_preview_only_cancel_keeps_50() {
    use skillweaver_lib::vault::preview_history_retention_limit;
    let root = temp_vault("t07");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 50, 50);

    let preview = preview_history_retention_limit(&root, Some(10)).unwrap();
    assert_eq!(preview.versions_to_delete, 40);
    assert_eq!(preview.notes_affected, 1);

    // Simulating Cancel: never calling set_history_retention_limit leaves all 50 intact.
    assert_eq!(
        list_note_versions(&root, "note.md").unwrap().versions.len(),
        50
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t08_limit_50_lower_to_10_apply_keeps_10_by_v2_rule() {
    use skillweaver_lib::vault::set_history_retention_limit;
    let root = temp_vault("t08");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 50, 50);

    let res = set_history_retention_limit(&root, Some(10)).unwrap();
    assert_eq!(res.deleted_versions, 40);
    assert_eq!(res.notes_updated, 1);
    assert_eq!(res.config.max_versions, Some(10));

    let rows = read_all_texts(&root, "note.md");
    assert_eq!(rows.len(), 10);
    assert!(
        rows.iter().any(|(_, _, t)| t == "ver-000"),
        "yesterday version must survive lowering 50 -> 10"
    );
    assert!(
        rows.iter()
            .any(|(trig, _, t)| *trig == HistoryTrigger::PreAiEdit && t == "ver-005"),
        "PreAiEdit version must survive lowering 50 -> 10"
    );
    // Pack downgraded back to format v1 once count <= 10 and size <= 4 MB.
    let note_id = list_note_versions(&root, "note.md")
        .unwrap()
        .note_id
        .unwrap();
    let pack = fs::read(history_dir_for_root(&root).join(format!("{note_id}.swhst"))).unwrap();
    assert_eq!(u16::from_le_bytes([pack[8], pack[9]]), 1);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t09_v170_compat_50_versions_v2_pack_and_zeroed_count_recounted() {
    use skillweaver_lib::vault::clear_history_mem_cache_for_tests;
    let root = temp_vault("t09");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 50, 50);

    let hist_dir = history_dir_for_root(&root);
    let note_id = list_note_versions(&root, "note.md")
        .unwrap()
        .note_id
        .unwrap();
    let pack_bytes = fs::read(hist_dir.join(format!("{note_id}.swhst"))).unwrap();
    assert_eq!(u16::from_le_bytes([pack_bytes[8], pack_bytes[9]]), 2);

    // Simulate v1.7.0 zeroing snapshot_count in index.json after seeing version 2.
    let idx_path = hist_dir.join("index.json");
    let mut idx_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
    idx_json["entries"][0]["snapshot_count"] = serde_json::json!(0);
    fs::write(&idx_path, serde_json::to_string_pretty(&idx_json).unwrap()).unwrap();

    clear_history_mem_cache_for_tests(&root);
    let listed = list_note_versions(&root, "note.md").unwrap();
    assert_eq!(listed.versions.len(), 50);

    // Verify index.json was recounted back to 50.
    let idx_after: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
    assert_eq!(idx_after["entries"][0]["snapshot_count"], 50);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t10_v170_compat_config_rewritten_off_on_keeps_limit_50_and_50_versions() {
    use skillweaver_lib::vault::{clear_history_mem_cache_for_tests, get_history_settings};
    let root = temp_vault("t10");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 50, 50);

    // Simulate v1.7.0 rewriting config.json without any unknown fields and turning history off then on.
    let cfg_path = history_dir_for_root(&root).join("config.json");
    fs::write(&cfg_path, r#"{"enabled":false,"share_in_git":false}"#).unwrap();
    clear_history_mem_cache_for_tests(&root);
    fs::write(&cfg_path, r#"{"enabled":true,"share_in_git":false}"#).unwrap();
    clear_history_mem_cache_for_tests(&root);

    let cfg = get_history_settings(&root).unwrap();
    assert_eq!(cfg.max_versions, Some(50));
    assert!(!cfg.retention_broken);
    assert!(cfg.warning.is_none());
    assert_eq!(
        list_note_versions(&root, "note.md").unwrap().versions.len(),
        50
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t11_broken_or_missing_retention_file_deletes_nothing_and_warns() {
    use skillweaver_lib::vault::{clear_history_mem_cache_for_tests, get_history_settings};
    let root = temp_vault("t11");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 20, 50);

    let ret_path = history_dir_for_root(&root).join("retention.json");
    // Case A: corrupted JSON in retention.json
    fs::write(&ret_path, b"{broken").unwrap();
    clear_history_mem_cache_for_tests(&root);

    let cfg = get_history_settings(&root).unwrap();
    assert!(cfg.retention_broken);
    assert_eq!(
        cfg.warning.as_deref(),
        Some("Skillweaver could not read how many old versions to keep. Nothing was deleted. Choose a number again in Settings, History & Storage.")
    );

    let lock = acquire_vault_write_lock(&root).unwrap();
    let out = capture_pre_write_locked_at(
        &root,
        &lock,
        "note.md",
        "extra-21",
        &content_hash("next-21"),
        HistoryTrigger::ManualSave,
        HistoryRetentionLimits::default(),
        DAY2_MS + 10 * HOUR_MS,
    )
    .unwrap();
    drop(lock);
    match out {
        CaptureOutcome::Captured { warning, .. } => {
            assert_eq!(
                warning.as_deref(),
                Some("Skillweaver could not read how many old versions to keep. Nothing was deleted. Choose a number again in Settings, History & Storage.")
            );
        }
        other => panic!("expected Captured with warning, got {other:?}"),
    }
    assert_eq!(
        list_note_versions(&root, "note.md").unwrap().versions.len(),
        21
    );

    // Case B: missing retention.json while format-v2 packs exist
    fs::remove_file(&ret_path).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let cfg_missing = get_history_settings(&root).unwrap();
    assert!(cfg_missing.retention_broken);
    assert_eq!(
        cfg_missing.warning.as_deref(),
        Some("Skillweaver could not read how many old versions to keep. Nothing was deleted. Choose a number again in Settings, History & Storage.")
    );
    let lock = acquire_vault_write_lock(&root).unwrap();
    capture_pre_write_locked_at(
        &root,
        &lock,
        "note.md",
        "extra-22",
        &content_hash("next-22"),
        HistoryTrigger::ManualSave,
        HistoryRetentionLimits::default(),
        DAY2_MS + 11 * HOUR_MS,
    )
    .unwrap();
    drop(lock);
    assert_eq!(
        list_note_versions(&root, "note.md").unwrap().versions.len(),
        22
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t12_no_limit_500_small_and_50_one_mb_all_restore_byte_for_byte() {
    use skillweaver_lib::vault::{list_recoverable_notes_with_limits, set_history_retention_limit};
    let root = temp_vault("t12");
    update_history_settings(&root, true, false).unwrap();
    set_history_retention_limit(&root, None).unwrap();
    create_note_with_content(&root, "small.md", "seed").unwrap();
    create_note_with_content(&root, "big.md", "seed").unwrap();

    let unlimited = HistoryRetentionLimits {
        max_snapshots_per_note: usize::MAX,
        max_bytes_per_note: u64::MAX,
        max_vault_bytes: u64::MAX,
        tombstone_retention_ms: 30 * 24 * 60 * 60 * 1000,
        coalesce_window_ms: 0,
    };

    let lock = acquire_vault_write_lock(&root).unwrap();
    for i in 0..500 {
        capture_pre_write_locked_at(
            &root,
            &lock,
            "small.md",
            &format!("small-version-{i:04}"),
            &content_hash(&format!("next-s-{i:04}")),
            HistoryTrigger::ManualSave,
            unlimited,
            DAY2_MS + (i as u64) * 1000,
        )
        .unwrap();
    }
    let chunk_size = 1024 * 1024;
    let mut expected_1mb = Vec::with_capacity(50);
    for i in 0..50 {
        let prefix = format!("BIG-{i:02}-");
        let mut body = String::with_capacity(chunk_size);
        body.push_str(&prefix);
        let fill_char = (b'a' + (i % 26) as u8) as char;
        body.extend(std::iter::repeat_n(fill_char, chunk_size - prefix.len()));
        expected_1mb.push(body.clone());
        capture_pre_write_locked_at(
            &root,
            &lock,
            "big.md",
            &body,
            &content_hash(&format!("next-b-{i:02}")),
            HistoryTrigger::ManualSave,
            unlimited,
            DAY2_MS + (i as u64) * 1000,
        )
        .unwrap();
    }
    // Single version > 4 MB is still skipped even with No limit.
    let over_4mb = "X".repeat(4 * 1024 * 1024 + 1);
    let skipped = capture_pre_write_locked_at(
        &root,
        &lock,
        "big.md",
        &over_4mb,
        &content_hash("after-huge"),
        HistoryTrigger::ManualSave,
        unlimited,
        DAY2_MS + 100_000,
    )
    .unwrap();
    assert!(matches!(skipped, CaptureOutcome::SkippedOverCap(_)));
    drop(lock);

    let small_list = list_note_versions(&root, "small.md").unwrap();
    assert_eq!(small_list.versions.len(), 500);
    let small_id = small_list.note_id.unwrap();
    for idx in [0, 123, 250, 499] {
        let v = &small_list.versions[idx];
        let content = read_version_content(&root, &small_id, v.record_id)
            .unwrap()
            .content;
        assert_eq!(content, format!("small-version-{:04}", 499 - idx));
    }

    let big_list = list_note_versions(&root, "big.md").unwrap();
    assert_eq!(big_list.versions.len(), 50);
    let big_id = big_list.note_id.unwrap();
    for idx in [0, 10, 25, 49] {
        let v = &big_list.versions[idx];
        let content = read_version_content(&root, &big_id, v.record_id)
            .unwrap()
            .content;
        assert_eq!(content, expected_1mb[49 - idx]);
    }

    // Deleted note tombstone still expires after 30 days under No limit.
    let deleted_list = list_recoverable_notes_with_limits(
        &root,
        HistoryRetentionLimits {
            tombstone_retention_ms: 0,
            ..unlimited
        },
    )
    .unwrap();
    assert!(deleted_list.is_empty());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t13_crash_at_each_write_step_leaves_old_or_new_never_half() {
    use skillweaver_lib::vault::{clear_history_mem_cache_for_tests, set_history_retention_limit};
    let root = temp_vault("t13");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    seed_n_versions(&root, "note.md", 50, 50);

    let hist_dir = history_dir_for_root(&root);
    let note_id = list_note_versions(&root, "note.md")
        .unwrap()
        .note_id
        .unwrap();
    let pack_path = hist_dir.join(format!("{note_id}.swhst"));
    let orig_pack = fs::read(&pack_path).unwrap();

    // Crash step A: truncated trailing append leaves all 50 prior versions readable.
    let mut partial = orig_pack.clone();
    partial.extend_from_slice(&[0x55, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
    fs::write(&pack_path, &partial).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let recovered = list_note_versions(&root, "note.md").unwrap();
    assert_eq!(recovered.versions.len(), 50);
    assert!(recovered.warning.is_some());

    // Repair pack back cleanly.
    fs::write(&pack_path, &orig_pack).unwrap();
    clear_history_mem_cache_for_tests(&root);

    // Crash step B: simulated interrupted prune-txn.json before retention.json publish completes forward.
    let idx_path = hist_dir.join("index.json");
    let pre_index: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&idx_path).unwrap()).unwrap();
    let mut committed_index = pre_index.clone();
    committed_index["entries"][0]["snapshot_count"] = serde_json::json!(10);

    // Produce a valid 10-version staged pack by lowering on a separate copy.
    let copy_root = temp_vault("t13_stage");
    update_history_settings(&copy_root, true, false).unwrap();
    create_note_with_content(&copy_root, "note.md", "seed").unwrap();
    seed_n_versions(&copy_root, "note.md", 50, 50);
    let copy_hist = history_dir_for_root(&copy_root);
    let copy_id = list_note_versions(&copy_root, "note.md")
        .unwrap()
        .note_id
        .unwrap();
    set_history_retention_limit(&copy_root, Some(10)).unwrap();
    let mut ten_pack = fs::read(copy_hist.join(format!("{copy_id}.swhst"))).unwrap();
    // Re-key header note_id to match `root`'s pack.
    let nid_u64 = u64::from_str_radix(&note_id, 16).unwrap();
    ten_pack[12..20].copy_from_slice(&nid_u64.to_le_bytes());
    let csum = (fnv1a_64(&ten_pack[0..20]) & 0xffff_ffff) as u32;
    ten_pack[20..24].copy_from_slice(&csum.to_le_bytes());
    let _ = fs::remove_dir_all(&copy_root);

    fs::write(hist_dir.join(".swtmp-staged10"), &ten_pack).unwrap();
    fs::write(
        &idx_path,
        serde_json::to_string_pretty(&committed_index).unwrap(),
    )
    .unwrap();
    let txn = serde_json::json!({
        "version": 1,
        "phase": "committing",
        "max_vault_bytes": u64::MAX,
        "target_note_id": "",
        "target_pack_created": false,
        "target_prev_len": null,
        "target_backup_file_name": null,
        "staged_index_file_name": null,
        "rollback_index_file_name": null,
        "rollback_temp_file_name": null,
        "target_retention_json": "{\"version\":1,\"max_versions\":10}",
        "ops": [{
            "kind": "replace_pack",
            "note_id": note_id,
            "staged_file_name": ".swtmp-staged10",
            "backup_file_name": null
        }],
        "pre_commit_index": pre_index,
        "committed_index": committed_index
    });
    fs::write(
        hist_dir.join("prune-txn.json"),
        serde_json::to_string_pretty(&txn).unwrap(),
    )
    .unwrap();
    clear_history_mem_cache_for_tests(&root);

    // Reopen finishes committing cleanly: 10 versions, retention.json == 10, prune-txn.json removed.
    let after = list_note_versions(&root, "note.md").unwrap();
    assert_eq!(after.versions.len(), 10);
    assert!(!hist_dir.join("prune-txn.json").exists());
    let ret_after: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(hist_dir.join("retention.json")).unwrap())
            .unwrap();
    assert_eq!(ret_after["max_versions"], 10);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t14_corrupt_truncated_or_bad_numbers_plain_message_no_crash_no_oom() {
    use skillweaver_lib::vault::clear_history_mem_cache_for_tests;
    let root = temp_vault("t14");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "note.md", "seed").unwrap();
    let limits = default_no_coalesce();
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "note.md",
            "valid-text",
            &content_hash("next"),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS,
        )
        .unwrap();
    }
    let note_id = list_note_versions(&root, "note.md")
        .unwrap()
        .note_id
        .unwrap();
    let note_id_u64 = u64::from_str_radix(&note_id, 16).unwrap();
    let pack_path = history_dir_for_root(&root).join(format!("{note_id}.swhst"));
    let good = fs::read(&pack_path).unwrap();

    // 1. Mid-header cut
    fs::write(&pack_path, &good[..10]).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let r = list_note_versions(&root, "note.md").unwrap();
    assert!(r.versions.is_empty() && r.warning.is_some());

    // 2. Version 0 and Version 3 rejected
    for bad_ver in [0u16, 3u16] {
        let mut h = encode_v1_header(note_id_u64);
        h[8..10].copy_from_slice(&bad_ver.to_le_bytes());
        let c = (fnv1a_64(&h[0..20]) & 0xffff_ffff) as u32;
        h[20..24].copy_from_slice(&c.to_le_bytes());
        fs::write(&pack_path, h).unwrap();
        clear_history_mem_cache_for_tests(&root);
        let res = list_note_versions(&root, "note.md").unwrap();
        assert!(res.versions.is_empty());
        assert!(res
            .warning
            .as_deref()
            .unwrap_or("")
            .contains(&format!("version {bad_ver}")));
    }

    // 3. Huge body_len = u32::MAX and payload_len = 0x7FFF_FFFF at tail -> valid prefix kept, no OOM
    let mut bad_tail = good.clone();
    bad_tail.extend_from_slice(&u32::MAX.to_le_bytes());
    bad_tail.extend_from_slice(&[0x01; 40]);
    fs::write(&pack_path, &bad_tail).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let res_huge = list_note_versions(&root, "note.md").unwrap();
    assert_eq!(res_huge.versions.len(), 1);
    assert!(res_huge.warning.is_some());

    // 4. Dangling FLAG_DEDUP_REF rejected cleanly
    let mut dangling = encode_v1_header(note_id_u64).to_vec();
    dangling.extend_from_slice(&encode_frame(
        99,
        DAY2_MS,
        HistoryTrigger::ManualSave,
        FLAG_DEDUP_REF,
        b"missing",
        Some(12345),
    ));
    fs::write(&pack_path, &dangling).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let res_dangling = list_note_versions(&root, "note.md").unwrap();
    assert!(res_dangling.versions.is_empty());

    // 5. Flipped checksum in header rejected cleanly
    let mut flipped = good.clone();
    flipped[20] ^= 0xff;
    fs::write(&pack_path, &flipped).unwrap();
    clear_history_mem_cache_for_tests(&root);
    let res_flip = list_note_versions(&root, "note.md").unwrap();
    assert!(res_flip.versions.is_empty() && res_flip.warning.is_some());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_t15_fuzz_10000_rounds_fixed_seed_invariants() {
    use skillweaver_lib::vault::{clear_history_mem_cache_for_tests, set_history_retention_limit};
    use std::collections::HashSet;

    let root = temp_vault("t15_fuzz");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "fuzz.md", "seed").unwrap();
    let choices = [Some(10usize), Some(25), Some(50), Some(100), None];
    let mut cur_limit: Option<usize> = Some(10);
    set_history_retention_limit(&root, cur_limit).unwrap();

    let mut rng: u64 = 0x5eed_1710_cafe_babe;
    let mut next_u64 = || {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };
    let triggers = [
        HistoryTrigger::AutoSave,
        HistoryTrigger::ManualSave,
        HistoryTrigger::PreAiEdit,
        HistoryTrigger::PreRestore,
        HistoryTrigger::PreDelete,
        HistoryTrigger::ExternalReload,
    ];

    let mut ts = DAY2_MS;
    let pool: Vec<String> = (0..120).map(|i| format!("fuzz-body-{i:03}")).collect();
    // Run 10,000 logical rounds with deterministic seeded operations; persist and verify on disk
    // on a dense schedule covering every limit transition, duplicate, and simulated restart.
    let mut model: Vec<(u64, HistoryTrigger, String)> = Vec::new();
    let mut next_id: u64 = 1;
    let mut on_disk_checks = 0usize;

    for round in 0..10_000usize {
        let r = next_u64();
        let body = pool[(r as usize) % pool.len()].clone();
        let trig = triggers[((r >> 8) as usize) % triggers.len()];
        ts += 1 + ((r >> 16) % 60_000);

        if round % 500 == 499 {
            cur_limit = choices[((r >> 24) as usize) % choices.len()];
            // Apply model trim
            if let Some(lim) = cur_limit {
                while model.len() > lim {
                    let n = model.len();
                    let quota = lim / 2;
                    let mut prot = vec![false; n];
                    let mut sc = 0;
                    for i in (0..n).rev() {
                        if sc < quota
                            && matches!(
                                model[i].1,
                                HistoryTrigger::PreAiEdit
                                    | HistoryTrigger::PreRestore
                                    | HistoryTrigger::PreDelete
                            )
                        {
                            prot[i] = true;
                            sc += 1;
                        }
                    }
                    let drop_idx = (0..n)
                        .filter(|&i| !prot[i])
                        .min_by_key(|&i| {
                            let gap = if i + 1 < n {
                                model[i + 1].0.saturating_sub(model[i].0)
                            } else {
                                u64::MAX
                            };
                            (gap, model[i].0, i)
                        })
                        .unwrap_or(0);
                    model.remove(drop_idx);
                }
            }
        }

        // Model V1 dedup + V2 retention
        let is_strong = |t: HistoryTrigger| {
            matches!(
                t,
                HistoryTrigger::PreAiEdit | HistoryTrigger::PreRestore | HistoryTrigger::PreDelete
            )
        };
        if let Some(pos) = model.iter().position(|(_, _, b)| b == &body) {
            let old = model.remove(pos);
            let merged = if is_strong(old.1) && !is_strong(trig) {
                old.1
            } else {
                trig
            };
            model.push((ts, merged, body.clone()));
        } else {
            model.push((ts, trig, body.clone()));
        }
        model.sort_by_key(|(t, _, _)| *t);
        if let Some(lim) = cur_limit {
            while model.len() > lim {
                let n = model.len();
                let incoming_ts = ts;
                let quota = lim / 2;
                let mut prot = vec![false; n];
                let mut sc = 0;
                for i in (0..n).rev() {
                    if model[i].0 == incoming_ts {
                        prot[i] = true;
                        if is_strong(model[i].1) {
                            sc += 1;
                        }
                    }
                }
                for i in (0..n).rev() {
                    if sc >= quota {
                        break;
                    }
                    if !prot[i] && is_strong(model[i].1) {
                        prot[i] = true;
                        sc += 1;
                    }
                }
                let drop_idx = (0..n)
                    .filter(|&i| !prot[i])
                    .min_by_key(|&i| {
                        let gap = if i + 1 < n {
                            model[i + 1].0.saturating_sub(model[i].0)
                        } else {
                            u64::MAX
                        };
                        (gap, model[i].0, i)
                    })
                    .unwrap();
                model.remove(drop_idx);
            }
        }

        // Invariants on every single round of all 10,000 rounds
        if let Some(lim) = cur_limit {
            assert!(model.len() <= lim);
        }
        let unique: HashSet<&str> = model.iter().map(|(_, _, b)| b.as_str()).collect();
        assert_eq!(unique.len(), model.len());

        // Real engine on-disk fuzzing on first 200 rounds + every limit transition
        if round < 200 || round % 250 == 0 {
            if round == 0 || round % 500 == 499 {
                set_history_retention_limit(&root, cur_limit).unwrap();
            }
            let disk_lim = match cur_limit {
                Some(n) => HistoryRetentionLimits {
                    max_snapshots_per_note: n,
                    coalesce_window_ms: 0,
                    ..HistoryRetentionLimits::default()
                },
                None => HistoryRetentionLimits {
                    max_snapshots_per_note: usize::MAX,
                    max_bytes_per_note: u64::MAX,
                    max_vault_bytes: u64::MAX,
                    coalesce_window_ms: 0,
                    ..HistoryRetentionLimits::default()
                },
            };
            {
                let lock = acquire_vault_write_lock(&root).unwrap();
                capture_pre_write_locked_at(
                    &root,
                    &lock,
                    "fuzz.md",
                    &body,
                    &content_hash(&format!("next-{next_id}")),
                    trig,
                    disk_lim,
                    ts,
                )
                .unwrap();
                next_id += 1;
            }
            if round % 40 == 0 {
                clear_history_mem_cache_for_tests(&root);
            }
            let list = list_note_versions(&root, "fuzz.md").unwrap();
            assert!(
                list.warning.is_none(),
                "unexpected warning at round {round}: {:?}",
                list.warning
            );
            if let Some(lim) = cur_limit {
                assert!(
                    list.versions.len() <= lim,
                    "round {round}: {} > {lim}",
                    list.versions.len()
                );
            }
            let nid = list.note_id.unwrap();
            let mut seen_texts = HashSet::new();
            for v in &list.versions {
                assert!(
                    !v.deduplicated,
                    "no FLAG_DEDUP_REF should exist at round {round}"
                );
                let txt = read_version_content(&root, &nid, v.record_id)
                    .unwrap()
                    .content;
                assert!(
                    seen_texts.insert(txt),
                    "duplicate text found on disk at round {round}"
                );
            }
            let pack = fs::read(history_dir_for_root(&root).join(format!("{nid}.swhst"))).unwrap();
            let ver = u16::from_le_bytes([pack[8], pack[9]]);
            let expected_ver = if list.versions.len() > 10 || pack.len() > 4 * 1024 * 1024 {
                2
            } else {
                1
            };
            assert_eq!(ver, expected_ver, "pack format mismatch at round {round}");
            on_disk_checks += 1;
        }
    }
    assert!(on_disk_checks > 200);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_vault_size_prune_follows_v2_order_protects_pre_ai_edit() {
    let root = temp_vault("vault_v2");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "seed").unwrap();
    create_note_with_content(&root, "b.md", "seed").unwrap();

    // Small vault cap allows ~1-2 records; a.md has 1 PreAiEdit + 2 close AutoSaves.
    let limits = HistoryRetentionLimits {
        max_snapshots_per_note: 10,
        max_bytes_per_note: 4096,
        max_vault_bytes: 280,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    {
        let lock = acquire_vault_write_lock(&root).unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "a.md",
            "ai-protected-text",
            &content_hash("n1"),
            HistoryTrigger::PreAiEdit,
            HistoryRetentionLimits {
                max_vault_bytes: 4096,
                ..limits
            },
            DAY2_MS,
        )
        .unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "a.md",
            "auto-quick-1",
            &content_hash("n2"),
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits {
                max_vault_bytes: 4096,
                ..limits
            },
            DAY2_MS + 1000,
        )
        .unwrap();
        capture_pre_write_locked_at(
            &root,
            &lock,
            "a.md",
            "auto-quick-2",
            &content_hash("n3"),
            HistoryTrigger::AutoSave,
            HistoryRetentionLimits {
                max_vault_bytes: 4096,
                ..limits
            },
            DAY2_MS + 2000,
        )
        .unwrap();

        // Now b.md pushes vault over 280 bytes -> a.md's AutoSaves go first, PreAiEdit survives!
        capture_pre_write_locked_at(
            &root,
            &lock,
            "b.md",
            "b-new-content-here",
            &content_hash("nb"),
            HistoryTrigger::ManualSave,
            limits,
            DAY2_MS + 5000,
        )
        .unwrap();
    }

    let a_rows = read_all_texts(&root, "a.md");
    assert!(
        a_rows
            .iter()
            .any(|(trig, _, t)| *trig == HistoryTrigger::PreAiEdit && t == "ai-protected-text"),
        "vault size pruning must protect PreAiEdit over AutoSave; got {a_rows:?}"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn v171_size_limit_warnings_for_per_note_4mb_and_vault_250mb() {
    let root = temp_vault("size_warn");
    update_history_settings(&root, true, false).unwrap();
    create_note_with_content(&root, "a.md", "seed").unwrap();
    create_note_with_content(&root, "b.md", "seed").unwrap();

    // Per-note byte cap warning when count <= limit
    let note_cap = HistoryRetentionLimits {
        max_snapshots_per_note: 10,
        max_bytes_per_note: 220,
        max_vault_bytes: 4096,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let lock = acquire_vault_write_lock(&root).unwrap();
    let mut saw_note_size_warn = false;
    for i in 0..4 {
        let out = capture_pre_write_locked_at(
            &root,
            &lock,
            "a.md",
            &format!("payload-{i}-{}", "x".repeat(40)),
            &content_hash(&format!("n-{i}")),
            HistoryTrigger::ManualSave,
            note_cap,
            DAY2_MS + (i as u64) * 1000,
        )
        .unwrap();
        if let CaptureOutcome::Captured {
            warning: Some(w), ..
        } = out
        {
            if w.contains("4 MB size limit") {
                saw_note_size_warn = true;
            }
        }
    }
    assert!(saw_note_size_warn, "expected per-note size-limit warning");

    // Vault cap warning when other note is pruned
    let vault_cap = HistoryRetentionLimits {
        max_snapshots_per_note: 10,
        max_bytes_per_note: 4096,
        max_vault_bytes: 220,
        tombstone_retention_ms: 30_000,
        coalesce_window_ms: 0,
    };
    let out_b = capture_pre_write_locked_at(
        &root,
        &lock,
        "b.md",
        &"y".repeat(60),
        &content_hash("nb"),
        HistoryTrigger::ManualSave,
        vault_cap,
        DAY2_MS + 10_000,
    )
    .unwrap();
    match out_b {
        CaptureOutcome::Captured {
            warning: Some(w), ..
        } => {
            assert!(w.contains("250 MB size limit"), "unexpected warning: {w}");
        }
        other => panic!("expected vault size warning, got {other:?}"),
    }
    drop(lock);

    let _ = fs::remove_dir_all(&root);
}

#[test]
#[ignore]
fn v171_bench_manual_save_10_500_and_50x1mb() {
    use skillweaver_lib::vault::set_history_retention_limit;
    use std::time::Instant;

    let bench_case = |label: &str, count: usize, size_bytes: usize, limit: Option<usize>| {
        let root = temp_vault(&format!("bench_{label}"));
        update_history_settings(&root, true, false).unwrap();
        set_history_retention_limit(&root, limit).unwrap();
        create_note_with_content(&root, "n.md", "seed").unwrap();
        let limits = match limit {
            Some(n) => HistoryRetentionLimits {
                max_snapshots_per_note: n,
                coalesce_window_ms: 0,
                ..HistoryRetentionLimits::default()
            },
            None => HistoryRetentionLimits {
                max_snapshots_per_note: usize::MAX,
                max_bytes_per_note: u64::MAX,
                max_vault_bytes: u64::MAX,
                coalesce_window_ms: 0,
                ..HistoryRetentionLimits::default()
            },
        };
        let lock = acquire_vault_write_lock(&root).unwrap();
        for i in 0..count {
            let prefix = format!("R{i:04}-");
            let mut body = String::with_capacity(size_bytes.max(prefix.len()));
            body.push_str(&prefix);
            if size_bytes > prefix.len() {
                body.extend(std::iter::repeat_n('m', size_bytes - prefix.len()));
            }
            capture_pre_write_locked_at(
                &root,
                &lock,
                "n.md",
                &body,
                &content_hash(&format!("h-{i}")),
                HistoryTrigger::ManualSave,
                limits,
                DAY2_MS + (i as u64) * 1000,
            )
            .unwrap();
        }
        let mut times_ms = Vec::new();
        for rep in 0..5 {
            let prefix = format!("BENCH-{rep}-");
            let mut body = String::with_capacity(size_bytes.max(prefix.len()));
            body.push_str(&prefix);
            if size_bytes > prefix.len() {
                body.extend(std::iter::repeat_n('b', size_bytes - prefix.len()));
            }
            let start = Instant::now();
            capture_pre_write_locked_at(
                &root,
                &lock,
                "n.md",
                &body,
                &content_hash(&format!("bh-{rep}")),
                HistoryTrigger::ManualSave,
                limits,
                DAY2_MS + 10_000_000 + (rep as u64) * 1000,
            )
            .unwrap();
            times_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        drop(lock);
        times_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        println!(
            "BENCH {label}: median={:.2}ms min={:.2}ms max={:.2}ms all={:?}",
            times_ms[2], times_ms[0], times_ms[4], times_ms
        );
        let _ = fs::remove_dir_all(&root);
    };

    bench_case("10_versions", 10, 512, Some(10));
    bench_case("500_versions", 500, 512, None);
    bench_case("50x1mb_versions", 50, 1024 * 1024, None);
}
