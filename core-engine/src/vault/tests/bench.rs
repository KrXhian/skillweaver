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

use super::super::cache::clear_memory_vault_cache;
use super::super::community::compute_weighted_leiden;
use super::super::graph::compute_weighted_pagerank;
use super::super::*;
use super::temp_vault;
use std::fs;

#[test]
#[ignore]
fn bench_10k_vault_disk_and_cache() {
    let root = temp_vault("bench_10k");
    let node_count = 10_000usize;
    let folders = 20usize;
    for f in 0..folders {
        fs::create_dir_all(root.join(format!("topic-{f:02}"))).unwrap();
    }

    for i in 0..node_count {
        let folder = i % folders;
        let hub = i % 25;
        let hub_folder = hub % folders;
        let next1 = (i + 1) % node_count;
        let next1_folder = next1 % folders;
        let next7 = (i + 7) % node_count;
        let next7_folder = next7 % folders;
        let next31 = (i + 31) % node_count;
        let next31_folder = next31 % folders;
        let next97 = (i + 97) % node_count;
        let next97_folder = next97 % folders;
        let body = format!(
            "# Note {i:05}\n\nArchitecture protocol benchmark note in topic {folder}.\n\nLinks: [[topic-{hub_folder:02}/note-{hub:05}]], [[topic-{hub_folder:02}/note-{hub:05}|Primary Hub]], [[topic-{next1_folder:02}/note-{next1:05}]], [[topic-{next7_folder:02}/note-{next7:05}]], [[topic-{next31_folder:02}/note-{next31:05}]], [[topic-{next97_folder:02}/note-{next97:05}]].\n"
        );
        fs::write(root.join(format!("topic-{folder:02}/note-{i:05}.md")), body).unwrap();
    }

    invalidate_vault_cache(&root);

    let canon = fs::canonicalize(&root).unwrap();
    if let Some(p) = super::super::search_index::swftx_path(&canon) {
        let _ = fs::remove_file(p);
    }

    let t_cold = std::time::Instant::now();
    let cold_graph = build_vault_graph(&root).unwrap();
    let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

    let t_warm = std::time::Instant::now();
    let warm_graph = build_vault_graph(&root).unwrap();
    let warm_ms = t_warm.elapsed().as_secs_f64() * 1000.0;

    clear_memory_vault_cache(&root);
    let t_restart = std::time::Instant::now();
    let restart_graph = build_vault_graph(&root).unwrap();
    let warm_restart_swidx_ms = t_restart.elapsed().as_secs_f64() * 1000.0;

    assert_eq!(cold_graph.nodes.len(), node_count);
    assert_eq!(warm_graph.nodes.len(), node_count);
    assert_eq!(restart_graph.nodes.len(), node_count);
    assert_eq!(cold_graph.edges.len(), warm_graph.edges.len());
    assert_eq!(cold_graph.edges.len(), restart_graph.edges.len());
    assert_eq!(cold_graph.nodes[0].pagerank, warm_graph.nodes[0].pagerank);

    // Modify 1 note and verify incremental graph refresh
    let edited_rel = "topic-05/note-05005.md";
    write_note(
        &root,
        edited_rel,
        "# Note 05005\n\nUpdated architecture protocol benchmark note.\n\nLinks: [[topic-00/note-00000]].\n",
    )
    .unwrap();
    let t_inc = std::time::Instant::now();
    let inc_graph = build_vault_graph(&root).unwrap();
    let inc_ms = t_inc.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(inc_graph.nodes.len(), node_count);

    let t_search = std::time::Instant::now();
    let hits = search_vault(&root, "protocol benchmark", None, 10).unwrap();
    let search_ms = t_search.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(hits.len(), 10);

    // Wait for background .swftx v2 write, then measure isolated .swftx v2 load, watcher search, and 1-edit delta
    if let Some(swftx_p) = super::super::search_index::swftx_path(&canon) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !swftx_p.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
    clear_memory_vault_cache(&root);
    let (derived_warm, notes_warm, _) =
        super::super::cache::ensure_vault_state(&canon, false).unwrap();
    let t_swftx_warm = std::time::Instant::now();
    let warm_idx =
        super::super::search_index::get_or_build_search_index(&derived_warm, &canon, &notes_warm);
    let warm_swftx_v2_load_ms = t_swftx_warm.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(warm_idx.doc_count as usize, node_count);

    set_vault_watcher_active(&root, true);
    let t_watcher_search = std::time::Instant::now();
    let warm_swftx_hits = search_vault(&root, "protocol benchmark", None, 10).unwrap();
    let warm_search_watcher_ms = t_watcher_search.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(warm_swftx_hits.len(), 10);

    write_note(
        &root,
        edited_rel,
        "# Note 05005\n\nUpdated v152_delta_probe note.\n\nLinks: [[topic-00/note-00000]].\n",
    )
    .unwrap();
    let (derived_inc, notes_inc, _) =
        super::super::cache::ensure_vault_state(&canon, false).unwrap();
    let t_swftx_inc = std::time::Instant::now();
    let patched_10k = super::super::search_index::patch_swftx_delta(
        &warm_idx,
        &canon,
        &derived_inc.pages,
        &notes_inc,
    )
    .unwrap();
    let incremental_1edit_swftx_ms = t_swftx_inc.elapsed().as_secs_f64() * 1000.0;
    assert!(patched_10k.posting_exact("v152_delta_probe").is_some());
    set_vault_watcher_active(&root, false);

    let t_center_search = std::time::Instant::now();
    let center_hits = search_vault_with_options(
        &root,
        "protocol benchmark",
        SearchVaultOptions {
            exclude_rel: None,
            folder: Some("topic-05"),
            center: Some("topic-05/note-05005.md"),
            max_files: 10,
        },
    )
    .unwrap();
    let center_search_ms = t_center_search.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(center_hits.len(), 10);

    let t_list = std::time::Instant::now();
    let page = list_notes_paginated(&root, None, 100, None).unwrap();
    let list_ms = t_list.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(page.total, node_count);
    assert_eq!(page.notes.len(), 100);
    assert_eq!(page.next_cursor.as_deref(), Some("100"));

    let t_nbr = std::time::Instant::now();
    let nbr = build_graph_neighborhood(&root, "topic-05/note-05005.md", 2, 2000, 24)
        .unwrap()
        .unwrap();
    let nbr_ms = t_nbr.elapsed().as_secs_f64() * 1000.0;
    assert!(nbr.budget_used_tokens <= 2000);
    assert!(!nbr.neighbors.is_empty());

    let pr_edges: Vec<(usize, usize, usize)> = warm_graph
        .edges
        .iter()
        .enumerate()
        .map(|(i, e)| (i % node_count, (i * 7 + 1) % node_count, e.weight))
        .collect();
    let t_pr = std::time::Instant::now();
    let _ranks = compute_weighted_pagerank(node_count, &pr_edges);
    let pr_ms = t_pr.elapsed().as_secs_f64() * 1000.0;

    let t_ld = std::time::Instant::now();
    let _comms = compute_weighted_leiden(node_count, &pr_edges);
    let leiden_ms = t_ld.elapsed().as_secs_f64() * 1000.0;

    eprintln!(
        "BENCH_10K nodes={} edges={} cold_graph_ms={:.2} warm_graph_ms={:.2} warm_restart_swidx_ms={:.2} incremental_1edit_ms={:.2} warm_search_ms={:.2} warm_search_watcher_ms={:.2} warm_swftx_v2_load_ms={:.2} incremental_1edit_swftx_ms={:.2} center_folder_search_ms={:.2} list_paginated_ms={:.2} neighborhood_2hop_ms={:.2} pagerank_only_ms={:.2} leiden_only_ms={:.2}",
        warm_graph.nodes.len(),
        warm_graph.edges.len(),
        cold_ms,
        warm_ms,
        warm_restart_swidx_ms,
        inc_ms,
        search_ms,
        warm_search_watcher_ms,
        warm_swftx_v2_load_ms,
        incremental_1edit_swftx_ms,
        center_search_ms,
        list_ms,
        nbr_ms,
        pr_ms,
        leiden_ms
    );

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
#[ignore]
fn bench_simplewiki_vault_v151() {
    let root = std::path::PathBuf::from(r"C:\Users\Krist\development-folder\simplewiki-vault");
    if !root.is_dir() {
        eprintln!("SKIP: simplewiki-vault not found at {}", root.display());
        return;
    }

    invalidate_vault_cache(&root);
    let canon = fs::canonicalize(&root).unwrap();
    if let Some(p) = super::super::disk_cache::disk_cache_path(&canon) {
        let _ = fs::remove_file(p);
    }
    if let Some(p) = super::super::search_index::swftx_path(&canon) {
        let _ = fs::remove_file(p);
    }

    let canon = fs::canonicalize(&root).unwrap();
    if let Some(p) = super::super::search_index::swftx_path(&canon) {
        let _ = fs::remove_file(p);
    }

    let t_cold = std::time::Instant::now();
    let _ = snapshot_vault(&root, None).unwrap();
    let cold_open_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

    let t_cold_graph = std::time::Instant::now();
    let swg1_cold = encode_compact_vault_graph_binary(&root, None, false).unwrap();
    let cold_graph_layout_ms = t_cold_graph.elapsed().as_secs_f64() * 1000.0;

    let swidx_bytes = super::super::disk_cache::disk_cache_path(&canon)
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0);

    clear_memory_vault_cache(&root);
    let t_warm_snap = std::time::Instant::now();
    let snap = snapshot_vault(&root, None).unwrap();
    let warm_restart_snap_ms = t_warm_snap.elapsed().as_secs_f64() * 1000.0;

    let t_search1 = std::time::Instant::now();
    let hits1 = search_vault(&root, "John McCarthy", None, 8).unwrap();
    let search1_ms = t_search1.elapsed().as_secs_f64() * 1000.0;

    let t_search2 = std::time::Instant::now();
    let hits2 = search_vault(&root, "cognition", None, 8).unwrap();
    let search2_ms = t_search2.elapsed().as_secs_f64() * 1000.0;

    let t_paths = std::time::Instant::now();
    let path_res =
        find_graph_paths(&root, "Artificial intelligence", "Philosophy", 4, 5, false).unwrap();
    let paths_ms = t_paths.elapsed().as_secs_f64() * 1000.0;

    let t_warm_graph = std::time::Instant::now();
    let swg1_warm = encode_compact_vault_graph_binary(&root, None, false).unwrap();
    let warm_swg1_ms = t_warm_graph.elapsed().as_secs_f64() * 1000.0;

    let swftx_bytes = if let Some(swftx_p) = super::super::search_index::swftx_path(&canon) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !swftx_p.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        fs::metadata(&swftx_p).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };

    clear_memory_vault_cache(&root);
    let (derived_warm, notes_warm, _) =
        super::super::cache::ensure_vault_state(&canon, false).unwrap();
    let t_swftx_warm = std::time::Instant::now();
    let warm_idx =
        super::super::search_index::get_or_build_search_index(&derived_warm, &canon, &notes_warm);
    let warm_swftx_v2_load_ms = t_swftx_warm.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(warm_idx.doc_count as usize, snap.total_pages);

    set_vault_watcher_active(&root, true);
    let t_watcher_search = std::time::Instant::now();
    let warm_swftx_hits = search_vault(&root, "cognition", None, 8).unwrap();
    let warm_search_watcher_ms = t_watcher_search.elapsed().as_secs_f64() * 1000.0;
    assert!(!warm_swftx_hits.is_empty());

    struct ProbeCleanup<'a>(&'a std::path::Path);
    impl Drop for ProbeCleanup<'_> {
        fn drop(&mut self) {
            set_vault_watcher_active(self.0, false);
            let _ = fs::remove_file(self.0.join("Zz_v152_bench_probe.md"));
            invalidate_vault_cache(self.0);
        }
    }
    let _probe_guard = ProbeCleanup(&root);
    create_note(&root, "Zz_v152_bench_probe").unwrap();
    write_note(
        &root,
        "Zz_v152_bench_probe.md",
        "# V152 Probe\n\nIncremental v152_simplewiki_delta_token check.\n",
    )
    .unwrap();
    let (derived_inc, notes_inc, _) =
        super::super::cache::ensure_vault_state(&canon, false).unwrap();
    let t_swftx_inc = std::time::Instant::now();
    let patched_sw = super::super::search_index::patch_swftx_delta(
        &warm_idx,
        &canon,
        &derived_inc.pages,
        &notes_inc,
    )
    .unwrap();
    let incremental_1edit_swftx_ms = t_swftx_inc.elapsed().as_secs_f64() * 1000.0;
    assert!(patched_sw
        .posting_exact("v152_simplewiki_delta_token")
        .is_some());

    eprintln!(
        "SIMPLEWIKI_V152 total_pages={} tree_lazy={} swidx_bytes={} swftx_bytes={} cold_open_ms={:.2} warm_restart_snap_ms={:.2} cold_graph_layout_ms={:.2} warm_swg1_ms={:.2} swg1_bytes={} search1_ms={:.2} search1_top={} search2_ms={:.2} search2_top={} warm_search_watcher_ms={:.2} warm_swftx_v2_load_ms={:.2} incremental_1edit_swftx_ms={:.2} paths_status={} paths_ms={:.2}",
        snap.total_pages,
        snap.tree_lazy,
        swidx_bytes,
        swftx_bytes,
        cold_open_ms,
        warm_restart_snap_ms,
        cold_graph_layout_ms,
        warm_swg1_ms,
        swg1_warm.len().max(swg1_cold.len()),
        search1_ms,
        hits1.first().map(|h| h.rel_path.as_str()).unwrap_or(""),
        search2_ms,
        hits2.first().map(|h| h.rel_path.as_str()).unwrap_or(""),
        warm_search_watcher_ms,
        warm_swftx_v2_load_ms,
        incremental_1edit_swftx_ms,
        path_res.status,
        paths_ms
    );

    drop(_probe_guard);
}
