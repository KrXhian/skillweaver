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

use super::cache::{ensure_vault_state, vault_cache_map};
use super::paths::{normalize_rel_path, strip_md_ext};
use super::tree::list_pages;
use super::types::{BacklinkEntry, PageEntry};
use crate::markdown;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

fn clean_link_target(raw_target: &str) -> String {
    let no_anchor = raw_target.split('#').next().unwrap_or(raw_target).trim();
    let slashed = no_anchor.replace('\\', "/");
    let trimmed = slashed.trim_start_matches("./").trim_start_matches('/');
    strip_md_ext(trimmed)
}

fn fill_clean_lower_target(raw_target: &str, out: &mut String) -> bool {
    out.clear();
    let no_anchor = raw_target.split('#').next().unwrap_or(raw_target).trim();
    let mut s = no_anchor;
    loop {
        if let Some(rest) = s.strip_prefix("./").or_else(|| s.strip_prefix(".\\")) {
            s = rest;
        } else if let Some(rest) = s.strip_prefix('/').or_else(|| s.strip_prefix('\\')) {
            s = rest;
        } else {
            break;
        }
    }
    if s.len() >= 3 && s.as_bytes()[s.len() - 3..].eq_ignore_ascii_case(b".md") {
        s = &s[..s.len() - 3];
    }
    if s.is_empty() {
        return false;
    }
    for ch in s.chars() {
        if ch == '\\' {
            out.push('/');
        } else {
            out.push(ch.to_ascii_lowercase());
        }
    }
    true
}

fn cmp_ascii_ci(a: &str, b: &str) -> std::cmp::Ordering {
    for (ab, bb) in a.bytes().zip(b.bytes()) {
        let ord = ab.to_ascii_lowercase().cmp(&bb.to_ascii_lowercase());
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    a.len().cmp(&b.len())
}

pub(super) fn resolve_in_lookup_maps_fast(
    pages: &[PageEntry],
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
    current_folder: &str,
    raw_target: &str,
    scratch_target: &mut String,
    scratch_rel: &mut String,
) -> Option<usize> {
    if !fill_clean_lower_target(raw_target, scratch_target) {
        return None;
    }

    // 1. Exact vault-relative `link_target` match (case-insensitive)
    if let Some(&idx) = by_link_target.get(scratch_target.as_str()) {
        return Some(idx);
    }

    // 2. Relative to current file's folder
    if !current_folder.is_empty() {
        scratch_rel.clear();
        for ch in current_folder.chars() {
            scratch_rel.push(ch.to_ascii_lowercase());
        }
        scratch_rel.push('/');
        scratch_rel.push_str(scratch_target);
        if let Some(&idx) = by_link_target.get(scratch_rel.as_str()) {
            return Some(idx);
        }
    }

    // 3. Basename match (prefer same folder, then shortest rel_path)
    let basename_lower = scratch_target
        .rsplit('/')
        .next()
        .unwrap_or(scratch_target.as_str());
    let matches = by_title.get(basename_lower)?;
    matches.iter().copied().min_by(|&ai, &bi| {
        let a = &pages[ai];
        let b = &pages[bi];
        let a_same = a.folder.eq_ignore_ascii_case(current_folder);
        let b_same = b.folder.eq_ignore_ascii_case(current_folder);
        b_same
            .cmp(&a_same)
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| cmp_ascii_ci(&a.rel_path, &b.rel_path))
    })
}

pub(super) fn resolve_in_lookup_maps(
    pages: &[PageEntry],
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
    current_rel: Option<&str>,
    raw_target: &str,
) -> Option<usize> {
    let current_folder = current_rel
        .and_then(|r| normalize_rel_path(r).ok())
        .and_then(|r| r.rsplit_once('/').map(|(dir, _)| dir.to_string()))
        .unwrap_or_default();
    let mut scratch_target = String::new();
    let mut scratch_rel = String::new();
    resolve_in_lookup_maps_fast(
        pages,
        by_link_target,
        by_title,
        &current_folder,
        raw_target,
        &mut scratch_target,
        &mut scratch_rel,
    )
}

struct PageIndex<'a> {
    pages: &'a [PageEntry],
    by_link_target: HashMap<String, usize>,
    by_title: HashMap<String, Vec<usize>>,
}

impl<'a> PageIndex<'a> {
    fn new(pages: &'a [PageEntry]) -> Self {
        let mut by_link_target = HashMap::with_capacity(pages.len());
        let mut by_title: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, page) in pages.iter().enumerate() {
            by_link_target
                .entry(page.link_target.to_ascii_lowercase())
                .or_insert(idx);
            by_title
                .entry(page.title.to_ascii_lowercase())
                .or_default()
                .push(idx);
        }
        Self {
            pages,
            by_link_target,
            by_title,
        }
    }

    fn resolve(&self, current_rel: Option<&str>, raw_target: &str) -> Option<String> {
        resolve_in_lookup_maps(
            self.pages,
            &self.by_link_target,
            &self.by_title,
            current_rel,
            raw_target,
        )
        .map(|idx| self.pages[idx].rel_path.clone())
    }
}

/// Resolves a wikilink or relative markdown link target to a vault-relative `.md` path.
pub fn resolve_link(
    root: &Path,
    current_rel: Option<&str>,
    raw_target: &str,
) -> Result<Option<String>, String> {
    let _test_guard = super::cache::vault_test_guard();
    if clean_link_target(raw_target).is_empty() {
        return Ok(None);
    }
    if let Ok(canon_root) = fs::canonicalize(root) {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(&canon_root) {
                if cache.watcher_active && cache.pages_valid {
                    if let Some(ref derived) = cache.derived {
                        return Ok(derived.resolve(current_rel, raw_target).map(str::to_string));
                    }
                    let pages = cache.pages.clone();
                    drop(map);
                    return Ok(PageIndex::new(&pages).resolve(current_rel, raw_target));
                }
            }
        }
    }
    let pages = list_pages(root)?;
    Ok(PageIndex::new(&pages).resolve(current_rel, raw_target))
}

/// Finds all notes in the vault that link to `target_rel`.
pub fn find_backlinks(root: &Path, target_rel: &str) -> Result<Vec<BacklinkEntry>, String> {
    let target_norm = normalize_rel_path(target_rel)?;
    let target_no_ext = strip_md_ext(&target_norm);
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;

    let Some(&target_idx) = derived
        .index_by_rel_lower
        .get(&target_norm.to_ascii_lowercase())
    else {
        return Ok(Vec::new());
    };
    let canonical_target_rel = &derived.pages[target_idx].rel_path;

    let mut backlinks = Vec::new();
    let mut seen_sources = HashSet::new();

    for &src_u in derived.csr.in_neighbors(target_idx) {
        let src_idx = src_u as usize;
        if src_idx == target_idx {
            continue;
        }
        let page = &derived.pages[src_idx];
        let owned_content;
        let content: &str = if let Some(cached) = cached_notes[src_idx].as_ref() {
            if let Some(ref txt) = cached.content {
                txt.as_str()
            } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
                owned_content = txt;
                owned_content.as_str()
            } else {
                continue;
            }
        } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
            owned_content = txt;
            owned_content.as_str()
        } else {
            continue;
        };

        let links = markdown::extract_links(content);
        let mut matched_needle: Option<String> = None;
        for link in links {
            if let Some(resolved_idx) = derived.resolve_idx(Some(&page.rel_path), &link.target) {
                if resolved_idx == target_idx
                    || derived.pages[resolved_idx]
                        .rel_path
                        .eq_ignore_ascii_case(canonical_target_rel)
                {
                    matched_needle = Some(link.target);
                    break;
                }
            }
        }

        if let Some(needle) = matched_needle {
            if seen_sources.insert(page.rel_path.to_ascii_lowercase()) {
                let mut snippet = markdown::extract_snippet(content, &needle);
                if snippet.is_empty() {
                    snippet = markdown::extract_snippet(content, &target_no_ext);
                }
                backlinks.push(BacklinkEntry {
                    source_rel_path: page.rel_path.clone(),
                    source_title: page.title.clone(),
                    snippet,
                });
            }
        }
    }

    Ok(backlinks)
}
