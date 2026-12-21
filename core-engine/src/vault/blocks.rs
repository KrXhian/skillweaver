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

//! Vault-local durable block anchor sidecars under `.skillweaver/blocks/`.

use super::paths::normalize_rel_path;
use crate::markdown::{self, Block};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const BLOCK_SIDECAR_VERSION: u32 = 1;
const BLOCKS_SUBDIR: &str = ".skillweaver/blocks";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DurableBlockAnchor {
    pub block_id: String,
    pub rel_path: String,
    pub content_hash: String,
    #[serde(default)]
    pub heading_path: Vec<String>,
    pub block_index: usize,
    pub preview: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteBlockSidecar {
    pub version: u32,
    pub rel_path: String,
    pub anchors: Vec<DurableBlockAnchor>,
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(super) fn sidecar_path_for_rel(canon_root: &Path, rel_path: &str) -> PathBuf {
    let norm = normalize_rel_path(rel_path).unwrap_or_else(|_| rel_path.replace('\\', "/"));
    let hash = fnv1a_64(norm.to_ascii_lowercase().as_bytes());
    canon_root
        .join(BLOCKS_SUBDIR)
        .join(format!("{hash:016x}.json"))
}

fn block_inline_id(block: &Block) -> Option<&str> {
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
        | Block::Table { block_id, .. } => block_id.as_deref().filter(|s| !s.is_empty()),
    }
}

fn block_preview_text(block: &Block) -> String {
    let raw = match block {
        Block::Frontmatter { raw, .. } | Block::RawMarkdown { raw, .. } => raw.as_str(),
        Block::Heading { content, .. }
        | Block::Paragraph { content, .. }
        | Block::BulletList { content, .. }
        | Block::NumberedList { content, .. }
        | Block::Todo { content, .. }
        | Block::Quote { content, .. }
        | Block::Code { content, .. }
        | Block::Math { content, .. } => content.as_str(),
        Block::Divider { .. } => "---",
        Block::Image { alt, src, .. } => {
            if alt.trim().is_empty() {
                src.as_str()
            } else {
                alt.as_str()
            }
        }
        Block::Table { rows, .. } => {
            let line = rows.first().map(|r| r.join(" | ")).unwrap_or_default();
            return line.chars().take(120).collect();
        }
    };
    raw.lines()
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .take(120)
        .collect()
}

/// Computes a deterministic content hash for `block` independent of its runtime `id` or `^block-id`.
pub fn block_content_hash(block: &Block) -> String {
    let mut buf = String::new();
    match block {
        Block::Frontmatter { raw, .. } => {
            buf.push_str("fm:");
            buf.push_str(raw.trim());
        }
        Block::RawMarkdown { raw, .. } => {
            buf.push_str("raw:");
            buf.push_str(raw.trim());
        }
        Block::Heading { level, content, .. } => {
            let _ = write!(buf, "h{level}:");
            buf.push_str(content.trim());
        }
        Block::Paragraph { content, .. } => {
            buf.push_str("p:");
            buf.push_str(content.trim());
        }
        Block::BulletList { content, .. } => {
            buf.push_str("ul:");
            buf.push_str(content.trim());
        }
        Block::NumberedList { content, .. } => {
            buf.push_str("ol:");
            buf.push_str(content.trim());
        }
        Block::Todo {
            checked, content, ..
        } => {
            buf.push_str(if *checked { "todo1:" } else { "todo0:" });
            buf.push_str(content.trim());
        }
        Block::Quote { content, .. } => {
            buf.push_str("q:");
            buf.push_str(content.trim());
        }
        Block::Divider { .. } => {
            buf.push_str("hr");
        }
        Block::Code {
            language, content, ..
        } => {
            buf.push_str("code:");
            buf.push_str(language.trim());
            buf.push(':');
            buf.push_str(content);
        }
        Block::Math { content, .. } => {
            buf.push_str("math:");
            buf.push_str(content.trim());
        }
        Block::Image { src, alt, .. } => {
            buf.push_str("img:");
            buf.push_str(src.trim());
            buf.push('|');
            buf.push_str(alt.trim());
        }
        Block::Table {
            alignments, rows, ..
        } => {
            buf.push_str("tbl:");
            buf.push_str(&alignments.join(","));
            for row in rows {
                buf.push('\n');
                buf.push_str(&row.join("\x1f"));
            }
        }
    }
    format!("{:016x}", fnv1a_64(buf.as_bytes()))
}

fn compute_heading_paths(blocks: &[Block]) -> Vec<Vec<String>> {
    let mut stack: Vec<(u8, String)> = Vec::new();
    let mut paths = Vec::with_capacity(blocks.len());
    for block in blocks {
        if let Block::Heading { level, content, .. } = block {
            while stack.last().is_some_and(|(lvl, _)| *lvl >= *level) {
                stack.pop();
            }
            let cur_path: Vec<String> = stack.iter().map(|(_, t)| t.clone()).collect();
            paths.push(cur_path);
            let title = content.trim().to_string();
            if !title.is_empty() {
                stack.push((*level, title));
            }
        } else {
            paths.push(stack.iter().map(|(_, t)| t.clone()).collect());
        }
    }
    paths
}

pub fn load_note_block_sidecar(root: &Path, rel_path: &str) -> Option<NoteBlockSidecar> {
    let canon_root = fs::canonicalize(root).ok()?;
    let path = sidecar_path_for_rel(&canon_root, rel_path);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<NoteBlockSidecar>(&raw).ok()
}

pub fn sync_note_block_sidecar(
    root: &Path,
    rel_path: &str,
    blocks: &[Block],
) -> Result<(), String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm_rel = normalize_rel_path(rel_path)?;
    let sidecar_path = sidecar_path_for_rel(&canon_root, &norm_rel);

    let prev = fs::read_to_string(&sidecar_path)
        .ok()
        .and_then(|s| serde_json::from_str::<NoteBlockSidecar>(&s).ok());

    let heading_paths = compute_heading_paths(blocks);
    let now = now_unix_secs();
    let mut anchors = Vec::new();
    let mut active_ids_lower: HashSet<String> = HashSet::new();
    let mut claimed_indices: HashSet<usize> = HashSet::new();

    for (idx, block) in blocks.iter().enumerate() {
        if let Some(bid) = block_inline_id(block) {
            let lower = bid.to_ascii_lowercase();
            if active_ids_lower.insert(lower) {
                claimed_indices.insert(idx);
                anchors.push(DurableBlockAnchor {
                    block_id: bid.to_string(),
                    rel_path: norm_rel.clone(),
                    content_hash: block_content_hash(block),
                    heading_path: heading_paths[idx].clone(),
                    block_index: idx,
                    preview: block_preview_text(block),
                    updated_at: now,
                });
            }
        }
    }

    if let Some(prev_sidecar) = prev {
        for old_anchor in prev_sidecar.anchors {
            let lower = old_anchor.block_id.to_ascii_lowercase();
            if active_ids_lower.contains(&lower) {
                continue;
            }
            if let Some(matched_idx) = best_matching_block_index(
                blocks,
                &heading_paths,
                &old_anchor,
                &claimed_indices,
                false,
            ) {
                active_ids_lower.insert(lower);
                claimed_indices.insert(matched_idx);
                anchors.push(DurableBlockAnchor {
                    block_id: old_anchor.block_id,
                    rel_path: norm_rel.clone(),
                    content_hash: block_content_hash(&blocks[matched_idx]),
                    heading_path: heading_paths[matched_idx].clone(),
                    block_index: matched_idx,
                    preview: block_preview_text(&blocks[matched_idx]),
                    updated_at: now,
                });
            }
        }
    }

    if anchors.is_empty() {
        if sidecar_path.exists() {
            let _ = fs::remove_file(&sidecar_path);
        }
        return Ok(());
    }

    let payload = NoteBlockSidecar {
        version: BLOCK_SIDECAR_VERSION,
        rel_path: norm_rel,
        anchors,
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("Failed to serialize block sidecar: {e}"))?;
    let outcome = crate::fs_util::write_atomic_durable_detailed(&sidecar_path, &bytes)
        .map_err(|e| format!("Failed to write block sidecar: {e}"))?;
    if let Some(w) = outcome.combined_warning() {
        return Err(format!("Block sidecar saved with durability warning: {w}"));
    }
    Ok(())
}

pub fn sync_note_block_sidecar_from_markdown(
    root: &Path,
    rel_path: &str,
    raw_md: &str,
) -> Result<(), String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let norm_rel = normalize_rel_path(rel_path)?;
    let sidecar_path = sidecar_path_for_rel(&canon_root, &norm_rel);
    if !raw_md.contains('^') && !sidecar_path.exists() {
        return Ok(());
    }
    let blocks = markdown::parse_markdown(raw_md);
    sync_note_block_sidecar(&canon_root, &norm_rel, &blocks)
}

fn best_matching_block_index(
    blocks: &[Block],
    heading_paths: &[Vec<String>],
    anchor: &DurableBlockAnchor,
    excluded_indices: &HashSet<usize>,
    allow_fuzzy_fallback: bool,
) -> Option<usize> {
    // Priority 1: exact content_hash match (tie-break by heading_path then nearest block_index)
    let mut hash_matches: Vec<(bool, usize, usize)> = Vec::new();
    for (idx, block) in blocks.iter().enumerate() {
        if excluded_indices.contains(&idx) {
            continue;
        }
        if block_content_hash(block) == anchor.content_hash {
            let heading_eq = heading_paths[idx] == anchor.heading_path;
            hash_matches.push((!heading_eq, idx.abs_diff(anchor.block_index), idx));
        }
    }
    if !hash_matches.is_empty() {
        hash_matches.sort_unstable();
        return Some(hash_matches[0].2);
    }

    if !allow_fuzzy_fallback {
        return None;
    }

    // Priority 2: closest block inside the same heading_path
    if !anchor.heading_path.is_empty() {
        let mut section_matches: Vec<(usize, usize)> = Vec::new();
        for (idx, hp) in heading_paths.iter().enumerate() {
            if excluded_indices.contains(&idx) {
                continue;
            }
            if hp == &anchor.heading_path && !matches!(blocks[idx], Block::Heading { .. }) {
                section_matches.push((idx.abs_diff(anchor.block_index), idx));
            }
        }
        if !section_matches.is_empty() {
            section_matches.sort_unstable();
            return Some(section_matches[0].1);
        }
    }

    // Priority 3: in-bounds block_index fallback
    (anchor.block_index < blocks.len()).then_some(anchor.block_index)
}

/// Resolves a `block_id` against `.skillweaver/blocks/` sidecar metadata when inline `^id` is missing.
pub fn resolve_sidecar_block<'a>(
    root: &Path,
    rel_path: &str,
    blocks: &'a [Block],
    block_id: &str,
) -> Option<(usize, &'a Block)> {
    let sidecar = load_note_block_sidecar(root, rel_path)?;
    let anchor = sidecar
        .anchors
        .into_iter()
        .find(|a| a.block_id.eq_ignore_ascii_case(block_id))?;
    let heading_paths = compute_heading_paths(blocks);
    let empty = HashSet::new();
    let idx = best_matching_block_index(blocks, &heading_paths, &anchor, &empty, true)?;
    blocks.get(idx).map(|b| (idx, b))
}

pub fn migrate_sidecar_on_rename(root: &Path, old_rel: &str, new_rel: &str) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let Ok(old_norm) = normalize_rel_path(old_rel) else {
        return;
    };
    let Ok(new_norm) = normalize_rel_path(new_rel) else {
        return;
    };
    let old_path = sidecar_path_for_rel(&canon_root, &old_norm);
    let new_path = sidecar_path_for_rel(&canon_root, &new_norm);
    let Ok(raw) = fs::read_to_string(&old_path) else {
        return;
    };
    let Ok(mut sidecar) = serde_json::from_str::<NoteBlockSidecar>(&raw) else {
        let _ = fs::remove_file(&old_path);
        return;
    };
    let now = now_unix_secs();
    sidecar.rel_path = new_norm.clone();
    for anchor in &mut sidecar.anchors {
        anchor.rel_path = new_norm.clone();
        anchor.updated_at = now;
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&sidecar) {
        if crate::fs_util::write_atomic_durable_detailed(&new_path, &bytes).is_ok()
            && old_path != new_path
        {
            let _ = fs::remove_file(&old_path);
        }
    }
}

pub fn delete_sidecar_for_note(root: &Path, rel_path: &str) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let Ok(norm) = normalize_rel_path(rel_path) else {
        return;
    };
    let path = sidecar_path_for_rel(&canon_root, &norm);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
}

pub fn delete_sidecars_for_folder(root: &Path, removed_md_rels: &[String]) {
    for rel in removed_md_rels {
        delete_sidecar_for_note(root, rel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::notes::{create_note, delete_entry, rename_entry, write_note};
    use crate::vault::search::resolve_block_reference;

    fn temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "skillweaver_blocks_{name}_{}_{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn durable_sidecar_survives_reorder_stripped_inline_id_rename_and_delete() {
        let root = temp_vault("durable");
        create_note(&root, "notes/spec").unwrap();
        write_note(
            &root,
            "notes/spec.md",
            "# Design\n\nFirst paragraph.\n\nCritical invariant for sync. ^inv9a2\n",
        )
        .unwrap();

        let sidecar = load_note_block_sidecar(&root, "notes/spec.md").unwrap();
        assert_eq!(sidecar.anchors.len(), 1);
        assert_eq!(sidecar.anchors[0].block_id, "inv9a2");
        assert_eq!(sidecar.anchors[0].heading_path, vec!["Design".to_string()]);
        assert_eq!(sidecar.anchors[0].block_index, 2);

        // External tool reorders blocks and strips inline ^inv9a2 tag directly on disk.
        fs::write(
            root.join("notes/spec.md"),
            "# Design\n\nCritical invariant for sync.\n\nFirst paragraph.\n\nTail block.\n",
        )
        .unwrap();

        let resolved = resolve_block_reference(&root, None, "notes/spec#^inv9a2")
            .unwrap()
            .unwrap();
        assert_eq!(resolved.content, "Critical invariant for sync.");
        assert_eq!(resolved.block_index, Some(1));

        // Rename note -> sidecar migrates cleanly
        let new_rel = rename_entry(&root, "notes/spec.md", "notes/architecture").unwrap();
        assert_eq!(new_rel, "notes/architecture.md");
        assert!(load_note_block_sidecar(&root, "notes/spec.md").is_none());
        assert!(load_note_block_sidecar(&root, "notes/architecture.md").is_some());
        let resolved_after_rename =
            resolve_block_reference(&root, None, "notes/architecture#^inv9a2")
                .unwrap()
                .unwrap();
        assert_eq!(
            resolved_after_rename.content,
            "Critical invariant for sync."
        );

        // Delete note -> sidecar removed cleanly
        delete_entry(&root, "notes/architecture.md").unwrap();
        assert!(load_note_block_sidecar(&root, "notes/architecture.md").is_none());

        let _ = fs::remove_dir_all(&root);
    }
}
