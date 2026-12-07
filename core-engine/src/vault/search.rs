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

use super::cache::{ensure_vault_state, CachedNoteEntry};
use super::graph::compute_weighted_authority_csr;
use super::links::resolve_link;
use super::notes::read_note;
use super::paths::{
    folder_matches_filter, is_ignored_name, is_markdown_file, normalize_folder_filter,
    normalize_rel_path, resolve_vault_path, strip_md_ext,
};
use super::types::{
    AssetKind, NoteListPage, NoteOutline, NoteSummary, OutlineAnchor, OutlineHeading, PageEntry,
    ResolvedBlockRef, SearchVaultOptions, VaultSearchHit,
};
use crate::markdown::{self, Block};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

fn is_stopword(term: &str) -> bool {
    matches!(
        term,
        "the"
            | "and"
            | "for"
            | "with"
            | "this"
            | "that"
            | "from"
            | "what"
            | "when"
            | "where"
            | "which"
            | "who"
            | "how"
            | "can"
            | "you"
            | "are"
            | "was"
            | "were"
            | "have"
            | "has"
            | "not"
            | "but"
            | "into"
            | "about"
    )
}

fn tokenize_search_query(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    for raw in query.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.len() >= 2 && !is_stopword(&lower) && !terms.contains(&lower) {
            terms.push(lower);
        }
    }
    terms
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let s: String = text.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{s}…")
    }
}

/// Parses an `#Heading` header line outside fenced code blocks.
pub(super) fn parse_heading_line_text(trimmed_start: &str) -> Option<(u8, &str)> {
    let hashes = trimmed_start.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed_start[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let clean = rest.trim();
    (!clean.is_empty()).then_some((hashes as u8, clean))
}

pub(super) fn update_fence_state(
    trimmed_start: &str,
    in_fence: &mut Option<(char, usize)>,
) -> bool {
    let first = trimmed_start.chars().next();
    if let Some((fc, flen)) = *in_fence {
        let count = trimmed_start.chars().take_while(|&c| c == fc).count();
        if count >= flen && trimmed_start[count * fc.len_utf8()..].trim().is_empty() {
            *in_fence = None;
        }
        return true;
    }
    if matches!(first, Some('`') | Some('~')) {
        let fc = first.unwrap_or('`');
        let count = trimmed_start.chars().take_while(|&c| c == fc).count();
        if count >= 3 {
            *in_fence = Some((fc, count));
            return true;
        }
    }
    false
}

/// Returns paginated `.md` notes with estimated token counts and unique in/out link degrees.
pub fn list_notes_paginated(
    root: &Path,
    folder: Option<&str>,
    limit: usize,
    cursor: Option<&str>,
) -> Result<NoteListPage, String> {
    let folder_filter = match folder {
        Some(raw) => normalize_folder_filter(raw)?.map(|f| f.to_ascii_lowercase()),
        None => None,
    };
    let offset = match cursor.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| format!("Invalid cursor '{raw}': expected non-negative integer offset"))?,
        None => 0,
    };
    let page_limit = limit.clamp(1, 500);

    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;
    let pages = &derived.pages;

    let matching_indices: Vec<usize> = pages
        .iter()
        .enumerate()
        .filter_map(|(idx, p)| {
            if let Some(ref f_low) = folder_filter {
                if !folder_matches_filter(&p.folder, f_low) {
                    return None;
                }
            }
            Some(idx)
        })
        .collect();

    let total = matching_indices.len();
    let start = offset.min(total);
    let end = start.saturating_add(page_limit).min(total);
    let next_cursor = (end < total).then(|| end.to_string());

    let notes = matching_indices[start..end]
        .iter()
        .map(|&idx| {
            let p = &pages[idx];
            let est_tokens = cached_notes[idx]
                .as_ref()
                .map(|c| c.est_tokens)
                .unwrap_or(0);
            NoteSummary {
                rel_path: p.rel_path.clone(),
                title: p.title.clone(),
                link_target: p.link_target.clone(),
                folder: p.folder.clone(),
                est_tokens,
                in_degree: derived.csr.in_degree(idx),
                out_degree: derived.csr.out_degree(idx),
            }
        })
        .collect();

    Ok(NoteListPage {
        notes,
        total,
        next_cursor,
    })
}

#[derive(Clone, Copy)]
struct SearchScanContext<'a> {
    canon_root: &'a Path,
    terms: &'a [String],
    folder_filter: Option<&'a str>,
    exclude_norm: Option<&'a str>,
}

fn score_search_candidate(
    ctx: SearchScanContext<'_>,
    src_idx: usize,
    page: &PageEntry,
    cached_opt: Option<&Arc<CachedNoteEntry>>,
    links_buf: &mut String,
) -> Option<(usize, VaultSearchHit)> {
    let cached = cached_opt?;
    if let Some(f_low) = ctx.folder_filter {
        if !folder_matches_filter(&page.folder, f_low) {
            return None;
        }
    }
    if let Some(ex) = ctx.exclude_norm {
        if page.rel_path.eq_ignore_ascii_case(ex) {
            return None;
        }
    }

    let owned_content;
    let content: &str = if let Some(ref c) = cached.content {
        c.as_str()
    } else if let Ok(txt) = fs::read_to_string(ctx.canon_root.join(&page.rel_path)) {
        owned_content = txt;
        owned_content.as_str()
    } else {
        return None;
    };

    let terms = ctx.terms;

    let mut score = 0u32;
    let title_lower = page.title.to_ascii_lowercase();
    let path_lower = page.rel_path.to_ascii_lowercase();
    links_buf.clear();
    {
        let pool = cached
            .pool
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for &link_id in cached.raw_links.iter() {
            links_buf.push_str(pool.get(link_id));
            links_buf.push('\n');
        }
    }
    let links_lower = links_buf.to_ascii_lowercase();

    for term in terms {
        if title_lower.contains(term) {
            score += 6;
        } else if path_lower.contains(term) {
            score += 4;
        }
        if !links_lower.is_empty() && links_lower.contains(term) {
            score += 3;
        }
    }

    let lines: Vec<&str> = content.lines().collect();
    let mut matched_indices = HashSet::new();
    let mut in_fence: Option<(char, usize)> = None;
    let mut current_heading: Option<String> = None;
    let mut best_line_score = 0u32;
    let mut best_heading: Option<String> = None;
    let mut best_block_id: Option<String> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed_start = line.trim_start();
        let is_fence_line = update_fence_state(trimmed_start, &mut in_fence);
        let mut is_heading_line = false;
        if in_fence.is_none() && !is_fence_line {
            if let Some((_lvl, htxt)) = parse_heading_line_text(trimmed_start) {
                let (clean_h, _) = markdown::strip_trailing_block_id(htxt);
                let heading_clean = clean_h.trim();
                if !heading_clean.is_empty() {
                    current_heading = Some(heading_clean.to_string());
                    is_heading_line = true;
                }
            }
        }

        let lower = line.to_ascii_lowercase();
        let mut line_hits = 0u32;
        for term in terms {
            if lower.contains(term) {
                line_hits += 1;
            }
        }
        if line_hits > 0 {
            let pts = line_hits * if is_heading_line { 5 } else { 2 };
            score += pts;
            if pts > best_line_score {
                best_line_score = pts;
                best_heading.clone_from(&current_heading);
                let (_, bid) = markdown::strip_trailing_block_id(line);
                best_block_id = bid;
            }
            matched_indices.insert(idx);
            if idx + 1 < lines.len() && !lines[idx + 1].trim().is_empty() {
                matched_indices.insert(idx + 1);
            }
        }
    }

    if score == 0 {
        return None;
    }

    let mut sorted_idxs: Vec<usize> = matched_indices.into_iter().collect();
    sorted_idxs.sort_unstable();
    let mut excerpt_lines = Vec::new();
    let mut total_len = 0usize;
    for idx in sorted_idxs {
        let line = lines[idx].trim_end();
        if line.is_empty() {
            continue;
        }
        if total_len + line.len() > 1100 {
            break;
        }
        total_len += line.len() + 1;
        excerpt_lines.push(line);
    }

    let excerpt = if excerpt_lines.is_empty() {
        truncate_chars(content.trim(), 400)
    } else {
        truncate_chars(&excerpt_lines.join("\n"), 1200)
    };

    let target_ref = if let Some(ref bid) = best_block_id {
        Some(format!("{}#^{bid}", page.link_target))
    } else if let Some(ref heading) = best_heading {
        Some(format!("{}#{heading}", page.link_target))
    } else {
        Some(page.link_target.clone())
    };

    Some((
        src_idx,
        VaultSearchHit {
            rank: 0,
            rel_path: page.rel_path.clone(),
            title: page.title.clone(),
            score,
            excerpt,
            pagerank: 0.0,
            est_tokens: cached.est_tokens,
            target_ref,
        },
    ))
}

/// Searches matching `.md` notes with structured scoring, optional folder scope, and center authority.
pub fn search_vault_with_options(
    root: &Path,
    query: &str,
    options: SearchVaultOptions<'_>,
) -> Result<Vec<VaultSearchHit>, String> {
    let terms = tokenize_search_query(query);
    if terms.is_empty() || options.max_files == 0 {
        return Ok(Vec::new());
    }

    let folder_filter = match options.folder {
        Some(raw) => normalize_folder_filter(raw)?.map(|f| f.to_ascii_lowercase()),
        None => None,
    };
    let exclude_norm = options.exclude_rel.and_then(|r| normalize_rel_path(r).ok());
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;
    let index =
        super::search_index::get_or_build_search_index(&derived, &canon_root, &cached_notes);
    let pages = &derived.pages;
    let query_terms = super::search_index::tokenize_stemmed(query);
    let mut deduped = Vec::new();
    for term in query_terms {
        if !deduped.contains(&term) {
            deduped.push(term);
        }
    }
    if deduped.is_empty() || options.max_files == 0 {
        return Ok(Vec::new());
    }

    let center_idx = options.center.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Ok(norm) = normalize_rel_path(trimmed) {
            if let Some(&pos) = derived.index_by_rel_lower.get(&norm.to_ascii_lowercase()) {
                return Some(pos);
            }
        }
        derived.resolve_idx(None, trimmed)
    });

    let _ = terms;
    let ranked = bm25_rank_notes(
        &index,
        &deduped,
        pages,
        folder_filter.as_deref(),
        exclude_norm.as_deref(),
    );
    if ranked.is_empty() {
        return Ok(Vec::new());
    }

    let computed_ranks;
    let ranks: &[f64] = if center_idx.is_some() {
        computed_ranks = compute_weighted_authority_csr(&derived.csr, center_idx);
        &computed_ranks
    } else {
        &derived.global_pagerank
    };
    let n_f64 = pages.len() as f64;
    let scan_ctx = SearchScanContext {
        canon_root: &canon_root,
        terms: &deduped,
        folder_filter: folder_filter.as_deref(),
        exclude_norm: exclude_norm.as_deref(),
    };
    let mut hits: Vec<(u8, VaultSearchHit)> = Vec::new();
    let mut links_buf = String::new();
    let mut inspected = 0usize;
    for (note_idx, bm25, coverage) in ranked {
        if inspected >= 40 {
            break;
        }
        let Some(page) = pages.get(note_idx) else {
            continue;
        };
        if let Some(excl) = exclude_norm.as_deref() {
            if page.rel_path.eq_ignore_ascii_case(excl) {
                continue;
            }
        }
        if let Some(f_low) = folder_filter.as_deref() {
            if !folder_matches_filter(&page.folder, f_low) {
                continue;
            }
        }
        inspected += 1;
        let Some((_, mut hit)) = score_search_candidate(
            scan_ctx,
            note_idx,
            page,
            cached_notes.get(note_idx).and_then(|entry| entry.as_ref()),
            &mut links_buf,
        ) else {
            continue;
        };
        let pr = ranks.get(note_idx).copied().unwrap_or(0.0);
        hit.pagerank = pr;
        let mut score = (bm25 * 1000.0) as u32;
        let pr_ratio = pr * n_f64;
        if pr_ratio > 1.0 {
            score = score.saturating_add(((pr_ratio - 1.0).sqrt() * 2.5).round().min(6.0) as u32);
        }
        hit.score = score;
        hits.push((coverage, hit));
    }
    hits.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.score.cmp(&a.1.score))
            .then_with(|| {
                b.1.pagerank
                    .partial_cmp(&a.1.pagerank)
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| a.1.rel_path.cmp(&b.1.rel_path))
    });
    hits.truncate(options.max_files);
    let mut out = Vec::with_capacity(hits.len());
    for (idx, (_, mut hit)) in hits.into_iter().enumerate() {
        hit.rank = idx + 1;
        out.push(hit);
    }
    Ok(out)
}

fn note_matches_scope(
    pages: &[PageEntry],
    note_idx: usize,
    folder_filter: Option<&str>,
    exclude_norm: Option<&str>,
) -> bool {
    let Some(page) = pages.get(note_idx) else {
        return false;
    };
    if let Some(excl) = exclude_norm {
        if page.rel_path.eq_ignore_ascii_case(excl) {
            return false;
        }
    }
    if let Some(f_low) = folder_filter {
        if !folder_matches_filter(&page.folder, f_low) {
            return false;
        }
    }
    true
}

fn bm25_rank_notes(
    index: &super::search_index::SearchPostingsIndex,
    terms: &[String],
    pages: &[PageEntry],
    folder_filter: Option<&str>,
    exclude_norm: Option<&str>,
) -> Vec<(usize, f32, u8)> {
    if terms.is_empty() || index.doc_count == 0 {
        return Vec::new();
    }
    let has_scope = folder_filter.is_some() || exclude_norm.is_some();
    let n = index.doc_count as f32;
    let mut lists: Vec<Vec<(u32, f32)>> = Vec::new();
    for term in terms {
        let mut rows = Vec::new();
        if let Some(postings) = index.posting_exact(term) {
            let df = postings.len() as f32;
            for posting in postings {
                if has_scope
                    && !note_matches_scope(
                        pages,
                        posting.note_idx as usize,
                        folder_filter,
                        exclude_norm,
                    )
                {
                    continue;
                }
                let score = bm25_term(index, posting, 1.0, n, df);
                rows.push((posting.note_idx, score));
            }
        }
        if term.len() >= 5 {
            let (start, end) = index.prefix_range(term);
            for idx in start..end {
                if index.term_at(idx) == *term {
                    continue;
                }
                let postings = index.postings_at(idx);
                let df = postings.len() as f32;
                for posting in postings {
                    if has_scope
                        && !note_matches_scope(
                            pages,
                            posting.note_idx as usize,
                            folder_filter,
                            exclude_norm,
                        )
                    {
                        continue;
                    }
                    rows.push((posting.note_idx, bm25_term(index, posting, 0.5, n, df)));
                }
            }
        }
        rows.sort_by_key(|row| row.0);
        let mut dedup_rows: Vec<(u32, f32)> = Vec::with_capacity(rows.len());
        for (note_idx, sc) in rows {
            if let Some(last) = dedup_rows.last_mut() {
                if last.0 == note_idx {
                    if sc > last.1 {
                        last.1 = sc;
                    }
                    continue;
                }
            }
            dedup_rows.push((note_idx, sc));
        }
        lists.push(dedup_rows);
    }
    if lists.iter().all(|list| list.is_empty()) {
        return Vec::new();
    }
    let mut order: Vec<usize> = (0..lists.len()).collect();
    order.sort_by_key(|&idx| lists[idx].len());
    let mut intersection: Vec<u32> = lists[order[0]].iter().map(|row| row.0).collect();
    for &idx in order.iter().skip(1) {
        let next: Vec<u32> = lists[idx].iter().map(|row| row.0).collect();
        intersection.retain(|note| next.binary_search(note).is_ok());
    }
    let mut scores: HashMap<u32, (f32, u8)> = HashMap::new();
    let use_partial = intersection.len() < 40;
    let intersection_set: HashSet<u32> = intersection.iter().copied().collect();
    for list in &lists {
        for (note, score) in list {
            if !use_partial && !intersection_set.contains(note) {
                continue;
            }
            if !use_partial || !intersection_set.contains(note) || true {
                let slot = scores.entry(*note).or_insert((0.0, 0));
                slot.0 += *score;
                slot.1 = slot.1.saturating_add(1);
            }
        }
    }
    if !use_partial {
        scores.retain(|note, _| intersection_set.contains(note));
    }
    let mut ranked: Vec<(usize, f32, u8)> = scores
        .into_iter()
        .map(|(note, (score, coverage))| (note as usize, score, coverage))
        .collect();
    ranked.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal))
            .then_with(|| a.0.cmp(&b.0))
    });
    if use_partial && intersection.len() < 40 {
        let mut kept = Vec::new();
        for note in &intersection {
            if let Some(found) = ranked.iter().find(|row| row.0 == *note as usize) {
                kept.push(*found);
            }
        }
        for row in &ranked {
            if kept.len() >= 40 {
                break;
            }
            if !intersection_set.contains(&(row.0 as u32)) {
                kept.push(*row);
            }
        }
        kept.sort_by(|a, b| {
            b.2.cmp(&a.2)
                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal))
        });
        return kept;
    }
    ranked.truncate(40);
    ranked
}

fn bm25_term(
    index: &super::search_index::SearchPostingsIndex,
    posting: &super::search_index::Posting,
    weight: f32,
    doc_count: f32,
    df: f32,
) -> f32 {
    let idf = (1.0 + (doc_count - df + 0.5) / (df + 0.5)).ln();
    let body_len = index
        .body_token_len
        .get(posting.note_idx as usize)
        .copied()
        .unwrap_or(0) as f32;
    let title_len = index
        .title_token_len
        .get(posting.note_idx as usize)
        .copied()
        .unwrap_or(0) as f32;
    let body = if posting.body_tf > 0 {
        bm25_field(posting.body_tf as f32, body_len, index.avg_body_len, idf)
    } else {
        0.0
    };
    let title = if posting.title_tf > 0 {
        bm25_field(posting.title_tf as f32, title_len, index.avg_title_len, idf)
    } else {
        0.0
    };
    weight * (4.0 * title + body)
}

fn bm25_field(tf: f32, len: f32, avg: f32, idf: f32) -> f32 {
    let k1 = 1.2_f32;
    let b = 0.75_f32;
    let avg = avg.max(1.0);
    idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * len / avg))
}

/// Searches all `.md` files in the vault and returns top matching excerpts for AI context.
pub fn search_vault(
    root: &Path,
    query: &str,
    exclude_rel: Option<&str>,
    max_files: usize,
) -> Result<Vec<VaultSearchHit>, String> {
    search_vault_with_options(
        root,
        query,
        SearchVaultOptions {
            exclude_rel,
            folder: None,
            center: None,
            max_files,
        },
    )
}

fn block_ref_id(block: &Block) -> Option<&str> {
    match block {
        Block::Frontmatter { .. } => None,
        Block::RawMarkdown { block_id, .. }
        | Block::Heading { block_id, .. }
        | Block::Paragraph { block_id, .. }
        | Block::BulletList { block_id, .. }
        | Block::NumberedList { block_id, .. }
        | Block::Todo { block_id, .. }
        | Block::Quote { block_id, .. }
        | Block::Divider { block_id, .. }
        | Block::Code { block_id, .. }
        | Block::Math { block_id, .. }
        | Block::Image { block_id, .. }
        | Block::Table { block_id, .. } => block_id.as_deref(),
    }
}

fn slugify_heading_anchor(heading: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in heading.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if (ch.is_whitespace() || ch == '-' || ch == '_') && !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }
    slug.trim_end_matches('-').to_string()
}

/// Resolves a page, heading section, or `^block-id` reference for AI context or previews.
pub fn resolve_block_reference(
    root: &Path,
    current_rel: Option<&str>,
    raw_ref: &str,
) -> Result<Option<ResolvedBlockRef>, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let (page_part, anchor_opt) = match trimmed.split_once('#') {
        Some((p, a)) => (
            p.trim(),
            Some(a.trim().to_string()).filter(|s| !s.is_empty()),
        ),
        None => (trimmed, None),
    };

    let target_rel = if page_part.is_empty() {
        match current_rel.and_then(|r| normalize_rel_path(r).ok()) {
            Some(rel) => {
                if rel.split('/').any(is_ignored_name) || !is_markdown_file(Path::new(&rel)) {
                    return Err(format!("Access denied for protected path: {rel}"));
                }
                rel
            }
            None => return Ok(None),
        }
    } else {
        match resolve_link(root, current_rel, page_part)? {
            Some(rel) => rel,
            None => return Ok(None),
        }
    };

    let raw_md = read_note(root, &target_rel)?;
    let title = Path::new(&target_rel)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| target_rel.clone());

    let mut resolved_block_index: Option<usize> = None;
    let content = if let Some(ref anchor) = anchor_opt {
        let blocks = markdown::parse_markdown(&raw_md);
        if let Some(bid) = anchor.strip_prefix('^') {
            if let Some((idx, found)) = blocks.iter().enumerate().find(|(_, b)| {
                block_ref_id(b)
                    .map(|x| x.eq_ignore_ascii_case(bid))
                    .unwrap_or(false)
            }) {
                resolved_block_index = Some(idx);
                markdown::serialize_markdown(std::slice::from_ref(found))
                    .trim()
                    .to_string()
            } else if let Some((idx, found)) =
                super::blocks::resolve_sidecar_block(root, &target_rel, &blocks, bid)
            {
                resolved_block_index = Some(idx);
                markdown::serialize_markdown(std::slice::from_ref(found))
                    .trim()
                    .to_string()
            } else if let Some((idx, found)) = blocks.iter().enumerate().find(|(_, b)| {
                matches!(b, Block::Heading { content, .. } if slugify_heading_anchor(content).eq_ignore_ascii_case(bid))
            }) {
                resolved_block_index = Some(idx);
                markdown::serialize_markdown(std::slice::from_ref(found))
                    .trim()
                    .to_string()
            } else {
                return Ok(None);
            }
        } else {
            let anchor_slug = slugify_heading_anchor(anchor);
            let mut section_blocks = Vec::new();
            let mut active_level: Option<u8> = None;
            for (idx, b) in blocks.into_iter().enumerate() {
                if let Some(lvl) = active_level {
                    if let Block::Heading { level, .. } = &b {
                        if *level <= lvl {
                            break;
                        }
                    }
                    section_blocks.push(b);
                } else if let Block::Heading { level, content, .. } = &b {
                    if content.trim().eq_ignore_ascii_case(anchor)
                        || (!anchor_slug.is_empty()
                            && slugify_heading_anchor(content) == anchor_slug)
                    {
                        resolved_block_index = Some(idx);
                        active_level = Some(*level);
                        section_blocks.push(b);
                    }
                }
            }
            if section_blocks.is_empty() {
                return Ok(None);
            }
            truncate_chars(markdown::serialize_markdown(&section_blocks).trim(), 4000)
        }
    } else {
        truncate_chars(raw_md.trim(), 4000)
    };

    Ok(Some(ResolvedBlockRef {
        rel_path: target_rel,
        title,
        anchor: anchor_opt,
        content,
        block_index: resolved_block_index,
    }))
}

pub(super) fn is_external_or_asset_target(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("data:")
    {
        return true;
    }
    AssetKind::from_path(Path::new(&lower)).is_some()
}

fn is_cjk_or_fullwidth(ch: char) -> bool {
    let u = ch as u32;
    (0x3000..=0x9fff).contains(&u)
        || (0xac00..=0xd7af).contains(&u)
        || (0xff00..=0xffef).contains(&u)
}

pub(super) fn estimate_tokens_fast(text: &str) -> usize {
    let mut halves = 0usize;
    let mut has_content = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\r' || ch == '\u{200B}' || ch.is_whitespace() {
            continue;
        }
        has_content = true;
        if is_cjk_or_fullwidth(ch) {
            halves += 3;
        } else if ch.is_ascii_alphanumeric() {
            let mut len = 1usize;
            while let Some(&next) = chars.peek() {
                if next.is_ascii_alphanumeric() {
                    chars.next();
                    len += 1;
                } else {
                    break;
                }
            }
            let tok = if len <= 7 { 1 } else { (len * 2).div_ceil(9) };
            halves += tok * 2;
        } else {
            let mut len = 1usize;
            while let Some(&next) = chars.peek() {
                if next == '\r'
                    || next == '\u{200B}'
                    || next.is_whitespace()
                    || next.is_ascii_alphanumeric()
                    || is_cjk_or_fullwidth(next)
                {
                    break;
                }
                chars.next();
                len += 1;
            }
            if len == 1 {
                halves += 1;
            } else {
                halves += len.div_ceil(2) * 2;
            }
        }
    }

    if !has_content {
        0
    } else {
        halves.div_ceil(2).max(1)
    }
}

pub(super) fn detect_vault_skill_slug(rel_path: &str, raw_md: &str) -> Option<String> {
    let mut parts = rel_path.split('/');
    let first = parts.next()?;
    let slug = parts.next()?;
    let file = parts.next()?;
    if parts.next().is_some()
        || !first.eq_ignore_ascii_case("skills")
        || !file.eq_ignore_ascii_case("SKILL.md")
        || slug.is_empty()
    {
        return None;
    }
    let parsed = crate::ai::parse_skill_markdown(raw_md, slug);
    parsed.has_frontmatter.then(|| slug.to_string())
}

fn block_est_tokens(block: &Block) -> usize {
    match block {
        Block::Frontmatter { raw, .. } | Block::RawMarkdown { raw, .. } => {
            estimate_tokens_fast(raw)
        }
        Block::Heading { content, .. }
        | Block::Paragraph { content, .. }
        | Block::BulletList { content, .. }
        | Block::NumberedList { content, .. }
        | Block::Todo { content, .. }
        | Block::Quote { content, .. }
        | Block::Code { content, .. }
        | Block::Math { content, .. } => estimate_tokens_fast(content),
        Block::Image { alt, src, .. } => estimate_tokens_fast(alt) + estimate_tokens_fast(src),
        Block::Table { rows, .. } => rows
            .iter()
            .flat_map(|r| r.iter())
            .map(|c| estimate_tokens_fast(c))
            .sum(),
        Block::Divider { .. } => 1,
    }
}

fn block_type_and_preview(block: &Block) -> (&'static str, String) {
    let (kind, raw) = match block {
        Block::Frontmatter { raw, .. } => ("frontmatter", raw.as_str()),
        Block::RawMarkdown { raw, .. } => ("raw_markdown", raw.as_str()),
        Block::Heading { content, .. } => ("heading", content.as_str()),
        Block::Paragraph { content, .. } => ("paragraph", content.as_str()),
        Block::BulletList { content, .. } => ("bullet_list", content.as_str()),
        Block::NumberedList { content, .. } => ("numbered_list", content.as_str()),
        Block::Todo { content, .. } => ("todo", content.as_str()),
        Block::Quote { content, .. } => ("quote", content.as_str()),
        Block::Divider { .. } => ("divider", "---"),
        Block::Code { content, .. } => ("code", content.as_str()),
        Block::Math { content, .. } => ("math", content.as_str()),
        Block::Image { alt, src, .. } => {
            if alt.trim().is_empty() {
                ("image", src.as_str())
            } else {
                ("image", alt.as_str())
            }
        }
        Block::Table { rows, .. } => {
            let first_row = rows.first().map(|r| r.join(" | ")).unwrap_or_default();
            return ("table", truncate_chars(first_row.trim(), 120));
        }
    };
    let single_line = raw.lines().next().unwrap_or("").trim();
    (kind, truncate_chars(single_line, 120))
}

fn resolve_note_ref_safe(canon_root: &Path, raw_ref: &str) -> Result<Option<String>, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let norm = normalize_rel_path(trimmed)?;
    if norm.split('/').any(is_ignored_name) {
        return Err(format!("Access denied for protected path: {raw_ref}"));
    }
    if norm.to_ascii_lowercase().ends_with(".md") {
        let resolved = resolve_vault_path(canon_root, &norm)?;
        if resolved.is_file() {
            return Ok(Some(norm));
        }
    }
    let Some(found) = resolve_link(canon_root, None, trimmed)? else {
        return Ok(None);
    };
    if found.split('/').any(is_ignored_name) || !is_markdown_file(Path::new(&found)) {
        return Err(format!("Access denied for protected path: {found}"));
    }
    Ok(Some(found))
}

/// Returns headings (with section token estimates) and `^block-id` anchors for one note.
pub fn get_note_outline(root: &Path, raw_ref: &str) -> Result<Option<NoteOutline>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let Some(rel_path) = resolve_note_ref_safe(&canon_root, raw_ref)? else {
        return Ok(None);
    };
    let raw_md = read_note(&canon_root, &rel_path).map_err(|e| e.to_string())?;
    let est_tokens = estimate_tokens_fast(&raw_md);
    let link_target = strip_md_ext(&rel_path);
    let title = Path::new(&rel_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| link_target.clone());

    let blocks = markdown::parse_markdown(&raw_md);
    let mut headings: Vec<OutlineHeading> = Vec::new();
    let mut anchored_blocks: Vec<OutlineAnchor> = Vec::new();
    let mut active_stack: Vec<(u8, usize)> = Vec::new();

    for block in &blocks {
        let tok = block_est_tokens(block);
        if let Block::Heading { level, content, .. } = block {
            while let Some(&(top_lvl, _)) = active_stack.last() {
                if top_lvl >= *level {
                    active_stack.pop();
                } else {
                    break;
                }
            }
            for &(_, ancestor_idx) in &active_stack {
                headings[ancestor_idx].est_tokens += tok;
            }
            let text = content.trim().to_string();
            let heading_idx = headings.len();
            headings.push(OutlineHeading {
                level: *level,
                target_ref: if text.is_empty() {
                    link_target.clone()
                } else {
                    format!("{link_target}#{text}")
                },
                text,
                est_tokens: tok,
            });
            active_stack.push((*level, heading_idx));
        } else {
            for &(_, ancestor_idx) in &active_stack {
                headings[ancestor_idx].est_tokens += tok;
            }
        }

        if let Some(bid) = block_ref_id(block) {
            let (block_type, preview) = block_type_and_preview(block);
            anchored_blocks.push(OutlineAnchor {
                block_id: bid.to_string(),
                block_type: block_type.to_string(),
                preview,
                target_ref: format!("{link_target}#^{bid}"),
            });
        }
    }

    if let Some(sidecar) = super::blocks::load_note_block_sidecar(&canon_root, &rel_path) {
        for anchor in sidecar.anchors {
            if anchored_blocks
                .iter()
                .any(|a| a.block_id.eq_ignore_ascii_case(&anchor.block_id))
            {
                continue;
            }
            if let Some((_idx, resolved_block)) = super::blocks::resolve_sidecar_block(
                &canon_root,
                &rel_path,
                &blocks,
                &anchor.block_id,
            ) {
                let (block_type, preview) = block_type_and_preview(resolved_block);
                anchored_blocks.push(OutlineAnchor {
                    block_id: anchor.block_id.clone(),
                    block_type: block_type.to_string(),
                    preview,
                    target_ref: format!("{link_target}#^{}", anchor.block_id),
                });
            }
        }
    }

    Ok(Some(NoteOutline {
        rel_path,
        title,
        est_tokens,
        headings,
        anchored_blocks,
    }))
}
