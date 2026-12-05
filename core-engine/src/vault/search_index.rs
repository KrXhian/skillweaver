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

//! Lazy in-memory BM25 postings, built on the first search and optionally cached in `.swftx`.

use super::cache::{CachedNoteEntry, DerivedVaultIndex};
use super::search::update_fence_state;
use super::types::PageEntry;
use crate::fs_util::write_atomic;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const SWFTX_MAGIC: &[u8; 8] = b"SWFTX001";
const SWFTX_VERSION: u32 = 1;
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

type IndexedNote = (usize, u32, u32, HashMap<String, (u16, u16)>);

pub(super) struct SearchPostingsIndex {
    pub terms: Vec<String>,
    pub postings: Vec<Vec<Posting>>,
    pub body_token_len: Vec<u32>,
    pub title_token_len: Vec<u32>,
    pub avg_body_len: f32,
    pub avg_title_len: f32,
    pub doc_count: u32,
}

impl SearchPostingsIndex {
    pub(super) fn posting_exact(&self, term: &str) -> Option<&[Posting]> {
        let idx = self.terms.binary_search_by(|t| t.as_str().cmp(term)).ok()?;
        Some(&self.postings[idx])
    }

    pub(super) fn prefix_range(&self, prefix: &str) -> (usize, usize) {
        let start = self.terms.partition_point(|term| term.as_str() < prefix);
        let end = self.terms[start..]
            .iter()
            .position(|term| !term.starts_with(prefix))
            .map(|rel| start + rel)
            .unwrap_or(self.terms.len());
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

pub(super) fn stamp_fingerprint(
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> u64 {
    let mut hash = fnv1a_64(&u64::try_from(pages.len()).unwrap_or(0).to_le_bytes());
    for (page, note) in pages.iter().zip(notes.iter()) {
        hash ^= fnv1a_64(page.rel_path.as_bytes());
        hash = hash.wrapping_mul(0x0100_0000_01b3);
        let (mtime, len) = note
            .as_ref()
            .map(|entry| (entry.mtime_nanos, entry.byte_len))
            .unwrap_or((0, 0));
        hash ^= fnv1a_64(&mtime.to_le_bytes());
        hash = hash.wrapping_mul(0x0100_0000_01b3);
        hash ^= fnv1a_64(&len.to_le_bytes());
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn build_postings(
    canon_root: &Path,
    pages: &[PageEntry],
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> SearchPostingsIndex {
    let doc_count = pages.len();
    let mut body_token_len = vec![0u32; doc_count];
    let mut title_token_len = vec![0u32; doc_count];
    let mut per_note: Vec<HashMap<String, (u16, u16)>> = Vec::with_capacity(doc_count);

    let indexed: Vec<IndexedNote> = if doc_count < 64 {
        pages
            .iter()
            .enumerate()
            .map(|(idx, page)| {
                index_one_note(
                    canon_root,
                    idx,
                    page,
                    notes.get(idx).and_then(|n| n.as_ref()),
                )
            })
            .collect()
    } else {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 12)
            .min(doc_count.max(1));
        let chunk = doc_count.div_ceil(threads.max(1));
        std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for start in (0..doc_count).step_by(chunk.max(1)) {
                let end = (start + chunk).min(doc_count);
                handles.push(scope.spawn(move || {
                    (start..end)
                        .map(|idx| {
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
            let mut merged = Vec::with_capacity(doc_count);
            for handle in handles {
                if let Ok(chunk_rows) = handle.join() {
                    merged.extend(chunk_rows);
                }
            }
            merged
        })
    };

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
    let mut terms: Vec<String> = merged.keys().cloned().collect();
    terms.sort();
    let postings = terms
        .iter()
        .map(|term| {
            let mut rows = merged.remove(term).unwrap_or_default();
            rows.sort_unstable_by_key(|row| row.note_idx);
            rows
        })
        .collect();

    let docs = doc_count.max(1) as f32;
    let avg_body_len = body_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    let avg_title_len = title_token_len.iter().map(|n| *n as f32).sum::<f32>() / docs;
    SearchPostingsIndex {
        terms,
        postings,
        body_token_len,
        title_token_len,
        avg_body_len,
        avg_title_len,
        doc_count: u32::try_from(doc_count).unwrap_or(u32::MAX),
    }
}

fn index_one_note(
    canon_root: &Path,
    idx: usize,
    page: &PageEntry,
    note: Option<&Arc<CachedNoteEntry>>,
) -> (usize, u32, u32, HashMap<String, (u16, u16)>) {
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

pub(super) fn get_or_build_search_index(
    derived: &DerivedVaultIndex,
    canon_root: &Path,
    notes: &[Option<Arc<CachedNoteEntry>>],
) -> Arc<SearchPostingsIndex> {
    let fingerprint = stamp_fingerprint(&derived.pages, notes);
    let root = canon_root.to_path_buf();
    Arc::clone(derived.search_index.get_or_init(|| {
        if let Some(loaded) = load_swftx(&root, fingerprint, derived.pages.len()) {
            return Arc::new(loaded);
        }
        let built = build_postings(&root, &derived.pages, notes);
        if let Some(path) = swftx_path(&root) {
            let bytes = encode_swftx(&built, fingerprint);
            std::thread::spawn(move || {
                let _ = write_atomic(&path, &bytes);
            });
        }
        Arc::new(built)
    }))
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn swftx_path(canon_root: &Path) -> Option<PathBuf> {
    let key = canon_root.to_string_lossy().to_ascii_lowercase();
    let hash = fnv1a_64(key.as_bytes());
    dirs::home_dir().map(|home| {
        home.join(".skillweaver")
            .join("cache")
            .join(format!("vault-{hash:016x}.swftx"))
    })
}

fn encode_swftx(index: &SearchPostingsIndex, fingerprint: u64) -> Vec<u8> {
    let mut payload = Vec::new();
    payload.extend_from_slice(&fingerprint.to_le_bytes());
    payload.extend_from_slice(&index.doc_count.to_le_bytes());
    payload.extend_from_slice(&index.avg_body_len.to_le_bytes());
    payload.extend_from_slice(&index.avg_title_len.to_le_bytes());
    for len in &index.body_token_len {
        payload.extend_from_slice(&len.to_le_bytes());
    }
    for len in &index.title_token_len {
        payload.extend_from_slice(&len.to_le_bytes());
    }
    let term_count = u32::try_from(index.terms.len()).unwrap_or(u32::MAX);
    payload.extend_from_slice(&term_count.to_le_bytes());
    for (term, rows) in index.terms.iter().zip(index.postings.iter()) {
        let bytes = term.as_bytes();
        let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
        payload.extend_from_slice(&len.to_le_bytes());
        payload.extend_from_slice(&bytes[..len as usize]);
        let row_count = u32::try_from(rows.len()).unwrap_or(u32::MAX);
        payload.extend_from_slice(&row_count.to_le_bytes());
        for row in rows.iter().take(row_count as usize) {
            payload.extend_from_slice(&row.note_idx.to_le_bytes());
            payload.extend_from_slice(&row.body_tf.to_le_bytes());
            payload.extend_from_slice(&row.title_tf.to_le_bytes());
        }
    }
    let checksum = fnv1a_64(&payload);
    let mut out = Vec::with_capacity(20 + payload.len());
    out.extend_from_slice(SWFTX_MAGIC);
    out.extend_from_slice(&SWFTX_VERSION.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&payload);
    out
}

fn load_swftx(
    canon_root: &Path,
    fingerprint: u64,
    page_count: usize,
) -> Option<SearchPostingsIndex> {
    let path = swftx_path(canon_root)?;
    let bytes = fs::read(path).ok()?;
    decode_swftx(&bytes, fingerprint, page_count)
}

fn decode_swftx(bytes: &[u8], fingerprint: u64, page_count: usize) -> Option<SearchPostingsIndex> {
    if bytes.len() < 20 || &bytes[..8] != SWFTX_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(bytes[8..12].try_into().ok()?);
    if version != SWFTX_VERSION {
        return None;
    }
    let expected = u64::from_le_bytes(bytes[12..20].try_into().ok()?);
    let payload = &bytes[20..];
    if fnv1a_64(payload) != expected {
        return None;
    }
    let mut pos = 0usize;
    let read_u32 = |pos: &mut usize| -> Option<u32> {
        let slice = payload.get(*pos..*pos + 4)?;
        *pos += 4;
        Some(u32::from_le_bytes(slice.try_into().ok()?))
    };
    let read_u64 = |pos: &mut usize| -> Option<u64> {
        let slice = payload.get(*pos..*pos + 8)?;
        *pos += 8;
        Some(u64::from_le_bytes(slice.try_into().ok()?))
    };
    let read_f32 =
        |pos: &mut usize| -> Option<f32> { Some(f32::from_le_bytes(read_u32(pos)?.to_le_bytes())) };
    let stored_fp = read_u64(&mut pos)?;
    if stored_fp != fingerprint {
        return None;
    }
    let doc_count = read_u32(&mut pos)?;
    if doc_count as usize != page_count {
        return None;
    }
    let avg_body_len = read_f32(&mut pos)?;
    let avg_title_len = read_f32(&mut pos)?;
    let mut body_token_len = Vec::with_capacity(doc_count as usize);
    let mut title_token_len = Vec::with_capacity(doc_count as usize);
    for _ in 0..doc_count {
        body_token_len.push(read_u32(&mut pos)?);
    }
    for _ in 0..doc_count {
        title_token_len.push(read_u32(&mut pos)?);
    }
    let term_count = read_u32(&mut pos)? as usize;
    let mut terms = Vec::with_capacity(term_count);
    let mut postings = Vec::with_capacity(term_count);
    for _ in 0..term_count {
        let len = read_u32(&mut pos)? as usize;
        let slice = payload.get(pos..pos + len)?;
        pos += len;
        let term = std::str::from_utf8(slice).ok()?.to_string();
        let rows = read_u32(&mut pos)? as usize;
        let mut list = Vec::with_capacity(rows);
        for _ in 0..rows {
            let note_idx = read_u32(&mut pos)?;
            let body_tf = payload.get(pos..pos + 2)?;
            pos += 2;
            let title_tf = payload.get(pos..pos + 2)?;
            pos += 2;
            list.push(Posting {
                note_idx,
                body_tf: u16::from_le_bytes(body_tf.try_into().ok()?),
                title_tf: u16::from_le_bytes(title_tf.try_into().ok()?),
            });
        }
        terms.push(term);
        postings.push(list);
    }
    Some(SearchPostingsIndex {
        terms,
        postings,
        body_token_len,
        title_token_len,
        avg_body_len,
        avg_title_len,
        doc_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn swftx_rejects_fingerprint_mismatch() {
        let index = SearchPostingsIndex {
            terms: vec!["alpha".into()],
            postings: vec![vec![Posting {
                note_idx: 0,
                body_tf: 1,
                title_tf: 0,
            }]],
            body_token_len: vec![1],
            title_token_len: vec![0],
            avg_body_len: 1.0,
            avg_title_len: 0.0,
            doc_count: 1,
        };
        let bytes = encode_swftx(&index, 42);
        assert!(decode_swftx(&bytes, 42, 1).is_some());
        assert!(decode_swftx(&bytes, 7, 1).is_none());
        assert!(decode_swftx(&bytes, 42, 2).is_none());
        let mut corrupt = bytes.clone();
        let last = corrupt.len() - 1;
        corrupt[last] ^= 0x01;
        assert!(decode_swftx(&corrupt, 42, 1).is_none());
    }
}
