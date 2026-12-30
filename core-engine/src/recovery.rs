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

//! Recovery storage outside the notes folder (`~/.skillweaver/recovery/`).
//! Preserves losing conflict versions and crash-recovery drafts even with Version History off,
//! bounded by age (14 days) and total size (50 MiB).

use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_RECOVERY_AGE_SECS: u64 = 14 * 24 * 3600;
pub const MAX_RECOVERY_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

static RECOVERY_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecoverySnapshotInfo {
    pub path: String,
    pub rel_path: String,
    pub reason: String,
    pub saved_at_ms: u64,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecoveryDraft {
    #[serde(default)]
    pub draft_id: String,
    pub vault_root: String,
    pub rel_path: String,
    pub reason: String,
    pub content: String,
    pub saved_at_ms: u64,
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Returns `%USERPROFILE%\.skillweaver\recovery` (or `$HOME/.skillweaver/recovery`).
pub fn recovery_root_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".skillweaver").join("recovery"))
}

fn sanitize_slug(raw: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(raw.len().min(max_len));
    for ch in raw.chars() {
        if out.len() >= max_len {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "note".to_string()
    } else {
        trimmed.to_string()
    }
}

fn normalize_vault_key(raw: &str) -> String {
    let s = raw.trim().replace('/', "\\");
    #[cfg(windows)]
    {
        s.trim_end_matches('\\').to_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.trim_end_matches('/').to_string()
    }
}

fn normalize_rel_key(raw: &str) -> String {
    raw.trim().replace('\\', "/").to_lowercase()
}

fn note_draft_hash(vault_root: &str, rel_path: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    normalize_vault_key(vault_root).hash(&mut hasher);
    "::".hash(&mut hasher);
    normalize_rel_key(rel_path).hash(&mut hasher);
    hasher.finish()
}

fn legacy_draft_stem(vault_root: &str, rel_path: &str) -> String {
    format!("draft-{:016x}", note_draft_hash(vault_root, rel_path))
}

fn is_safe_draft_stem(raw: &str) -> bool {
    !raw.is_empty()
        && raw.starts_with("draft-")
        && raw
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn draft_filename(vault_root: &str, rel_path: &str, draft_id: Option<&str>) -> String {
    let legacy = legacy_draft_stem(vault_root, rel_path);
    if let Some(raw_id) = draft_id.map(str::trim).filter(|s| !s.is_empty()) {
        if raw_id == legacy {
            return format!("{legacy}.json");
        }
        return format!("{legacy}-{}.json", sanitize_slug(raw_id, 64));
    }
    format!("{legacy}.json")
}

fn prune_snapshots(
    snapshots_dir: &Path,
    keep_file: Option<&Path>,
    now_ms: u64,
    max_age_secs: u64,
    max_bytes: u64,
) {
    let Ok(rd) = fs::read_dir(snapshots_dir) else {
        return;
    };
    let max_age_ms = max_age_secs.saturating_mul(1000);
    let mut files: Vec<(PathBuf, u64, u64)> = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let is_keep = keep_file.is_some_and(|k| k == p.as_path());
        if !is_keep && max_age_ms > 0 && now_ms.saturating_sub(mtime_ms) > max_age_ms {
            let _ = fs::remove_file(&p);
            continue;
        }
        files.push((p, mtime_ms, meta.len()));
    }

    let mut total: u64 = files.iter().map(|(_, _, sz)| *sz).sum();
    if total <= max_bytes {
        return;
    }
    // Remove oldest files first while never removing the snapshot just written.
    files.sort_by_key(|(_, mtime, _)| *mtime);
    for (p, _, sz) in files {
        if total <= max_bytes {
            break;
        }
        if keep_file.is_some_and(|k| k == p.as_path()) {
            continue;
        }
        if fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(sz);
        }
    }
}

pub fn save_recovery_snapshot_in(
    base_dir: &Path,
    vault_root: &str,
    rel_path: &str,
    reason: &str,
    content: &str,
    max_age_secs: u64,
    max_bytes: u64,
) -> Result<RecoverySnapshotInfo, String> {
    let snapshots_dir = base_dir.join("snapshots");
    fs::create_dir_all(&snapshots_dir)
        .map_err(|e| format!("Failed to create recovery folder: {e}"))?;

    let now_ms = current_unix_ms();
    let seq = RECOVERY_SEQ.fetch_add(1, Ordering::Relaxed);
    let stem = Path::new(rel_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "note".to_string());
    let file_name = format!(
        "{now_ms}-{seq:04x}-{}-{}.md",
        sanitize_slug(&stem, 40),
        sanitize_slug(reason, 28)
    );
    let snap_path = snapshots_dir.join(&file_name);
    crate::fs_util::write_atomic(&snap_path, content.as_bytes())
        .map_err(|e| format!("Failed to write recovery snapshot: {e}"))?;

    let meta_path = snapshots_dir.join(format!("{file_name}.meta.json"));
    let meta = serde_json::json!({
        "vault_root": vault_root,
        "rel_path": rel_path,
        "reason": reason,
        "saved_at_ms": now_ms,
        "bytes": content.len(),
    });
    let _ = crate::fs_util::write_atomic(&meta_path, meta.to_string().as_bytes());

    prune_snapshots(
        &snapshots_dir,
        Some(&snap_path),
        now_ms,
        max_age_secs,
        max_bytes,
    );

    Ok(RecoverySnapshotInfo {
        path: snap_path.to_string_lossy().to_string(),
        rel_path: rel_path.to_string(),
        reason: reason.to_string(),
        saved_at_ms: now_ms,
        bytes: content.len(),
    })
}

pub fn save_recovery_snapshot(
    vault_root: &str,
    rel_path: &str,
    reason: &str,
    content: &str,
) -> Result<RecoverySnapshotInfo, String> {
    let base = recovery_root_dir().ok_or_else(|| {
        "Could not determine user home directory for recovery storage".to_string()
    })?;
    save_recovery_snapshot_in(
        &base,
        vault_root,
        rel_path,
        reason,
        content,
        MAX_RECOVERY_AGE_SECS,
        MAX_RECOVERY_TOTAL_BYTES,
    )
}

pub fn save_recovery_draft_in(
    base_dir: &Path,
    vault_root: &str,
    rel_path: &str,
    reason: &str,
    content: &str,
    draft_id: Option<&str>,
) -> Result<(), String> {
    let drafts_dir = base_dir.join("drafts");
    fs::create_dir_all(&drafts_dir)
        .map_err(|e| format!("Failed to create recovery drafts folder: {e}"))?;
    let legacy = legacy_draft_stem(vault_root, rel_path);
    let stored_id = match draft_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) if raw == legacy => legacy.clone(),
        Some(raw) => sanitize_slug(raw, 64),
        None => String::new(),
    };
    let path = drafts_dir.join(draft_filename(vault_root, rel_path, draft_id));
    let draft = RecoveryDraft {
        draft_id: stored_id,
        vault_root: vault_root.to_string(),
        rel_path: rel_path.to_string(),
        reason: reason.to_string(),
        content: content.to_string(),
        saved_at_ms: current_unix_ms(),
    };
    let json = serde_json::to_string(&draft)
        .map_err(|e| format!("Failed to serialize recovery draft: {e}"))?;
    crate::fs_util::write_atomic(&path, json.as_bytes())
        .map_err(|e| format!("Failed to write recovery draft: {e}"))
}

pub fn save_recovery_draft(
    vault_root: &str,
    rel_path: &str,
    reason: &str,
    content: &str,
    draft_id: Option<&str>,
) -> Result<(), String> {
    let base = recovery_root_dir().ok_or_else(|| {
        "Could not determine user home directory for recovery storage".to_string()
    })?;
    save_recovery_draft_in(&base, vault_root, rel_path, reason, content, draft_id)
}

pub fn clear_recovery_draft_in(
    base_dir: &Path,
    vault_root: &str,
    rel_path: &str,
    draft_id: Option<&str>,
) -> Result<(), String> {
    let drafts_dir = base_dir.join("drafts");
    let primary = drafts_dir.join(draft_filename(vault_root, rel_path, draft_id));
    if primary.exists() {
        fs::remove_file(&primary).map_err(|e| format!("Failed to clear recovery draft: {e}"))?;
        return Ok(());
    }
    if let Some(raw_id) = draft_id.map(str::trim).filter(|s| is_safe_draft_stem(s)) {
        let legacy_path = drafts_dir.join(format!("{raw_id}.json"));
        if legacy_path.is_file() {
            let Ok(raw) = fs::read_to_string(&legacy_path) else {
                return Ok(());
            };
            let Ok(draft) = serde_json::from_str::<RecoveryDraft>(&raw) else {
                return Ok(());
            };
            if normalize_vault_key(&draft.vault_root) == normalize_vault_key(vault_root)
                && normalize_rel_key(&draft.rel_path) == normalize_rel_key(rel_path)
            {
                fs::remove_file(&legacy_path)
                    .map_err(|e| format!("Failed to clear recovery draft: {e}"))?;
            }
        }
    }
    Ok(())
}

pub fn clear_recovery_draft(
    vault_root: &str,
    rel_path: &str,
    draft_id: Option<&str>,
) -> Result<(), String> {
    let Some(base) = recovery_root_dir() else {
        return Ok(());
    };
    clear_recovery_draft_in(&base, vault_root, rel_path, draft_id)
}

pub fn list_recovery_drafts_in(
    base_dir: &Path,
    vault_root: &str,
) -> Result<Vec<RecoveryDraft>, String> {
    let drafts_dir = base_dir.join("drafts");
    if !drafts_dir.is_dir() {
        return Ok(Vec::new());
    }
    let want_vault = normalize_vault_key(vault_root);
    let now_ms = current_unix_ms();
    let max_age_ms = MAX_RECOVERY_AGE_SECS.saturating_mul(1000);
    let mut out = Vec::new();
    let rd = fs::read_dir(&drafts_dir)
        .map_err(|e| format!("Failed to read recovery drafts folder: {e}"))?;
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() || p.extension().is_none_or(|e| e != "json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(mut draft) = serde_json::from_str::<RecoveryDraft>(&raw) else {
            continue;
        };
        if now_ms.saturating_sub(draft.saved_at_ms) > max_age_ms {
            let _ = fs::remove_file(&p);
            continue;
        }
        if draft.draft_id.trim().is_empty() {
            if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                draft.draft_id = stem.to_string();
            }
        }
        if normalize_vault_key(&draft.vault_root) == want_vault {
            out.push(draft);
        }
    }
    out.sort_by_key(|a| std::cmp::Reverse(a.saved_at_ms));
    Ok(out)
}

pub fn list_recovery_drafts(vault_root: &str) -> Result<Vec<RecoveryDraft>, String> {
    let Some(base) = recovery_root_dir() else {
        return Ok(Vec::new());
    };
    list_recovery_drafts_in(&base, vault_root)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_base(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_recovery_{name}_{}_{}",
            std::process::id(),
            current_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn f6_snapshot_writes_exact_bytes_and_caps_total_size() {
        let base = temp_base("snap");
        let s1 = save_recovery_snapshot_in(
            &base,
            "C:\\Vault",
            "Notes/A.md",
            "conflict_keep_mine_disk",
            "FIRST_EXTERNAL_VERSION_1234567890",
            3600,
            60,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(&s1.path).unwrap(),
            "FIRST_EXTERNAL_VERSION_1234567890"
        );
        std::thread::sleep(std::time::Duration::from_millis(15));
        let s2 = save_recovery_snapshot_in(
            &base,
            "C:\\Vault",
            "Notes/A.md",
            "conflict_keep_mine_disk",
            "SECOND_EXTERNAL_VERSION_1234567890",
            3600,
            60,
        )
        .unwrap();
        assert!(Path::new(&s2.path).exists());
        assert!(
            !Path::new(&s1.path).exists(),
            "older snapshot should be pruned over size cap"
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn f6_draft_save_list_and_clear_round_trip() {
        let base = temp_base("draft");
        save_recovery_draft_in(
            &base,
            "C:\\VaultA",
            "T.md",
            "conflict",
            "UNSAVED MINE",
            Some("s-1"),
        )
        .unwrap();
        save_recovery_draft_in(
            &base,
            "C:\\VaultB",
            "T.md",
            "conflict",
            "OTHER VAULT",
            Some("s-2"),
        )
        .unwrap();

        let a = list_recovery_drafts_in(&base, "C:\\VaultA").unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].content, "UNSAVED MINE");
        assert_eq!(a[0].reason, "conflict");
        assert_eq!(a[0].draft_id, "s-1");

        clear_recovery_draft_in(&base, "C:\\VaultA", "T.md", Some("s-1")).unwrap();
        assert!(list_recovery_drafts_in(&base, "C:\\VaultA")
            .unwrap()
            .is_empty());
        assert_eq!(
            list_recovery_drafts_in(&base, "C:\\VaultB").unwrap().len(),
            1
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn p0_multiple_drafts_and_legacy_draft_coexist_and_clear_independently() {
        let base = temp_base("multi_draft");
        let drafts_dir = base.join("drafts");
        fs::create_dir_all(&drafts_dir).unwrap();

        // Simulate legacy old-format draft without draft_id field
        let legacy_stem = legacy_draft_stem("C:\\VaultA", "T.md");
        let legacy_json = serde_json::json!({
            "vault_root": "C:\\VaultA",
            "rel_path": "T.md",
            "reason": "conflict",
            "content": "OLD LEGACY DRAFT",
            "saved_at_ms": current_unix_ms().saturating_sub(2000),
        });
        fs::write(
            drafts_dir.join(format!("{legacy_stem}.json")),
            legacy_json.to_string(),
        )
        .unwrap();

        // Two new session-scoped drafts for the same note must not overwrite each other or legacy
        save_recovery_draft_in(
            &base,
            "C:\\VaultA",
            "T.md",
            "conflict",
            "NEW DRAFT 1",
            Some("sess-a-1"),
        )
        .unwrap();
        save_recovery_draft_in(
            &base,
            "C:\\VaultA",
            "T.md",
            "failed_save",
            "NEW DRAFT 2",
            Some("sess-b-1"),
        )
        .unwrap();

        let listed = list_recovery_drafts_in(&base, "C:\\VaultA").unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed
            .iter()
            .any(|d| d.content == "OLD LEGACY DRAFT" && d.draft_id == legacy_stem));
        assert!(listed
            .iter()
            .any(|d| d.content == "NEW DRAFT 1" && d.draft_id == "sess-a-1"));
        assert!(listed
            .iter()
            .any(|d| d.content == "NEW DRAFT 2" && d.draft_id == "sess-b-1"));

        // Clearing sess-a-1 leaves legacy and sess-b-1 intact
        clear_recovery_draft_in(&base, "C:\\VaultA", "T.md", Some("sess-a-1")).unwrap();
        let after_one = list_recovery_drafts_in(&base, "C:\\VaultA").unwrap();
        assert_eq!(after_one.len(), 2);
        assert!(after_one.iter().any(|d| d.content == "OLD LEGACY DRAFT"));
        assert!(after_one.iter().any(|d| d.content == "NEW DRAFT 2"));

        // Clearing legacy by its populated draft_id removes only legacy
        clear_recovery_draft_in(&base, "C:\\VaultA", "T.md", Some(&legacy_stem)).unwrap();
        let after_two = list_recovery_drafts_in(&base, "C:\\VaultA").unwrap();
        assert_eq!(after_two.len(), 1);
        assert_eq!(after_two[0].draft_id, "sess-b-1");

        // Clearing remaining draft leaves zero
        clear_recovery_draft_in(&base, "C:\\VaultA", "T.md", Some("sess-b-1")).unwrap();
        assert!(list_recovery_drafts_in(&base, "C:\\VaultA")
            .unwrap()
            .is_empty());

        let _ = fs::remove_dir_all(&base);
    }
}
