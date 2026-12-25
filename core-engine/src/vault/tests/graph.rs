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

use super::super::community::{
    all_communities_connected, compute_modularity, compute_weighted_leiden,
};
use super::super::graph::{compute_weighted_authority, compute_weighted_pagerank};
use super::super::*;
use super::temp_vault;
use std::collections::HashSet;
use std::fmt::Write as _;
use std::fs;

#[test]
fn build_vault_graph_links_existing_and_unresolved_notes() {
    let root = temp_vault("graph");
    create_folder(&root, "sub").unwrap();
    create_note(&root, "alpha").unwrap();
    create_note(&root, "sub/beta").unwrap();
    create_note(&root, "orphan").unwrap();

    write_note(
        &root,
        "alpha.md",
        "Links to [[sub/beta]], [[sub/beta#Heading]], and [[Missing Note]].\n",
    )
    .unwrap();
    write_note(&root, "sub/beta.md", "Back to [[alpha]].\n").unwrap();

    let graph = build_vault_graph(&root).unwrap();
    assert_eq!(graph.nodes.len(), 4);
    assert_eq!(graph.edges.len(), 3);

    let alpha = graph.nodes.iter().find(|n| n.id == "alpha.md").unwrap();
    assert!(alpha.exists);
    assert_eq!(alpha.degree, 3);

    let orphan = graph.nodes.iter().find(|n| n.id == "orphan.md").unwrap();
    assert_eq!(orphan.degree, 0);

    let ghost = graph
        .nodes
        .iter()
        .find(|n| !n.exists && n.label == "Missing Note")
        .unwrap();
    assert_eq!(ghost.degree, 1);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn build_vault_graph_classifies_skills_degrees_and_tokens() {
    let root = temp_vault("graph_rich");
    create_folder(&root, "skills/docs-reviewer").unwrap();
    create_note(&root, "hero").unwrap();

    write_note(
        &root,
        "hero.md",
        "# Hero\n\nUses [[skills/docs-reviewer/SKILL]] and [[Future Feature]].\n",
    )
    .unwrap();
    write_note(
        &root,
        "skills/docs-reviewer/SKILL.md",
        "---\nname: Docs Reviewer\ndescription: Audits docs cleanly\n---\n\nCheck [[hero]].\n",
    )
    .unwrap();

    let graph = build_vault_graph(&root).unwrap();
    let hero = graph.nodes.iter().find(|n| n.id == "hero.md").unwrap();
    assert_eq!(hero.kind, "note");
    assert_eq!(hero.out_degree, 2);
    assert_eq!(hero.in_degree, 1);
    assert_eq!(hero.degree, 3);
    assert!(hero.est_tokens > 0);

    let skill = graph
        .nodes
        .iter()
        .find(|n| n.id == "skills/docs-reviewer/SKILL.md")
        .unwrap();
    assert_eq!(skill.kind, "skill");
    assert_eq!(skill.label, "@docs-reviewer");
    assert_eq!(skill.skill_slug.as_deref(), Some("docs-reviewer"));
    assert_eq!(skill.folder, "skills");
    assert_eq!(skill.in_degree, 1);
    assert_eq!(skill.out_degree, 1);
    assert_eq!(skill.degree, 2);
    assert!(skill.est_tokens > 0);

    let ghost = graph
        .nodes
        .iter()
        .find(|n| n.kind == "ghost" && n.label == "Future Feature")
        .unwrap();
    assert!(!ghost.exists);
    assert_eq!(ghost.in_degree, 1);
    assert_eq!(ghost.out_degree, 0);
    assert_eq!(ghost.est_tokens, 0);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn build_vault_graph_counts_repeated_citation_weights() {
    let root = temp_vault("graph_weights");
    create_note(&root, "hub").unwrap();
    create_note(&root, "detail").unwrap();

    write_note(
        &root,
        "hub.md",
        "# Hub\n\nFirst [[detail]], again [[detail#Section]], and [[detail|Custom Alias]].\n",
    )
    .unwrap();
    write_note(&root, "detail.md", "# Detail\n\nSingle link to [[hub]].\n").unwrap();

    let graph = build_vault_graph(&root).unwrap();
    let hub = graph.nodes.iter().find(|n| n.id == "hub.md").unwrap();
    assert_eq!(hub.out_degree, 1);
    assert_eq!(hub.in_degree, 1);

    let forward = graph
        .edges
        .iter()
        .find(|e| e.source == "hub.md" && e.target == "detail.md")
        .unwrap();
    assert_eq!(forward.weight, 3);

    let reverse = graph
        .edges
        .iter()
        .find(|e| e.source == "detail.md" && e.target == "hub.md")
        .unwrap();
    assert_eq!(reverse.weight, 1);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn large_vault_backlinks_and_graph_scale_cleanly() {
    let root = temp_vault("large_scale");
    fs::write(root.join("hub.md"), "# Hub\n\nCentral note.\n").unwrap();

    for folder_idx in 0..10 {
        let folder_name = format!("sec-{folder_idx:02}");
        fs::create_dir_all(root.join(&folder_name)).unwrap();
    }

    // 249 satellite notes + hub = 250 notes total, ~1,000 wikilinks.
    for i in 0..249usize {
        let folder_idx = i % 10;
        let next_i = (i + 1) % 249;
        let cross_folder = (i + 7) % 10;
        let rel = format!("sec-{folder_idx:02}/note-{i:03}.md");
        let content = format!(
            "# Note {i}\n\nLinks: [[hub]], [[note-{next_i:03}]], [[sec-{cross_folder:02}/note-{next_i:03}]], [[Shared Ghost]].\n"
        );
        fs::write(root.join(&rel), content).unwrap();
    }

    let graph = build_vault_graph(&root).unwrap();
    assert_eq!(graph.nodes.len(), 251);
    assert!(graph
        .nodes
        .iter()
        .any(|n| !n.exists && n.label == "Shared Ghost"));

    let backlinks = find_backlinks(&root, "hub.md").unwrap();
    assert_eq!(backlinks.len(), 249);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn build_vault_graph_computes_citation_weighted_pagerank() {
    let root = temp_vault("graph_pagerank");
    for name in [
        "feeder1",
        "feeder2",
        "important_hub",
        "endorsed_by_hub",
        "leaf_endorser",
        "endorsed_by_leaf",
        "weighted_source",
        "heavy_target",
        "light_target",
    ] {
        create_note(&root, name).unwrap();
    }

    write_note(&root, "feeder1.md", "Points to [[important_hub]].\n").unwrap();
    write_note(&root, "feeder2.md", "Also points to [[important_hub]].\n").unwrap();
    write_note(&root, "important_hub.md", "Endorses [[endorsed_by_hub]].\n").unwrap();
    write_note(
        &root,
        "leaf_endorser.md",
        "Endorses [[endorsed_by_leaf]].\n",
    )
    .unwrap();
    write_note(
        &root,
        "weighted_source.md",
        "Cites [[heavy_target]] [[heavy_target]] [[heavy_target]] [[heavy_target]] [[heavy_target]] and [[light_target]].\n",
    )
    .unwrap();

    let graph = build_vault_graph(&root).unwrap();
    let rank_of = |id: &str| graph.nodes.iter().find(|n| n.id == id).unwrap().pagerank;

    let total_rank: f64 = graph.nodes.iter().map(|n| n.pagerank).sum();
    assert!((total_rank - 1.0).abs() < 1e-4);

    assert!(rank_of("important_hub.md") > rank_of("feeder1.md"));
    assert!(rank_of("heavy_target.md") > rank_of("light_target.md"));
    assert!(rank_of("endorsed_by_hub.md") > rank_of("endorsed_by_leaf.md"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn search_vault_boosts_high_pagerank_hub_on_equal_matches() {
    let root = temp_vault("search_pagerank");
    for name in ["alpha-hub", "alpha-leaf", "ref1", "ref2", "ref3"] {
        create_note(&root, name).unwrap();
    }

    let shared_body = "# Overview\n\nProtocol pipeline notes.\n";
    write_note(&root, "alpha-hub.md", shared_body).unwrap();
    write_note(&root, "alpha-leaf.md", shared_body).unwrap();
    write_note(&root, "ref1.md", "See [[alpha-hub]].\n").unwrap();
    write_note(&root, "ref2.md", "See [[alpha-hub]].\n").unwrap();
    write_note(&root, "ref3.md", "See [[alpha-hub]].\n").unwrap();

    let hits = search_vault(&root, "Protocol pipeline", None, 4).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].rel_path, "alpha-hub.md");
    assert_eq!(hits[1].rel_path, "alpha-leaf.md");
    assert!(hits[0].pagerank > hits[1].pagerank);
    assert!(hits[0].score > hits[1].score);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pagerank_scales_to_10k_nodes_and_50k_edges() {
    let node_count = 10_000usize;
    let hub_count = 50usize;
    let mut edges = Vec::with_capacity(node_count * 5);

    for src in 0..node_count {
        // Two heavy hub links + three local cluster links per note (~50,000 directed edges)
        let hub_a = (src * 7) % hub_count;
        let hub_b = (src * 13 + 3) % hub_count;
        if src != hub_a {
            edges.push((src, hub_a, 2));
        }
        if src != hub_b && hub_b != hub_a {
            edges.push((src, hub_b, 1));
        }
        for offset in [1usize, 7, 31] {
            let dst = (src + offset) % node_count;
            if dst != src && dst != hub_a && dst != hub_b {
                edges.push((src, dst, 1));
            }
        }
    }

    let t0 = std::time::Instant::now();
    let ranks = compute_weighted_pagerank(node_count, &edges);
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    assert_eq!(ranks.len(), node_count);
    let sum: f64 = ranks.iter().sum();
    assert!(
        (sum - 1.0).abs() < 0.02,
        "expected rank sum ~1.0, got {sum}"
    );
    let top_hub_rank = ranks[..hub_count].iter().copied().fold(0.0_f64, f64::max);
    let leaf_rank = ranks[9500];
    assert!(
        top_hub_rank > leaf_rank * 5.0,
        "hub ({top_hub_rank}) should dwarf leaf ({leaf_rank})"
    );
    eprintln!(
        "BENCH pagerank_in_memory: {node_count} nodes, {} edges -> {:.2} ms",
        edges.len(),
        elapsed_ms
    );
}

#[test]
fn graph_neighborhood_walks_two_hops_with_weights_anchors_and_token_budget() {
    let root = temp_vault("neighborhood");
    create_note(&root, "center").unwrap();
    create_note(&root, "hop1_heavy").unwrap();
    create_note(&root, "hop1_light").unwrap();
    create_note(&root, "hop2_target").unwrap();
    create_note(&root, "huge_neighbor").unwrap();

    write_note(
        &root,
        "center.md",
        "\
# Core
Primary link to [[hop1_heavy]] and again [[hop1_heavy]]. ^c100

Also mentions [[hop1_light]] and [[huge_neighbor]].
",
    )
    .unwrap();
    write_note(
        &root,
        "hop1_heavy.md",
        "\
# Heavy
Reciprocal [[center]].

## Subservice
Points to [[hop2_target]]. ^h2ref
",
    )
    .unwrap();
    write_note(&root, "hop1_light.md", "# Light\n\nShort neighbor note.\n").unwrap();
    write_note(&root, "hop2_target.md", "# Hop Two\n\nSecond hop detail.\n").unwrap();
    write_note(
        &root,
        "huge_neighbor.md",
        &format!("# Huge\n\n{}\n", "word ".repeat(600)),
    )
    .unwrap();

    let res = build_graph_neighborhood(&root, "center", 2, 2000, 10)
        .unwrap()
        .unwrap();
    assert_eq!(res.center.rel_path, "center.md");
    assert_eq!(res.depth, 2);
    assert_eq!(res.budget_used_tokens, 80 * res.neighbors.len());
    assert_eq!(res.status, "ok");

    assert_eq!(res.neighbors[0].rank, 1);
    assert_eq!(res.neighbors[0].rel_path, "hop1_heavy.md");
    assert_eq!(res.neighbors[0].hop, 1);
    assert_eq!(res.neighbors[0].direction, "bidirectional");
    assert_eq!(res.neighbors[0].edge_weight, 3);
    assert!(res.neighbors[0]
        .link_anchors
        .iter()
        .any(|a| a.target_ref == "center#^c100"));
    for (idx, nbr) in res.neighbors.iter().enumerate() {
        assert_eq!(nbr.rank, idx + 1);
    }

    let hop2 = res
        .neighbors
        .iter()
        .find(|n| n.rel_path == "hop2_target.md")
        .expect("hop2_target should fit within remaining budget");
    assert_eq!(hop2.hop, 2);
    assert!(hop2
        .link_anchors
        .iter()
        .any(|a| a.target_ref == "hop1_heavy#^h2ref"));
    let tight = build_graph_neighborhood(&root, "center", 2, 100, 10)
        .unwrap()
        .unwrap();
    assert_eq!(tight.neighbors.len(), 1);
    assert_eq!(tight.budget_used_tokens, 80);
    assert_eq!(tight.status, "truncated");
    assert_eq!(tight.truncated_reason.as_deref(), Some("max_tokens"));

    // Highest-weight incoming neighbor gets rank 1 and direction == "incoming".
    create_note(&root, "in_heavy").unwrap();
    write_note(
        &root,
        "in_heavy.md",
        "[[center]] [[center]] [[center]] [[center]] [[center]]\n",
    )
    .unwrap();
    let res_in = build_graph_neighborhood(&root, "center", 1, 2000, 10)
        .unwrap()
        .unwrap();
    assert_eq!(res_in.neighbors[0].rank, 1);
    assert_eq!(res_in.neighbors[0].rel_path, "in_heavy.md");
    assert_eq!(res_in.neighbors[0].direction, "incoming");
    assert_eq!(res_in.neighbors[0].edge_weight, 5);
    for (idx, nbr) in res_in.neighbors.iter().enumerate() {
        assert_eq!(nbr.rank, idx + 1);
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn search_vault_supports_target_ref_folder_and_center_seeding() {
    let root = temp_vault("search_opts");
    create_note(&root, "a/global_hub").unwrap();
    create_note(&root, "b/local_focus").unwrap();
    create_note(&root, "b/neighbor").unwrap();

    // Give global_hub many incoming links from a/
    for i in 0..5 {
        let p = format!("a/caller_{i}");
        create_note(&root, &p).unwrap();
        write_note(&root, &format!("{p}.md"), "Ref [[global_hub]].\n").unwrap();
    }
    write_note(
        &root,
        "a/global_hub.md",
        "# Global Hub\n\n## Retry Logic\nPipeline details here.\n",
    )
    .unwrap();
    write_note(
        &root,
        "b/local_focus.md",
        "# Focus\n\nClosely cites [[neighbor]] and [[neighbor]].\n",
    )
    .unwrap();
    write_note(
        &root,
        "b/neighbor.md",
        "# Local Target\n\n## Retry Logic\nPipeline details here. ^rtry1\n",
    )
    .unwrap();

    // Folder filter restricts results to b/
    let b_hits = search_vault_with_options(
        &root,
        "pipeline",
        SearchVaultOptions {
            exclude_rel: None,
            folder: Some("b"),
            center: None,
            max_files: 10,
        },
    )
    .unwrap();
    assert_eq!(b_hits.len(), 1);
    assert_eq!(b_hits[0].rank, 1);
    assert_eq!(b_hits[0].rel_path, "b/neighbor.md");
    assert_eq!(b_hits[0].target_ref.as_deref(), Some("b/neighbor#^rtry1"));
    assert!(b_hits[0].est_tokens > 0);

    // Center seeding elevates b/neighbor above unlinked a/global_hub when score would tie
    let seeded = search_vault_with_options(
        &root,
        "pipeline",
        SearchVaultOptions {
            exclude_rel: None,
            folder: None,
            center: Some("b/local_focus.md"),
            max_files: 5,
        },
    )
    .unwrap();
    assert!(seeded.len() >= 2);
    let neighbor = seeded
        .iter()
        .find(|hit| hit.rel_path == "b/neighbor.md")
        .unwrap();
    let hub = seeded
        .iter()
        .find(|hit| hit.rel_path == "a/global_hub.md")
        .unwrap();
    assert!(neighbor.pagerank > hub.pagerank);
    if neighbor.score == hub.score {
        assert_eq!(seeded[0].rel_path, "b/neighbor.md");
    }
    for (idx, hit) in seeded.iter().enumerate() {
        assert_eq!(hit.rank, idx + 1);
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn list_notes_paginated_and_cap_vault_graph_work_cleanly() {
    let root = temp_vault("paginate_cap");
    create_note(&root, "one/a").unwrap();
    create_note(&root, "one/b").unwrap();
    create_note(&root, "two/c").unwrap();
    write_note(&root, "one/a.md", "Links [[b]] and [[two/c]].\n").unwrap();
    write_note(&root, "one/b.md", "Links [[a]].\n").unwrap();
    write_note(&root, "two/c.md", "Leaf.\n").unwrap();

    let p1 = list_notes_paginated(&root, None, 2, None).unwrap();
    assert_eq!(p1.total, 3);
    assert_eq!(p1.notes.len(), 2);
    assert_eq!(p1.next_cursor.as_deref(), Some("2"));
    assert_eq!(p1.notes[0].out_degree, 2);
    assert_eq!(p1.notes[0].in_degree, 1);

    let p2 = list_notes_paginated(&root, None, 2, p1.next_cursor.as_deref()).unwrap();
    assert_eq!(p2.notes.len(), 1);
    assert!(p2.next_cursor.is_none());

    let filtered = list_notes_paginated(&root, Some("one"), 10, None).unwrap();
    assert_eq!(filtered.total, 2);
    assert!(filtered.notes.iter().all(|n| n.folder == "one"));

    let graph = build_vault_graph(&root).unwrap();
    let capped = cap_vault_graph(graph, 2);
    assert_eq!(capped.nodes.len(), 2);
    assert_eq!(capped.total_nodes, 3);
    assert!(capped.truncated);
    assert!(capped
        .edges
        .iter()
        .all(|e| capped.nodes.iter().any(|n| n.id == e.source)
            && capped.nodes.iter().any(|n| n.id == e.target)));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn versioned_vault_graph_skips_unchanged_generation_and_updates_after_edit() {
    let root = temp_vault("versioned_graph");
    create_note(&root, "alpha").unwrap();
    create_note(&root, "beta").unwrap();
    write_note(&root, "alpha.md", "Links [[beta]].\n").unwrap();
    write_note(&root, "beta.md", "# Beta\n").unwrap();

    let _ = snapshot_vault_with_known(&root, None).unwrap();
    set_vault_watcher_active(&root, true);

    let first = build_vault_graph_if_changed(&root, None).unwrap();
    assert!(!first.unchanged);
    assert_eq!(first.nodes.as_ref().unwrap().len(), 2);
    assert_eq!(first.edges.as_ref().unwrap().len(), 1);

    let second = build_vault_graph_if_changed(&root, Some(first.generation)).unwrap();
    assert!(second.unchanged);
    assert!(second.nodes.is_none());
    assert!(second.edges.is_none());

    write_note(&root, "beta.md", "Back to [[alpha]].\n").unwrap();
    let third = build_vault_graph_if_changed(&root, Some(first.generation)).unwrap();
    assert!(!third.unchanged);
    assert_ne!(third.generation, first.generation);
    assert_eq!(third.edges.as_ref().unwrap().len(), 2);

    set_vault_watcher_active(&root, false);
    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn leiden_separates_citation_weighted_cliques_and_reports_bridges() {
    let root = temp_vault("leiden_clusters");
    for name in ["a1", "a2", "a3", "a4", "b1", "b2", "b3", "b4", "orphan"] {
        create_note(&root, name).unwrap();
    }
    // Dense weighted clique A (centered on a1)
    write_note(&root, "a1.md", "[[a2]] [[a3]] [[a4]] [[b1]]\n").unwrap();
    write_note(&root, "a2.md", "[[a1]] [[a1]] [[a3]] [[a4]]\n").unwrap();
    write_note(&root, "a3.md", "[[a1]] [[a1]] [[a2]] [[a4]]\n").unwrap();
    write_note(&root, "a4.md", "[[a1]] [[a2]] [[a3]]\n").unwrap();

    // Dense weighted clique B (centered on b1), linked to A by a single bridge edge
    write_note(&root, "b1.md", "[[b2]] [[b3]] [[b4]] [[a1]]\n").unwrap();
    write_note(&root, "b2.md", "[[b1]] [[b1]] [[b3]] [[b4]]\n").unwrap();
    write_note(&root, "b3.md", "[[b1]] [[b1]] [[b2]] [[b4]]\n").unwrap();
    write_note(&root, "b4.md", "[[b1]] [[b2]] [[b3]]\n").unwrap();

    write_note(&root, "orphan.md", "# Isolated\nNo links.\n").unwrap();

    let graph = build_vault_graph(&root).unwrap();
    assert_eq!(graph.communities.len(), 2);

    let a1 = graph.nodes.iter().find(|n| n.id == "a1.md").unwrap();
    let a2 = graph.nodes.iter().find(|n| n.id == "a2.md").unwrap();
    let b1 = graph.nodes.iter().find(|n| n.id == "b1.md").unwrap();
    let b2 = graph.nodes.iter().find(|n| n.id == "b2.md").unwrap();
    let orphan = graph.nodes.iter().find(|n| n.id == "orphan.md").unwrap();

    assert!(a1.community_id.is_some());
    assert_eq!(a1.community_id, a2.community_id);
    assert!(b1.community_id.is_some());
    assert_eq!(b1.community_id, b2.community_id);
    assert_ne!(a1.community_id, b1.community_id);
    assert!(orphan.community_id.is_none());

    assert!(graph.communities.iter().all(|c| !c.label.is_empty()
        && !c.top_hubs.is_empty()
        && !c.bridge_communities.is_empty()));

    let capped = cap_vault_graph(graph, 4);
    assert_eq!(capped.communities.len(), 2);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pagerank_matches_exact_analytical_and_networkx_references() {
    // 1. Symmetric directed 4-cycle -> exact uniform stationary distribution (0.25 each).
    let cycle = vec![(0, 1, 1), (1, 2, 1), (2, 3, 1), (3, 0, 1)];
    let cycle_ranks = compute_weighted_pagerank(4, &cycle);
    assert!((cycle_ranks.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    for (idx, &r) in cycle_ranks.iter().enumerate() {
        assert!(
            (r - 0.25).abs() < 1e-5,
            "4-cycle node {idx} expected 0.25, got {r}"
        );
    }

    // 2. Dangling sink chain 0 -> 1 -> 2 (alpha=0.85, uniform dangling redistribution).
    let chain = vec![(0, 1, 1), (1, 2, 1)];
    let chain_ranks = compute_weighted_pagerank(3, &chain);
    let expected_chain = [0.184417_f64, 0.341171, 0.474412];
    assert!((chain_ranks.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    for (idx, (&got, &exp)) in chain_ranks.iter().zip(expected_chain.iter()).enumerate() {
        assert!(
            (got - exp).abs() < 1e-5,
            "chain node {idx} expected {exp}, got {got}"
        );
    }

    // 3. Asymmetric weighted 3-node graph: 0->1 (w=3), 0->2 (w=1), 1->0 (w=1), 2->0 (w=1).
    let weighted = vec![(0, 1, 3), (0, 2, 1), (1, 0, 1), (2, 0, 1)];
    let weighted_ranks = compute_weighted_pagerank(3, &weighted);
    let expected_weighted = [0.486486_f64, 0.360135, 0.153378];
    assert!((weighted_ranks.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    for (idx, (&got, &exp)) in weighted_ranks
        .iter()
        .zip(expected_weighted.iter())
        .enumerate()
    {
        assert!(
            (got - exp).abs() < 1e-5,
            "weighted node {idx} expected {exp}, got {got}"
        );
    }

    // 4. Slow-mixing 30-node directed path: tests MAX_ITERS=100 convergence against closed form.
    let path_edges: Vec<(usize, usize, usize)> = (0..29).map(|i| (i, i + 1, 1)).collect();
    let path_ranks = compute_weighted_pagerank(30, &path_edges);
    let raw: Vec<f64> = (0..30_i32)
        .map(|k| (1.0 - 0.85_f64.powi(k + 1)) / 0.15)
        .collect();
    let raw_sum: f64 = raw.iter().sum();
    assert!((path_ranks.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    for (k, (&got, &r_val)) in path_ranks.iter().zip(raw.iter()).enumerate() {
        let exp = r_val / raw_sum;
        assert!(
            (got - exp).abs() < 1e-5,
            "30-node path node {k} expected {exp:.6}, got {got:.6}"
        );
    }

    // 5. Personalized center_seed concentrates authority on seed and its out-neighbors.
    let seeded_ranks = compute_weighted_authority(30, &path_edges, Some(5));
    assert!((seeded_ranks.iter().sum::<f64>() - 1.0).abs() < 1e-4);
    assert!(seeded_ranks[5] > path_ranks[5]);
    assert!(seeded_ranks[6] > path_ranks[6]);
}

#[test]
fn leiden_karate_club_reference_benchmark() {
    #[rustfmt::skip]
    let undirected_pairs: [(usize, usize); 78] = [
        (0,1),(0,2),(0,3),(0,4),(0,5),(0,6),(0,7),(0,8),(0,10),(0,11),(0,12),(0,13),(0,17),(0,19),(0,21),(0,31),
        (1,2),(1,3),(1,7),(1,13),(1,17),(1,19),(1,21),(1,30),
        (2,3),(2,7),(2,8),(2,9),(2,13),(2,27),(2,28),(2,32),
        (3,7),(3,12),(3,13),
        (4,6),(4,10),
        (5,6),(5,10),(5,16),
        (6,16),
        (8,30),(8,32),(8,33),
        (9,33),
        (13,33),
        (14,32),(14,33),
        (15,32),(15,33),
        (18,32),(18,33),
        (19,33),
        (20,32),(20,33),
        (22,32),(22,33),
        (23,25),(23,27),(23,29),(23,32),(23,33),
        (24,25),(24,27),(24,31),
        (25,31),
        (26,29),(26,33),
        (27,33),
        (28,31),(28,33),
        (29,32),(29,33),
        (30,32),(30,33),
        (31,32),(31,33),
        (32,33),
    ];
    let edges: Vec<(usize, usize, usize)> =
        undirected_pairs.iter().map(|&(u, v)| (u, v, 1)).collect();
    assert_eq!(edges.len(), 78);

    let comms = compute_weighted_leiden(34, &edges);
    assert_eq!(comms.len(), 34);
    assert!(comms.iter().all(|c| c.is_some()));
    assert!(
        all_communities_connected(34, &edges, &comms),
        "all Karate Club Leiden communities must be strictly connected"
    );

    let q = compute_modularity(34, &edges, &comms);
    let unique_comms: HashSet<usize> = comms.iter().filter_map(|&c| c).collect();
    eprintln!("KARATE_CLUB Q={:.4} communities={}", q, unique_comms.len());

    assert!(
        q >= 0.40,
        "expected Zachary's Karate Club modularity >= 0.40, got {q:.4}"
    );
    assert_ne!(
        comms[0], comms[33],
        "Mr. Hi (node 0) and Officer (node 33) must belong to separate communities"
    );
    assert_eq!(comms, compute_weighted_leiden(34, &edges));
}

#[test]
fn leiden_guarantees_connected_communities_on_traag_trap() {
    let mut edges: Vec<(usize, usize, usize)> = Vec::new();
    // 4-clique A (0..4), weight 2
    for u in 0..4 {
        for v in (u + 1)..4 {
            edges.push((u, v, 2));
        }
    }
    // 4-clique B (4..8), weight 2
    for u in 4..8 {
        for v in (u + 1)..8 {
            edges.push((u, v, 2));
        }
    }
    // Bridge hub h = 8 weakly connected to clique A (0) and clique B (4)
    edges.push((8, 0, 1));
    edges.push((8, 4, 1));
    // Heavy 5-clique C (9..14) strongly pulling h = 8 away from A and B
    for u in 9..14 {
        edges.push((8, u, 4));
        for v in (u + 1)..14 {
            edges.push((u, v, 2));
        }
    }

    let comms = compute_weighted_leiden(14, &edges);
    assert!(
        all_communities_connected(14, &edges, &comms),
        "Leiden must never emit disconnected communities: {comms:?}"
    );
    assert_eq!(comms[0], comms[1]);
    assert_eq!(comms[4], comms[5]);
    assert_ne!(
        comms[0], comms[4],
        "separated cliques A and B must remain distinct communities"
    );
}

#[test]
fn top_k_ghost_cap_and_compact_versioned_graph_work() {
    let root = temp_vault("ghost_cap_compact");
    create_note(&root, "hub").unwrap();
    create_note(&root, "leaf").unwrap();

    // Emit 4,100 unique unresolved links plus repeated weight=3 links for top_ghost_0000..0009.
    let mut links = String::from("# Hub\n\n[[leaf]]\n");
    for i in 0..4100usize {
        if i < 10 {
            let _ = write!(
                links,
                "[[Top Ghost {i:04}]] [[Top Ghost {i:04}]] [[Top Ghost {i:04}]] "
            );
        } else {
            let _ = write!(links, "[[Rare Ghost {i:04}]] ");
        }
        if i % 20 == 19 {
            links.push('\n');
        }
    }
    write_note(&root, "hub.md", &links).unwrap();
    write_note(&root, "leaf.md", "# Leaf\n\n[[hub]]\n").unwrap();

    let _ = snapshot_vault_with_known(&root, None).unwrap();
    set_vault_watcher_active(&root, true);

    let first = build_compact_vault_graph_if_changed(&root, None).unwrap();
    assert!(!first.unchanged);
    assert_eq!(first.omitted_ghost_count, 100);

    let nodes = first.nodes.unwrap();
    let existing_count = nodes.iter().filter(|n| n.exists).count();
    let ghost_count = nodes.iter().filter(|n| !n.exists).count();
    assert_eq!(existing_count, 2);
    assert_eq!(ghost_count, 4000);
    assert!(nodes.iter().any(|n| n.label == "Top Ghost 0000"));

    let triples = first.edge_triples.unwrap();
    assert_eq!(triples.len() % 3, 0);
    assert_eq!(triples.len() / 3, 4002);

    let second = build_compact_vault_graph_if_changed(&root, Some(first.generation)).unwrap();
    assert!(second.unchanged);
    assert!(second.nodes.is_none());
    assert!(second.edge_triples.is_none());

    set_vault_watcher_active(&root, false);
    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn swg1_binary_ipc_and_hub_only_cap_match_compact_graph() {
    let root = temp_vault("swg1_binary");
    for name in ["hub", "spoke_a", "spoke_b", "spoke_c", "outer"] {
        create_note(&root, name).unwrap();
    }
    write_note(&root, "hub.md", "# Hub\n[[spoke_a]] [[spoke_b]]\n").unwrap();
    write_note(&root, "spoke_a.md", "[[hub]] [[spoke_b]]\n").unwrap();
    write_note(&root, "spoke_b.md", "[[hub]]\n").unwrap();
    write_note(&root, "spoke_c.md", "[[hub]] [[outer]]\n").unwrap();
    write_note(&root, "outer.md", "Leaf.\n").unwrap();

    let compact = build_compact_vault_graph_if_changed(&root, None).unwrap();
    let compact_nodes = compact.nodes.unwrap();
    let compact_triples = compact.edge_triples.unwrap();

    let bin = encode_compact_vault_graph_binary(&root, None, false).unwrap();
    assert!(bin.len() > 8);
    assert_eq!(&bin[0..4], b"SWG1");
    let header_len = u32::from_le_bytes(bin[4..8].try_into().unwrap()) as usize;
    let header: serde_json::Value = serde_json::from_slice(&bin[8..8 + header_len]).unwrap();
    assert_eq!(header["unchanged"], false);
    assert_eq!(
        header["nodes"].as_array().unwrap().len(),
        compact_nodes.len()
    );
    let edge_triple_count = header["edge_triple_count"].as_u64().unwrap() as usize;
    let pos_count = header["pos_count"].as_u64().unwrap() as usize;
    assert_eq!(edge_triple_count, compact_triples.len());
    assert_eq!(pos_count, compact_nodes.len() * 2);

    let body_start = 8 + header_len;
    let pad = (4 - (body_start & 3)) & 3;
    let offset = body_start + pad;
    assert_eq!(bin.len(), offset + edge_triple_count * 4 + pos_count * 4);

    let mut decoded_triples = Vec::with_capacity(edge_triple_count);
    for idx in 0..edge_triple_count {
        let s = offset + idx * 4;
        decoded_triples.push(u32::from_le_bytes(bin[s..s + 4].try_into().unwrap()));
    }
    assert_eq!(decoded_triples, compact_triples);

    let layout_raw = encode_graph_layout_binary(&root, false).unwrap();
    let layout_start = offset + edge_triple_count * 4;
    assert_eq!(layout_raw, &bin[layout_start..]);

    let gen = header["generation"].as_u64().unwrap();
    let unchanged = encode_compact_vault_graph_binary(&root, Some(gen), false).unwrap();
    assert_eq!(&unchanged[0..4], b"SWG1");
    let u_len = u32::from_le_bytes(unchanged[4..8].try_into().unwrap()) as usize;
    let u_hdr: serde_json::Value = serde_json::from_slice(&unchanged[8..8 + u_len]).unwrap();
    assert_eq!(u_hdr["unchanged"], true);

    let capped_fast = build_capped_vault_graph(&root, 2).unwrap();
    let full = build_vault_graph(&root).unwrap();
    let capped_slow = cap_vault_graph(full, 2);
    assert_eq!(capped_fast.nodes.len(), 2);
    assert_eq!(capped_fast.nodes, capped_slow.nodes);
    assert_eq!(capped_fast.edges.len(), capped_slow.edges.len());

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn f26_local_note_graph_caps_busy_hub_at_150_and_preserves_vault_total() {
    let root = temp_vault("f26_local_hub");
    create_note(&root, "hub").unwrap();
    write_note(&root, "hub.md", "# Hub\n").unwrap();
    for i in 0..170usize {
        let name = format!("spoke_{i:03}");
        create_note(&root, &name).unwrap();
        write_note(&root, &format!("{name}.md"), "[[hub]]\n").unwrap();
    }
    let full = build_vault_graph(&root).unwrap();
    let local = build_note_local_graph(&root, "hub.md", 150).unwrap();

    assert_eq!(local.total_vault_nodes, full.nodes.len());
    assert_eq!(local.total_neighbor_count, 170);
    assert_eq!(local.shown_neighbor_count, 150);
    assert!(local.truncated);
    assert_eq!(local.nodes.len(), 151);

    let full_hub = full
        .nodes
        .iter()
        .find(|n| n.rel_path.as_deref() == Some("hub.md"))
        .unwrap();
    let local_hub = &local.nodes[0];
    assert_eq!(local_hub.rel_path.as_deref(), Some("hub.md"));
    assert!((local_hub.pagerank - full_hub.pagerank).abs() < 1e-12);

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}
