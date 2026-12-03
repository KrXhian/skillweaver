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

use super::{cleanup_empty_meta_dirs, frontmatter_file_path, FolderProperty, SKILLWEAVER_META_DIR};
use crate::fs_util::write_atomic;
use crate::vault::display_path_string;
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

pub(super) fn unquote_yaml_scalar(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        return trimmed[1..trimmed.len() - 1].replace("''", "'");
    }
    trimmed.to_string()
}

fn format_yaml_scalar(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return "\"\"".to_string();
    }
    let needs_quotes = value != trimmed
        || trimmed.contains(':')
        || trimmed.contains('#')
        || trimmed.contains('\n')
        || trimmed.contains('"')
        || trimmed.contains('\'')
        || trimmed.contains('{')
        || trimmed.contains('}')
        || trimmed.contains('[')
        || trimmed.contains(']')
        || trimmed.starts_with(['-', '*', '&', '!', '|', '>', '@', '`', '?']);

    if !needs_quotes {
        return trimmed.to_string();
    }

    let mut escaped = String::with_capacity(value.len() + 4);
    escaped.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => {}
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(ch),
        }
    }
    escaped.push('"');
    escaped
}

fn sanitize_properties(props: Vec<FolderProperty>) -> Vec<FolderProperty> {
    let mut cleaned: Vec<FolderProperty> = Vec::new();
    for prop in props {
        let key = prop.key.replace(['\r', '\n', ':'], " ").trim().to_string();
        if key.is_empty() {
            continue;
        }
        let value = prop.value.replace(['\r', '\n'], " ").trim().to_string();
        if let Some(existing) = cleaned
            .iter_mut()
            .find(|p| p.key.eq_ignore_ascii_case(&key))
        {
            existing.key = key;
            existing.value = value;
        } else {
            cleaned.push(FolderProperty { key, value });
        }
    }
    cleaned
}

pub(super) fn render_properties_yaml(props: &[FolderProperty]) -> String {
    let mut out = String::new();
    for prop in props {
        let _ = writeln!(out, "{}: {}", prop.key, format_yaml_scalar(&prop.value));
    }
    out
}

/// Reads per-folder properties from `<folder>/.skillweaver/frontmatter.yml`.
pub fn read_folder_properties(folder_dir: &Path) -> Result<Vec<FolderProperty>, String> {
    let path = frontmatter_file_path(folder_dir);
    if !path.is_file() {
        return Ok(Vec::new());
    }

    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {e}", display_path_string(&path)))?;
    let mut props = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed == "---"
            || trimmed == "..."
            || line.starts_with([' ', '\t'])
        {
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_string();
        if key.is_empty() {
            continue;
        }
        props.push(FolderProperty {
            key,
            value: unquote_yaml_scalar(v),
        });
    }
    Ok(sanitize_properties(props))
}

/// Saves per-folder properties atomically; deletes `frontmatter.yml` if empty.
pub fn save_folder_properties(
    folder_dir: &Path,
    properties: Vec<FolderProperty>,
) -> Result<Vec<FolderProperty>, String> {
    let cleaned = sanitize_properties(properties);
    let path = frontmatter_file_path(folder_dir);

    if cleaned.is_empty() {
        if path.exists() {
            fs::remove_file(&path)
                .map_err(|e| format!("Failed to remove {}: {e}", display_path_string(&path)))?;
        }
        cleanup_empty_meta_dirs(folder_dir);
        return Ok(Vec::new());
    }

    let meta_dir = folder_dir.join(SKILLWEAVER_META_DIR);
    fs::create_dir_all(&meta_dir)
        .map_err(|e| format!("Failed to create {}: {e}", display_path_string(&meta_dir)))?;

    let yaml = render_properties_yaml(&cleaned);
    write_atomic(&path, yaml.as_bytes())
        .map_err(|e| format!("Failed to save {}: {e}", display_path_string(&path)))?;

    Ok(cleaned)
}
