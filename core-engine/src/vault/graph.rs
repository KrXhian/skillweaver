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

use super::cache::{
    ensure_vault_state, vault_cache_map, vault_test_guard, CachedNoteEntry, DerivedVaultIndex,
};
use super::community::assign_top_communities;
use super::layout::compute_graph_layout;
use super::links::resolve_in_lookup_maps_fast;
use super::neighborhood::note_node_kind_and_label;
use super::types::{
    CappedVaultGraph, CompactVersionedVaultGraph, GraphCommunitySummary, GraphEdge, GraphNode,
    LocalNoteGraph, PageEntry, VaultGraph, VersionedVaultGraph,
};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::{Arc, OnceLock};

pub(super) const MAX_GRAPH_GHOST_NODES: usize = 4_000;

pub(super) struct CachedFullGraph {
    pub nodes: Vec<GraphNode>,
    pub communities: Vec<GraphCommunitySummary>,
    pub edge_triples: Vec<u32>,
    pub note_count: usize,
    pub ghost_node_count: usize,
    pub omitted_ghost_count: usize,
    pub resolved_edge_count: usize,
    pub raw_wikilink_count: usize,
    pub default_layout: OnceLock<Vec<f32>>,
    pub cluster_layout: OnceLock<Vec<f32>>,
}

impl CachedFullGraph {
    pub fn get_or_compute_layout(&self, cluster_mode: bool) -> &[f32] {
        let slot = if cluster_mode {
            &self.cluster_layout
        } else {
            &self.default_layout
        };
        slot.get_or_init(|| compute_graph_layout(&self.nodes, &self.edge_triples, cluster_mode, 0))
    }

    fn materialize_edges(&self) -> Vec<GraphEdge> {
        let mut edges = Vec::with_capacity(self.edge_triples.len() / 3);
        for triple in self.edge_triples.as_chunks::<3>().0 {
            let src = triple[0] as usize;
            let dst = triple[1] as usize;
            if src >= self.nodes.len() || dst >= self.nodes.len() {
                continue;
            }
            edges.push(GraphEdge {
                source: self.nodes[src].id.clone(),
                target: self.nodes[dst].id.clone(),
                weight: triple[2] as usize,
            });
        }
        edges
    }

    fn to_vault_graph(&self) -> VaultGraph {
        VaultGraph {
            nodes: self.nodes.clone(),
            edges: self.materialize_edges(),
            communities: self.communities.clone(),
            omitted_ghost_count: self.omitted_ghost_count,
            raw_wikilink_count: self.raw_wikilink_count,
        }
    }
}

pub(super) struct CollectedVaultEdges {
    pub note_edges: Vec<(usize, usize, usize)>,
    pub ghost_nodes: Vec<(String, String)>,
    pub ghost_edges: Vec<(usize, usize, usize)>,
    pub omitted_ghost_count: usize,
}

pub(super) fn compute_weighted_authority(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
    center_seed: Option<usize>,
) -> Vec<f64> {
    if node_count == 0 {
        return Vec::new();
    }
    const DAMPING: f64 = 0.85;
    const MAX_ITERS: usize = 100;
    const EPSILON: f64 = 1e-7;

    let n = node_count as f64;
    let seed = center_seed.filter(|&s| s < node_count);
    let mut out_weight_sum = vec![0.0_f64; node_count];
    let mut valid_edges = Vec::with_capacity(directed_edges.len());

    for &(src, dst, weight) in directed_edges {
        if src >= node_count || dst >= node_count || src == dst || weight == 0 {
            continue;
        }
        let w = weight as f64;
        out_weight_sum[src] += w;
        valid_edges.push((src, dst, w));
    }

    let mut ranks = vec![1.0 / n; node_count];
    let mut next = vec![0.0_f64; node_count];

    for _ in 0..MAX_ITERS {
        let mut dangling_sum = 0.0_f64;
        for i in 0..node_count {
            if out_weight_sum[i] <= 0.0 {
                dangling_sum += ranks[i];
            }
        }

        let restart_mass = (1.0 - DAMPING) + DAMPING * dangling_sum;
        let uniform_share = if seed.is_some() { 0.25 } else { 1.0 };
        let base = (restart_mass * uniform_share) / n;
        next.fill(base);
        if let Some(s) = seed {
            next[s] += restart_mass * 0.75;
        }

        for &(src, dst, w) in &valid_edges {
            let total_out = out_weight_sum[src];
            if total_out > 0.0 {
                next[dst] += DAMPING * ranks[src] * (w / total_out);
            }
        }

        let mut diff = 0.0_f64;
        for i in 0..node_count {
            diff += (next[i] - ranks[i]).abs();
        }
        std::mem::swap(&mut ranks, &mut next);
        if diff < EPSILON {
            break;
        }
    }

    for r in &mut ranks {
        *r = (*r * 1_000_000.0).round() / 1_000_000.0;
    }
    ranks
}

pub(super) fn compute_weighted_authority_csr(
    csr: &super::cache::CsrGraph,
    center_seed: Option<usize>,
) -> Vec<f64> {
    let node_count = csr.node_count();
    if node_count == 0 {
        return Vec::new();
    }
    const DAMPING: f64 = 0.85;
    const MAX_ITERS: usize = 100;
    const EPSILON: f64 = 1e-7;

    let n = node_count as f64;
    let seed = center_seed.filter(|&s| s < node_count);
    let mut out_weight_sum = vec![0.0_f64; node_count];
    for (src, sum) in out_weight_sum.iter_mut().enumerate() {
        let (_, weights) = csr.out_neighbors_weighted(src);
        let total: u64 = weights.iter().map(|&w| u64::from(w)).sum();
        *sum = total as f64;
    }

    let mut ranks = vec![1.0 / n; node_count];
    let mut next = vec![0.0_f64; node_count];

    for _ in 0..MAX_ITERS {
        let mut dangling_sum = 0.0_f64;
        for i in 0..node_count {
            if out_weight_sum[i] <= 0.0 {
                dangling_sum += ranks[i];
            }
        }

        let restart_mass = (1.0 - DAMPING) + DAMPING * dangling_sum;
        let uniform_share = if seed.is_some() { 0.25 } else { 1.0 };
        let base = (restart_mass * uniform_share) / n;
        next.fill(base);
        if let Some(s) = seed {
            next[s] += restart_mass * 0.75;
        }

        for src in 0..node_count {
            let total_out = out_weight_sum[src];
            if total_out <= 0.0 {
                continue;
            }
            let contrib_scale = DAMPING * ranks[src] / total_out;
            let (dsts, weights) = csr.out_neighbors_weighted(src);
            for (&dst_u, &w_u) in dsts.iter().zip(weights.iter()) {
                let dst = dst_u as usize;
                if dst < node_count && w_u > 0 {
                    next[dst] += contrib_scale * f64::from(w_u);
                }
            }
        }

        let mut diff = 0.0_f64;
        for i in 0..node_count {
            diff += (next[i] - ranks[i]).abs();
        }
        std::mem::swap(&mut ranks, &mut next);
        if diff < EPSILON {
            break;
        }
    }

    for r in &mut ranks {
        *r = (*r * 1_000_000.0).round() / 1_000_000.0;
    }
    ranks
}

pub(super) fn compute_weighted_pagerank(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
) -> Vec<f64> {
    compute_weighted_authority(node_count, directed_edges, None)
}

struct SliceCollectedEdges {
    note_edges: Vec<(usize, usize, usize)>,
    ghost_links: Vec<(usize, String, String, usize)>,
}

fn clean_ghost_label(base_target: &str) -> &str {
    let trimmed = base_target.trim_matches('/');
    let stripped = if trimmed.len() >= 3
        && trimmed.as_bytes()[trimmed.len() - 3..].eq_ignore_ascii_case(b".md")
    {
        &trimmed[..trimmed.len() - 3]
    } else {
        trimmed
    };
    stripped.trim()
}

fn collect_edges_for_slice(
    all_pages: &[PageEntry],
    cached_slice: &[Option<Arc<CachedNoteEntry>>],
    start_idx: usize,
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
) -> SliceCollectedEdges {
    let mut pr_edges = Vec::new();
    let mut targets: Vec<usize> = Vec::new();
    let mut ghost_links: Vec<(usize, String, String, usize)> = Vec::new();
    let mut local_ghosts: HashMap<String, (String, usize)> = HashMap::new();
    let mut scratch_target = String::new();
    let mut scratch_rel = String::new();

    for (local_i, cached_opt) in cached_slice.iter().enumerate() {
        let src_idx = start_idx + local_i;
        let Some(cached) = cached_opt else {
            continue;
        };
        let page = &all_pages[src_idx];
        targets.clear();
        local_ghosts.clear();

        let pool = cached
            .pool
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for &link_id in cached.raw_links.iter() {
            let base_target = pool.get(link_id);
            if let Some(dst_idx) = resolve_in_lookup_maps_fast(
                all_pages,
                by_link_target,
                by_title,
                &page.folder,
                base_target,
                &mut scratch_target,
                &mut scratch_rel,
            ) {
                if dst_idx != src_idx {
                    targets.push(dst_idx);
                }
            } else {
                let label = clean_ghost_label(base_target);
                if label.is_empty() {
                    continue;
                }
                let lower = label.to_ascii_lowercase();
                if let Some((_, count)) = local_ghosts.get_mut(&lower) {
                    *count += 1;
                } else {
                    local_ghosts.insert(lower, (label.to_string(), 1));
                }
            }
        }

        if !targets.is_empty() {
            targets.sort_unstable();
            let mut i = 0usize;
            while i < targets.len() {
                let dst = targets[i];
                let mut j = i + 1;
                while j < targets.len() && targets[j] == dst {
                    j += 1;
                }
                pr_edges.push((src_idx, dst, j - i));
                i = j;
            }
        }

        if !local_ghosts.is_empty() {
            for (ghost_lower, (label, weight)) in local_ghosts.drain() {
                ghost_links.push((src_idx, ghost_lower, label, weight));
            }
        }
    }

    SliceCollectedEdges {
        note_edges: pr_edges,
        ghost_links,
    }
}

fn finalize_ghost_edges(slices: Vec<SliceCollectedEdges>) -> CollectedVaultEdges {
    let mut note_edges = Vec::new();
    // Map ghost_lower -> (ghost_id, first_label, total_weight, vec of (src_idx, weight))
    struct GhostAcc {
        label: String,
        total_weight: usize,
        sources: Vec<(usize, usize)>,
    }
    let mut ghost_acc: HashMap<String, GhostAcc> = HashMap::new();

    for slice in slices {
        note_edges.extend(slice.note_edges);
        for (src_idx, ghost_lower, label, weight) in slice.ghost_links {
            if let Some(acc) = ghost_acc.get_mut(&ghost_lower) {
                acc.total_weight += weight;
                acc.sources.push((src_idx, weight));
            } else {
                ghost_acc.insert(
                    ghost_lower,
                    GhostAcc {
                        label,
                        total_weight: weight,
                        sources: vec![(src_idx, weight)],
                    },
                );
            }
        }
    }

    let total_unique = ghost_acc.len();
    if total_unique == 0 {
        return CollectedVaultEdges {
            note_edges,
            ghost_nodes: Vec::new(),
            ghost_edges: Vec::new(),
            omitted_ghost_count: 0,
        };
    }

    let mut ranked: Vec<(String, GhostAcc)> = ghost_acc.into_iter().collect();
    let omitted_ghost_count = total_unique.saturating_sub(MAX_GRAPH_GHOST_NODES);
    if total_unique > MAX_GRAPH_GHOST_NODES {
        ranked.sort_by(|a, b| {
            b.1.total_weight
                .cmp(&a.1.total_weight)
                .then_with(|| b.1.sources.len().cmp(&a.1.sources.len()))
                .then_with(|| a.0.cmp(&b.0))
        });
        ranked.truncate(MAX_GRAPH_GHOST_NODES);
    } else {
        ranked.sort_by(|a, b| a.0.cmp(&b.0));
    }

    let mut ghost_nodes = Vec::with_capacity(ranked.len());
    let mut ghost_edges = Vec::new();
    for (ghost_local_idx, (ghost_lower, acc)) in ranked.into_iter().enumerate() {
        let ghost_id = format!("unresolved:{ghost_lower}");
        ghost_nodes.push((ghost_id, acc.label));
        for (src_idx, weight) in acc.sources {
            ghost_edges.push((src_idx, ghost_local_idx, weight));
        }
    }

    CollectedVaultEdges {
        note_edges,
        ghost_nodes,
        ghost_edges,
        omitted_ghost_count,
    }
}

pub(super) fn collect_note_and_ghost_edges_by_maps(
    pages: &[PageEntry],
    cached_notes: &[Option<Arc<CachedNoteEntry>>],
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
) -> CollectedVaultEdges {
    let slices = if pages.len() < 256 {
        vec![collect_edges_for_slice(
            pages,
            cached_notes,
            0,
            by_link_target,
            by_title,
        )]
    } else {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8)
            .min(pages.len());
        let chunk_size = pages.len().div_ceil(num_threads);

        std::thread::scope(|scope| {
            let handles: Vec<_> = cached_notes
                .chunks(chunk_size)
                .enumerate()
                .map(|(chunk_idx, cached_chunk)| {
                    let start = chunk_idx * chunk_size;
                    scope.spawn(move || {
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            collect_edges_for_slice(
                                pages,
                                cached_chunk,
                                start,
                                by_link_target,
                                by_title,
                            )
                        }))
                    })
                })
                .collect();

            handles
                .into_iter()
                .map(|handle| match handle.join() {
                    Ok(Ok(slice)) => slice,
                    _ => {
                        eprintln!(
                            "warning: vault graph worker chunk panicked; using an empty edge slice"
                        );
                        SliceCollectedEdges {
                            note_edges: Vec::new(),
                            ghost_links: Vec::new(),
                        }
                    }
                })
                .collect()
        })
    };

    finalize_ghost_edges(slices)
}

/// Scans all `.md` files and wikilinks to produce nodes (notes, `@skills`, and top unresolved ghosts) and directed edges.
pub fn build_vault_graph(root: &Path) -> Result<VaultGraph, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (full, _) = build_vault_graph_arc_with_gen(&canon_root)?;
    Ok(full.to_vault_graph())
}

/// Returns the vault graph only when `known_generation` differs from the current cached generation.
pub fn build_vault_graph_if_changed(
    root: &Path,
    known_generation: Option<u64>,
) -> Result<VersionedVaultGraph, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    if is_graph_generation_unchanged(&canon_root, known_generation) {
        return Ok(VersionedVaultGraph {
            generation: known_generation.unwrap_or(0),
            unchanged: true,
            nodes: None,
            edges: None,
            communities: None,
        });
    }

    let (full, gen_now) = build_vault_graph_arc_with_gen(&canon_root)?;
    if known_generation == Some(gen_now) {
        return Ok(VersionedVaultGraph {
            generation: gen_now,
            unchanged: true,
            nodes: None,
            edges: None,
            communities: None,
        });
    }

    Ok(VersionedVaultGraph {
        generation: gen_now,
        unchanged: false,
        nodes: Some(full.nodes.clone()),
        edges: Some(full.materialize_edges()),
        communities: Some(full.communities.clone()),
    })
}

/// Compact IPC variant of [`build_vault_graph_if_changed`] returning integer edge triples `[src, dst, weight]`.
pub fn build_compact_vault_graph_if_changed(
    root: &Path,
    known_generation: Option<u64>,
) -> Result<CompactVersionedVaultGraph, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    if is_graph_generation_unchanged(&canon_root, known_generation) {
        return Ok(CompactVersionedVaultGraph {
            generation: known_generation.unwrap_or(0),
            unchanged: true,
            nodes: None,
            edge_triples: None,
            communities: None,
            omitted_ghost_count: 0,
        });
    }

    let (full, gen_now) = build_vault_graph_arc_with_gen(&canon_root)?;
    if known_generation == Some(gen_now) {
        return Ok(CompactVersionedVaultGraph {
            generation: gen_now,
            unchanged: true,
            nodes: None,
            edge_triples: None,
            communities: None,
            omitted_ghost_count: 0,
        });
    }

    Ok(CompactVersionedVaultGraph {
        generation: gen_now,
        unchanged: false,
        nodes: Some(full.nodes.clone()),
        edge_triples: Some(full.edge_triples.clone()),
        communities: Some(full.communities.clone()),
        omitted_ghost_count: full.omitted_ghost_count,
    })
}

/// Builds a lightweight 1-hop subgraph around `rel_path` without serializing the
/// whole vault or computing a full-vault layout. Caps direct neighbors at
/// `max_neighbors` sorted by PageRank descending while returning `total_vault_nodes`.
pub fn build_note_local_graph(
    root: &Path,
    rel_path: &str,
    max_neighbors: usize,
) -> Result<LocalNoteGraph, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (full, gen_now) = build_vault_graph_arc_with_gen(&canon_root)?;
    let total_vault_nodes = full.nodes.len();

    let norm_target = rel_path
        .trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_ascii_lowercase();
    let norm_stem = norm_target
        .strip_suffix(".md")
        .unwrap_or(&norm_target)
        .to_string();

    let Some(center_raw_idx) = full.nodes.iter().position(|n| {
        let rel = n
            .rel_path
            .as_deref()
            .unwrap_or("")
            .replace('\\', "/")
            .to_ascii_lowercase();
        let id = n.id.replace('\\', "/").to_ascii_lowercase();
        let id_stem = id.strip_suffix(".md").unwrap_or(&id);
        rel == norm_target || id == norm_target || id_stem == norm_stem
    }) else {
        return Ok(LocalNoteGraph {
            generation: gen_now,
            center_id: rel_path.to_string(),
            nodes: Vec::new(),
            edge_triples: Vec::new(),
            communities: Vec::new(),
            total_vault_nodes,
            total_neighbor_count: 0,
            shown_neighbor_count: 0,
            truncated: false,
        });
    };

    let mut neighbor_set = HashSet::new();
    let mut k = 0usize;
    while k + 2 < full.edge_triples.len() {
        let s = full.edge_triples[k] as usize;
        let t = full.edge_triples[k + 1] as usize;
        if s == center_raw_idx && t != center_raw_idx {
            neighbor_set.insert(t);
        } else if t == center_raw_idx && s != center_raw_idx {
            neighbor_set.insert(s);
        }
        k += 3;
    }

    let total_neighbor_count = neighbor_set.len();
    let cap = max_neighbors.max(1);
    let mut neighbors: Vec<usize> = neighbor_set.into_iter().collect();
    neighbors.sort_by(|&a, &b| {
        let pa = full.nodes[a].pagerank;
        let pb = full.nodes[b].pagerank;
        pb.partial_cmp(&pa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| full.nodes[a].id.cmp(&full.nodes[b].id))
    });
    let truncated = neighbors.len() > cap;
    neighbors.truncate(cap);
    let shown_neighbor_count = neighbors.len();

    let mut raw_to_local = HashMap::with_capacity(1 + neighbors.len());
    let mut local_nodes = Vec::with_capacity(1 + neighbors.len());
    let mut used_communities = HashSet::new();

    raw_to_local.insert(center_raw_idx, 0u32);
    let center_node = full.nodes[center_raw_idx].clone();
    let center_id = center_node.id.clone();
    if let Some(cid) = center_node.community_id {
        used_communities.insert(cid);
    }
    local_nodes.push(center_node);

    for raw_idx in neighbors {
        let next_local = local_nodes.len() as u32;
        raw_to_local.insert(raw_idx, next_local);
        let n = full.nodes[raw_idx].clone();
        if let Some(cid) = n.community_id {
            used_communities.insert(cid);
        }
        local_nodes.push(n);
    }

    let mut local_triples = Vec::new();
    let mut j = 0usize;
    while j + 2 < full.edge_triples.len() {
        let s = full.edge_triples[j] as usize;
        let t = full.edge_triples[j + 1] as usize;
        let w = full.edge_triples[j + 2];
        if let (Some(&ls), Some(&lt)) = (raw_to_local.get(&s), raw_to_local.get(&t)) {
            if ls != lt {
                local_triples.push(ls);
                local_triples.push(lt);
                local_triples.push(w);
            }
        }
        j += 3;
    }

    let communities = full
        .communities
        .iter()
        .filter(|c| used_communities.contains(&c.id))
        .cloned()
        .collect();

    Ok(LocalNoteGraph {
        generation: gen_now,
        center_id,
        nodes: local_nodes,
        edge_triples: local_triples,
        communities,
        total_vault_nodes,
        total_neighbor_count,
        shown_neighbor_count,
        truncated,
    })
}

fn is_graph_generation_unchanged(canon_root: &Path, known_generation: Option<u64>) -> bool {
    let Some(known_gen) = known_generation else {
        return false;
    };
    if let Ok(map) = vault_cache_map().lock() {
        if let Some(cache) = map.get(canon_root) {
            return cache.generation == known_gen
                && cache.watcher_active
                && cache.pages_valid
                && cache.dirty_entries.is_empty()
                && cache
                    .derived
                    .as_ref()
                    .and_then(|d| d.full_graph.get())
                    .is_some();
        }
    }
    false
}

fn materialize_full_graph(
    derived: &DerivedVaultIndex,
    cached_notes: &[Option<Arc<CachedNoteEntry>>],
) -> CachedFullGraph {
    let pages = &derived.pages;
    let total_nodes = pages.len() + derived.ghost_nodes.len();
    let total_edges = derived.csr.edge_count() + derived.ghost_edges.len();
    let mut nodes: Vec<GraphNode> = Vec::with_capacity(total_nodes);

    for (idx, page) in pages.iter().enumerate() {
        let cached = cached_notes.get(idx).and_then(|o| o.as_ref());
        let (kind, skill_slug, label, folder) = note_node_kind_and_label(page, cached);
        nodes.push(GraphNode {
            id: page.rel_path.clone(),
            rel_path: Some(page.rel_path.clone()),
            label,
            kind,
            skill_slug,
            folder,
            exists: true,
            degree: 0,
            in_degree: 0,
            out_degree: 0,
            est_tokens: cached.map(|c| c.est_tokens).unwrap_or(0),
            pagerank: 0.0,
            community_id: None,
            community_label: None,
        });
    }

    for (ghost_id, ghost_label) in &derived.ghost_nodes {
        nodes.push(GraphNode {
            id: ghost_id.clone(),
            rel_path: None,
            label: ghost_label.clone(),
            kind: "ghost".to_string(),
            skill_slug: None,
            folder: String::new(),
            exists: false,
            degree: 0,
            in_degree: 0,
            out_degree: 0,
            est_tokens: 0,
            pagerank: 0.0,
            community_id: None,
            community_label: None,
        });
    }

    let mut pr_edges: Vec<(usize, usize, usize)> = Vec::with_capacity(total_edges);
    let mut edge_triples: Vec<u32> = Vec::with_capacity(total_edges * 3);
    let mut resolved_edge_count = 0usize;

    for src_idx in 0..pages.len() {
        let (dsts, weights) = derived.csr.out_neighbors_weighted(src_idx);
        for (&dst_u, &w_u) in dsts.iter().zip(weights.iter()) {
            let dst_idx = dst_u as usize;
            let weight = w_u as usize;
            if src_idx >= total_nodes || dst_idx >= total_nodes || src_idx == dst_idx || weight == 0
            {
                continue;
            }
            nodes[src_idx].out_degree += 1;
            nodes[src_idx].degree += 1;
            nodes[dst_idx].in_degree += 1;
            nodes[dst_idx].degree += 1;
            pr_edges.push((src_idx, dst_idx, weight));
            edge_triples.push(src_idx as u32);
            edge_triples.push(dst_u);
            edge_triples.push(w_u);
            resolved_edge_count += 1;
        }
    }

    let ghost_offset = pages.len();
    for &(src_idx, ghost_local_idx, weight) in &derived.ghost_edges {
        let dst_idx = ghost_offset + ghost_local_idx;
        if src_idx >= total_nodes || dst_idx >= total_nodes || weight == 0 {
            continue;
        }
        nodes[src_idx].out_degree += 1;
        nodes[src_idx].degree += 1;
        nodes[dst_idx].in_degree += 1;
        nodes[dst_idx].degree += 1;
        pr_edges.push((src_idx, dst_idx, weight));
        edge_triples.push(src_idx as u32);
        edge_triples.push(dst_idx as u32);
        edge_triples.push(weight as u32);
    }

    let ranks = compute_weighted_pagerank(nodes.len(), &pr_edges);
    for (node, rank) in nodes.iter_mut().zip(ranks) {
        node.pagerank = rank;
    }

    let communities = assign_top_communities(&mut nodes, &pr_edges);

    CachedFullGraph {
        nodes,
        communities,
        edge_triples,
        note_count: pages.len(),
        ghost_node_count: derived.ghost_nodes.len(),
        omitted_ghost_count: derived.omitted_ghost_count,
        resolved_edge_count,
        raw_wikilink_count: derived.raw_wikilink_count,
        default_layout: OnceLock::new(),
        cluster_layout: OnceLock::new(),
    }
}

#[derive(serde::Serialize)]
struct Swg1HeaderRef<'a> {
    generation: u64,
    unchanged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    omitted_ghost_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    edge_triple_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pos_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nodes: Option<&'a [GraphNode]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    communities: Option<&'a [GraphCommunitySummary]>,
}

fn encode_swg1_unchanged(generation: u64) -> Result<Vec<u8>, String> {
    let header = Swg1HeaderRef {
        generation,
        unchanged: true,
        omitted_ghost_count: None,
        edge_triple_count: None,
        pos_count: None,
        nodes: None,
        communities: None,
    };
    let json_bytes =
        serde_json::to_vec(&header).map_err(|e| format!("Failed to serialize SWG1 header: {e}"))?;
    let header_len = u32::try_from(json_bytes.len()).map_err(|_| "SWG1 header overflow")?;
    let mut out = Vec::with_capacity(8 + json_bytes.len());
    out.extend_from_slice(b"SWG1");
    out.extend_from_slice(&header_len.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    Ok(out)
}

/// Zero-clone binary IPC encoder (`SWG1`) streaming nodes metadata, raw `u32` edge triples, and pre-settled `f32` layout positions.
pub fn encode_compact_vault_graph_binary(
    root: &Path,
    known_generation: Option<u64>,
    cluster_mode: bool,
) -> Result<Vec<u8>, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    if is_graph_generation_unchanged(&canon_root, known_generation) {
        return encode_swg1_unchanged(known_generation.unwrap_or(0));
    }

    let (full, gen_now) = build_vault_graph_arc_with_gen(&canon_root)?;
    if known_generation == Some(gen_now) {
        return encode_swg1_unchanged(gen_now);
    }

    let positions = full.get_or_compute_layout(cluster_mode);
    let header = Swg1HeaderRef {
        generation: gen_now,
        unchanged: false,
        omitted_ghost_count: Some(full.omitted_ghost_count),
        edge_triple_count: Some(full.edge_triples.len()),
        pos_count: Some(positions.len()),
        nodes: Some(&full.nodes),
        communities: Some(&full.communities),
    };
    let json_bytes =
        serde_json::to_vec(&header).map_err(|e| format!("Failed to serialize SWG1 header: {e}"))?;
    let header_len = u32::try_from(json_bytes.len()).map_err(|_| "SWG1 header overflow")?;
    let body_start = 8 + json_bytes.len();
    let pad = (4 - (body_start & 3)) & 3;
    let total_bytes = body_start + pad + full.edge_triples.len() * 4 + positions.len() * 4;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(b"SWG1");
    out.extend_from_slice(&header_len.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    out.resize(body_start + pad, 0);
    for &v in &full.edge_triples {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &p in positions {
        out.extend_from_slice(&p.to_le_bytes());
    }
    Ok(out)
}

/// Returns raw little-endian `f32` coordinates `[x0, y0, x1, y1, ...]` for the requested layout mode.
pub fn encode_graph_layout_binary(root: &Path, cluster_mode: bool) -> Result<Vec<u8>, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (full, _) = build_vault_graph_arc_with_gen(&canon_root)?;
    let positions = full.get_or_compute_layout(cluster_mode);
    let mut out = Vec::with_capacity(positions.len() * 4);
    for &p in positions {
        out.extend_from_slice(&p.to_le_bytes());
    }
    Ok(out)
}

/// Caps the cached full vault graph to the top `max_nodes` hubs without materializing unused edges.
pub fn build_capped_vault_graph(root: &Path, max_nodes: usize) -> Result<CappedVaultGraph, String> {
    let _test_guard = vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (full, _) = build_vault_graph_arc_with_gen(&canon_root)?;
    let total_nodes = full.nodes.len();
    let total_edges = full.edge_triples.len() / 3;
    let cap = max_nodes.clamp(1, 2000);
    if total_nodes <= cap {
        return Ok(CappedVaultGraph {
            nodes: full.nodes.clone(),
            edges: full.materialize_edges(),
            communities: full.communities.clone(),
            note_count: full.note_count,
            ghost_node_count: full.ghost_node_count,
            omitted_ghost_count: full.omitted_ghost_count,
            resolved_edge_count: full.resolved_edge_count,
            raw_wikilink_count: full.raw_wikilink_count,
            total_nodes,
            total_edges,
            truncated: false,
        });
    }

    let mut ranked: Vec<usize> = (0..total_nodes).collect();
    ranked.sort_by(|&a, &b| {
        full.nodes[b]
            .pagerank
            .partial_cmp(&full.nodes[a].pagerank)
            .unwrap_or(Ordering::Equal)
            .then_with(|| full.nodes[b].degree.cmp(&full.nodes[a].degree))
            .then_with(|| full.nodes[a].id.cmp(&full.nodes[b].id))
    });
    ranked.truncate(cap);
    let kept_set: HashSet<usize> = ranked.iter().copied().collect();
    let kept_nodes: Vec<GraphNode> = ranked.iter().map(|&idx| full.nodes[idx].clone()).collect();
    let mut kept_edges = Vec::new();
    for triple in full.edge_triples.as_chunks::<3>().0 {
        let src = triple[0] as usize;
        let dst = triple[1] as usize;
        if kept_set.contains(&src) && kept_set.contains(&dst) {
            kept_edges.push(GraphEdge {
                source: full.nodes[src].id.clone(),
                target: full.nodes[dst].id.clone(),
                weight: triple[2] as usize,
            });
        }
    }

    Ok(CappedVaultGraph {
        nodes: kept_nodes,
        edges: kept_edges,
        communities: full.communities.clone(),
        note_count: full.note_count,
        ghost_node_count: full.ghost_node_count,
        omitted_ghost_count: full.omitted_ghost_count,
        resolved_edge_count: full.resolved_edge_count,
        raw_wikilink_count: full.raw_wikilink_count,
        total_nodes,
        total_edges,
        truncated: true,
    })
}

pub(super) fn prewarm_full_graph(canon_root: &Path) -> Result<(), String> {
    let _test_guard = vault_test_guard();
    let (derived, cached_notes, _) = ensure_vault_state(canon_root, false)?;
    let _ = derived
        .full_graph
        .get_or_init(|| Arc::new(materialize_full_graph(&derived, &cached_notes)));
    Ok(())
}

fn build_vault_graph_arc_with_gen(
    canon_root: &Path,
) -> Result<(Arc<CachedFullGraph>, u64), String> {
    let (derived, cached_notes, gen_at_start) = ensure_vault_state(canon_root, false)?;
    let full = derived
        .full_graph
        .get_or_init(|| Arc::new(materialize_full_graph(&derived, &cached_notes)));
    Ok((full, gen_at_start))
}

/// Caps a full [`VaultGraph`] to the top `max_nodes` hubs by centrality and degree.
pub fn cap_vault_graph(mut graph: VaultGraph, max_nodes: usize) -> CappedVaultGraph {
    let total_nodes = graph.nodes.len();
    let total_edges = graph.edges.len();
    let existing_ids: HashSet<&str> = graph
        .nodes
        .iter()
        .filter(|n| n.exists)
        .map(|n| n.id.as_str())
        .collect();
    let note_count = existing_ids.len();
    let ghost_node_count = total_nodes.saturating_sub(note_count);
    let omitted_ghost_count = graph.omitted_ghost_count;
    let resolved_edge_count = graph
        .edges
        .iter()
        .filter(|e| {
            existing_ids.contains(e.source.as_str()) && existing_ids.contains(e.target.as_str())
        })
        .count();
    let raw_wikilink_count = if graph.raw_wikilink_count > 0 {
        graph.raw_wikilink_count
    } else {
        graph.edges.iter().map(|e| e.weight).sum()
    };
    let cap = max_nodes.clamp(1, 2000);
    if total_nodes <= cap {
        return CappedVaultGraph {
            nodes: graph.nodes,
            edges: graph.edges,
            communities: graph.communities,
            note_count,
            ghost_node_count,
            omitted_ghost_count,
            resolved_edge_count,
            raw_wikilink_count,
            total_nodes,
            total_edges,
            truncated: false,
        };
    }

    graph.nodes.sort_by(|a, b| {
        b.pagerank
            .partial_cmp(&a.pagerank)
            .unwrap_or(Ordering::Equal)
            .then_with(|| b.degree.cmp(&a.degree))
            .then_with(|| a.id.cmp(&b.id))
    });
    graph.nodes.truncate(cap);
    let kept_ids: HashSet<String> = graph.nodes.iter().map(|n| n.id.clone()).collect();
    graph
        .edges
        .retain(|e| kept_ids.contains(&e.source) && kept_ids.contains(&e.target));

    CappedVaultGraph {
        nodes: graph.nodes,
        edges: graph.edges,
        communities: graph.communities,
        note_count,
        ghost_node_count,
        omitted_ghost_count,
        resolved_edge_count,
        raw_wikilink_count,
        total_nodes,
        total_edges,
        truncated: true,
    }
}
