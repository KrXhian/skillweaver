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

use super::assets::invalidate_asset_index;
use super::cache::{
    invalidate_vault_cache, invalidate_vault_cache_entry, invalidate_vault_structure_and_entry,
};
#[cfg(windows)]
use super::paths::win_handle;
use super::paths::{
    ensure_md_ext, is_markdown_file, normalize_rel_path, resolve_vault_path, strip_md_ext,
};
use super::tree::list_pages;
use super::types::{RenameOutcome, RewrittenNote};
use crate::markdown;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::time::UNIX_EPOCH;

pub fn read_note(root: &Path, rel_path: &str) -> crate::error::Result<String> {
    let canon_root = fs::canonicalize(root).map_err(crate::error::Error::from)?;
    let full =
        resolve_vault_path(&canon_root, rel_path).map_err(crate::error::Error::InvalidPath)?;
    if full.is_dir() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    let mut file = match fs::File::open(&full) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(crate::error::Error::NotFound(format!(
                "Note does not exist: {rel_path}"
            )));
        }
        Err(err) => return Err(crate::error::Error::from(err)),
    };
    let meta = file.metadata().map_err(crate::error::Error::from)?;
    if !meta.is_file() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    #[cfg(windows)]
    {
        let final_path =
            win_handle::final_path_of_file(&file).map_err(crate::error::Error::from)?;
        if !final_path.starts_with(&canon_root) {
            return Err(crate::error::Error::InvalidPath(
                "Access denied: file handle escapes vault root".to_string(),
            ));
        }
    }
    let mut out = String::new();
    file.read_to_string(&mut out)
        .map_err(crate::error::Error::from)?;
    Ok(out)
}

/// Computes a fast deterministic 64-bit FNV-1a hex hash of file contents.
pub fn content_hash(content: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in content.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Returns the file modification timestamp in Unix epoch milliseconds, if available.
pub fn read_note_mtime_ms(root: &Path, rel_path: &str) -> Option<u64> {
    let full = resolve_vault_path(root, rel_path).ok()?;
    let meta = fs::metadata(&full).ok()?;
    let modified = meta.modified().ok()?;
    let millis = modified.duration_since(UNIX_EPOCH).ok()?.as_millis();
    u64::try_from(millis).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteNoteOutcome {
    pub content_hash: String,
    pub mtime_ms: Option<u64>,
    pub sidecar_error: Option<String>,
}

pub fn write_note_detailed(
    root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<WriteNoteOutcome, String> {
    let full = resolve_vault_path(root, rel_path)?;
    crate::fs_util::write_atomic_durable(&full, content.as_bytes())
        .map_err(|e| format!("Failed to save {rel_path}: {e}"))?;
    invalidate_vault_cache_entry(root, rel_path);
    let hash = content_hash(content);
    let mtime_ms = read_note_mtime_ms(root, rel_path);
    let sidecar_error =
        super::blocks::sync_note_block_sidecar_from_markdown(root, rel_path, content).err();
    Ok(WriteNoteOutcome {
        content_hash: hash,
        mtime_ms,
        sidecar_error,
    })
}

pub fn write_note(root: &Path, rel_path: &str, content: &str) -> Result<(), String> {
    let outcome = write_note_detailed(root, rel_path, content)?;
    if let Some(err) = outcome.sidecar_error {
        return Err(err);
    }
    Ok(())
}

pub struct CreatedNoteOutcome {
    pub rel_path: String,
    pub content_hash: String,
    pub sidecar_error: Option<String>,
}

pub fn create_note_with_content(
    root: &Path,
    rel_path: &str,
    content: &str,
) -> Result<CreatedNoteOutcome, String> {
    let normalized = ensure_md_ext(&normalize_rel_path(rel_path)?);
    let full = resolve_vault_path(root, &normalized)?;
    if full.exists() {
        return Err(format!("Note already exists: {normalized}"));
    }
    if let Some(parent) = full.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent folder for {normalized}: {e}"))?;
    }
    let rechecked = resolve_vault_path(root, &normalized)?;
    let mut file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&rechecked)
    {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(format!("Note already exists: {normalized}"));
        }
        Err(err) => return Err(format!("Failed to create {normalized}: {err}")),
    };
    if !content.is_empty() {
        let write_res = file
            .write_all(content.as_bytes())
            .and_then(|()| file.flush())
            .and_then(|()| file.sync_all());
        if let Err(err) = write_res {
            drop(file);
            let _ = fs::remove_file(&rechecked);
            return Err(format!("Failed to save {normalized}: {err}"));
        }
    }
    drop(file);
    invalidate_vault_structure_and_entry(root, &normalized);
    let hash = content_hash(content);
    let sidecar_error = if content.is_empty() {
        None
    } else {
        super::blocks::sync_note_block_sidecar_from_markdown(root, &normalized, content).err()
    };
    Ok(CreatedNoteOutcome {
        rel_path: normalized,
        content_hash: hash,
        sidecar_error,
    })
}

pub fn create_note(root: &Path, rel_path: &str) -> Result<String, String> {
    create_note_with_content(root, rel_path, "").map(|outcome| outcome.rel_path)
}

pub fn create_folder(root: &Path, rel_path: &str) -> Result<String, String> {
    let normalized = normalize_rel_path(rel_path)?;
    let full = resolve_vault_path(root, &normalized)?;
    if full.exists() {
        return Err(format!("Folder already exists: {normalized}"));
    }
    fs::create_dir_all(&full).map_err(|e| format!("Failed to create folder {normalized}: {e}"))?;
    Ok(normalized)
}

struct LinkRewriteSpec {
    old_target: String,
    old_basename: String,
    new_target: String,
    basename_match: markdown::BasenameMatch,
}

fn rewrite_links_across_vault_batch(
    root: &Path,
    specs: &[LinkRewriteSpec],
) -> Result<Vec<RewrittenNote>, String> {
    if specs.is_empty() {
        return Ok(Vec::new());
    }
    let pages = list_pages(root)?;
    let mut rewritten = Vec::new();
    for page in pages {
        let Ok(original) = read_note(root, &page.rel_path) else {
            continue;
        };
        let mut current = original;
        let mut any_changed = false;
        for spec in specs {
            let res = markdown::rewrite_wikilinks(
                &current,
                &spec.old_target,
                &spec.old_basename,
                &spec.new_target,
                spec.basename_match,
            );
            if res.changed {
                current = res.markdown;
                any_changed = true;
            }
        }
        if any_changed {
            write_note(root, &page.rel_path, &current)?;
            rewritten.push(RewrittenNote {
                rel_path: page.rel_path,
                content_hash: content_hash(&current),
            });
        }
    }
    Ok(rewritten)
}

/// Renames a `.md` file or folder inside the vault, updating incoming `[[wikilinks]]`
/// in a single vault pass and returning the new path alongside hashes of rewritten notes.
pub fn rename_entry_tracked(
    root: &Path,
    old_rel: &str,
    new_rel: &str,
) -> Result<RenameOutcome, String> {
    let old_norm = normalize_rel_path(old_rel)?;
    let old_full = resolve_vault_path(root, &old_norm)?;
    if !old_full.exists() {
        return Err(format!("Path does not exist: {old_norm}"));
    }

    let is_dir = old_full.is_dir();
    let is_md = !is_dir && is_markdown_file(&old_full);
    let new_norm = if is_dir || !is_md {
        normalize_rel_path(new_rel)?
    } else {
        ensure_md_ext(&normalize_rel_path(new_rel)?)
    };

    if old_norm.eq_ignore_ascii_case(&new_norm) && old_norm == new_norm {
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
        });
    }

    if is_dir
        && new_norm
            .to_ascii_lowercase()
            .starts_with(&format!("{}/", old_norm.to_ascii_lowercase()))
    {
        return Err("Cannot move a folder into itself".to_string());
    }

    let new_full = resolve_vault_path(root, &new_norm)?;
    // Allow case-only renames on Windows where old_full and new_full refer to the same file.
    if new_full.exists() && !old_norm.eq_ignore_ascii_case(&new_norm) {
        return Err(format!("Destination already exists: {new_norm}"));
    }

    if let Some(parent) = new_full.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create destination folder: {e}"))?;
    }

    // Collect pre-rename page metadata so we can update wikilinks accurately.
    let pages_before = list_pages(root)?;

    fs::rename(&old_full, &new_full)
        .map_err(|e| format!("Failed to rename {old_norm} to {new_norm}: {e}"))?;

    if !is_dir && !is_md {
        invalidate_asset_index(root);
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
        });
    }

    let mut specs = Vec::new();
    if !is_dir && is_markdown_file(&new_full) {
        super::blocks::migrate_sidecar_on_rename(root, &old_norm, &new_norm);
        let old_target = strip_md_ext(&old_norm);
        let new_target = strip_md_ext(&new_norm);
        let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
        let basename_count = pages_before
            .iter()
            .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
            .count();
        specs.push(LinkRewriteSpec {
            old_target: old_target.clone(),
            old_basename: old_basename.to_string(),
            new_target,
            basename_match: if basename_count <= 1 {
                markdown::BasenameMatch::UniqueOnly
            } else {
                markdown::BasenameMatch::IgnoreAmbiguous
            },
        });
    } else if is_dir {
        let prefix = format!("{old_norm}/");
        for page in &pages_before {
            if let Some(rest) = page.rel_path.strip_prefix(&prefix) {
                let old_target = strip_md_ext(&page.rel_path);
                let new_rel_child = format!("{new_norm}/{rest}");
                super::blocks::migrate_sidecar_on_rename(root, &page.rel_path, &new_rel_child);
                let new_target = strip_md_ext(&new_rel_child);
                let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
                let basename_count = pages_before
                    .iter()
                    .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
                    .count();
                specs.push(LinkRewriteSpec {
                    old_target: old_target.clone(),
                    old_basename: old_basename.to_string(),
                    new_target,
                    basename_match: if basename_count <= 1 {
                        markdown::BasenameMatch::UniqueOnly
                    } else {
                        markdown::BasenameMatch::IgnoreAmbiguous
                    },
                });
            }
        }
    }

    let rewritten_notes = rewrite_links_across_vault_batch(root, &specs)?;
    invalidate_vault_cache(root);
    Ok(RenameOutcome {
        new_rel_path: new_norm,
        rewritten_notes,
    })
}

/// Renames a `.md` file or folder inside the vault, automatically updating incoming `[[wikilinks]]`.
pub fn rename_entry(root: &Path, old_rel: &str, new_rel: &str) -> Result<String, String> {
    rename_entry_tracked(root, old_rel, new_rel).map(|outcome| outcome.new_rel_path)
}

pub fn delete_entry(root: &Path, rel_path: &str) -> Result<(), String> {
    let norm = normalize_rel_path(rel_path)?;
    let full = resolve_vault_path(root, &norm)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    if full == canon_root {
        return Err("Cannot delete the vault root folder".to_string());
    }
    if !full.exists() {
        return Err(format!("Path does not exist: {norm}"));
    }
    if full.is_dir() {
        let prefix = format!("{norm}/");
        let removed_md_rels: Vec<String> = list_pages(root)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| p.rel_path.starts_with(&prefix))
            .map(|p| p.rel_path)
            .collect();
        fs::remove_dir_all(&full).map_err(|e| format!("Failed to delete folder {norm}: {e}"))?;
        super::blocks::delete_sidecars_for_folder(root, &removed_md_rels);
        invalidate_vault_cache(root);
    } else {
        let was_md = is_markdown_file(&full);
        fs::remove_file(&full).map_err(|e| format!("Failed to delete file {norm}: {e}"))?;
        if was_md {
            super::blocks::delete_sidecar_for_note(root, &norm);
            invalidate_vault_structure_and_entry(root, &norm);
        } else {
            invalidate_asset_index(root);
        }
    }
    Ok(())
}
