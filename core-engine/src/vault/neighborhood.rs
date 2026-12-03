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

use super::cache::{ensure_vault_state, CachedNoteEntry, DerivedVaultIndex};
use super::graph::compute_weighted_authority;
use super::paths::{is_ignored_name, normalize_rel_path};
use super::search::{is_external_or_asset_target, parse_heading_line_text, update_fence_state};
use super::types::{
    GraphNeighborhood, LinkAnchorRef, NeighborhoodCenter, NeighborhoodNode, PageEntry,
};
use crate::markdown;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

pub(super) fn note_node_kind_and_label(
    page: &PageEntry,
    cached: Option<&Arc<CachedNoteEntry>>,
) -> (String, Option<String>, String, String) {
    if let Some(slug) = cached.and_then(|c| c.skill_slug.as_ref()) {
        return (
            "skill".to_string(),
            Some(slug.clone()),
            format!("@{slug}"),
            "skills".to_string(),
        );
    }
    (
        "note".to_string(),
        None,
        page.title.clone(),
        page.folder.clone(),
    )
}

fn extract_link_anchors_between(
    source_page: &PageEntry,
    target_rel: &str,
    source_text: &str,
    derived: &DerivedVaultIndex,
    max_anchors: usize,
) -> Vec<LinkAnchorRef> {
    let mut anchors = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;
    let mut current_heading: Option<String> = None;

    for line in source_text.lines() {
        let trimmed_start = line.trim_start();
        let is_fence = update_fence_state(trimmed_start, &mut in_fence);
        if in_fence.is_some() || is_fence {
            continue;
        }
        if let Some((_lvl, htxt)) = parse_heading_line_text(trimmed_start) {
            let (clean_h, _) = markdown::strip_trailing_block_id(htxt);
            let h_clean = clean_h.trim();
            if !h_clean.is_empty() {
                current_heading = Some(h_clean.to_string());
            }
        }
        if !line.contains("[[") {
            continue;
        }
        let mut matched_line = false;
        for link in markdown::extract_links(line) {
            let base_target = link.target.split('#').next().unwrap_or(&link.target).trim();
            if base_target.is_empty() || is_external_or_asset_target(base_target) {
                continue;
            }
            if derived.resolve(Some(&source_page.rel_path), base_target) == Some(target_rel) {
                matched_line = true;
                break;
            }
        }
        if !matched_line {
            continue;
        }

        let (_, block_id) = markdown::strip_trailing_block_id(line);
        let heading = current_heading.clone();
        let target_ref = if let Some(ref bid) = block_id {
            format!("{}#^{bid}", source_page.link_target)
        } else if let Some(ref h) = heading {
            format!("{}#{h}", source_page.link_target)
        } else {
            source_page.link_target.clone()
        };

        if !anchors
            .iter()
            .any(|a: &LinkAnchorRef| a.target_ref == target_ref)
        {
            anchors.push(LinkAnchorRef {
                source_rel_path: source_page.rel_path.clone(),
                target_ref,
                heading,
                block_id,
            });
            if anchors.len() >= max_anchors {
                break;
            }
        }
    }

    anchors
}

/// Walks 1-2 hops from `center_raw`, ranking neighbors by citation weight and seeded authority inside a token budget.
pub fn build_graph_neighborhood(
    root: &Path,
    center_raw: &str,
    depth: u8,
    max_tokens: usize,
    max_nodes: usize,
) -> Result<Option<GraphNeighborhood>, String> {
    let walk_depth = depth.clamp(1, 2);
    let budget_max_tokens = max_tokens.clamp(100, 32_000);
    let node_cap = max_nodes.clamp(1, 100);

    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let trimmed = center_raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;
    let pages = &derived.pages;
    if pages.is_empty() {
        return Ok(None);
    }

    let center_idx = if let Ok(norm) = normalize_rel_path(trimmed) {
        if norm.split('/').any(is_ignored_name) {
            return Err(format!("Access denied for protected path: {center_raw}"));
        }
        derived
            .index_by_rel_lower
            .get(&norm.to_ascii_lowercase())
            .copied()
            .or_else(|| derived.resolve_idx(None, trimmed))
    } else {
        let _ = normalize_rel_path(trimmed)?;
        None
    };

    let Some(center_idx) = center_idx else {
        return Ok(None);
    };

    let pr_edges = &derived.note_edges;
    let authorities = compute_weighted_authority(pages.len(), pr_edges, Some(center_idx));

    let mut out_adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); pages.len()];
    let mut in_adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); pages.len()];
    for &(src, dst, w) in pr_edges {
        out_adj[src].push((dst, w));
        in_adj[dst].push((src, w));
    }

    #[derive(Clone)]
    struct Cand {
        idx: usize,
        hop: u8,
        out_w: usize,
        in_w: usize,
        bridge_idx: usize,
    }

    let mut cand_map: HashMap<usize, Cand> = HashMap::new();
    for &(dst, w) in &out_adj[center_idx] {
        if dst == center_idx {
            continue;
        }
        cand_map
            .entry(dst)
            .and_modify(|c| c.out_w += w)
            .or_insert(Cand {
                idx: dst,
                hop: 1,
                out_w: w,
                in_w: 0,
                bridge_idx: center_idx,
            });
    }
    for &(src, w) in &in_adj[center_idx] {
        if src == center_idx {
            continue;
        }
        cand_map
            .entry(src)
            .and_modify(|c| c.in_w += w)
            .or_insert(Cand {
                idx: src,
                hop: 1,
                out_w: 0,
                in_w: w,
                bridge_idx: center_idx,
            });
    }

    if walk_depth >= 2 {
        let hop1_indices: Vec<usize> = cand_map.keys().copied().collect();
        for u in hop1_indices {
            for &(v, w) in &out_adj[u] {
                if v == center_idx || cand_map.get(&v).is_some_and(|c| c.hop == 1) {
                    continue;
                }
                cand_map
                    .entry(v)
                    .and_modify(|c| {
                        if c.bridge_idx == u {
                            c.out_w += w;
                        } else if w > (c.out_w + c.in_w) {
                            c.out_w = w;
                            c.in_w = 0;
                            c.bridge_idx = u;
                        }
                    })
                    .or_insert(Cand {
                        idx: v,
                        hop: 2,
                        out_w: w,
                        in_w: 0,
                        bridge_idx: u,
                    });
            }
            for &(v, w) in &in_adj[u] {
                if v == center_idx || cand_map.get(&v).is_some_and(|c| c.hop == 1) {
                    continue;
                }
                cand_map
                    .entry(v)
                    .and_modify(|c| {
                        if c.bridge_idx == u {
                            c.in_w += w;
                        } else if w > (c.out_w + c.in_w) {
                            c.out_w = 0;
                            c.in_w = w;
                            c.bridge_idx = u;
                        }
                    })
                    .or_insert(Cand {
                        idx: v,
                        hop: 2,
                        out_w: 0,
                        in_w: w,
                        bridge_idx: u,
                    });
            }
        }
    }

    let mut candidates: Vec<Cand> = cand_map.into_values().collect();
    candidates.sort_by(|a, b| {
        let aw = a.out_w + a.in_w;
        let bw = b.out_w + b.in_w;
        let aa = authorities.get(a.idx).copied().unwrap_or(0.0);
        let ba = authorities.get(b.idx).copied().unwrap_or(0.0);
        a.hop
            .cmp(&b.hop)
            .then_with(|| bw.cmp(&aw))
            .then_with(|| ba.partial_cmp(&aa).unwrap_or(Ordering::Equal))
            .then_with(|| pages[a.idx].rel_path.cmp(&pages[b.idx].rel_path))
    });

    let center_tokens = cached_notes[center_idx]
        .as_ref()
        .map(|c| c.est_tokens)
        .unwrap_or(0);
    let mut budget_used_tokens = center_tokens;
    let total_candidates = candidates.len();
    let mut selected: Vec<Cand> = Vec::new();
    let mut truncated_count = 0usize;

    for cand in candidates {
        let cand_tokens = cached_notes[cand.idx]
            .as_ref()
            .map(|c| c.est_tokens)
            .unwrap_or(0);
        if selected.len() < node_cap
            && budget_used_tokens.saturating_add(cand_tokens) <= budget_max_tokens
        {
            budget_used_tokens = budget_used_tokens.saturating_add(cand_tokens);
            selected.push(cand);
        } else {
            truncated_count += 1;
        }
    }

    let mut text_cache: HashMap<usize, String> = HashMap::new();
    let load_note_text = |idx: usize, cache: &mut HashMap<usize, String>| -> Option<String> {
        if let Some(txt) = cache.get(&idx) {
            return Some(txt.clone());
        }
        if let Some(cached) = cached_notes.get(idx).and_then(|c| c.as_ref()) {
            if let Some(ref txt) = cached.content {
                cache.insert(idx, txt.as_ref().clone());
                return Some(txt.as_ref().clone());
            }
        }
        let full = canon_root.join(&pages[idx].rel_path);
        let txt = fs::read_to_string(full).ok()?;
        cache.insert(idx, txt.clone());
        Some(txt)
    };

    let mut neighbors = Vec::with_capacity(selected.len());
    for (idx, cand) in selected.into_iter().enumerate() {
        let page = &pages[cand.idx];
        let cached = cached_notes[cand.idx].as_ref();
        let (kind, skill_slug, title, folder) = note_node_kind_and_label(page, cached);
        let direction = if cand.out_w > 0 && cand.in_w > 0 {
            "bidirectional"
        } else if cand.out_w > 0 {
            "outgoing"
        } else {
            "incoming"
        };
        let mut link_anchors = Vec::new();
        if cand.out_w > 0 {
            if let Some(src_txt) = load_note_text(cand.bridge_idx, &mut text_cache) {
                link_anchors.extend(extract_link_anchors_between(
                    &pages[cand.bridge_idx],
                    &page.rel_path,
                    &src_txt,
                    &derived,
                    3,
                ));
            }
        }
        if link_anchors.len() < 3 && cand.in_w > 0 {
            if let Some(src_txt) = load_note_text(cand.idx, &mut text_cache) {
                let remaining = 3 - link_anchors.len();
                link_anchors.extend(extract_link_anchors_between(
                    page,
                    &pages[cand.bridge_idx].rel_path,
                    &src_txt,
                    &derived,
                    remaining,
                ));
            }
        }

        neighbors.push(NeighborhoodNode {
            rank: idx + 1,
            rel_path: page.rel_path.clone(),
            title,
            kind,
            skill_slug,
            folder,
            hop: cand.hop,
            direction: direction.to_string(),
            edge_weight: cand.out_w + cand.in_w,
            est_tokens: cached.map(|c| c.est_tokens).unwrap_or(0),
            authority: authorities.get(cand.idx).copied().unwrap_or(0.0),
            link_anchors,
        });
    }

    let center_page = &pages[center_idx];
    let (center_kind, center_slug, center_title, center_folder) =
        note_node_kind_and_label(center_page, cached_notes[center_idx].as_ref());

    Ok(Some(GraphNeighborhood {
        center: NeighborhoodCenter {
            rel_path: center_page.rel_path.clone(),
            title: center_title,
            kind: center_kind,
            skill_slug: center_slug,
            folder: center_folder,
            est_tokens: center_tokens,
            in_degree: in_adj[center_idx].len(),
            out_degree: out_adj[center_idx].len(),
            authority: authorities.get(center_idx).copied().unwrap_or(0.0),
        },
        depth: walk_depth,
        budget_max_tokens,
        budget_used_tokens,
        total_candidates,
        truncated_count,
        neighbors,
    }))
}
