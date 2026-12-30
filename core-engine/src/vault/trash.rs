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

//! Recoverable trash for deleted notes, folders, and assets inside `.skillweaver/.trash/entries/`.
//! Works even when Version History is turned off, and stays excluded from search, graph, AI, and Git.

use super::cache::invalidate_vault_cache;
use super::history::acquire_vault_write_lock;
use super::paths::{is_ignored_name, is_markdown_file, normalize_rel_path, resolve_vault_path};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const TRASH_SUBDIR: &str = ".skillweaver/.trash";
pub const TRASH_ENTRIES_SUBDIR: &str = ".skillweaver/.trash/entries";
const MAX_PREVIEW_BYTES: usize = 256 * 1024;
const MAX_DIR_LIST_ITEMS: usize = 200;

static TRASH_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TrashedEntryMeta {
    pub id: String,
    pub original_rel: String,
    pub display_name: String,
    pub payload_name: String,
    pub is_dir: bool,
    pub deleted_at_ms: u64,
    pub note_count: usize,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RestoreTrashOutcome {
    pub restored_rel: String,
    pub original_rel: String,
    pub is_dir: bool,
    pub renamed_due_to_conflict: bool,
}

fn current_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn unique_trash_id() -> String {
    let seq = TRASH_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{seq:04x}", current_unix_ms())
}

fn validate_trash_id(trash_id: &str) -> Result<&str, String> {
    let id = trash_id.trim();
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid trash entry ID".to_string());
    }
    Ok(id)
}

fn ensure_trash_entries_dir(canon_root: &Path) -> Result<PathBuf, String> {
    let trash_root = canon_root.join(TRASH_SUBDIR);
    let entries_dir = canon_root.join(TRASH_ENTRIES_SUBDIR);
    fs::create_dir_all(&entries_dir).map_err(|e| {
        format!(
            "Failed to create trash folder {}: {e}",
            entries_dir.display()
        )
    })?;
    let gitignore = trash_root.join(".gitignore");
    if !gitignore.exists() {
        let _ = fs::write(&gitignore, "*\n");
    }
    Ok(entries_dir)
}

fn is_cross_device_err(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(17))
    }
    #[cfg(unix)]
    {
        matches!(err.raw_os_error(), Some(18))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = err;
        false
    }
}

fn copy_dir_recursive_verify(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst)
        .map_err(|e| format!("Failed to create directory {}: {e}", dst.display()))?;
    let rd = fs::read_dir(src)
        .map_err(|e| format!("Failed to read directory {}: {e}", src.display()))?;
    for entry in rd {
        let entry = entry.map_err(|e| format!("Failed to read directory entry: {e}"))?;
        let child_src = entry.path();
        let child_dst = dst.join(entry.file_name());
        let meta = entry
            .metadata()
            .map_err(|e| format!("Failed to stat {}: {e}", child_src.display()))?;
        if meta.is_dir() {
            copy_dir_recursive_verify(&child_src, &child_dst)?;
        } else {
            let copied = fs::copy(&child_src, &child_dst)
                .map_err(|e| format!("Failed to copy {}: {e}", child_src.display()))?;
            if copied != meta.len() {
                return Err(format!(
                    "Copied size mismatch for {} (expected {}, got {copied})",
                    child_src.display(),
                    meta.len()
                ));
            }
        }
    }
    Ok(())
}

fn move_entry_safe(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(err) if is_cross_device_err(&err) => {
            if src.is_dir() {
                copy_dir_recursive_verify(src, dst)?;
                fs::remove_dir_all(src)
                    .map_err(|e| format!("Failed to remove source folder after copy: {e}"))?;
            } else {
                let expected_len = fs::metadata(src)
                    .map_err(|e| format!("Failed to stat {}: {e}", src.display()))?
                    .len();
                let copied = fs::copy(src, dst)
                    .map_err(|e| format!("Failed to copy {}: {e}", src.display()))?;
                if copied != expected_len {
                    let _ = fs::remove_file(dst);
                    return Err("Copy size mismatch while moving to trash".to_string());
                }
                fs::remove_file(src)
                    .map_err(|e| format!("Failed to remove source file after copy: {e}"))?;
            }
            Ok(())
        }
        Err(err) => Err(format!(
            "Failed to move {} to {}: {err}",
            src.display(),
            dst.display()
        )),
    }
}

fn collect_stats(path: &Path) -> (usize, u64) {
    if path.is_file() {
        let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        let notes = usize::from(is_markdown_file(path));
        return (notes, len);
    }
    let mut notes = 0usize;
    let mut bytes = 0u64;
    let Ok(rd) = fs::read_dir(path) else {
        return (0, 0);
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let child = entry.path();
        let (cn, cb) = collect_stats(&child);
        notes += cn;
        bytes = bytes.saturating_add(cb);
    }
    (notes, bytes)
}

/// Counts Markdown notes recursively inside a vault folder (excluding ignored directories).
pub fn count_notes_in_folder(root: &Path, rel_path: &str) -> Result<usize, String> {
    let norm = normalize_rel_path(rel_path)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let full = resolve_vault_path(&canon_root, &norm)?;
    if !full.is_dir() {
        return Ok(0);
    }
    Ok(collect_stats(&full).0)
}

/// Moves a note, folder, or asset into `.skillweaver/.trash/entries/<trash_id>/`.
/// Never falls back to permanent deletion: on failure the original stays untouched.
pub(super) fn move_to_trash_locked(
    canon_root: &Path,
    norm_rel: &str,
    full_path: &Path,
) -> Result<TrashedEntryMeta, String> {
    let entries_dir = ensure_trash_entries_dir(canon_root)?;
    let is_dir = full_path.is_dir();
    let (note_count, size_bytes) = collect_stats(full_path);
    let payload_name = full_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .ok_or_else(|| format!("Invalid entry name for {norm_rel}"))?;
    let display_name = if !is_dir && is_markdown_file(full_path) {
        full_path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| payload_name.clone())
    } else {
        payload_name.clone()
    };

    let trash_id = unique_trash_id();
    let entry_dir = entries_dir.join(&trash_id);
    let payload_dir = entry_dir.join("payload");
    fs::create_dir_all(&payload_dir)
        .map_err(|e| format!("Failed to prepare trash entry {}: {e}", entry_dir.display()))?;
    let payload_dst = payload_dir.join(&payload_name);

    if let Err(err) = move_entry_safe(full_path, &payload_dst) {
        let _ = fs::remove_dir_all(&entry_dir);
        return Err(format!("Could not move {norm_rel} to trash: {err}"));
    }

    let meta = TrashedEntryMeta {
        id: trash_id,
        original_rel: norm_rel.to_string(),
        display_name,
        payload_name,
        is_dir,
        deleted_at_ms: current_unix_ms(),
        note_count,
        size_bytes,
    };

    let meta_json = serde_json::to_string_pretty(&meta)
        .map_err(|e| format!("Failed to serialize trash metadata: {e}"))?;
    let meta_path = entry_dir.join("meta.json");
    if let Err(err) = fs::write(&meta_path, meta_json) {
        // Attempt to put the original right back so nothing is stranded without metadata.
        let _ = move_entry_safe(&payload_dst, full_path);
        let _ = fs::remove_dir_all(&entry_dir);
        return Err(format!(
            "Could not write trash metadata for {norm_rel}: {err}"
        ));
    }

    Ok(meta)
}

fn load_meta(entry_dir: &Path) -> Result<TrashedEntryMeta, String> {
    let meta_path = entry_dir.join("meta.json");
    let raw = fs::read_to_string(&meta_path)
        .map_err(|e| format!("Failed to read trash metadata {}: {e}", meta_path.display()))?;
    serde_json::from_str(&raw).map_err(|e| format!("Invalid trash metadata: {e}"))
}

/// Lists all recoverable trashed notes, folders, and assets newest first.
pub fn list_trashed_entries(root: &Path) -> Result<Vec<TrashedEntryMeta>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let entries_dir = canon_root.join(TRASH_ENTRIES_SUBDIR);
    if !entries_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    let rd = fs::read_dir(&entries_dir).map_err(|e| format!("Failed to read trash folder: {e}"))?;
    for entry in rd.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        if let Ok(meta) = load_meta(&dir) {
            if dir.join("payload").join(&meta.payload_name).exists() {
                items.push(meta);
            }
        }
    }
    items.sort_by(|a, b| {
        b.deleted_at_ms
            .cmp(&a.deleted_at_ms)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(items)
}

fn collect_rel_paths(base: &Path, dir: &Path, out: &mut Vec<String>) {
    if out.len() >= MAX_DIR_LIST_ITEMS {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    children.sort();
    for p in children {
        if out.len() >= MAX_DIR_LIST_ITEMS {
            return;
        }
        if p.is_dir() {
            collect_rel_paths(base, &p, out);
        } else if let Ok(rel) = p.strip_prefix(base) {
            out.push(rel.to_string_lossy().replace('\\', "/"));
        }
    }
}

/// Returns a text preview for a trashed note, or a file listing for a trashed folder.
pub fn read_trashed_entry_preview(root: &Path, trash_id: &str) -> Result<String, String> {
    let id = validate_trash_id(trash_id)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let entry_dir = canon_root.join(TRASH_ENTRIES_SUBDIR).join(id);
    let meta = load_meta(&entry_dir)?;
    let payload_path = entry_dir.join("payload").join(&meta.payload_name);
    if !payload_path.exists() {
        return Err("Trashed item payload is missing".to_string());
    }
    if meta.is_dir {
        let mut files = Vec::new();
        collect_rel_paths(&payload_path, &payload_path, &mut files);
        if files.is_empty() {
            return Ok(format!("Empty folder: {}", meta.original_rel));
        }
        let mut out = format!(
            "Folder: {} ({} note{}, {} file{})\n\n",
            meta.original_rel,
            meta.note_count,
            if meta.note_count == 1 { "" } else { "s" },
            files.len(),
            if files.len() == 1 { "" } else { "s" }
        );
        for f in files {
            out.push_str("- ");
            out.push_str(&f);
            out.push('\n');
        }
        return Ok(out);
    }
    let bytes = fs::read(&payload_path)
        .map_err(|e| format!("Failed to read trashed file {}: {e}", meta.original_rel))?;
    if !is_markdown_file(&payload_path) && bytes.contains(&0) {
        return Ok(format!(
            "Binary file: {} ({} bytes)",
            meta.original_rel,
            bytes.len()
        ));
    }
    if bytes.len() <= MAX_PREVIEW_BYTES {
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    } else {
        Ok(format!(
            "{}\n\n... [preview truncated]",
            String::from_utf8_lossy(&bytes[..MAX_PREVIEW_BYTES])
        ))
    }
}

fn compute_non_colliding_rel(
    canon_root: &Path,
    original_rel: &str,
    is_dir: bool,
) -> Result<(String, bool), String> {
    let norm = normalize_rel_path(original_rel)?;
    if !resolve_vault_path(canon_root, &norm)?.exists() {
        return Ok((norm, false));
    }
    let (parent, name) = match norm.rsplit_once('/') {
        Some((p, n)) => (Some(p), n),
        None => (None, norm.as_str()),
    };
    let (stem, ext) = if !is_dir {
        match name.rfind('.') {
            Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
            _ => (name, ""),
        }
    } else {
        (name, "")
    };
    for i in 1..=10_000 {
        let candidate_name = format!("{stem} (restored {i}){ext}");
        let candidate_rel = match parent {
            Some(p) => format!("{p}/{candidate_name}"),
            None => candidate_name,
        };
        if !resolve_vault_path(canon_root, &candidate_rel)?.exists() {
            return Ok((candidate_rel, true));
        }
    }
    Err(format!(
        "Could not find a free filename to restore {original_rel}"
    ))
}

/// Restores a trashed note, folder, or asset without ever overwriting an existing entry.
pub fn restore_trashed_entry(root: &Path, trash_id: &str) -> Result<RestoreTrashOutcome, String> {
    let id = validate_trash_id(trash_id)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let entry_dir = canon_root.join(TRASH_ENTRIES_SUBDIR).join(id);
    if !entry_dir.is_dir() {
        return Err("Trashed item no longer exists".to_string());
    }
    let meta = load_meta(&entry_dir)?;
    let payload_path = entry_dir.join("payload").join(&meta.payload_name);
    if !payload_path.exists() {
        return Err("Trashed item payload is missing".to_string());
    }
    let (restored_rel, renamed_due_to_conflict) =
        compute_non_colliding_rel(&canon_root, &meta.original_rel, meta.is_dir)?;
    let dest_path = resolve_vault_path(&canon_root, &restored_rel)?;
    move_entry_safe(&payload_path, &dest_path)?;
    let _ = fs::remove_dir_all(&entry_dir);
    invalidate_vault_cache(&canon_root);
    Ok(RestoreTrashOutcome {
        restored_rel,
        original_rel: meta.original_rel,
        is_dir: meta.is_dir,
        renamed_due_to_conflict,
    })
}

/// Permanently removes a trashed entry from disk.
pub fn delete_trashed_entry_forever(root: &Path, trash_id: &str) -> Result<(), String> {
    let id = validate_trash_id(trash_id)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let _lock = acquire_vault_write_lock(&canon_root)?;
    let entry_dir = canon_root.join(TRASH_ENTRIES_SUBDIR).join(id);
    if !entry_dir.exists() {
        return Ok(());
    }
    fs::remove_dir_all(&entry_dir)
        .map_err(|e| format!("Failed to permanently delete trashed item: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault;

    fn temp_vault(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_trash_{name}_{}_{}",
            std::process::id(),
            current_unix_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn f18_delete_two_same_name_notes_keeps_and_restores_both() {
        let root = temp_vault("same_name");
        vault::create_folder(&root, "A").unwrap();
        vault::create_folder(&root, "B").unwrap();
        vault::create_note_with_content(&root, "A/Note.md", "from A").unwrap();
        vault::create_note_with_content(&root, "B/Note.md", "from B").unwrap();

        let d1 = vault::delete_entry_with_options(&root, "A/Note.md", false).unwrap();
        let d2 = vault::delete_entry_with_options(&root, "B/Note.md", false).unwrap();
        assert!(d1.trash_id.is_some() && d2.trash_id.is_some());
        assert_ne!(d1.trash_id, d2.trash_id);
        assert!(!root.join("A/Note.md").exists());
        assert!(!root.join("B/Note.md").exists());
        assert_eq!(
            fs::read_to_string(root.join(".skillweaver/.trash/.gitignore")).unwrap(),
            "*\n"
        );

        let items = list_trashed_entries(&root).unwrap();
        assert_eq!(items.len(), 2);

        let r1 = restore_trashed_entry(&root, d1.trash_id.as_deref().unwrap()).unwrap();
        let r2 = restore_trashed_entry(&root, d2.trash_id.as_deref().unwrap()).unwrap();
        assert_eq!(r1.restored_rel, "A/Note.md");
        assert_eq!(r2.restored_rel, "B/Note.md");
        assert_eq!(
            fs::read_to_string(root.join("A/Note.md")).unwrap(),
            "from A"
        );
        assert_eq!(
            fs::read_to_string(root.join("B/Note.md")).unwrap(),
            "from B"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn f18_restore_never_overwrites_existing_note_and_survives_asset_trash_purge() {
        let root = temp_vault("no_overwrite");
        vault::create_note_with_content(&root, "Suppliers.md", "old suppliers").unwrap();
        let del = vault::delete_entry_with_options(&root, "Suppliers.md", false).unwrap();
        let tid = del.trash_id.unwrap();

        vault::purge_asset_trash(&root);
        assert_eq!(list_trashed_entries(&root).unwrap().len(), 1);

        vault::create_note_with_content(&root, "Suppliers.md", "new suppliers").unwrap();
        let restored = restore_trashed_entry(&root, &tid).unwrap();
        assert!(restored.renamed_due_to_conflict);
        assert_eq!(restored.restored_rel, "Suppliers (restored 1).md");
        assert_eq!(
            fs::read_to_string(root.join("Suppliers.md")).unwrap(),
            "new suppliers"
        );
        assert_eq!(
            fs::read_to_string(root.join("Suppliers (restored 1).md")).unwrap(),
            "old suppliers"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn f18_folder_delete_and_restore_byte_for_byte_and_hidden_from_search_and_graph() {
        let root = temp_vault("folder");
        vault::create_folder(&root, "Projects/Sub").unwrap();
        vault::create_note_with_content(&root, "Projects/One.md", "secret zebra one\r\n").unwrap();
        vault::create_note_with_content(&root, "Projects/Sub/Two.md", "two\n").unwrap();
        let img_bytes = vec![0x89u8, 0x50, 0x4E, 0x47, 1, 2, 3, 4];
        fs::write(root.join("Projects/pic.png"), &img_bytes).unwrap();

        assert_eq!(count_notes_in_folder(&root, "Projects").unwrap(), 2);
        let del = vault::delete_entry_with_options(&root, "Projects", false).unwrap();
        let tid = del.trash_id.unwrap();
        assert!(!root.join("Projects").exists());

        // Trash must stay out of list_pages, search_vault, and graph
        assert!(vault::list_pages(&root).unwrap().is_empty());
        assert!(vault::search_vault(&root, "zebra", None, 10)
            .unwrap()
            .is_empty());
        assert!(vault::build_vault_graph(&root).unwrap().nodes.is_empty());

        let preview = read_trashed_entry_preview(&root, &tid).unwrap();
        assert!(preview.contains("2 notes"));
        assert!(preview.contains("Sub/Two.md"));

        let res = restore_trashed_entry(&root, &tid).unwrap();
        assert_eq!(res.restored_rel, "Projects");
        assert_eq!(
            fs::read(root.join("Projects/One.md")).unwrap(),
            b"secret zebra one\r\n"
        );
        assert_eq!(
            fs::read(root.join("Projects/Sub/Two.md")).unwrap(),
            b"two\n"
        );
        assert_eq!(fs::read(root.join("Projects/pic.png")).unwrap(), img_bytes);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn f18_delete_forever_removes_payload_from_disk() {
        let root = temp_vault("forever");
        vault::create_note_with_content(&root, "Private.md", "sensitive text").unwrap();
        let del = vault::delete_entry_with_options(&root, "Private.md", false).unwrap();
        let tid = del.trash_id.unwrap();
        let entry_dir = root.join(TRASH_ENTRIES_SUBDIR).join(&tid);
        assert!(entry_dir.exists());
        delete_trashed_entry_forever(&root, &tid).unwrap();
        assert!(!entry_dir.exists());
        assert!(list_trashed_entries(&root).unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }
}
