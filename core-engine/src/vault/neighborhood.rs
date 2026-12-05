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
    SkippedNeighbor,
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
    build_graph_neighborhood_page(root, center_raw, depth, max_tokens, max_nodes, "all", None)
}

pub fn build_graph_neighborhood_page(
    root: &Path,
    center_raw: &str,
    depth: u8,
    max_tokens: usize,
    max_nodes: usize,
    direction_filter: &str,
    cursor: Option<&str>,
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

    let direction = match direction_filter {
        "bidirectional" | "outgoing" | "incoming" => direction_filter,
        _ => "all",
    };
    let pr_edges = &derived.note_edges;
    let authorities = compute_weighted_authority(pages.len(), pr_edges, Some(center_idx));
    let mut cursor_stale = false;
    let mut page_offset = 0usize;
    if let Some(raw) = cursor.map(str::trim).filter(|value| !value.is_empty()) {
        match parse_neighborhood_cursor(raw) {
            Some(parsed)
                if parsed.generation == derived.generation
                    && parsed.center_idx == center_idx
                    && parsed.depth == walk_depth
                    && parsed.direction == direction =>
            {
                page_offset = parsed.offset;
            }
            Some(_) => cursor_stale = true,
            None => return Err(format!("Invalid cursor '{raw}'")),
        }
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
    if !cursor_stale {
        for (idx, out_w, in_w) in merge_csr_undirected(&derived.csr, center_idx) {
            if idx == center_idx || !direction_matches(direction, out_w, in_w) {
                continue;
            }
            cand_map.insert(
                idx,
                Cand {
                    idx,
                    hop: 1,
                    out_w,
                    in_w,
                    bridge_idx: center_idx,
                },
            );
        }
    }

    if !cursor_stale && walk_depth >= 2 {
        let mut hop1_indices: Vec<usize> = cand_map.keys().copied().collect();
        hop1_indices.sort_unstable();
        for u in hop1_indices {
            for (v, out_w, in_w) in merge_csr_undirected(&derived.csr, u) {
                if v == center_idx || cand_map.get(&v).is_some_and(|c| c.hop == 1) {
                    continue;
                }
                if !direction_matches(direction, out_w, in_w) {
                    continue;
                }
                let total = out_w + in_w;
                cand_map
                    .entry(v)
                    .and_modify(|c| {
                        let old = c.out_w + c.in_w;
                        if total > old || (total == old && u < c.bridge_idx) {
                            c.out_w = out_w;
                            c.in_w = in_w;
                            c.bridge_idx = u;
                        }
                    })
                    .or_insert(Cand {
                        idx: v,
                        hop: 2,
                        out_w,
                        in_w,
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
    let total_candidates = candidates.len();
    let mut selected: Vec<Cand> = Vec::new();
    let mut truncated_count = 0usize;
    let mut skipped_for_budget = Vec::new();
    let mut hit_nodes = false;
    let mut hit_tokens = false;
    let flat_cost = 80usize;

    if !cursor_stale {
        let start = page_offset.min(candidates.len());
        for cand in candidates.into_iter().skip(start) {
            let over_nodes = selected.len() >= node_cap;
            let over_tokens = !selected.is_empty()
                && selected
                    .len()
                    .saturating_mul(flat_cost)
                    .saturating_add(flat_cost)
                    > budget_max_tokens;
            if selected.is_empty() && node_cap >= 1 {
                selected.push(cand);
                continue;
            }
            if over_nodes || over_tokens {
                if over_nodes {
                    hit_nodes = true;
                }
                if over_tokens {
                    hit_tokens = true;
                    if skipped_for_budget.len() < 3 {
                        skipped_for_budget.push(SkippedNeighbor {
                            rel_path: pages[cand.idx].rel_path.clone(),
                            edge_weight: cand.out_w + cand.in_w,
                            est_tokens: cached_notes[cand.idx]
                                .as_ref()
                                .map(|c| c.est_tokens)
                                .unwrap_or(0),
                        });
                    }
                }
                truncated_count += 1;
                continue;
            }
            selected.push(cand);
        }
    }
    let budget_used_tokens = selected.len().saturating_mul(flat_cost);
    let selected_len = selected.len();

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
            in_degree: csr_row_len(&derived.csr.in_off, center_idx),
            out_degree: csr_row_len(&derived.csr.out_off, center_idx),
            authority: authorities.get(center_idx).copied().unwrap_or(0.0),
        },
        depth: walk_depth,
        budget_max_tokens,
        budget_used_tokens,
        total_candidates,
        truncated_count,
        neighbors,
        status: if cursor_stale {
            "cursor_stale"
        } else if hit_nodes || hit_tokens {
            "truncated"
        } else {
            "ok"
        }
        .to_string(),
        truncated_reason: if hit_nodes && hit_tokens {
            Some("both".to_string())
        } else if hit_nodes {
            Some("max_nodes".to_string())
        } else if hit_tokens {
            Some("max_tokens".to_string())
        } else {
            None
        },
        offset: page_offset,
        next_cursor: if !cursor_stale && page_offset + selected_len < total_candidates {
            Some(format!(
                "v1|{}|{center_idx}|{walk_depth}|{direction}|{}",
                derived.generation,
                page_offset + selected_len
            ))
        } else {
            None
        },
        skipped_for_budget,
    }))
}

struct NeighborhoodCursor {
    generation: u64,
    center_idx: usize,
    depth: u8,
    direction: String,
    offset: usize,
}

fn parse_neighborhood_cursor(raw: &str) -> Option<NeighborhoodCursor> {
    let mut parts = raw.split('|');
    if parts.next()? != "v1" {
        return None;
    }
    Some(NeighborhoodCursor {
        generation: parts.next()?.parse().ok()?,
        center_idx: parts.next()?.parse().ok()?,
        depth: parts.next()?.parse().ok()?,
        direction: parts.next()?.to_string(),
        offset: parts.next()?.parse().ok()?,
    })
}

fn csr_row_len(off: &[u32], idx: usize) -> usize {
    let Some(start) = off.get(idx).copied() else {
        return 0;
    };
    let Some(end) = off.get(idx + 1).copied() else {
        return 0;
    };
    (end as usize).saturating_sub(start as usize)
}

fn csr_pairs(off: &[u32], to: &[u32], weights: &[u32], idx: usize) -> Vec<(usize, usize)> {
    let start = off.get(idx).copied().unwrap_or(0) as usize;
    let end = off.get(idx + 1).copied().unwrap_or(0) as usize;
    if end < start || end > to.len() || end > weights.len() {
        return Vec::new();
    }
    (start..end)
        .map(|pos| (to[pos] as usize, weights[pos] as usize))
        .collect()
}

fn merge_csr_undirected(csr: &super::cache::CsrGraph, idx: usize) -> Vec<(usize, usize, usize)> {
    let outgoing = csr_pairs(&csr.out_off, &csr.out_to, &csr.out_w, idx);
    let incoming = csr_pairs(&csr.in_off, &csr.in_to, &csr.in_w, idx);
    let mut i = 0usize;
    let mut j = 0usize;
    let mut merged = Vec::new();
    while i < outgoing.len() || j < incoming.len() {
        let out_dest = outgoing.get(i).map(|pair| pair.0);
        let in_dest = incoming.get(j).map(|pair| pair.0);
        match (out_dest, in_dest) {
            (Some(dest), Some(other)) if dest == other => {
                merged.push((dest, outgoing[i].1, incoming[j].1));
                i += 1;
                j += 1;
            }
            (Some(dest), Some(other)) if dest < other => {
                merged.push((dest, outgoing[i].1, 0));
                i += 1;
            }
            (Some(_), Some(_)) => {
                merged.push((incoming[j].0, 0, incoming[j].1));
                j += 1;
            }
            (Some(dest), None) => {
                merged.push((dest, outgoing[i].1, 0));
                i += 1;
            }
            (None, Some(_)) => {
                merged.push((incoming[j].0, 0, incoming[j].1));
                j += 1;
            }
            (None, None) => break,
        }
    }
    merged
}

fn direction_matches(filter: &str, out_w: usize, in_w: usize) -> bool {
    match filter {
        "bidirectional" => out_w > 0 && in_w > 0,
        "outgoing" => out_w > 0 && in_w == 0,
        "incoming" => in_w > 0 && out_w == 0,
        _ => true,
    }
}
