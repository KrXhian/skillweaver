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

use super::properties::{read_folder_properties, unquote_yaml_scalar};
use super::templates::read_folder_templates;
use super::{
    join_rel, resolve_folder_dir, FolderItemEntry, FolderOverview, FRONTMATTER_FILE,
    SKILLWEAVER_META_DIR,
};
use crate::vault::{display_path_string, is_ignored_name};
use std::fs::{self, File};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const FAST_TITLE_READ_BYTES: usize = 2048;
const HUGE_FOLDER_TITLE_THRESHOLD: usize = 250;

fn metadata_modified_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

fn count_visible_children(dir: &Path) -> usize {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return 0;
    };
    let mut count = 0usize;
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() || (file_type.is_file() && name.to_ascii_lowercase().ends_with(".md"))
        {
            count += 1;
        }
    }
    count
}

fn is_horizontal_rule_line(trimmed: &str) -> bool {
    if trimmed.len() < 3 {
        return false;
    }
    let first = trimmed.chars().next().unwrap_or(' ');
    matches!(first, '-' | '*' | '_') && trimmed.chars().all(|c| c == first || c == ' ')
}

// Permissive trailing-^id stripper for display titles (intentionally distinct from markdown's 4..=16 strict block IDs).
fn strip_display_block_id(line: &str) -> &str {
    let trimmed = line.trim_end();
    if let Some((head, tail)) = trimmed.rsplit_once(" ^") {
        let id_part = tail.trim();
        if !id_part.is_empty()
            && id_part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return head.trim_end();
        }
    }
    trimmed
}

fn strip_list_and_prefix(mut line: &str) -> &str {
    loop {
        let prev = line;
        line = line.trim_start();
        if let Some(rest) = line.strip_prefix('#') {
            line = rest.trim_start_matches('#').trim_start();
        } else if let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_start();
            if line.starts_with("[!") {
                if let Some(close_idx) = line.find(']') {
                    line = line[close_idx + 1..].trim_start();
                }
            }
        } else if let Some(rest) = line
            .strip_prefix("- ")
            .or_else(|| line.strip_prefix("* "))
            .or_else(|| line.strip_prefix("+ "))
        {
            line = rest.trim_start();
        } else {
            let digits_len = line.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits_len > 0 && digits_len < line.len() {
                let after = &line[digits_len..];
                if let Some(rest) = after
                    .strip_prefix(". ")
                    .or_else(|| after.strip_prefix(") "))
                {
                    line = rest.trim_start();
                }
            }
        }

        if let Some(rest) = line
            .strip_prefix("[ ] ")
            .or_else(|| line.strip_prefix("[x] "))
            .or_else(|| line.strip_prefix("[X] "))
        {
            line = rest.trim_start();
        }

        if line == prev {
            break;
        }
    }
    line
}

fn strip_inline_markup(input: &str) -> String {
    let mut s = input.to_string();

    // Unwrap wikilinks [[target|alias]] -> alias or [[target]] -> target
    while let Some(start) = s.find("[[") {
        if let Some(rel_end) = s[start + 2..].find("]]") {
            let end = start + 2 + rel_end;
            let inner = &s[start + 2..end];
            let replacement = inner
                .split_once('|')
                .map(|(_, alias)| alias)
                .unwrap_or(inner)
                .trim()
                .to_string();
            s.replace_range(start..end + 2, &replacement);
        } else {
            break;
        }
    }

    // Unwrap markdown links [label](url) -> label (ignoring ![alt](url) leading !)
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '[' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != ']' && chars[j] != '\n' {
                j += 1;
            }
            if j + 1 < chars.len() && chars[j] == ']' && chars[j + 1] == '(' {
                let mut k = j + 2;
                while k < chars.len() && chars[k] != ')' && chars[k] != '\n' {
                    k += 1;
                }
                if k < chars.len() && chars[k] == ')' {
                    let label: String = chars[i + 1..j].iter().collect();
                    out.push_str(&label);
                    i = k + 1;
                    continue;
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }

    let cleaned = out
        .replace("**", "")
        .replace("__", "")
        .replace("~~", "")
        .replace('`', "");
    cleaned.replace('*', "").trim().to_string()
}

fn extract_fast_note_title_from_str(lossy: &str, fallback_stem: &str) -> String {
    if lossy.is_empty() {
        return fallback_stem.to_string();
    }
    let normalized = lossy
        .trim_start_matches('\u{feff}')
        .replace("\r\n", "\n")
        .replace('\r', "\n");

    let mut frontmatter_title: Option<String> = None;
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut idx = 0usize;

    if lines.first().map(|l| l.trim() == "---").unwrap_or(false) {
        idx = 1;
        while idx < lines.len() {
            let trimmed = lines[idx].trim();
            if trimmed == "---" || trimmed == "..." {
                idx += 1;
                break;
            }
            if let Some((k, v)) = lines[idx].split_once(':') {
                if k.trim().eq_ignore_ascii_case("title") {
                    let candidate = unquote_yaml_scalar(v);
                    if !candidate.trim().is_empty() {
                        frontmatter_title = Some(candidate.trim().to_string());
                    }
                }
            }
            idx += 1;
        }
    }

    let mut in_html_comment = false;
    for raw_line in lines.iter().skip(idx) {
        let mut line = raw_line.trim();
        if in_html_comment {
            if let Some((_, after)) = line.split_once("-->") {
                in_html_comment = false;
                line = after.trim();
            } else {
                continue;
            }
        }
        while let Some(comment_start) = line.find("<!--") {
            let prefix = line[..comment_start].trim();
            if let Some(after_rel) = line[comment_start + 4..].find("-->") {
                if prefix.is_empty() {
                    line = line[comment_start + 4 + after_rel + 3..].trim();
                } else {
                    line = prefix;
                    break;
                }
            } else {
                in_html_comment = true;
                line = prefix;
                break;
            }
        }

        if line.is_empty()
            || is_horizontal_rule_line(line)
            || line.starts_with("```")
            || line.starts_with("~~~")
            || line.starts_with(":::")
            || (line.starts_with("style:") && !line.contains(' '))
        {
            continue;
        }

        let no_prefix = strip_list_and_prefix(line);
        let no_block_id = strip_display_block_id(no_prefix);
        let plain = strip_inline_markup(no_block_id);
        let title = plain.trim();
        if !title.is_empty() {
            return if title.chars().count() > 140 {
                title.chars().take(140).collect()
            } else {
                title.to_string()
            };
        }
    }

    frontmatter_title.unwrap_or_else(|| fallback_stem.to_string())
}

/// Extracts a clean display title from the first 2 KB of a Markdown file without full AST parsing.
pub fn extract_fast_note_title(path: &Path, fallback_stem: &str) -> String {
    let Ok(file) = File::open(path) else {
        return fallback_stem.to_string();
    };
    let mut buf = Vec::with_capacity(FAST_TITLE_READ_BYTES);
    if file
        .take(FAST_TITLE_READ_BYTES as u64)
        .read_to_end(&mut buf)
        .is_err()
        || buf.is_empty()
    {
        return fallback_stem.to_string();
    }

    let lossy = String::from_utf8_lossy(&buf);
    extract_fast_note_title_from_str(&lossy, fallback_stem)
}

struct PendingMdItem {
    path: PathBuf,
    stem: String,
    rel_path: String,
    file_name: String,
    modified_ms: u64,
}

fn prefix_utf8_slice(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Scans immediate folders and `.md` notes inside `folder_rel`, plus folder properties and templates.
pub fn get_folder_overview(root: &Path, folder_rel: &str) -> Result<FolderOverview, String> {
    let (norm_rel, folder_dir, folder_name) = resolve_folder_dir(root, folder_rel)?;
    let properties = read_folder_properties(&folder_dir)?;
    let templates = read_folder_templates(&folder_dir, &norm_rel)?;

    let read_dir = fs::read_dir(&folder_dir).map_err(|e| {
        format!(
            "Failed to read folder {}: {e}",
            display_path_string(&folder_dir)
        )
    })?;
    let mut entries = Vec::new();
    let mut md_items = Vec::new();

    for entry_res in read_dir {
        let Ok(entry) = entry_res else {
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&file_name) {
            continue;
        }

        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let modified_ms = metadata_modified_ms(&meta);
        let rel_path = join_rel(&norm_rel, &file_name);

        if meta.is_dir() {
            let child_count = count_visible_children(&path);
            if norm_rel.is_empty() && file_name.eq_ignore_ascii_case("assets") && child_count == 0 {
                continue;
            }
            entries.push(FolderItemEntry {
                name: file_name.clone(),
                rel_path,
                kind: "dir".to_string(),
                title: None,
                file_name,
                modified_ms,
                child_count,
            });
        } else if meta.is_file() && file_name.to_ascii_lowercase().ends_with(".md") {
            let stem = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| file_name.clone());
            md_items.push(PendingMdItem {
                path,
                stem,
                rel_path,
                file_name,
                modified_ms,
            });
        }
    }

    if md_items.len() > HUGE_FOLDER_TITLE_THRESHOLD {
        for item in md_items {
            let title = if let Some(cached_txt) =
                crate::vault::get_cached_note_content(root, &item.rel_path)
            {
                let head = prefix_utf8_slice(&cached_txt, FAST_TITLE_READ_BYTES);
                extract_fast_note_title_from_str(head, &item.stem)
            } else {
                item.stem.clone()
            };
            entries.push(FolderItemEntry {
                name: item.stem,
                rel_path: item.rel_path,
                kind: "note".to_string(),
                title: Some(title),
                file_name: item.file_name,
                modified_ms: item.modified_ms,
                child_count: 0,
            });
        }
    } else if md_items.len() >= 48 {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8)
            .min(md_items.len());
        let chunk_size = md_items.len().div_ceil(num_threads);
        let titles: Vec<String> = std::thread::scope(|scope| {
            let handles: Vec<_> = md_items
                .chunks(chunk_size)
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|item| extract_fast_note_title(&item.path, &item.stem))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles
                .into_iter()
                .flat_map(|h| h.join().unwrap_or_default())
                .collect()
        });
        for (item, title) in md_items.into_iter().zip(titles) {
            entries.push(FolderItemEntry {
                name: item.stem,
                rel_path: item.rel_path,
                kind: "note".to_string(),
                title: Some(title),
                file_name: item.file_name,
                modified_ms: item.modified_ms,
                child_count: 0,
            });
        }
    } else {
        for item in md_items {
            let title = if let Some(cached_txt) =
                crate::vault::get_cached_note_content(root, &item.rel_path)
            {
                let head = prefix_utf8_slice(&cached_txt, FAST_TITLE_READ_BYTES);
                extract_fast_note_title_from_str(head, &item.stem)
            } else {
                extract_fast_note_title(&item.path, &item.stem)
            };
            entries.push(FolderItemEntry {
                name: item.stem,
                rel_path: item.rel_path,
                kind: "note".to_string(),
                title: Some(title),
                file_name: item.file_name,
                modified_ms: item.modified_ms,
                child_count: 0,
            });
        }
    }

    entries.sort_by(|a, b| {
        let a_rank = usize::from(a.kind != "dir");
        let b_rank = usize::from(b.kind != "dir");
        a_rank.cmp(&b_rank).then_with(|| {
            let a_label = a.title.as_deref().unwrap_or(&a.name).to_ascii_lowercase();
            let b_label = b.title.as_deref().unwrap_or(&b.name).to_ascii_lowercase();
            a_label.cmp(&b_label)
        })
    });

    let props_rel_path = join_rel(
        &norm_rel,
        &format!("{SKILLWEAVER_META_DIR}/{FRONTMATTER_FILE}"),
    );

    Ok(FolderOverview {
        folder_rel: norm_rel,
        folder_name,
        props_rel_path,
        properties,
        templates,
        entries,
    })
}
