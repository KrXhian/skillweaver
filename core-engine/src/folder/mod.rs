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

//! Per-folder properties, local note templates, and fast folder overview scanning.

mod overview;
mod properties;
mod templates;

use crate::vault::{normalize_rel_path, resolve_vault_path};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub(super) const SKILLWEAVER_META_DIR: &str = ".skillweaver";
pub(super) const FRONTMATTER_FILE: &str = "frontmatter.yml";
pub(super) const TEMPLATES_DIR: &str = "templates";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderProperty {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderTemplate {
    pub file_name: String,
    pub rel_path: String,
    pub name: String,
    pub description: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderItemEntry {
    pub name: String,
    pub rel_path: String,
    pub kind: String,
    pub title: Option<String>,
    pub file_name: String,
    pub modified_ms: u64,
    pub child_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderOverview {
    pub folder_rel: String,
    pub folder_name: String,
    pub props_rel_path: String,
    pub properties: Vec<FolderProperty>,
    pub templates: Vec<FolderTemplate>,
    pub entries: Vec<FolderItemEntry>,
}

pub use overview::{extract_fast_note_title, get_folder_overview};
pub use properties::{read_folder_properties, save_folder_properties};
pub use templates::{
    create_note_from_template, create_note_from_template_detailed, delete_folder_template,
    read_folder_templates, save_folder_template,
};

/// Validates and resolves `folder_rel` (`""` for vault root) to `(norm_rel, canonical_dir, display_name)`.
pub fn resolve_folder_dir(
    root: &Path,
    folder_rel: &str,
) -> Result<(String, PathBuf, String), String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let trimmed = folder_rel
        .trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string();

    if trimmed.is_empty() || trimmed == "." {
        let name = canon_root
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "Vault".to_string());
        return Ok((String::new(), canon_root, name));
    }

    let norm = normalize_rel_path(&trimmed)?;
    if norm.split('/').any(|seg| seg.starts_with('.')) {
        return Err("Hidden system folders cannot be opened in Folder Explorer".to_string());
    }

    let full = resolve_vault_path(&canon_root, &norm)?;
    if !full.is_dir() {
        return Err(format!("Folder does not exist: {norm}"));
    }

    let display_name = norm
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(&norm)
        .to_string();

    Ok((norm, full, display_name))
}

pub(super) fn frontmatter_file_path(folder_dir: &Path) -> PathBuf {
    folder_dir.join(SKILLWEAVER_META_DIR).join(FRONTMATTER_FILE)
}

pub(super) fn templates_dir_path(folder_dir: &Path) -> PathBuf {
    folder_dir.join(SKILLWEAVER_META_DIR).join(TEMPLATES_DIR)
}

pub(super) fn join_rel(parent: &str, child: &str) -> String {
    if parent.is_empty() {
        child.to_string()
    } else {
        format!("{parent}/{child}")
    }
}

pub(super) fn cleanup_empty_meta_dirs(folder_dir: &Path) {
    let templates_dir = templates_dir_path(folder_dir);
    if templates_dir.is_dir() {
        if let Ok(mut entries) = fs::read_dir(&templates_dir) {
            if entries.next().is_none() {
                let _ = fs::remove_dir(&templates_dir);
            }
        }
    }

    let meta_dir = folder_dir.join(SKILLWEAVER_META_DIR);
    if meta_dir.is_dir() {
        if let Ok(mut entries) = fs::read_dir(&meta_dir) {
            if entries.next().is_none() {
                let _ = fs::remove_dir(&meta_dir);
            }
        }
    }
}

#[cfg(test)]
mod tests;
