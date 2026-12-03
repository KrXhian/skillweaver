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

use super::types::{GraphCommunitySummary, GraphNode};
use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};

const MAX_LABELED_COMMUNITIES: usize = 12;
const LEIDEN_MAX_LEVELS: usize = 12;

fn coalesce_undirected_adj(mut adj: Vec<Vec<(usize, f64)>>) -> Vec<Vec<(usize, f64)>> {
    for neighbors in &mut adj {
        if neighbors.len() <= 1 {
            continue;
        }
        neighbors.sort_unstable_by_key(|&(dst, _)| dst);
        let mut write_idx = 0usize;
        for read_idx in 0..neighbors.len() {
            let (dst, w) = neighbors[read_idx];
            if write_idx > 0 && neighbors[write_idx - 1].0 == dst {
                neighbors[write_idx - 1].1 += w;
            } else {
                neighbors[write_idx] = (dst, w);
                write_idx += 1;
            }
        }
        neighbors.truncate(write_idx);
    }
    adj
}

fn fast_local_move(
    cur_n: usize,
    adj: &[Vec<(usize, f64)>],
    k: &[f64],
    m2: f64,
    init_comm: &[usize],
) -> Vec<usize> {
    let mut comm = init_comm.to_vec();
    let mut sigma_tot = vec![0.0_f64; cur_n];
    let mut comm_size = vec![0usize; cur_n];
    let mut queue = VecDeque::with_capacity(cur_n);
    let mut in_queue = vec![false; cur_n];

    for u in 0..cur_n {
        if k[u] <= 0.0 && adj[u].is_empty() {
            continue;
        }
        let c = comm[u];
        sigma_tot[c] += k[u];
        comm_size[c] += 1;
        if k[u] > 0.0 && !adj[u].is_empty() {
            in_queue[u] = true;
            queue.push_back(u);
        }
    }

    let mut empty_comms: Vec<usize> = (0..cur_n).filter(|&c| comm_size[c] == 0).collect();
    let mut k_in = vec![0.0_f64; cur_n];
    let mut touched: Vec<usize> = Vec::new();
    let max_pops = cur_n.saturating_mul(25).max(1024);
    let mut pops = 0usize;

    while let Some(u) = queue.pop_front() {
        in_queue[u] = false;
        pops += 1;
        if pops > max_pops {
            break;
        }

        let k_u = k[u];
        if k_u <= 0.0 || adj[u].is_empty() {
            continue;
        }

        let old_c = comm[u];
        sigma_tot[old_c] -= k_u;
        comm_size[old_c] -= 1;
        comm[u] = usize::MAX;

        let mut old_k_in = 0.0_f64;
        for &(v, w) in &adj[u] {
            let c = comm[v];
            if c == usize::MAX {
                continue;
            }
            if c == old_c {
                old_k_in += w;
            }
            if k_in[c] == 0.0 {
                touched.push(c);
            }
            k_in[c] += w;
        }

        let ku_over_m2 = k_u / m2;
        let old_score = old_k_in - sigma_tot[old_c] * ku_over_m2;
        let mut best_c = old_c;
        let mut best_score = old_score;
        let mut want_empty = false;

        // Allow escaping a negative-gain community into an empty singleton (gain = 0.0).
        if comm_size[old_c] > 0 && 0.0 > best_score + 1e-12 {
            best_score = 0.0;
            want_empty = true;
        }

        for &c in &touched {
            let c_in = k_in[c];
            k_in[c] = 0.0;
            if c == old_c {
                continue;
            }
            let score = c_in - sigma_tot[c] * ku_over_m2;
            if score > old_score + 1e-12
                && (score > best_score + 1e-12
                    || ((score - best_score).abs() <= 1e-12 && (want_empty || c < best_c)))
            {
                best_score = score;
                best_c = c;
                want_empty = false;
            }
        }
        touched.clear();

        if want_empty {
            if let Some(empty_c) = empty_comms.pop() {
                best_c = empty_c;
            }
        }

        comm[u] = best_c;
        sigma_tot[best_c] += k_u;
        comm_size[best_c] += 1;

        if best_c != old_c {
            if comm_size[old_c] == 0 {
                empty_comms.push(old_c);
            }
            for &(v, _) in &adj[u] {
                if comm[v] != best_c && !in_queue[v] {
                    in_queue[v] = true;
                    queue.push_back(v);
                }
            }
        }
    }

    comm
}

fn refine_partition(
    cur_n: usize,
    adj: &[Vec<(usize, f64)>],
    k: &[f64],
    m2: f64,
    comm: &[usize],
    comm_remap: &[usize],
    num_parent_comms: usize,
) -> Vec<usize> {
    let mut refined: Vec<usize> = (0..cur_n).collect();
    let mut sub_vol = k.to_vec();
    let mut ref_size = vec![1usize; cur_n];

    let mut members_by_comm: Vec<Vec<usize>> = vec![Vec::new(); num_parent_comms];
    for u in 0..cur_n {
        if k[u] <= 0.0 && adj[u].is_empty() {
            continue;
        }
        let cid = comm_remap[comm[u]];
        if cid != usize::MAX {
            members_by_comm[cid].push(u);
        }
    }

    let mut in_s = vec![0u32; cur_n];
    let mut stamp = 0u32;
    let mut ext_in_s = vec![0.0_f64; cur_n];
    let mut sub_ext_in_s = vec![0.0_f64; cur_n];
    let mut k_in = vec![0.0_f64; cur_n];
    let mut touched: Vec<usize> = Vec::new();

    for members in members_by_comm {
        if members.len() < 2 {
            continue;
        }
        stamp += 1;
        let mut s_vol = 0.0_f64;
        for &u in &members {
            in_s[u] = stamp;
            s_vol += k[u];
        }

        for &u in &members {
            let ext: f64 = adj[u]
                .iter()
                .filter(|&&(v, _)| in_s[v] == stamp)
                .map(|&(_, w)| w)
                .sum();
            ext_in_s[u] = ext;
            sub_ext_in_s[u] = ext;
        }

        for &u in &members {
            if refined[u] != u || ref_size[u] != 1 {
                continue;
            }
            if ext_in_s[u] <= 0.0 || ext_in_s[u] + 1e-12 < (k[u] * (s_vol - k[u])) / m2 {
                continue;
            }

            for &(v, w) in &adj[u] {
                if in_s[v] != stamp {
                    continue;
                }
                let r = refined[v];
                if k_in[r] == 0.0 {
                    touched.push(r);
                }
                k_in[r] += w;
            }

            let mut best_r = usize::MAX;
            let mut best_gain = 1e-12_f64;
            let mut best_k_in = 0.0_f64;

            for &r in &touched {
                let c_in = k_in[r];
                k_in[r] = 0.0;
                if r == u {
                    continue;
                }
                if sub_ext_in_s[r] + 1e-12 < (sub_vol[r] * (s_vol - sub_vol[r])) / m2 {
                    continue;
                }
                let gain = c_in - (k[u] * sub_vol[r]) / m2;
                if gain > best_gain + 1e-12
                    || (gain > 1e-12 && (gain - best_gain).abs() <= 1e-12 && r < best_r)
                {
                    best_gain = gain;
                    best_r = r;
                    best_k_in = c_in;
                }
            }
            touched.clear();

            if best_r != usize::MAX {
                refined[u] = best_r;
                ref_size[u] = 0;
                ref_size[best_r] += 1;
                sub_vol[best_r] += k[u];
                sub_vol[u] = 0.0;
                sub_ext_in_s[best_r] =
                    (sub_ext_in_s[best_r] + ext_in_s[u] - 2.0 * best_k_in).max(0.0);
            }
        }
    }

    refined
}

fn split_disconnected_communities(
    orig_adj: &[Vec<(usize, f64)>],
    has_links: &[bool],
    orig_comm: &mut [usize],
) {
    let n = has_links.len();
    let mut visited = vec![false; n];
    let mut queue = VecDeque::new();
    let mut component = Vec::new();
    let mut next_cid = 0usize;

    for start in 0..n {
        if !has_links[start] || visited[start] {
            continue;
        }
        let target_c = orig_comm[start];
        visited[start] = true;
        queue.push_back(start);
        component.clear();

        while let Some(u) = queue.pop_front() {
            component.push(u);
            for &(v, _) in &orig_adj[u] {
                if has_links[v] && !visited[v] && orig_comm[v] == target_c {
                    visited[v] = true;
                    queue.push_back(v);
                }
            }
        }

        for &u in &component {
            orig_comm[u] = next_cid;
        }
        next_cid += 1;
    }
}

pub(super) fn compute_weighted_leiden(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
) -> Vec<Option<usize>> {
    if node_count < 2 || directed_edges.is_empty() {
        return vec![None; node_count];
    }

    let mut adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); node_count];
    let mut k: Vec<f64> = vec![0.0; node_count];
    let mut m2 = 0.0_f64;

    for &(src, dst, weight) in directed_edges {
        if src >= node_count || dst >= node_count || src == dst || weight == 0 {
            continue;
        }
        let w = weight as f64;
        adj[src].push((dst, w));
        adj[dst].push((src, w));
        k[src] += w;
        k[dst] += w;
        m2 += 2.0 * w;
    }

    if m2 <= 0.0 {
        return vec![None; node_count];
    }

    adj = coalesce_undirected_adj(adj);
    let orig_adj = adj.clone();
    let has_links: Vec<bool> = k.iter().map(|&deg| deg > 0.0).collect();
    let mut orig_comm: Vec<usize> = (0..node_count).collect();
    let mut cur_n = node_count;
    let mut init_comm: Vec<usize> = (0..cur_n).collect();

    for level in 0..LEIDEN_MAX_LEVELS {
        let comm = fast_local_move(cur_n, &adj, &k, m2, &init_comm);

        let mut comm_remap = vec![usize::MAX; cur_n];
        let mut num_parent_comms = 0usize;
        let mut linked_count = 0usize;
        for u in 0..cur_n {
            if k[u] <= 0.0 && adj[u].is_empty() {
                continue;
            }
            linked_count += 1;
            let c = comm[u];
            if comm_remap[c] == usize::MAX {
                comm_remap[c] = num_parent_comms;
                num_parent_comms += 1;
            }
        }

        if num_parent_comms == 0 || num_parent_comms == linked_count {
            for oc in &mut orig_comm {
                if *oc < cur_n {
                    let mapped = comm_remap[comm[*oc]];
                    if mapped != usize::MAX {
                        *oc = mapped;
                    }
                }
            }
            break;
        }

        let refined = refine_partition(cur_n, &adj, &k, m2, &comm, &comm_remap, num_parent_comms);

        let mut ref_remap = vec![usize::MAX; cur_n];
        let mut next_n = 0usize;
        for u in 0..cur_n {
            if k[u] <= 0.0 && adj[u].is_empty() {
                continue;
            }
            let r = refined[u];
            if ref_remap[r] == usize::MAX {
                ref_remap[r] = next_n;
                next_n += 1;
            }
        }

        if next_n == 0 || next_n >= cur_n || level + 1 == LEIDEN_MAX_LEVELS {
            for oc in &mut orig_comm {
                if *oc < cur_n {
                    let mapped = comm_remap[comm[*oc]];
                    if mapped != usize::MAX {
                        *oc = mapped;
                    }
                }
            }
            break;
        }

        for oc in &mut orig_comm {
            if *oc < cur_n {
                let mapped = ref_remap[refined[*oc]];
                if mapped != usize::MAX {
                    *oc = mapped;
                }
            }
        }

        if next_n == 1 {
            break;
        }

        let mut next_adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); next_n];
        let mut next_k: Vec<f64> = vec![0.0; next_n];
        let mut next_init_comm: Vec<usize> = vec![0; next_n];
        for u in 0..cur_n {
            let ru = ref_remap[refined[u]];
            if ru == usize::MAX {
                continue;
            }
            next_k[ru] += k[u];
            next_init_comm[ru] = comm_remap[comm[u]];
            for &(v, w) in &adj[u] {
                let rv = ref_remap[refined[v]];
                if ru != rv && rv != usize::MAX {
                    next_adj[ru].push((rv, w));
                }
            }
        }

        adj = coalesce_undirected_adj(next_adj);
        k = next_k;
        cur_n = next_n;
        init_comm = next_init_comm;
    }

    split_disconnected_communities(&orig_adj, &has_links, &mut orig_comm);

    has_links
        .into_iter()
        .enumerate()
        .map(|(idx, linked)| linked.then(|| orig_comm[idx]))
        .collect()
}

#[cfg(test)]
pub(super) fn compute_modularity(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
    communities: &[Option<usize>],
) -> f64 {
    if node_count == 0 || directed_edges.is_empty() || communities.len() != node_count {
        return 0.0;
    }
    let mut k = vec![0.0_f64; node_count];
    let mut m2 = 0.0_f64;
    let mut internal_2e: HashMap<usize, f64> = HashMap::new();
    for &(src, dst, weight) in directed_edges {
        if src >= node_count || dst >= node_count || src == dst || weight == 0 {
            continue;
        }
        let w = weight as f64;
        k[src] += w;
        k[dst] += w;
        m2 += 2.0 * w;
        if let (Some(ca), Some(cb)) = (communities[src], communities[dst]) {
            if ca == cb {
                *internal_2e.entry(ca).or_insert(0.0) += 2.0 * w;
            }
        }
    }
    if m2 <= 0.0 {
        return 0.0;
    }
    let mut sigma_tot: HashMap<usize, f64> = HashMap::new();
    for (u, &c_opt) in communities.iter().enumerate() {
        if let Some(c) = c_opt {
            *sigma_tot.entry(c).or_insert(0.0) += k[u];
        }
    }
    let mut q = 0.0_f64;
    for (c, tot) in sigma_tot {
        let e_in = internal_2e.get(&c).copied().unwrap_or(0.0);
        q += (e_in / m2) - (tot / m2).powi(2);
    }
    q
}

#[cfg(test)]
pub(super) fn all_communities_connected(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
    communities: &[Option<usize>],
) -> bool {
    if communities.len() != node_count {
        return false;
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); node_count];
    for &(src, dst, weight) in directed_edges {
        if src < node_count && dst < node_count && src != dst && weight > 0 {
            adj[src].push(dst);
            adj[dst].push(src);
        }
    }
    let mut members_by_comm: HashMap<usize, Vec<usize>> = HashMap::new();
    for (u, &c_opt) in communities.iter().enumerate() {
        if let Some(c) = c_opt {
            members_by_comm.entry(c).or_default().push(u);
        }
    }
    let mut visited = vec![false; node_count];
    let mut queue = VecDeque::new();
    for (c, members) in members_by_comm {
        if members.len() <= 1 {
            continue;
        }
        let start = members[0];
        visited[start] = true;
        queue.push_back(start);
        let mut seen = 0usize;
        while let Some(u) = queue.pop_front() {
            seen += 1;
            for &v in &adj[u] {
                if !visited[v] && communities[v] == Some(c) {
                    visited[v] = true;
                    queue.push_back(v);
                }
            }
        }
        if seen != members.len() {
            return false;
        }
    }
    true
}

pub(super) fn assign_top_communities(
    nodes: &mut [GraphNode],
    edge_pairs: &[(usize, usize, usize)],
) -> Vec<GraphCommunitySummary> {
    let raw_comm = compute_weighted_leiden(nodes.len(), edge_pairs);
    let mut members_by_raw: HashMap<usize, Vec<usize>> = HashMap::new();
    for (idx, c_opt) in raw_comm.into_iter().enumerate() {
        if let Some(raw_id) = c_opt {
            members_by_raw.entry(raw_id).or_default().push(idx);
        }
    }

    let mut candidate_groups: Vec<(usize, usize, f64, usize, Vec<usize>)> = members_by_raw
        .into_values()
        .filter(|m| m.len() >= 2)
        .map(|members| {
            let existing_count = members.iter().filter(|&&idx| nodes[idx].exists).count();
            let pr_sum: f64 = members.iter().map(|&idx| nodes[idx].pagerank).sum();
            let min_idx = *members.iter().min().unwrap_or(&usize::MAX);
            let total = members.len();
            (existing_count, total, pr_sum, min_idx, members)
        })
        .collect();

    candidate_groups.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.2.partial_cmp(&a.2).unwrap_or(Ordering::Equal))
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.3.cmp(&b.3))
    });
    candidate_groups.truncate(MAX_LABELED_COMMUNITIES);

    let mut assigned_comm: Vec<Option<usize>> = vec![None; nodes.len()];
    let mut labels_by_id: Vec<String> = Vec::with_capacity(candidate_groups.len());
    let mut hubs_by_id: Vec<Vec<String>> = Vec::with_capacity(candidate_groups.len());
    let mut counts_by_id: Vec<(usize, usize)> = Vec::with_capacity(candidate_groups.len());

    for (cid, (_, total, _, _, mut members)) in candidate_groups.into_iter().enumerate() {
        members.sort_by(|&a, &b| {
            nodes[b]
                .exists
                .cmp(&nodes[a].exists)
                .then_with(|| {
                    nodes[b]
                        .pagerank
                        .partial_cmp(&nodes[a].pagerank)
                        .unwrap_or(Ordering::Equal)
                })
                .then_with(|| nodes[b].degree.cmp(&nodes[a].degree))
                .then_with(|| nodes[a].id.cmp(&nodes[b].id))
        });

        let label = members
            .first()
            .map(|&idx| nodes[idx].label.clone())
            .filter(|l| !l.trim().is_empty())
            .unwrap_or_else(|| format!("Topic {}", cid + 1));

        let top_hubs: Vec<String> = members
            .iter()
            .filter(|&&idx| nodes[idx].exists)
            .take(5)
            .map(|&idx| {
                nodes[idx]
                    .rel_path
                    .clone()
                    .unwrap_or_else(|| nodes[idx].label.clone())
            })
            .collect();
        let existing_count = members.iter().filter(|&&idx| nodes[idx].exists).count();

        for &idx in &members {
            assigned_comm[idx] = Some(cid);
            nodes[idx].community_id = Some(cid);
            nodes[idx].community_label = Some(label.clone());
        }

        labels_by_id.push(label);
        hubs_by_id.push(top_hubs);
        counts_by_id.push((total, existing_count));
    }

    let c_len = labels_by_id.len();
    let mut bridge_weights: Vec<HashMap<usize, usize>> = vec![HashMap::new(); c_len];
    for &(src, dst, w) in edge_pairs {
        if let (Some(ca), Some(cb)) = (assigned_comm[src], assigned_comm[dst]) {
            if ca != cb {
                *bridge_weights[ca].entry(cb).or_insert(0) += w;
                *bridge_weights[cb].entry(ca).or_insert(0) += w;
            }
        }
    }

    (0..c_len)
        .map(|cid| {
            let mut bridges: Vec<(usize, usize)> = bridge_weights[cid]
                .iter()
                .map(|(&other, &w)| (other, w))
                .collect();
            bridges.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let bridge_communities = bridges
                .into_iter()
                .take(5)
                .map(|(other, _)| other)
                .collect();
            let (node_count, existing_count) = counts_by_id[cid];
            GraphCommunitySummary {
                id: cid,
                label: labels_by_id[cid].clone(),
                node_count,
                existing_count,
                top_hubs: hubs_by_id[cid].clone(),
                bridge_communities,
            }
        })
        .collect()
}
