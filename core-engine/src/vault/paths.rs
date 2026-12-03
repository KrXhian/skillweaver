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

use super::types::AssetKind;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.')
        || name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case("target")
}

pub(super) fn is_markdown_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("md"))
        .unwrap_or(false)
}

pub(super) fn is_image_file(path: &Path) -> bool {
    matches!(AssetKind::from_path(path), Some(AssetKind::Image))
}

pub(super) fn is_in_assets_dir(rel_path: &str) -> bool {
    rel_path
        .rsplit_once('/')
        .map(|(dir, _)| dir.split('/').any(|s| s.eq_ignore_ascii_case("assets")))
        .unwrap_or(false)
}

pub(super) fn strip_md_ext(rel_path: &str) -> String {
    let b = rel_path.as_bytes();
    if b.len() >= 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md") {
        rel_path[..rel_path.len() - 3].to_string()
    } else {
        rel_path.to_string()
    }
}

pub(super) fn ensure_md_ext(rel_path: &str) -> String {
    let b = rel_path.as_bytes();
    if b.len() >= 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md") {
        rel_path.to_string()
    } else {
        format!("{rel_path}.md")
    }
}

fn is_windows_reserved_segment(seg: &str) -> bool {
    if seg.ends_with('.') || seg.ends_with(' ') {
        return true;
    }
    let stem = seg.split('.').next().unwrap_or(seg);
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Normalizes a vault-relative path, rejecting traversal (`..`), drive prefixes, null bytes,
/// Windows reserved device names, and trailing dots/spaces.
pub fn normalize_rel_path(rel: &str) -> Result<String, String> {
    if rel.contains('\0') {
        return Err("Invalid path: null byte not allowed".to_string());
    }
    let replaced = rel.replace('\\', "/");
    if replaced.starts_with("//") {
        return Err("Invalid path: UNC paths are not allowed".to_string());
    }
    let trimmed = replaced
        .trim()
        .trim_start_matches('/')
        .trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let mut clean_parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Invalid path: '..' traversal is not allowed".to_string());
        }
        if seg.contains(':') {
            return Err("Invalid path: drive prefixes are not allowed".to_string());
        }
        if is_windows_reserved_segment(seg) {
            return Err(format!(
                "Invalid path: reserved or malformed filename '{seg}'"
            ));
        }
        clean_parts.push(seg);
    }
    if clean_parts.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    Ok(clean_parts.join("/"))
}

/// Resolves a vault-relative path safely inside `root`, verifying canonical ancestry
/// and rejecting symlinks, NTFS junctions, and dangling reparse points that escape `root`.
pub fn resolve_vault_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let normalized = normalize_rel_path(rel)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    let mut candidate = canon_root.clone();
    for seg in normalized.split('/') {
        candidate.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&candidate) {
            if meta.file_type().is_symlink() {
                let canon_step = fs::canonicalize(&candidate).map_err(|_| {
                    "Access denied: dangling symlink or invalid reparse point".to_string()
                })?;
                if !canon_step.starts_with(&canon_root) {
                    return Err("Access denied: symlink escapes vault root".to_string());
                }
            }
        }
    }

    if candidate.exists() {
        let canon_target = fs::canonicalize(&candidate)
            .map_err(|e| format!("Failed to resolve path {}: {e}", candidate.display()))?;
        if !canon_target.starts_with(&canon_root) {
            return Err("Access denied: path escapes vault root".to_string());
        }
        return Ok(canon_target);
    }

    // Walk up to nearest existing ancestor and verify it stays inside `canon_root`.
    let mut ancestor = candidate.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "Invalid path: no existing ancestor".to_string())?;
    }
    let canon_ancestor = fs::canonicalize(ancestor)
        .map_err(|e| format!("Failed to resolve ancestor {}: {e}", ancestor.display()))?;
    if !canon_ancestor.starts_with(&canon_root) {
        return Err("Access denied: path escapes vault root".to_string());
    }

    Ok(candidate)
}

/// Resolves `rel` inside `root` and returns the canonical vault-relative path (`/`-separated).
pub fn canonical_rel_path(root: &Path, rel: &str) -> Result<String, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let resolved = resolve_vault_path(&canon_root, rel)?;
    let stripped = resolved
        .strip_prefix(&canon_root)
        .map_err(|_| "Access denied: path escapes vault root".to_string())?;
    let rel_str = stripped
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/");
    if rel_str.is_empty() {
        return Err("Access denied: path refers to vault root".to_string());
    }
    Ok(rel_str)
}

#[cfg(windows)]
pub(super) mod win_handle {
    use std::ffi::{c_void, OsString};
    use std::fs::File;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;

    const VOLUME_NAME_DOS: u32 = 0x0;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            h_file: *mut c_void,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
    }

    pub fn final_path_of_file(file: &File) -> std::io::Result<PathBuf> {
        let handle = file.as_raw_handle();
        // SAFETY: Passing a null buffer with length 0 queries the required UTF-16 buffer length.
        let needed =
            unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, VOLUME_NAME_DOS) };
        if needed == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut buf = vec![0u16; needed as usize];
        // SAFETY: `buf` is allocated with `needed` UTF-16 code units as returned above.
        let written =
            unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), needed, VOLUME_NAME_DOS) };
        if written == 0 || written as usize >= buf.len() {
            return Err(std::io::Error::last_os_error());
        }
        Ok(PathBuf::from(OsString::from_wide(&buf[..written as usize])))
    }
}

/// Converts a canonicalized path to a clean display string without Windows `\\?\` prefixes.
pub fn display_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw.into_owned()
    }
}

fn parse_git_head_branch(raw_head: &str) -> Option<String> {
    let line = raw_head.lines().next()?.trim();
    if let Some(ref_target) = line.strip_prefix("ref:") {
        let ref_path = ref_target.trim();
        if let Some(branch) = ref_path.strip_prefix("refs/heads/") {
            let trimmed = branch.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        if let Some(other) = ref_path.strip_prefix("refs/") {
            let trimmed = other.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        return (!ref_path.is_empty()).then(|| ref_path.to_string());
    }
    if line.len() >= 7 && line.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(line[..7].to_string());
    }
    None
}

/// Reads the active Git branch (or short detached SHA) without spawning `git.exe`.
pub fn read_git_branch(root: &Path) -> Option<String> {
    let mut cursor = Some(root);
    for _ in 0..6 {
        let dir = cursor?;
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            let head = fs::read_to_string(dot_git.join("HEAD")).ok()?;
            return parse_git_head_branch(&head);
        }
        if dot_git.is_file() {
            let dot_git_raw = fs::read_to_string(&dot_git).ok()?;
            let gitdir_spec = dot_git_raw
                .lines()
                .find_map(|line| line.trim().strip_prefix("gitdir:"))?
                .trim();
            if gitdir_spec.is_empty() {
                return None;
            }
            let gitdir_path = Path::new(gitdir_spec);
            let resolved = if gitdir_path.is_absolute() {
                gitdir_path.to_path_buf()
            } else {
                dir.join(gitdir_path)
            };
            let head = fs::read_to_string(resolved.join("HEAD")).ok()?;
            return parse_git_head_branch(&head);
        }
        cursor = dir.parent();
    }
    None
}

/// Validates and normalizes an optional relative folder filter, rejecting hidden or unsafe segments.
pub fn normalize_folder_filter(folder: &str) -> Result<Option<String>, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() || trimmed == "/" || trimmed == "\\" {
        return Ok(None);
    }
    let clean = normalize_rel_path(trimmed)?;
    if clean.split('/').any(is_ignored_name) {
        return Err(format!("Access denied for protected folder: {folder}"));
    }
    Ok(Some(clean))
}

pub(super) fn folder_matches_filter(note_folder: &str, filter_lower: &str) -> bool {
    let f = note_folder.to_ascii_lowercase();
    if f == filter_lower {
        return true;
    }
    f.strip_prefix(filter_lower)
        .map(|rest| rest.starts_with('/'))
        .unwrap_or(false)
}
