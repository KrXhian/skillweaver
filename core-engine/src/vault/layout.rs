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

use super::types::GraphNode;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::f32::consts::TAU;

const GOLDEN_ANGLE: f32 = 2.399_963_1;

struct LayoutSpringEdge {
    src: usize,
    dst: usize,
    spring_k: f32,
    target_len: f32,
    bias: f32,
}

fn top_level_folder(folder: &str) -> &str {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        ""
    } else {
        trimmed.split('/').next().unwrap_or("")
    }
}

fn node_group_key(node: &GraphNode, cluster_mode: bool) -> String {
    if !node.exists || node.kind == "ghost" {
        return "__ghost__".to_string();
    }
    if cluster_mode {
        if let Some(cid) = node.community_id {
            return format!("topic:{cid}");
        }
        return "__unclustered__".to_string();
    }
    top_level_folder(&node.folder).to_string()
}

/// Computes deterministic initial + force-settled `[x0, y0, x1, y1, ...]` coordinates in Rust.
pub(super) fn compute_graph_layout(
    nodes: &[GraphNode],
    edge_triples: &[u32],
    cluster_mode: bool,
    steps_override: usize,
) -> Vec<f32> {
    let n = nodes.len();
    if n == 0 {
        return Vec::new();
    }

    let mut pos_x = vec![0.0_f32; n];
    let mut pos_y = vec![0.0_f32; n];
    let mut vel_x = vec![0.0_f32; n];
    let mut vel_y = vec![0.0_f32; n];
    let mut anchor_x = vec![0.0_f32; n];
    let mut anchor_y = vec![0.0_f32; n];
    let mut group_keys: Vec<String> = Vec::with_capacity(n);

    for node in nodes {
        group_keys.push(node_group_key(node, cluster_mode));
    }

    // Group node indices deterministically by folder/community.
    let mut grouped: HashMap<&str, Vec<usize>> = HashMap::new();
    for (idx, key) in group_keys.iter().enumerate() {
        grouped.entry(key.as_str()).or_default().push(idx);
    }

    let mut group_order: Vec<(&str, f64, usize)> = grouped
        .iter()
        .map(|(&key, members)| {
            let pr_sum: f64 = members.iter().map(|&i| nodes[i].pagerank).sum();
            (key, pr_sum, members.len())
        })
        .collect();
    group_order.sort_by(|a, b| {
        let a_special = a.0 == "__ghost__" || a.0 == "__unclustered__";
        let b_special = b.0 == "__ghost__" || b.0 == "__unclustered__";
        a_special
            .cmp(&b_special)
            .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(b.0))
    });

    let spacing = if n > 1000 {
        22.0_f32
    } else if n > 200 {
        34.0_f32
    } else {
        58.0_f32
    };

    if cluster_mode {
        let cluster_spacing = if n > 6000 {
            165.0_f32
        } else if n > 1500 {
            135.0_f32
        } else {
            110.0_f32
        };
        let mut group_anchors: HashMap<&str, (f32, f32)> =
            HashMap::with_capacity(group_order.len());
        let mut ring_radius = 0.0_f32;
        for (g_idx, &(key, _, count)) in group_order.iter().enumerate() {
            if g_idx == 0 {
                group_anchors.insert(key, (0.0, 0.0));
                ring_radius = ((count as f32).sqrt() * spacing * 1.15).max(cluster_spacing);
            } else {
                let cluster_r = ((count as f32).sqrt() * spacing * 0.9).max(52.0);
                let angle = (g_idx as f32) * GOLDEN_ANGLE;
                let dist = ring_radius + cluster_r * 0.65 + (g_idx as f32) * 18.0;
                let ax = angle.cos() * dist;
                let ay = angle.sin() * dist;
                group_anchors.insert(key, (ax, ay));
            }
        }

        for &(key, _, _) in &group_order {
            let (ax, ay) = group_anchors.get(key).copied().unwrap_or((0.0, 0.0));
            let Some(members) = grouped.get_mut(key) else {
                continue;
            };
            members.sort_by(|&a, &b| {
                nodes[b]
                    .pagerank
                    .partial_cmp(&nodes[a].pagerank)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| nodes[b].degree.cmp(&nodes[a].degree))
                    .then_with(|| nodes[a].id.cmp(&nodes[b].id))
            });
            let local_spacing = if key == "__ghost__" {
                spacing * 1.1
            } else {
                spacing * 0.88
            };
            for (local_idx, &node_idx) in members.iter().enumerate() {
                let angle = (local_idx as f32) * GOLDEN_ANGLE;
                let r = local_spacing * ((local_idx as f32) + 0.5).sqrt();
                pos_x[node_idx] = ax + angle.cos() * r;
                pos_y[node_idx] = ay + angle.sin() * r;
                anchor_x[node_idx] = ax;
                anchor_y[node_idx] = ay;
            }
        }
    } else {
        let mut order: Vec<usize> = (0..n).collect();
        order.sort_by(|&a, &b| {
            let a_ghost = !nodes[a].exists || nodes[a].kind == "ghost";
            let b_ghost = !nodes[b].exists || nodes[b].kind == "ghost";
            a_ghost
                .cmp(&b_ghost)
                .then_with(|| group_keys[a].cmp(&group_keys[b]))
                .then_with(|| {
                    nodes[b]
                        .pagerank
                        .partial_cmp(&nodes[a].pagerank)
                        .unwrap_or(Ordering::Equal)
                })
                .then_with(|| nodes[b].degree.cmp(&nodes[a].degree))
                .then_with(|| nodes[a].id.cmp(&nodes[b].id))
        });

        for (rank_idx, &node_idx) in order.iter().enumerate() {
            let angle = (rank_idx as f32) * GOLDEN_ANGLE;
            let r = spacing * ((rank_idx as f32) + 0.5).sqrt();
            pos_x[node_idx] = angle.cos() * r;
            pos_y[node_idx] = angle.sin() * r;
        }
    }

    // Coalesce undirected spring edges once.
    let mut pair_map: HashMap<u64, usize> = HashMap::with_capacity(edge_triples.len() / 3);
    let mut edges: Vec<LayoutSpringEdge> = Vec::with_capacity(edge_triples.len() / 3);
    let base_spring_rate = if n > 500 { 0.35_f32 } else { 0.28_f32 };
    let n_u64 = n as u64;

    for triple in edge_triples.as_chunks::<3>().0 {
        let s = triple[0] as usize;
        let t = triple[1] as usize;
        if s >= n || t >= n || s == t {
            continue;
        }
        let w = triple[2].max(1) as f32;
        let (lo, hi) = if s < t { (s, t) } else { (t, s) };
        let key = (lo as u64) * n_u64 + (hi as u64);
        if let Some(&idx) = pair_map.get(&key) {
            edges[idx].spring_k += w; // temporarily store combined weight in spring_k
        } else {
            pair_map.insert(key, edges.len());
            edges.push(LayoutSpringEdge {
                src: s,
                dst: t,
                spring_k: w,
                target_len: 80.0,
                bias: 0.5,
            });
        }
    }

    for edge in &mut edges {
        let total_w = edge.spring_k.max(1.0);
        let deg_s = nodes[edge.src].degree.max(1) as f32;
        let deg_t = nodes[edge.dst].degree.max(1) as f32;
        let deg_norm = 1.0 / deg_s.min(deg_t);
        let w_mult = 1.0 + (total_w.log2().max(0.0) * 0.25).min(0.6);
        let same_topic = cluster_mode
            && group_keys[edge.src] == group_keys[edge.dst]
            && group_keys[edge.src].starts_with("topic:");
        let cross_community = cluster_mode && !same_topic;
        let base_len = if n > 1000 {
            (62.0 - (total_w.log2().max(0.0) * 10.0).min(20.0)).max(36.0)
        } else {
            (155.0 + ((deg_s + deg_t) * 2.5).min(60.0) - (total_w.log2().max(0.0) * 22.0).min(48.0))
                .max(96.0)
        };
        edge.bias = deg_s / (deg_s + deg_t);
        edge.target_len = if cross_community {
            base_len * 1.65
        } else {
            base_len
        };
        edge.spring_k =
            (base_spring_rate * deg_norm * w_mult * if cross_community { 0.25 } else { 1.0 })
                .min(0.45);
    }

    let steps = if n <= 1 {
        0
    } else if steps_override > 0 {
        steps_override
    } else if n > 8000 {
        28
    } else if n > 1500 {
        40
    } else {
        55
    };

    let cell_size = 72.0_f32;
    let inv_cell = 1.0_f32 / cell_size;
    let rep_strength = if n > 2000 { 900.0_f32 } else { 1800.0_f32 };
    let gravity = if n > 8000 { 0.004_f32 } else { 0.006_f32 };
    let damping = 0.58_f32;
    let num_threads = std::thread::available_parallelism()
        .map(|v| v.get())
        .unwrap_or(4)
        .clamp(1, 12);

    // Spatial hash bucket table reused across steps (fixed size power of two).
    let bucket_count = (n.next_power_of_two() * 2).clamp(256, 65_536);
    let bucket_mask = bucket_count - 1;
    let mut heads = vec![usize::MAX; bucket_count];
    let mut next_in_bucket = vec![usize::MAX; n];

    for step in 0..steps {
        let alpha = (1.0 - (step as f32 / (steps as f32).max(1.0)) * 0.72).max(0.18);
        let max_speed = (28.0 * alpha).max(1.2);

        // Populate O(N) spatial grid for local separation.
        heads.fill(usize::MAX);
        for i in 0..n {
            let cx = (pos_x[i] * inv_cell).floor() as i32;
            let cy = (pos_y[i] * inv_cell).floor() as i32;
            let h =
                ((cx.wrapping_mul(73856093) ^ cy.wrapping_mul(19349663)) as usize) & bucket_mask;
            next_in_bucket[i] = heads[h];
            heads[h] = i;
        }

        // Parallel repulsion + gravity update.
        let px_ref = &pos_x;
        let py_ref = &pos_y;
        let ax_ref = &anchor_x;
        let ay_ref = &anchor_y;
        let heads_ref = &heads;
        let next_ref = &next_in_bucket;

        if n >= 1024 && num_threads > 1 {
            let chunk = n.div_ceil(num_threads);
            std::thread::scope(|scope| {
                for (chunk_idx, (vx_chunk, vy_chunk)) in vel_x
                    .chunks_mut(chunk)
                    .zip(vel_y.chunks_mut(chunk))
                    .enumerate()
                {
                    let start = chunk_idx * chunk;
                    scope.spawn(move || {
                        for local_i in 0..vx_chunk.len() {
                            let i = start + local_i;
                            let x = px_ref[i];
                            let y = py_ref[i];
                            let mut vx = vx_chunk[local_i];
                            let mut vy = vy_chunk[local_i];

                            if cluster_mode {
                                vx += (ax_ref[i] - x) * gravity * 1.6 * alpha;
                                vy += (ay_ref[i] - y) * gravity * 1.6 * alpha;
                            } else {
                                vx -= x * gravity * alpha;
                                vy -= y * gravity * alpha;
                            }

                            let cx = (x * inv_cell).floor() as i32;
                            let cy = (y * inv_cell).floor() as i32;
                            let mut checked = 0usize;
                            for ox in -1..=1 {
                                for oy in -1..=1 {
                                    let h = (((cx + ox).wrapping_mul(73856093)
                                        ^ (cy + oy).wrapping_mul(19349663))
                                        as usize)
                                        & bucket_mask;
                                    let mut cur = heads_ref[h];
                                    while cur != usize::MAX && checked < 24 {
                                        if cur != i {
                                            let dx = x - px_ref[cur];
                                            let dy = y - py_ref[cur];
                                            let dist_sq = dx * dx + dy * dy;
                                            if dist_sq < cell_size * cell_size {
                                                let soft = dist_sq + 144.0;
                                                let inv_d = if dist_sq > 0.25 {
                                                    1.0 / dist_sq.sqrt()
                                                } else {
                                                    1.0
                                                };
                                                let f = (rep_strength / soft) * alpha;
                                                let ux = if dist_sq > 0.25 {
                                                    dx * inv_d
                                                } else {
                                                    ((i as f32) * 0.71 % TAU).cos()
                                                };
                                                let uy = if dist_sq > 0.25 {
                                                    dy * inv_d
                                                } else {
                                                    ((i as f32) * 0.71 % TAU).sin()
                                                };
                                                vx += ux * f;
                                                vy += uy * f;
                                                checked += 1;
                                            }
                                        }
                                        cur = next_ref[cur];
                                    }
                                }
                            }

                            vx_chunk[local_i] = vx;
                            vy_chunk[local_i] = vy;
                        }
                    });
                }
            });
        } else {
            for i in 0..n {
                let x = px_ref[i];
                let y = py_ref[i];
                if cluster_mode {
                    vel_x[i] += (ax_ref[i] - x) * gravity * 1.6 * alpha;
                    vel_y[i] += (ay_ref[i] - y) * gravity * 1.6 * alpha;
                } else {
                    vel_x[i] -= x * gravity * alpha;
                    vel_y[i] -= y * gravity * alpha;
                }

                let cx = (x * inv_cell).floor() as i32;
                let cy = (y * inv_cell).floor() as i32;
                let mut checked = 0usize;
                for ox in -1..=1 {
                    for oy in -1..=1 {
                        let h = (((cx + ox).wrapping_mul(73856093)
                            ^ (cy + oy).wrapping_mul(19349663))
                            as usize)
                            & bucket_mask;
                        let mut cur = heads_ref[h];
                        while cur != usize::MAX && checked < 24 {
                            if cur != i {
                                let dx = x - px_ref[cur];
                                let dy = y - py_ref[cur];
                                let dist_sq = dx * dx + dy * dy;
                                if dist_sq < cell_size * cell_size {
                                    let soft = dist_sq + 144.0;
                                    let f = (rep_strength / soft) * alpha;
                                    let inv_d = if dist_sq > 0.25 {
                                        1.0 / dist_sq.sqrt()
                                    } else {
                                        1.0
                                    };
                                    let ux = if dist_sq > 0.25 { dx * inv_d } else { 0.7 };
                                    let uy = if dist_sq > 0.25 { dy * inv_d } else { 0.7 };
                                    vel_x[i] += ux * f;
                                    vel_y[i] += uy * f;
                                    checked += 1;
                                }
                            }
                            cur = next_ref[cur];
                        }
                    }
                }
            }
        }

        // Apply edge spring forces.
        for edge in &edges {
            let s = edge.src;
            let t = edge.dst;
            let dx = pos_x[t] - pos_x[s];
            let dy = pos_y[t] - pos_y[s];
            let dist = (dx * dx + dy * dy).sqrt().max(1.0);
            let k = ((dist - edge.target_len) / dist) * edge.spring_k * alpha;
            let fx = dx * k;
            let fy = dy * k;
            vel_x[s] += fx * (1.0 - edge.bias);
            vel_y[s] += fy * (1.0 - edge.bias);
            vel_x[t] -= fx * edge.bias;
            vel_y[t] -= fy * edge.bias;
        }

        // Damp, clamp, and integrate positions.
        let max_speed_sq = max_speed * max_speed;
        for i in 0..n {
            let mut vx = vel_x[i] * damping;
            let mut vy = vel_y[i] * damping;
            let speed_sq = vx * vx + vy * vy;
            if speed_sq > max_speed_sq {
                let scale = max_speed / speed_sq.sqrt();
                vx *= scale;
                vy *= scale;
            }
            vel_x[i] = vx;
            vel_y[i] = vy;
            pos_x[i] += vx;
            pos_y[i] += vy;
        }
    }

    let mut out = Vec::with_capacity(n * 2);
    for i in 0..n {
        let x = if pos_x[i].is_finite() { pos_x[i] } else { 0.0 };
        let y = if pos_y[i].is_finite() { pos_y[i] } else { 0.0 };
        out.push(x);
        out.push(y);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_node(id: usize, community: usize, pagerank: f64, degree: usize) -> GraphNode {
        let rel = format!("n_{id:03}.md");
        GraphNode {
            id: rel.clone(),
            rel_path: Some(rel),
            label: format!("Node {id}"),
            kind: "note".to_string(),
            skill_slug: None,
            folder: format!("f_{}", id % 2),
            exists: true,
            degree,
            in_degree: degree,
            out_degree: degree,
            est_tokens: 100,
            pagerank,
            community_id: Some(community),
            community_label: None,
        }
    }

    #[test]
    fn layout_is_deterministic_finite_and_separates_clusters() {
        let nodes = vec![
            mk_node(0, 0, 0.25, 3),
            mk_node(1, 0, 0.15, 2),
            mk_node(2, 1, 0.25, 3),
            mk_node(3, 1, 0.15, 2),
            mk_node(4, 2, 0.05, 0), // isolated node
        ];
        let edges = vec![0, 1, 3, 2, 3, 3, 0, 2, 1];

        let run1 = compute_graph_layout(&nodes, &edges, false, 120);
        let run2 = compute_graph_layout(&nodes, &edges, false, 120);
        assert_eq!(run1.len(), nodes.len() * 2);
        assert_eq!(run1, run2);
        assert!(run1.iter().all(|v| v.is_finite()));

        let clustered = compute_graph_layout(&nodes, &edges, true, 120);
        assert_eq!(clustered.len(), nodes.len() * 2);
        assert!(clustered.iter().all(|v| v.is_finite()));
        assert_ne!(run1, clustered);

        let empty: Vec<GraphNode> = Vec::new();
        assert!(compute_graph_layout(&empty, &[], false, 0).is_empty());
    }
}
