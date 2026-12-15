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

//! Lazy in-memory BM25 postings, built on the first search and cached in `.swftx` v2.

use super::cache::{CachedNoteEntry, DerivedVaultIndex};
use super::search::update_fence_state;
use super::types::PageEntry;
use crate::fs_util::write_atomic;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

const SWFTX_MAGIC: &[u8; 8] = b"SWFTX001";
const SWFTX_VERSION: u32 = 2;
const SWFTX_HEADER_LEN: usize = 20;
const MAX_SWFTX_DOCS: usize = 2_000_000;
const MAX_SWFTX_TERM_BYTES: usize = 64 * 1024 * 1024;
const MAX_SWFTX_TERMS: usize = 4_000_000;
const MAX_SWFTX_POSTINGS: usize = 32_000_000;
const STEM_SUFFIXES: &[&str] = &[
    "ingly", "ation", "tion", "sion", "ness", "ment", "able", "ible", "ence", "ance", "ing", "ion",
    "ive", "ed", "es", "ly", "s",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(C)]
pub(super) struct Posting {
    pub note_idx: u32,
    pub body_tf: u16,
    pub title_tf: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct NoteStampEntry {
    pub rel_hash: u64,
    pub mtime_nanos: u128,
    pub byte_len: u64,
}

type IndexedNote = (usize, u32, u32, HashMap<String, (u16, u16)>);

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SearchPostingsIndex {
    pub term_data: String,
    pub term_offsets: Vec<u32>,
    pub posting_offsets: Vec<u32>,
    pub posting_data: Vec<Posting>,
    pub body_token_len: Vec<u32>,
    pub title_token_len: Vec<u32>,
    pub note_stamps: Vec<NoteStampEntry>,
    pub avg_body_len: f32,
    pub avg_title_len: f32,
    pub doc_count: u32,
}

impl SearchPostingsIndex {
    pub(super) fn term_count(&self) -> usize {
        self.term_offsets.len().saturating_sub(1)
    }

    pub(super) fn term_at(&self, idx: usize) -> &str {
        let Some(&start) = self.term_offsets.get(idx) else {
            return "";
        };
        let Some(&end) = self.term_offsets.get(idx + 1) else {
            return "";
        };
        self.term_data
            .get(start as usize..end as usize)
            .unwrap_or("")
    }

    pub(super) fn postings_at(&self, idx: usize) -> &[Posting] {
        let Some(&start) = self.posting_offsets.get(idx) else {
            return &[];
        };
        let Some(&end) = self.posting_offsets.get(idx + 1) else {
            return &[];
        };
        self.posting_data
            .get(start as usize..end as usize)
            .unwrap_or(&[])
    }

    pub(super) fn posting_exact(&self, term: &str) -> Option<&[Posting]> {
        let count = self.term_count();
        let mut lo = 0usize;
        let mut hi = count;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            match self.term_at(mid).cmp(term) {
                std::cmp::Ordering::Less => lo = mid + 1,
                std::cmp::Ordering::Greater => hi = mid,
                std::cmp::Ordering::Equal => return Some(self.postings_at(mid)),
            }
        }
        None
    }

    pub(super) fn prefix_range(&self, prefix: &str) -> (usize, usize) {
        let count = self.term_count();
        let mut lo = 0usize;
        let mut hi = count;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            if self.term_at(mid) < prefix {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let start = lo;
        let mut end = start;
        while end < count && self.term_at(end).starts_with(prefix) {
            end += 1;
        }
        (start, end)
    }
}

pub(super) fn is_stopword(term: &str) -> bool {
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

pub(super) fn stem_token(token: &str) -> String {
    for suffix in STEM_SUFFIXES {
        if suffix == &"s" && token.ends_with("ss") {
            continue;
        }
        if let Some(stem) = token.strip_suffix(suffix) {
            if stem.len() >= 4 {
                return stem.to_string();
            }
        }
    }
    token.to_string()
}

pub(super) fn tokenize_stemmed(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in text.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.len() < 2 || is_stopword(&lower) {
            continue;
        }
        out.push(stem_token(&lower));
    }
    out
}

fn count_terms(tokens: &[String], into: &mut HashMap<String, u16>) {
    for token in tokens {
        let slot = into.entry(token.clone()).or_insert(0);
        *slot = slot.saturating_add(1);
    }
}

fn body_terms(text: &str) -> (Vec<String>, u32) {
    let mut tokens = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;
    for line in text.lines() {
        let trimmed = line.trim_start();
        if update_fence_state(trimmed, &mut in_fence) {
            continue;
        }
        tokens.extend(tokenize_stemmed(line));
    }
    let len = u32::try_from(tokens.len()).unwrap_or(u32::MAX);
    (tokens, len)
}

fn note_text(canon_root: &Path, page: &PageEntry, note: Option<&Arc<CachedNoteEntry>>) -> String {
    if let Some(cached) = note {
        if let Some(ref content) = cached.content {
            return content.as_ref().clone();
        }
    }
    fs::read_to_string(canon_root.join(&page.rel_path)).unwrap_or_default()
}

fn note_stamp_for_page(
    canon_root: &Path,
    page: &PageEntry,
    note: Option<&Arc<CachedNoteEntry>>,
) -> NoteStampEntry {
    let rel_hash = fnv1a_64(page.rel_path.as_bytes());
    if let Some(entry) = note {
        return NoteStampEntry {
            rel_hash,
            mtime_nanos: entry.mtime_nanos,
            byte_len: entry.byte_len,
        };
    }
    if let Ok(meta) = fs::metadata(canon_root.join(&page.rel_path)) {
        let mtime_nanos = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        return NoteStampEntry {
            rel_hash,
            mtime_nanos,
            byte_len: meta.len(),
        };
    }
    NoteStampEntry {
        rel_hash,
        mtime_nanos: 0,
        byte_len: 0,
    }
}

fn collect_note_stamps(
    canon_root: &Path,
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> Vec<NoteStampEntry> {
    pages
        .iter()
        .enumerate()
        .map(|(idx, page)| {
            note_stamp_for_page(canon_root, page, notes.get(idx).and_then(|n| n.as_ref()))
        })
        .collect()
}

fn index_one_note(
    canon_root: &Path,
    idx: usize,
    page: &PageEntry,
    note: Option<&Arc<CachedNoteEntry>>,
) -> IndexedNote {
    let title_tokens = tokenize_stemmed(&page.title);
    let title_len = u32::try_from(title_tokens.len()).unwrap_or(u32::MAX);
    let text = note_text(canon_root, page, note);
    let (body_tokens, body_len) = body_terms(&text);
    let mut title_counts: HashMap<String, u16> = HashMap::new();
    let mut body_counts: HashMap<String, u16> = HashMap::new();
    count_terms(&title_tokens, &mut title_counts);
    count_terms(&body_tokens, &mut body_counts);
    let mut terms: HashMap<String, (u16, u16)> = HashMap::new();
    for (term, tf) in title_counts {
        terms.entry(term).or_insert((0, 0)).1 = tf;
    }
    for (term, tf) in body_counts {
        terms.entry(term).or_insert((0, 0)).0 = tf;
    }
    (idx, body_len, title_len, terms)
}

fn tokenize_note_subset(
    canon_root: &Path,
    indices: &[usize],
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> Vec<IndexedNote> {
    if indices.len() < 64 {
        indices
            .iter()
            .map(|&idx| {
                index_one_note(
                    canon_root,
                    idx,
                    &pages[idx],
                    notes.get(idx).and_then(|n| n.as_ref()),
                )
            })
            .collect()
    } else {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 12)
            .min(indices.len().max(1));
        let chunk = indices.len().div_ceil(threads.max(1));
        std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for slice in indices.chunks(chunk.max(1)) {
                handles.push(scope.spawn(move || {
                    slice
                        .iter()
                        .map(|&idx| {
                            index_one_note(
                                canon_root,
                                idx,
                                &pages[idx],
                                notes.get(idx).and_then(|n| n.as_ref()),
                            )
                        })
                        .collect::<Vec<_>>()
                }));
            }
            let mut merged = Vec::with_capacity(indices.len());
            for handle in handles {
                if let Ok(rows) = handle.join() {
                    merged.extend(rows);
                }
            }
            merged
        })
    }
}

fn build_postings(
    canon_root: &Path,
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> SearchPostingsIndex {
    let doc_count = pages.len();
    let mut body_token_len = vec![0u32; doc_count];
    let mut title_token_len = vec![0u32; doc_count];
    let note_stamps = collect_note_stamps(canon_root, pages, notes);

    let all_indices: Vec<usize> = (0..doc_count).collect();
    let indexed = tokenize_note_subset(canon_root, &all_indices, pages, notes);

    let mut per_note: Vec<HashMap<String, (u16, u16)>> = Vec::with_capacity(doc_count);
    per_note.resize_with(doc_count, HashMap::new);
    for (idx, body_len, title_len, terms) in indexed {
        if idx < doc_count {
            body_token_len[idx] = body_len;
            title_token_len[idx] = title_len;
            per_note[idx] = terms;
        }
    }

    let mut merged: HashMap<String, Vec<Posting>> = HashMap::new();
    for (idx, terms) in per_note.iter().enumerate() {
        let note_idx = u32::try_from(idx).unwrap_or(u32::MAX);
        for (term, (body_tf, title_tf)) in terms {
            if *body_tf == 0 && *title_tf == 0 {
                continue;
            }
            merged.entry(term.clone()).or_default().push(Posting {
                note_idx,
                body_tf: *body_tf,
                title_tf: *title_tf,
            });
        }
    }

    let mut sorted_terms: Vec<String> = merged.keys().cloned().collect();
    sorted_terms.sort();

    let mut term_data = String::new();
    let mut term_offsets = Vec::with_capacity(sorted_terms.len() + 1);
    term_offsets.push(0);
    let mut posting_offsets = Vec::with_capacity(sorted_terms.len() + 1);
    posting_offsets.push(0);
    let mut posting_data = Vec::new();

    for term in sorted_terms {
        let Some(mut rows) = merged.remove(&term) else {
            continue;
        };
        if rows.is_empty() {
            continue;
        }
        rows.sort_unstable_by_key(|row| row.note_idx);
        if term_data.len().saturating_add(term.len()) > u32::MAX as usize
            || posting_data.len().saturating_add(rows.len()) > u32::MAX as usize
        {
            break;
        }
        term_data.push_str(&term);
        term_offsets.push(u32::try_from(term_data.len()).unwrap_or(u32::MAX));
        posting_data.extend_from_slice(&rows);
        posting_offsets.push(u32::try_from(posting_data.len()).unwrap_or(u32::MAX));
    }

    let docs = doc_count.max(1) as f32;
    let avg_body_len = body_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    let avg_title_len = title_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    SearchPostingsIndex {
        term_data,
        term_offsets,
        posting_offsets,
        posting_data,
        body_token_len,
        title_token_len,
        note_stamps,
        avg_body_len,
        avg_title_len,
        doc_count: u32::try_from(doc_count).unwrap_or(u32::MAX),
    }
}

fn stamps_match_exact(prev: &SearchPostingsIndex, new_stamps: &[NoteStampEntry]) -> bool {
    prev.doc_count as usize == new_stamps.len()
        && prev.note_stamps.len() == new_stamps.len()
        && prev
            .note_stamps
            .iter()
            .zip(new_stamps.iter())
            .all(|(old, new)| old == new && (new.mtime_nanos != 0 || new.byte_len != 0))
}

fn push_merged_term(
    term: &str,
    rows: &[Posting],
    term_data: &mut String,
    term_offsets: &mut Vec<u32>,
    posting_data: &mut Vec<Posting>,
    posting_offsets: &mut Vec<u32>,
) -> bool {
    if rows.is_empty() {
        return true;
    }
    if term_data.len().saturating_add(term.len()) > u32::MAX as usize
        || posting_data.len().saturating_add(rows.len()) > u32::MAX as usize
    {
        return false;
    }
    term_data.push_str(term);
    term_offsets.push(u32::try_from(term_data.len()).unwrap_or(u32::MAX));
    posting_data.extend_from_slice(rows);
    posting_offsets.push(u32::try_from(posting_data.len()).unwrap_or(u32::MAX));
    true
}

/// Applies an incremental inverted delta patch over `prev` when <=25% of notes changed.
/// Returns `None` when a full rebuild is required (empty index, hash collision, or >25% churn).
pub(super) fn patch_swftx_delta(
    prev: &SearchPostingsIndex,
    canon_root: &Path,
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> Option<SearchPostingsIndex> {
    let old_docs = prev.note_stamps.len();
    let new_docs = pages.len();
    if old_docs == 0 || new_docs == 0 || old_docs != prev.doc_count as usize {
        return None;
    }

    let mut old_by_hash: HashMap<u64, usize> = HashMap::with_capacity(old_docs);
    for (idx, stamp) in prev.note_stamps.iter().enumerate() {
        if old_by_hash.insert(stamp.rel_hash, idx).is_some() {
            return None;
        }
    }

    let new_stamps = collect_note_stamps(canon_root, pages, notes);
    let mut new_hash_seen = HashMap::with_capacity(new_docs);
    for (idx, stamp) in new_stamps.iter().enumerate() {
        if new_hash_seen.insert(stamp.rel_hash, idx).is_some() {
            return None;
        }
    }

    let mut old_to_new: Vec<Option<u32>> = vec![None; old_docs];
    let mut dirty_new: Vec<usize> = Vec::new();
    let mut body_token_len = vec![0u32; new_docs];
    let mut title_token_len = vec![0u32; new_docs];
    let mut matched_old_count = 0usize;

    for (new_idx, stamp) in new_stamps.iter().enumerate() {
        if let Some(&old_idx) = old_by_hash.get(&stamp.rel_hash) {
            if prev.note_stamps[old_idx] == *stamp
                && (stamp.mtime_nanos != 0 || stamp.byte_len != 0)
            {
                old_to_new[old_idx] = Some(u32::try_from(new_idx).ok()?);
                body_token_len[new_idx] = *prev.body_token_len.get(old_idx)?;
                title_token_len[new_idx] = *prev.title_token_len.get(old_idx)?;
                matched_old_count += 1;
                continue;
            }
        }
        dirty_new.push(new_idx);
    }

    let dropped_old_count = old_docs.saturating_sub(matched_old_count);
    let max_docs = new_docs.max(old_docs);
    if dirty_new.len() * 4 > max_docs || dropped_old_count * 4 > max_docs {
        return None;
    }

    let indexed_dirty = tokenize_note_subset(canon_root, &dirty_new, pages, notes);
    let mut delta_map: BTreeMap<String, Vec<Posting>> = BTreeMap::new();
    for (idx, body_len, title_len, terms) in indexed_dirty {
        body_token_len[idx] = body_len;
        title_token_len[idx] = title_len;
        let note_idx = u32::try_from(idx).ok()?;
        for (term, (body_tf, title_tf)) in terms {
            if body_tf == 0 && title_tf == 0 {
                continue;
            }
            delta_map.entry(term).or_default().push(Posting {
                note_idx,
                body_tf,
                title_tf,
            });
        }
    }
    for rows in delta_map.values_mut() {
        rows.sort_unstable_by_key(|p| p.note_idx);
    }

    let identity_remap = old_to_new
        .iter()
        .enumerate()
        .all(|(old_idx, mapped)| *mapped == Some(old_idx as u32));
    let sparse_identity_drops = !identity_remap
        && dropped_old_count <= 8
        && old_to_new
            .iter()
            .enumerate()
            .all(|(old_idx, mapped)| mapped.is_none() || *mapped == Some(old_idx as u32));
    let dropped_ids: Vec<u32> = if sparse_identity_drops {
        old_to_new
            .iter()
            .enumerate()
            .filter_map(|(old_idx, mapped)| mapped.is_none().then_some(old_idx as u32))
            .collect()
    } else {
        Vec::new()
    };

    let old_term_count = prev.term_count();
    let mut term_data = String::with_capacity(prev.term_data.len());
    let mut term_offsets = Vec::with_capacity(old_term_count + delta_map.len() + 1);
    term_offsets.push(0);
    let mut posting_offsets = Vec::with_capacity(old_term_count + delta_map.len() + 1);
    posting_offsets.push(0);
    let mut posting_data = Vec::with_capacity(prev.posting_data.len());

    let mut old_i = 0usize;
    let mut delta_iter = delta_map.into_iter().peekable();
    let mut scratch: Vec<Posting> = Vec::new();

    let collect_surviving = |old_rows: &[Posting], out: &mut Vec<Posting>| {
        out.clear();
        for p in old_rows {
            if let Some(Some(new_idx)) = old_to_new.get(p.note_idx as usize) {
                out.push(Posting {
                    note_idx: *new_idx,
                    body_tf: p.body_tf,
                    title_tf: p.title_tf,
                });
            }
        }
    };

    while old_i < old_term_count || delta_iter.peek().is_some() {
        match (
            (old_i < old_term_count).then(|| prev.term_at(old_i)),
            delta_iter.peek(),
        ) {
            (Some(old_term), Some((delta_term, _))) => match old_term.cmp(delta_term.as_str()) {
                std::cmp::Ordering::Less => {
                    let old_rows = prev.postings_at(old_i);
                    let fast_unchanged = identity_remap
                        || (sparse_identity_drops
                            && !dropped_ids.iter().any(|&dead| {
                                old_rows.binary_search_by_key(&dead, |p| p.note_idx).is_ok()
                            }));
                    let ok = if fast_unchanged {
                        push_merged_term(
                            old_term,
                            old_rows,
                            &mut term_data,
                            &mut term_offsets,
                            &mut posting_data,
                            &mut posting_offsets,
                        )
                    } else {
                        collect_surviving(old_rows, &mut scratch);
                        if !identity_remap && !sparse_identity_drops && scratch.len() > 1 {
                            scratch.sort_unstable_by_key(|p| p.note_idx);
                        }
                        push_merged_term(
                            old_term,
                            &scratch,
                            &mut term_data,
                            &mut term_offsets,
                            &mut posting_data,
                            &mut posting_offsets,
                        )
                    };
                    if !ok {
                        return None;
                    }
                    old_i += 1;
                }
                std::cmp::Ordering::Greater => {
                    let (term, rows) = delta_iter.next()?;
                    if !push_merged_term(
                        &term,
                        &rows,
                        &mut term_data,
                        &mut term_offsets,
                        &mut posting_data,
                        &mut posting_offsets,
                    ) {
                        return None;
                    }
                }
                std::cmp::Ordering::Equal => {
                    let (_d_term, d_rows) = delta_iter.next()?;
                    collect_surviving(prev.postings_at(old_i), &mut scratch);
                    scratch.extend_from_slice(&d_rows);
                    scratch.sort_unstable_by_key(|p| p.note_idx);
                    if !push_merged_term(
                        old_term,
                        &scratch,
                        &mut term_data,
                        &mut term_offsets,
                        &mut posting_data,
                        &mut posting_offsets,
                    ) {
                        return None;
                    }
                    old_i += 1;
                }
            },
            (Some(old_term), None) => {
                let old_rows = prev.postings_at(old_i);
                let fast_unchanged = identity_remap
                    || (sparse_identity_drops
                        && !dropped_ids.iter().any(|&dead| {
                            old_rows.binary_search_by_key(&dead, |p| p.note_idx).is_ok()
                        }));
                let ok = if fast_unchanged {
                    push_merged_term(
                        old_term,
                        old_rows,
                        &mut term_data,
                        &mut term_offsets,
                        &mut posting_data,
                        &mut posting_offsets,
                    )
                } else {
                    collect_surviving(old_rows, &mut scratch);
                    if !identity_remap && !sparse_identity_drops && scratch.len() > 1 {
                        scratch.sort_unstable_by_key(|p| p.note_idx);
                    }
                    push_merged_term(
                        old_term,
                        &scratch,
                        &mut term_data,
                        &mut term_offsets,
                        &mut posting_data,
                        &mut posting_offsets,
                    )
                };
                if !ok {
                    return None;
                }
                old_i += 1;
            }
            (None, Some(_)) => {
                let (term, rows) = delta_iter.next()?;
                if !push_merged_term(
                    &term,
                    &rows,
                    &mut term_data,
                    &mut term_offsets,
                    &mut posting_data,
                    &mut posting_offsets,
                ) {
                    return None;
                }
            }
            (None, None) => break,
        }
    }

    let docs = new_docs.max(1) as f32;
    let avg_body_len = body_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    let avg_title_len = title_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    Some(SearchPostingsIndex {
        term_data,
        term_offsets,
        posting_offsets,
        posting_data,
        body_token_len,
        title_token_len,
        note_stamps: new_stamps,
        avg_body_len,
        avg_title_len,
        doc_count: u32::try_from(new_docs).ok()?,
    })
}

pub(super) fn get_or_build_search_index(
    derived: &DerivedVaultIndex,
    canon_root: &Path,
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> Arc<SearchPostingsIndex> {
    let root = canon_root.to_path_buf();
    let index = derived.search_index.get_or_init(|| {
        let prev_mem = super::cache::take_last_search_index(&root);
        let prev_opt = prev_mem.or_else(|| load_swftx_v2(&root).map(Arc::new));

        if let Some(prev) = prev_opt {
            let cur_stamps = collect_note_stamps(&root, &derived.pages, notes);
            if stamps_match_exact(&prev, &cur_stamps) {
                return prev;
            }
            if let Some(patched) = patch_swftx_delta(&prev, &root, &derived.pages, notes) {
                if let Some(path) = swftx_path(&root) {
                    let bytes = encode_swftx_v2(&patched);
                    std::thread::spawn(move || {
                        let _ = write_atomic(&path, &bytes);
                    });
                }
                return Arc::new(patched);
            }
        }

        let built = build_postings(&root, &derived.pages, notes);
        if let Some(path) = swftx_path(&root) {
            let bytes = encode_swftx_v2(&built);
            std::thread::spawn(move || {
                let _ = write_atomic(&path, &bytes);
            });
        }
        Arc::new(built)
    });
    super::cache::schedule_search_index_idle_release(&root, derived);
    index
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn swftx_payload_checksum(bytes: &[u8]) -> u64 {
    const P1: u64 = 0x9e37_79b1_85eb_ca87;
    const P2: u64 = 0xc2b2_ae3d_27d4_eb4f;
    const P3: u64 = 0x1656_67b1_9e37_79f9;
    const P4: u64 = 0x85eb_ca77_c2b2_ae63;
    let mut h0: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h1: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut h2: u64 = 0x517c_c1b7_2722_0a95;
    let mut h3: u64 = 0x243f_6a88_85a3_08d3;
    let (chunks, remainder) = bytes.as_chunks::<32>();
    for c in chunks {
        let w0 = u64::from_le_bytes(c[0..8].try_into().unwrap());
        let w1 = u64::from_le_bytes(c[8..16].try_into().unwrap());
        let w2 = u64::from_le_bytes(c[16..24].try_into().unwrap());
        let w3 = u64::from_le_bytes(c[24..32].try_into().unwrap());
        h0 = (h0 ^ w0).wrapping_mul(P1).rotate_left(27);
        h1 = (h1 ^ w1).wrapping_mul(P2).rotate_left(31);
        h2 = (h2 ^ w2).wrapping_mul(P3).rotate_left(29);
        h3 = (h3 ^ w3).wrapping_mul(P4).rotate_left(33);
    }
    let mut tail = h0 ^ h1.rotate_left(13) ^ h2.rotate_left(29) ^ h3.rotate_left(47);
    for &b in remainder {
        tail ^= u64::from(b);
        tail = tail.wrapping_mul(0x0100_0000_01b3);
    }
    tail ^ (bytes.len() as u64).wrapping_mul(P1)
}

pub(super) fn swftx_path(canon_root: &Path) -> Option<PathBuf> {
    let key = canon_root.to_string_lossy().to_ascii_lowercase();
    let hash = fnv1a_64(key.as_bytes());
    dirs::home_dir().map(|home| {
        home.join(".skillweaver")
            .join("cache")
            .join(format!("vault-{hash:016x}.swftx"))
    })
}

pub(super) fn remove_swftx_cache(canon_root: &Path) {
    if let Some(path) = swftx_path(canon_root) {
        let _ = fs::remove_file(path);
    }
}

pub(super) fn encode_swftx_v2(index: &SearchPostingsIndex) -> Vec<u8> {
    let doc_count = index.doc_count as usize;
    let term_count = index.term_count();
    let est_payload = 12
        + doc_count * (4 + 4 + 32)
        + 16
        + (term_count + 1) * 8
        + index.term_data.len()
        + index.posting_data.len() * 8;
    let mut payload = Vec::with_capacity(est_payload);

    payload.extend_from_slice(&index.doc_count.to_le_bytes());
    payload.extend_from_slice(&index.avg_body_len.to_le_bytes());
    payload.extend_from_slice(&index.avg_title_len.to_le_bytes());
    for len in index.body_token_len.iter().take(doc_count) {
        payload.extend_from_slice(&len.to_le_bytes());
    }
    for len in index.title_token_len.iter().take(doc_count) {
        payload.extend_from_slice(&len.to_le_bytes());
    }
    for stamp in index.note_stamps.iter().take(doc_count) {
        payload.extend_from_slice(&stamp.rel_hash.to_le_bytes());
        payload.extend_from_slice(&stamp.mtime_nanos.to_le_bytes());
        payload.extend_from_slice(&stamp.byte_len.to_le_bytes());
    }

    let term_count_u32 = u32::try_from(term_count).unwrap_or(u32::MAX);
    let term_data_len_u32 = u32::try_from(index.term_data.len()).unwrap_or(u32::MAX);
    let posting_count_u32 = u32::try_from(index.posting_data.len()).unwrap_or(u32::MAX);
    payload.extend_from_slice(&term_count_u32.to_le_bytes());
    payload.extend_from_slice(&term_data_len_u32.to_le_bytes());
    payload.extend_from_slice(&posting_count_u32.to_le_bytes());

    for &off in index.term_offsets.iter().take(term_count + 1) {
        payload.extend_from_slice(&off.to_le_bytes());
    }
    payload.extend_from_slice(index.term_data.as_bytes());
    for &off in index.posting_offsets.iter().take(term_count + 1) {
        payload.extend_from_slice(&off.to_le_bytes());
    }
    for row in &index.posting_data {
        payload.extend_from_slice(&row.note_idx.to_le_bytes());
        payload.extend_from_slice(&row.body_tf.to_le_bytes());
        payload.extend_from_slice(&row.title_tf.to_le_bytes());
    }

    let checksum = swftx_payload_checksum(&payload);
    let mut out = Vec::with_capacity(SWFTX_HEADER_LEN + payload.len());
    out.extend_from_slice(SWFTX_MAGIC);
    out.extend_from_slice(&SWFTX_VERSION.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&payload);
    out
}

pub(super) fn load_swftx_v2(canon_root: &Path) -> Option<SearchPostingsIndex> {
    let path = swftx_path(canon_root)?;
    let bytes = fs::read(path).ok()?;
    decode_swftx_v2(&bytes)
}

pub(super) fn decode_swftx_v2(bytes: &[u8]) -> Option<SearchPostingsIndex> {
    if bytes.len() < SWFTX_HEADER_LEN || &bytes[..8] != SWFTX_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(bytes[8..12].try_into().ok()?);
    if version != SWFTX_VERSION {
        return None;
    }
    let expected = u64::from_le_bytes(bytes[12..20].try_into().ok()?);
    let payload = &bytes[SWFTX_HEADER_LEN..];
    if swftx_payload_checksum(payload) != expected {
        return None;
    }

    let mut pos = 0usize;
    let remaining = |pos: usize| payload.len().saturating_sub(pos);
    let read_u32 = |pos: &mut usize| -> Option<u32> {
        let end = pos.checked_add(4)?;
        let slice = payload.get(*pos..end)?;
        *pos = end;
        Some(u32::from_le_bytes(slice.try_into().ok()?))
    };
    let read_f32 =
        |pos: &mut usize| -> Option<f32> { Some(f32::from_le_bytes(read_u32(pos)?.to_le_bytes())) };

    let doc_count_u32 = read_u32(&mut pos)?;
    let doc_count = doc_count_u32 as usize;
    if doc_count > MAX_SWFTX_DOCS {
        return None;
    }
    let avg_body_len = read_f32(&mut pos)?;
    let avg_title_len = read_f32(&mut pos)?;

    let per_doc_bytes = doc_count.checked_mul(4 + 4 + 32)?;
    if per_doc_bytes > remaining(pos) {
        return None;
    }

    let body_slice = payload.get(pos..pos + doc_count * 4)?;
    pos += doc_count * 4;
    let mut body_token_len = Vec::with_capacity(doc_count);
    for &chunk in body_slice.as_chunks::<4>().0 {
        body_token_len.push(u32::from_le_bytes(chunk));
    }

    let title_slice = payload.get(pos..pos + doc_count * 4)?;
    pos += doc_count * 4;
    let mut title_token_len = Vec::with_capacity(doc_count);
    for &chunk in title_slice.as_chunks::<4>().0 {
        title_token_len.push(u32::from_le_bytes(chunk));
    }

    let stamps_slice = payload.get(pos..pos + doc_count * 32)?;
    pos += doc_count * 32;
    let mut note_stamps = Vec::with_capacity(doc_count);
    for chunk in stamps_slice.as_chunks::<32>().0 {
        let rel_hash = u64::from_le_bytes(chunk[0..8].try_into().ok()?);
        let mtime_nanos = u128::from_le_bytes(chunk[8..24].try_into().ok()?);
        let byte_len = u64::from_le_bytes(chunk[24..32].try_into().ok()?);
        note_stamps.push(NoteStampEntry {
            rel_hash,
            mtime_nanos,
            byte_len,
        });
    }

    let term_count = read_u32(&mut pos)? as usize;
    let term_data_len = read_u32(&mut pos)? as usize;
    let posting_count = read_u32(&mut pos)? as usize;
    if term_count > MAX_SWFTX_TERMS
        || term_data_len > MAX_SWFTX_TERM_BYTES
        || posting_count > MAX_SWFTX_POSTINGS
    {
        return None;
    }

    let off_len = term_count.checked_add(1)?;
    let term_off_bytes = off_len.checked_mul(4)?;
    let post_off_bytes = off_len.checked_mul(4)?;
    let post_data_bytes = posting_count.checked_mul(8)?;
    let total_needed = term_off_bytes
        .checked_add(term_data_len)?
        .checked_add(post_off_bytes)?
        .checked_add(post_data_bytes)?;
    if total_needed != remaining(pos) {
        return None;
    }

    let term_off_slice = payload.get(pos..pos + term_off_bytes)?;
    pos += term_off_bytes;
    let mut term_offsets = Vec::with_capacity(off_len);
    let mut prev_term_off = 0u32;
    for (idx, &chunk) in term_off_slice.as_chunks::<4>().0.iter().enumerate() {
        let off = u32::from_le_bytes(chunk);
        if idx == 0 && off != 0 {
            return None;
        }
        if off < prev_term_off || (off as usize) > term_data_len {
            return None;
        }
        prev_term_off = off;
        term_offsets.push(off);
    }
    if prev_term_off as usize != term_data_len {
        return None;
    }

    let term_slice = payload.get(pos..pos + term_data_len)?;
    pos += term_data_len;
    let term_str = std::str::from_utf8(term_slice).ok()?;
    for &off in &term_offsets {
        if !term_str.is_char_boundary(off as usize) {
            return None;
        }
    }
    let term_data = term_str.to_string();

    let post_off_slice = payload.get(pos..pos + post_off_bytes)?;
    pos += post_off_bytes;
    let mut posting_offsets = Vec::with_capacity(off_len);
    let mut prev_post_off = 0u32;
    for (idx, &chunk) in post_off_slice.as_chunks::<4>().0.iter().enumerate() {
        let off = u32::from_le_bytes(chunk);
        if idx == 0 && off != 0 {
            return None;
        }
        if off < prev_post_off || (off as usize) > posting_count {
            return None;
        }
        prev_post_off = off;
        posting_offsets.push(off);
    }
    if prev_post_off as usize != posting_count {
        return None;
    }

    let post_data_slice = payload.get(pos..pos + post_data_bytes)?;
    let mut posting_data = Vec::with_capacity(posting_count);
    for chunk in post_data_slice.as_chunks::<8>().0 {
        let note_idx = u32::from_le_bytes(chunk[0..4].try_into().ok()?);
        let body_tf = u16::from_le_bytes(chunk[4..6].try_into().ok()?);
        let title_tf = u16::from_le_bytes(chunk[6..8].try_into().ok()?);
        posting_data.push(Posting {
            note_idx,
            body_tf,
            title_tf,
        });
    }

    Some(SearchPostingsIndex {
        term_data,
        term_offsets,
        posting_offsets,
        posting_data,
        body_token_len,
        title_token_len,
        note_stamps,
        avg_body_len,
        avg_title_len,
        doc_count: doc_count_u32,
    })
}

#[cfg(test)]
mod tests {
    use super::super::cache::{
        clear_memory_vault_cache, ensure_vault_state, invalidate_vault_cache,
    };
    use super::super::notes::{create_note, delete_entry, write_note};
    use super::super::search::search_vault;
    use super::*;

    fn temp_vault(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_swftx_{name}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn posting_is_eight_bytes_and_stemmer_keeps_ss() {
        assert_eq!(std::mem::size_of::<Posting>(), 8);
        assert_eq!(stem_token("processing"), "process");
        assert_eq!(stem_token("process"), "process");
        assert_eq!(stem_token("classes"), "class");
        assert_eq!(stem_token("class"), "class");
        assert_eq!(stem_token("accessed"), "access");
        assert_eq!(stem_token("access"), "access");
        assert_eq!(stem_token("cognition"), "cogni");
        assert_eq!(stem_token("recognition"), "recogni");
        assert_eq!(stem_token("cognitive"), "cognit");
        assert!(!stem_token("recogni").starts_with("cogni"));
        assert!(stem_token("cognit").starts_with(&stem_token("cognition")));
    }

    #[test]
    fn swftx_v2_roundtrip_lookup_and_bounds_rejection() {
        let index = SearchPostingsIndex {
            term_data: "alphaalphabetabeta".to_string(),
            term_offsets: vec![0, 5, 14, 18],
            posting_offsets: vec![0, 1, 2, 3],
            posting_data: vec![
                Posting {
                    note_idx: 0,
                    body_tf: 2,
                    title_tf: 1,
                },
                Posting {
                    note_idx: 1,
                    body_tf: 1,
                    title_tf: 0,
                },
                Posting {
                    note_idx: 0,
                    body_tf: 3,
                    title_tf: 0,
                },
            ],
            body_token_len: vec![10, 5],
            title_token_len: vec![2, 1],
            note_stamps: vec![
                NoteStampEntry {
                    rel_hash: 11,
                    mtime_nanos: 100,
                    byte_len: 42,
                },
                NoteStampEntry {
                    rel_hash: 22,
                    mtime_nanos: 200,
                    byte_len: 21,
                },
            ],
            avg_body_len: 7.5,
            avg_title_len: 1.5,
            doc_count: 2,
        };
        assert_eq!(index.posting_exact("alpha").unwrap().len(), 1);
        assert_eq!(index.posting_exact("missing"), None);
        assert_eq!(index.prefix_range("alpha"), (0, 2));

        let bytes = encode_swftx_v2(&index);
        let decoded = decode_swftx_v2(&bytes).unwrap();
        assert_eq!(decoded, index);

        // Version mismatch
        let mut bad_ver = bytes.clone();
        bad_ver[8..12].copy_from_slice(&1u32.to_le_bytes());
        assert!(decode_swftx_v2(&bad_ver).is_none());

        // Checksum corruption
        let mut corrupt = bytes.clone();
        let last = corrupt.len() - 1;
        corrupt[last] ^= 0x01;
        assert!(decode_swftx_v2(&corrupt).is_none());

        // Craft valid checksums with malicious oversized header counts -> must fail before allocating
        let forge = |payload: Vec<u8>| -> Vec<u8> {
            let sum = swftx_payload_checksum(&payload);
            let mut out = Vec::new();
            out.extend_from_slice(SWFTX_MAGIC);
            out.extend_from_slice(&SWFTX_VERSION.to_le_bytes());
            out.extend_from_slice(&sum.to_le_bytes());
            out.extend_from_slice(&payload);
            out
        };

        let mut huge_docs = Vec::new();
        huge_docs.extend_from_slice(&(u32::MAX).to_le_bytes());
        huge_docs.extend_from_slice(&1.0f32.to_le_bytes());
        huge_docs.extend_from_slice(&1.0f32.to_le_bytes());
        assert!(decode_swftx_v2(&forge(huge_docs)).is_none());

        let mut huge_terms = Vec::new();
        huge_terms.extend_from_slice(&0u32.to_le_bytes());
        huge_terms.extend_from_slice(&0.0f32.to_le_bytes());
        huge_terms.extend_from_slice(&0.0f32.to_le_bytes());
        huge_terms.extend_from_slice(&(MAX_SWFTX_TERMS as u32 + 1).to_le_bytes());
        huge_terms.extend_from_slice(&0u32.to_le_bytes());
        huge_terms.extend_from_slice(&0u32.to_le_bytes());
        assert!(decode_swftx_v2(&forge(huge_terms)).is_none());

        let mut truncated_payload = Vec::new();
        truncated_payload.extend_from_slice(&0u32.to_le_bytes());
        truncated_payload.extend_from_slice(&0.0f32.to_le_bytes());
        truncated_payload.extend_from_slice(&0.0f32.to_le_bytes());
        truncated_payload.extend_from_slice(&50u32.to_le_bytes());
        truncated_payload.extend_from_slice(&100u32.to_le_bytes());
        truncated_payload.extend_from_slice(&50u32.to_le_bytes());
        assert!(decode_swftx_v2(&forge(truncated_payload)).is_none());
    }

    #[test]
    fn patch_swftx_delta_matches_full_rebuild_on_edit_add_delete_and_falls_back_over_25_pct() {
        let root = temp_vault("delta");
        for i in 0..10 {
            let name = format!("note-{i:02}");
            create_note(&root, &name).unwrap();
            write_note(
                &root,
                &format!("{name}.md"),
                &format!("# Note {i:02}\nShared alpha token and topic{i:02} keyword.\n"),
            )
            .unwrap();
        }

        let (derived0, notes0, _) = ensure_vault_state(&root, false).unwrap();
        let idx0 = get_or_build_search_index(&derived0, &root, &notes0);

        // 1-note edit
        write_note(
            &root,
            "note-03.md",
            "# Note 03\nUpdated zebra quantum photon signal.\n",
        )
        .unwrap();
        let (derived1, notes1, _) = ensure_vault_state(&root, false).unwrap();
        let patched_edit = patch_swftx_delta(&idx0, &root, &derived1.pages, &notes1).unwrap();
        let rebuilt_edit = build_postings(&root, &derived1.pages, &notes1);
        assert_eq!(patched_edit, rebuilt_edit);

        let hits_patched = search_vault(&root, "zebra photon", None, 5).unwrap();
        assert_eq!(hits_patched.len(), 1);
        assert_eq!(hits_patched[0].rel_path, "note-03.md");

        // 1-note add
        create_note(&root, "note-10").unwrap();
        write_note(
            &root,
            "note-10.md",
            "# Note 10\nBrand new nebula pulsar entry.\n",
        )
        .unwrap();
        let (derived2, notes2, _) = ensure_vault_state(&root, false).unwrap();
        let patched_add =
            patch_swftx_delta(&patched_edit, &root, &derived2.pages, &notes2).unwrap();
        let rebuilt_add = build_postings(&root, &derived2.pages, &notes2);
        assert_eq!(patched_add, rebuilt_add);

        // 1-note delete
        delete_entry(&root, "note-02.md").unwrap();
        let (derived3, notes3, _) = ensure_vault_state(&root, false).unwrap();
        let patched_del = patch_swftx_delta(&patched_add, &root, &derived3.pages, &notes3).unwrap();
        let rebuilt_del = build_postings(&root, &derived3.pages, &notes3);
        assert_eq!(patched_del, rebuilt_del);

        // Compare search score exactness after clearing memory cache vs fresh full rebuild
        clear_memory_vault_cache(&root);
        let warm_hits = search_vault(&root, "alpha nebula", None, 10).unwrap();
        invalidate_vault_cache(&root);
        let fresh_hits = search_vault(&root, "alpha nebula", None, 10).unwrap();
        assert_eq!(warm_hits.len(), fresh_hits.len());
        for (a, b) in warm_hits.iter().zip(fresh_hits.iter()) {
            assert_eq!(a.rel_path, b.rel_path);
            assert_eq!(a.score, b.score);
        }

        // >25% churn triggers clean None fallback
        for i in 0..4 {
            write_note(
                &root,
                &format!("note-{i:02}.md"),
                &format!("# Rewritten {i}\nBulk changed content.\n"),
            )
            .unwrap();
        }
        let (derived4, notes4, _) = ensure_vault_state(&root, false).unwrap();
        assert!(patch_swftx_delta(&patched_del, &root, &derived4.pages, &notes4).is_none());

        invalidate_vault_cache(&root);
        let _ = fs::remove_dir_all(&root);
    }
}
