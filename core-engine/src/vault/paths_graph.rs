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

//! Shortest-first simple paths over the in-memory CSR link graph.

use super::cache::{ensure_vault_state, CsrGraph};
use super::types::PageEntry;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::path::Path;

const VISIT_CAP: usize = 50_000;
const PATH_RESULT_BYTE_CAP: usize = 32_768;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct GraphPathNode {
    pub rel_path: String,
    pub title: String,
    pub pagerank: f64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct GraphPathStep {
    pub from: String,
    pub to: String,
    pub direction: String,
    pub edge_weight: u32,
    pub link_anchors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct GraphPath {
    pub rank: usize,
    pub hops: u8,
    pub total_weight: u32,
    pub nodes: Vec<GraphPathNode>,
    pub steps: Vec<GraphPathStep>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct GraphPathsResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortest_hops: Option<u8>,
    pub visit_cap_hit: bool,
    pub truncated: bool,
    pub paths: Vec<GraphPath>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_title: Option<String>,
}

struct FoundPath {
    nodes: Vec<usize>,
    steps: Vec<(usize, usize, String, u32)>,
    total_weight: u32,
}

pub fn find_graph_paths(
    root: &Path,
    source: &str,
    target: &str,
    max_hops: u8,
    max_paths: usize,
    directed: bool,
) -> Result<GraphPathsResult, String> {
    let max_hops = max_hops.clamp(1, 6);
    let max_paths = max_paths.clamp(1, 10);
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, _notes, _) = ensure_vault_state(&canon_root, false)?;
    let pages = &derived.pages;
    let Some(source_idx) = derived.resolve_idx(None, source.trim()) else {
        return Ok(GraphPathsResult {
            status: "source_not_found".into(),
            shortest_hops: None,
            visit_cap_hit: false,
            truncated: false,
            paths: Vec::new(),
            source_title: None,
            target_title: None,
        });
    };
    let Some(target_idx) = derived.resolve_idx(None, target.trim()) else {
        return Ok(GraphPathsResult {
            status: "target_not_found".into(),
            shortest_hops: None,
            visit_cap_hit: false,
            truncated: false,
            paths: Vec::new(),
            source_title: Some(pages[source_idx].title.clone()),
            target_title: None,
        });
    };
    if source_idx == target_idx {
        return Ok(finish_result(
            "connected",
            Some(0),
            false,
            vec![FoundPath {
                nodes: vec![source_idx],
                steps: Vec::new(),
                total_weight: 0,
            }],
            pages,
            &derived.global_pagerank,
            &canon_root,
        ));
    }

    let Some(shortest) =
        bidirectional_shortest(&derived.csr, source_idx, target_idx, max_hops, directed)
    else {
        return Ok(GraphPathsResult {
            status: "no_path_within_max_hops".into(),
            shortest_hops: None,
            visit_cap_hit: false,
            truncated: false,
            paths: Vec::new(),
            source_title: Some(pages[source_idx].title.clone()),
            target_title: Some(pages[target_idx].title.clone()),
        });
    };
    let dist_to_target = backward_distances(
        &derived.csr,
        target_idx,
        max_hops.saturating_sub(1),
        directed,
    );
    let mut found = Vec::new();
    let mut visits = 0usize;
    let mut cap_hit = false;
    for target_len in shortest..=max_hops {
        if found.len() >= max_paths || cap_hit {
            break;
        }
        let mut stack = vec![source_idx];
        let mut steps = Vec::new();
        deepen(
            &derived.csr,
            target_idx,
            target_len,
            max_paths,
            &dist_to_target,
            directed,
            &mut stack,
            &mut steps,
            &mut found,
            &mut visits,
            &mut cap_hit,
        );
    }
    found.sort_by(|a, b| {
        a.steps
            .len()
            .cmp(&b.steps.len())
            .then_with(|| b.total_weight.cmp(&a.total_weight))
            .then_with(|| {
                let pb: f64 = b
                    .nodes
                    .iter()
                    .map(|idx| derived.global_pagerank.get(*idx).copied().unwrap_or(0.0))
                    .sum();
                let pa: f64 = a
                    .nodes
                    .iter()
                    .map(|idx| derived.global_pagerank.get(*idx).copied().unwrap_or(0.0))
                    .sum();
                pb.partial_cmp(&pa).unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                let left: Vec<&str> = a
                    .nodes
                    .iter()
                    .map(|idx| pages[*idx].rel_path.as_str())
                    .collect();
                let right: Vec<&str> = b
                    .nodes
                    .iter()
                    .map(|idx| pages[*idx].rel_path.as_str())
                    .collect();
                left.cmp(&right)
            })
    });
    if found.len() > max_paths {
        found.truncate(max_paths);
    }
    Ok(finish_result(
        "connected",
        Some(shortest),
        cap_hit,
        found,
        pages,
        &derived.global_pagerank,
        &canon_root,
    ))
}

fn finish_result(
    status: &str,
    shortest_hops: Option<u8>,
    visit_cap_hit: bool,
    found: Vec<FoundPath>,
    pages: &[PageEntry],
    pagerank: &[f64],
    canon_root: &Path,
) -> GraphPathsResult {
    let mut paths = Vec::new();
    for (rank, path) in found.into_iter().enumerate() {
        let nodes = path
            .nodes
            .iter()
            .map(|&idx| GraphPathNode {
                rel_path: pages[idx].rel_path.clone(),
                title: pages[idx].title.clone(),
                pagerank: pagerank.get(idx).copied().unwrap_or(0.0),
            })
            .collect();
        let steps = path
            .steps
            .iter()
            .map(|(from, to, direction, weight)| {
                let anchor = one_anchor(canon_root, &pages[*from], &pages[*to].rel_path);
                GraphPathStep {
                    from: pages[*from].rel_path.clone(),
                    to: pages[*to].rel_path.clone(),
                    direction: direction.clone(),
                    edge_weight: *weight,
                    link_anchors: anchor.into_iter().collect(),
                }
            })
            .collect();
        paths.push(GraphPath {
            rank: rank + 1,
            hops: path.steps.len() as u8,
            total_weight: path.total_weight,
            nodes,
            steps,
        });
    }
    let mut result = GraphPathsResult {
        status: status.to_string(),
        shortest_hops,
        visit_cap_hit,
        truncated: false,
        paths,
        source_title: None,
        target_title: None,
    };
    fit_result(&mut result);
    result
}

fn fit_result(result: &mut GraphPathsResult) {
    if serde_json::to_vec(result)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
        <= PATH_RESULT_BYTE_CAP
    {
        return;
    }
    for path in &mut result.paths {
        for step in &mut path.steps {
            step.link_anchors.clear();
        }
    }
    if serde_json::to_vec(result)
        .map(|bytes| bytes.len())
        .unwrap_or(0)
        <= PATH_RESULT_BYTE_CAP
    {
        result.truncated = true;
        return;
    }
    while result.paths.len() > 1
        && serde_json::to_vec(result)
            .map(|bytes| bytes.len())
            .unwrap_or(0)
            > PATH_RESULT_BYTE_CAP
    {
        result.paths.pop();
        result.truncated = true;
    }
    result.truncated = true;
}

fn one_anchor(root: &Path, from: &PageEntry, to_rel: &str) -> Option<String> {
    let text = fs::read_to_string(root.join(&from.rel_path)).ok()?;
    let needle = to_rel.trim_end_matches(".md");
    if text.contains(needle) {
        Some(from.link_target.clone())
    } else {
        None
    }
}

fn neighbors(csr: &CsrGraph, idx: usize, directed: bool) -> Vec<(usize, u32, String)> {
    if directed {
        let mut rows = row_pairs(&csr.out_off, &csr.out_to, &csr.out_w, idx);
        rows.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        return rows
            .into_iter()
            .map(|(dest, weight)| (dest, weight, "outgoing".to_string()))
            .collect();
    }
    let mut merged = Vec::new();
    let outgoing = row_pairs(&csr.out_off, &csr.out_to, &csr.out_w, idx);
    let incoming = row_pairs(&csr.in_off, &csr.in_to, &csr.in_w, idx);
    let mut i = 0usize;
    let mut j = 0usize;
    while i < outgoing.len() || j < incoming.len() {
        let left = outgoing.get(i).map(|pair| pair.0);
        let right = incoming.get(j).map(|pair| pair.0);
        match (left, right) {
            (Some(dest), Some(other)) if dest == other => {
                merged.push((
                    dest,
                    outgoing[i].1.saturating_add(incoming[j].1),
                    "bidirectional".to_string(),
                ));
                i += 1;
                j += 1;
            }
            (Some(dest), Some(other)) if dest < other => {
                merged.push((dest, outgoing[i].1, "outgoing".to_string()));
                i += 1;
            }
            (Some(_), Some(_)) => {
                merged.push((incoming[j].0, incoming[j].1, "incoming".to_string()));
                j += 1;
            }
            (Some(dest), None) => {
                merged.push((dest, outgoing[i].1, "outgoing".to_string()));
                i += 1;
            }
            (None, Some(_)) => {
                merged.push((incoming[j].0, incoming[j].1, "incoming".to_string()));
                j += 1;
            }
            (None, None) => break,
        }
    }
    merged.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    merged
}

fn row_pairs(off: &[u32], to: &[u32], weights: &[u32], idx: usize) -> Vec<(usize, u32)> {
    let start = off.get(idx).copied().unwrap_or(0) as usize;
    let end = off.get(idx + 1).copied().unwrap_or(0) as usize;
    if end < start || end > to.len() || end > weights.len() {
        return Vec::new();
    }
    (start..end)
        .map(|pos| (to[pos] as usize, weights[pos]))
        .collect()
}

fn bidirectional_shortest(
    csr: &CsrGraph,
    source: usize,
    target: usize,
    max_hops: u8,
    directed: bool,
) -> Option<u8> {
    let n = csr.out_off.len().saturating_sub(1);
    if source >= n || target >= n {
        return None;
    }
    let mut dist_s = vec![u8::MAX; n];
    let mut dist_t = vec![u8::MAX; n];
    dist_s[source] = 0;
    dist_t[target] = 0;
    let mut q_s = VecDeque::from([source]);
    let mut q_t = VecDeque::from([target]);
    let mut best: Option<u8> = None;
    while !q_s.is_empty() || !q_t.is_empty() {
        let expand_source = q_t.is_empty() || (!q_s.is_empty() && q_s.len() <= q_t.len());
        let queue = if expand_source { &mut q_s } else { &mut q_t };
        let Some(node) = queue.pop_front() else {
            continue;
        };
        let depth = if expand_source {
            dist_s[node]
        } else {
            dist_t[node]
        };
        if depth >= max_hops {
            continue;
        }
        let expand_forward = if directed { expand_source } else { true };
        for (next, _, _) in neighbors(csr, node, if expand_forward { directed } else { false }) {
            if directed && !expand_source && !has_out_edge(csr, next, node) {
                continue;
            }
            let other = if expand_source {
                dist_t[next]
            } else {
                dist_s[next]
            };
            let dist = if expand_source {
                &mut dist_s
            } else {
                &mut dist_t
            };
            if dist[next] != u8::MAX {
                continue;
            }
            dist[next] = depth + 1;
            if other != u8::MAX {
                let hops = (depth + 1).saturating_add(other);
                if hops <= max_hops {
                    best = Some(best.map_or(hops, |cur| cur.min(hops)));
                }
            }
            queue.push_back(next);
        }
        if best.is_some() && depth + 1 >= best.unwrap_or(max_hops) {
            break;
        }
    }
    best
}

fn has_out_edge(csr: &CsrGraph, src: usize, dst: usize) -> bool {
    row_pairs(&csr.out_off, &csr.out_to, &csr.out_w, src)
        .into_iter()
        .any(|(node, _)| node == dst)
}

fn backward_distances(csr: &CsrGraph, target: usize, radius: u8, directed: bool) -> Vec<u8> {
    let n = csr.out_off.len().saturating_sub(1);
    let mut dist = vec![u8::MAX; n];
    if target >= n {
        return dist;
    }
    dist[target] = 0;
    let mut queue = VecDeque::from([target]);
    while let Some(node) = queue.pop_front() {
        if dist[node] >= radius {
            continue;
        }
        let prevs = if directed {
            row_pairs(&csr.in_off, &csr.in_to, &csr.in_w, node)
                .into_iter()
                .map(|(src, _)| src)
                .collect::<Vec<_>>()
        } else {
            neighbors(csr, node, false)
                .into_iter()
                .map(|(src, _, _)| src)
                .collect()
        };
        for prev in prevs {
            if dist[prev] != u8::MAX {
                continue;
            }
            dist[prev] = dist[node] + 1;
            queue.push_back(prev);
        }
    }
    dist
}

#[allow(clippy::too_many_arguments)]
fn deepen(
    csr: &CsrGraph,
    target: usize,
    target_len: u8,
    max_paths: usize,
    dist_to_target: &[u8],
    directed: bool,
    stack: &mut Vec<usize>,
    steps: &mut Vec<(usize, usize, String, u32)>,
    found: &mut Vec<FoundPath>,
    visits: &mut usize,
    cap_hit: &mut bool,
) {
    if found.len() >= max_paths || *cap_hit {
        return;
    }
    let node = *stack.last().unwrap_or(&usize::MAX);
    let depth = steps.len() as u8;
    if node == target && depth == target_len {
        found.push(FoundPath {
            nodes: stack.clone(),
            steps: steps.clone(),
            total_weight: steps.iter().map(|step| step.3).sum(),
        });
        return;
    }
    if depth >= target_len {
        return;
    }
    *visits += 1;
    if *visits > VISIT_CAP {
        *cap_hit = true;
        return;
    }
    for (next, weight, direction) in neighbors(csr, node, directed) {
        if stack.contains(&next) {
            continue;
        }
        let remain = dist_to_target.get(next).copied().unwrap_or(u8::MAX);
        if remain == u8::MAX || depth + 1 + remain > target_len {
            continue;
        }
        stack.push(next);
        steps.push((node, next, direction, weight));
        deepen(
            csr,
            target,
            target_len,
            max_paths,
            dist_to_target,
            directed,
            stack,
            steps,
            found,
            visits,
            cap_hit,
        );
        steps.pop();
        stack.pop();
        if found.len() >= max_paths || *cap_hit {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::{create_note, write_note};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault(name: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_paths_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn shortest_hop_beats_a_heavier_detour_and_bidirectional_edge_is_one_step() {
        let root = temp_vault("paths");
        for name in ["a", "b", "c", "d"] {
            create_note(&root, name).unwrap();
        }
        write_note(&root, "a.md", "[[b]]\n[[c]]\n").unwrap();
        write_note(&root, "b.md", "[[a]]\n[[d]]\n").unwrap();
        write_note(&root, "c.md", "[[d]]\n").unwrap();
        write_note(&root, "d.md", "end\n").unwrap();
        let result = find_graph_paths(&root, "a", "b", 4, 5, false).unwrap();
        assert_eq!(result.status, "connected");
        assert_eq!(result.shortest_hops, Some(1));
        assert_eq!(result.paths[0].hops, 1);
        assert_eq!(result.paths[0].steps[0].direction, "bidirectional");
        assert!(result.paths[0].steps[0].edge_weight >= 2);
        let missing = find_graph_paths(&root, "missing", "a", 4, 5, false).unwrap();
        assert_eq!(missing.status, "source_not_found");
        let no_target = find_graph_paths(&root, "a", "missing", 4, 5, false).unwrap();
        assert_eq!(no_target.status, "target_not_found");
        let same = find_graph_paths(&root, "a", "a", 4, 5, false).unwrap();
        assert_eq!(same.status, "connected");
        assert_eq!(same.shortest_hops, Some(0));
        assert!(same.paths[0].steps.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn paths_graph_handles_cycles_10k_chain_and_5k_star_visit_cap() {
        let root = temp_vault("paths_edge_cases");
        create_note(&root, "cyc_a").unwrap();
        create_note(&root, "cyc_b").unwrap();
        create_note(&root, "iso").unwrap();
        write_note(&root, "cyc_a.md", "[[cyc_b]]\n").unwrap();
        write_note(&root, "cyc_b.md", "[[cyc_a]]\n").unwrap();
        write_note(&root, "iso.md", "Isolated.\n").unwrap();

        let no_path = find_graph_paths(&root, "cyc_a", "iso", 4, 5, false).unwrap();
        assert_eq!(no_path.status, "no_path_within_max_hops");
        assert!(no_path.paths.is_empty());

        let cyc = find_graph_paths(&root, "cyc_a", "cyc_b", 4, 5, false).unwrap();
        assert_eq!(cyc.status, "connected");
        assert_eq!(cyc.shortest_hops, Some(1));

        // 10k-node synthetic CSR chain: bidirectional shortest respects max_hops cleanly.
        let chain_len = 10_000usize;
        let mut out_off: Vec<u32> = Vec::with_capacity(chain_len + 1);
        let mut out_to: Vec<u32> = Vec::with_capacity(chain_len);
        let mut out_w: Vec<u32> = Vec::with_capacity(chain_len);
        let mut in_off: Vec<u32> = Vec::with_capacity(chain_len + 1);
        let mut in_to: Vec<u32> = Vec::with_capacity(chain_len);
        let mut in_w: Vec<u32> = Vec::with_capacity(chain_len);
        out_off.push(0);
        in_off.push(0);
        for i in 0..chain_len {
            if i + 1 < chain_len {
                out_to.push((i + 1) as u32);
                out_w.push(1);
            }
            if i > 0 {
                in_to.push((i - 1) as u32);
                in_w.push(1);
            }
            out_off.push(out_to.len() as u32);
            in_off.push(in_to.len() as u32);
        }
        let chain_csr = CsrGraph {
            out_off,
            out_to,
            out_w,
            in_off,
            in_to,
            in_w,
        };
        assert_eq!(
            bidirectional_shortest(&chain_csr, 0, chain_len - 1, 4, false),
            None
        );
        assert_eq!(bidirectional_shortest(&chain_csr, 0, 3, 4, false), Some(3));

        // 5k-degree star: shortest path succeeds rapidly and VISIT_CAP stops runaway deepen safely.
        let star_n = 5_002usize;
        let mut s_out_off: Vec<u32> = Vec::with_capacity(star_n + 1);
        let mut s_out_to: Vec<u32> = Vec::with_capacity(10_000);
        let mut s_out_w: Vec<u32> = Vec::with_capacity(10_000);
        let mut s_in_off: Vec<u32> = Vec::with_capacity(star_n + 1);
        let mut s_in_to: Vec<u32> = Vec::with_capacity(10_000);
        let mut s_in_w: Vec<u32> = Vec::with_capacity(10_000);
        s_out_off.push(0);
        s_in_off.push(0);
        for leaf in 1..=5000u32 {
            s_out_to.push(leaf);
            s_out_w.push(1);
        }
        s_out_off.push(s_out_to.len() as u32);
        for _leaf in 1..=5000usize {
            s_out_to.push(5001u32);
            s_out_w.push(1);
            s_out_off.push(s_out_to.len() as u32);
            s_in_to.push(0u32);
            s_in_w.push(1);
            s_in_off.push(s_in_to.len() as u32);
        }
        // Node 5001 has 5000 incoming edges from 1..=5000
        s_out_off.push(s_out_to.len() as u32);
        for leaf in 1..=5000u32 {
            s_in_to.push(leaf);
            s_in_w.push(1);
        }
        s_in_off.push(s_in_to.len() as u32);
        let star_csr = CsrGraph {
            out_off: s_out_off,
            out_to: s_out_to,
            out_w: s_out_w,
            in_off: s_in_off,
            in_to: s_in_to,
            in_w: s_in_w,
        };
        assert_eq!(
            bidirectional_shortest(&star_csr, 0, 5001, 4, false),
            Some(2)
        );
        let dist = backward_distances(&star_csr, 5001, 2, false);
        let mut stack = vec![0usize];
        let mut steps = Vec::new();
        let mut found = Vec::new();
        let mut visits = VISIT_CAP;
        let mut cap_hit = false;
        deepen(
            &star_csr,
            5001,
            2,
            5,
            &dist,
            false,
            &mut stack,
            &mut steps,
            &mut found,
            &mut visits,
            &mut cap_hit,
        );
        assert!(cap_hit);

        let _ = fs::remove_dir_all(&root);
    }
}
