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

use super::super::*;
use super::temp_vault;
use std::fs;

#[test]
fn path_traversal_and_drive_prefixes_are_rejected() {
    let root = temp_vault("sec");
    assert!(normalize_rel_path("../evil.md").is_err());
    assert!(normalize_rel_path("folder/../../evil.md").is_err());
    assert!(normalize_rel_path("C:\\Windows\\system32").is_err());
    assert!(resolve_vault_path(&root, "../outside.md").is_err());
    assert!(resolve_vault_path(&root, "ok/note.md").is_ok());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn tree_sorting_ignores_hidden_and_picks_hero_md() {
    let root = temp_vault("tree");
    fs::create_dir_all(root.join(".git")).unwrap();
    fs::write(root.join(".git").join("ignored.md"), "skip").unwrap();
    fs::create_dir_all(root.join("alpha")).unwrap();
    fs::write(root.join("alpha").join("plan.md"), "# Plan\n").unwrap();
    fs::write(root.join("zebra.md"), "# Zebra\n").unwrap();
    fs::write(root.join("hero.md"), "# Hero\n").unwrap();
    fs::write(root.join("readme.txt"), "not markdown").unwrap();

    let snap = snapshot_vault(&root, None).unwrap();
    assert_eq!(snap.initial_file.as_deref(), Some("hero.md"));
    assert_eq!(snap.tree.len(), 3);
    assert!(snap.tree[0].is_dir);
    assert_eq!(snap.tree[0].name, "alpha");
    assert_eq!(snap.tree[1].name, "hero.md");
    assert_eq!(snap.tree[2].name, "zebra.md");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn crud_rename_rewrites_wikilinks_and_finds_backlinks() {
    let root = temp_vault("links");
    create_note(&root, "hero").unwrap();
    create_note(&root, "notes/design").unwrap();
    create_note(&root, "notes/other").unwrap();

    write_note(
        &root,
        "hero.md",
        "# Hero\n\nCheck [[notes/design|Design Doc]] and [[other]].\n",
    )
    .unwrap();
    write_note(&root, "notes/design.md", "# Design\n\nBack to [[hero]].\n").unwrap();
    write_note(&root, "notes/other.md", "# Other\n\nAlso [[design]].\n").unwrap();

    // Backlinks to notes/design.md should include hero.md and notes/other.md
    let bl = find_backlinks(&root, "notes/design.md").unwrap();
    let sources: Vec<&str> = bl.iter().map(|b| b.source_rel_path.as_str()).collect();
    assert_eq!(sources, vec!["hero.md", "notes/other.md"]);

    // Rename notes/design.md -> notes/architecture.md
    let renamed = rename_entry(&root, "notes/design.md", "notes/architecture").unwrap();
    assert_eq!(renamed, "notes/architecture.md");

    let hero_after = read_note(&root, "hero.md").unwrap();
    assert!(hero_after.contains("[[notes/architecture|Design Doc]]"));
    let other_after = read_note(&root, "notes/other.md").unwrap();
    assert!(other_after.contains("[[notes/architecture]]"));

    // Resolve link relative and by basename
    assert_eq!(
        resolve_link(&root, Some("notes/other.md"), "architecture").unwrap(),
        Some("notes/architecture.md".to_string())
    );

    // Delete entry
    delete_entry(&root, "notes/other.md").unwrap();
    assert!(!root.join("notes/other.md").exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn search_vault_and_resolve_block_reference_find_exact_content() {
    let root = temp_vault("ai_search");
    create_note(&root, "hero").unwrap();
    create_note(&root, "notes/hop-server").unwrap();

    write_note(&root, "hero.md", "# Overview\n\nNothing relevant here.\n").unwrap();
    write_note(
        &root,
        "notes/hop-server.md",
        "# Architecture\n\nHop Server executes workflows safely. ^hop123\n\n## Next\n\nAnother section.\n",
    )
    .unwrap();

    let hits = search_vault(
        &root,
        "How does Hop Server execute workflows?",
        Some("hero.md"),
        4,
    )
    .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].rel_path, "notes/hop-server.md");
    assert!(hits[0]
        .excerpt
        .contains("Hop Server executes workflows safely"));

    let block_ref = resolve_block_reference(&root, Some("hero.md"), "hop-server#^hop123")
        .unwrap()
        .unwrap();
    assert_eq!(block_ref.rel_path, "notes/hop-server.md");
    assert!(block_ref
        .content
        .contains("Hop Server executes workflows safely."));

    let heading_ref =
        resolve_block_reference(&root, Some("hero.md"), "notes/hop-server#Architecture")
            .unwrap()
            .unwrap();
    assert!(heading_ref.content.contains("# Architecture"));
    assert!(heading_ref
        .content
        .contains("Hop Server executes workflows safely"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn move_note_between_root_and_folder_and_reject_folder_cycle() {
    let root = temp_vault("move_entry");
    create_folder(&root, "01 - Data").unwrap();
    create_folder(&root, "01 - Data/sub").unwrap();
    create_note(&root, "01 - Data Test").unwrap();
    create_note(&root, "index").unwrap();

    write_note(&root, "index.md", "See [[01 - Data Test]]\n").unwrap();

    // Move root note -> 01 - Data/01 - Data Test.md
    let moved = rename_entry(&root, "01 - Data Test.md", "01 - Data/01 - Data Test.md").unwrap();
    assert_eq!(moved, "01 - Data/01 - Data Test.md");
    assert!(read_note(&root, "index.md")
        .unwrap()
        .contains("[[01 - Data/01 - Data Test]]"));

    // Move subfolder note -> root
    let moved_back =
        rename_entry(&root, "01 - Data/01 - Data Test.md", "01 - Data Test.md").unwrap();
    assert_eq!(moved_back, "01 - Data Test.md");
    assert!(read_note(&root, "index.md")
        .unwrap()
        .contains("[[01 - Data Test]]"));

    // Reject moving folder into its own descendant
    assert!(rename_entry(&root, "01 - Data", "01 - Data/sub/01 - Data").is_err());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn snapshot_vault_with_known_skips_empty_root_assets_and_tracks_known_maps() {
    let root = temp_vault("scan_known");
    fs::create_dir_all(root.join("assets")).unwrap();
    fs::write(root.join("assets/img.png"), b"png").unwrap();
    fs::create_dir_all(root.join("notes")).unwrap();
    fs::write(root.join("notes/Spec.md"), "# Spec\n").unwrap();

    let scan = snapshot_vault_with_known(&root, None).unwrap();
    let assets_dir = scan
        .snapshot
        .tree
        .iter()
        .find(|n| n.name == "assets")
        .expect("populated assets/ should be visible in tree");
    assert_eq!(assets_dir.children.len(), 1);
    assert_eq!(assets_dir.children[0].rel_path, "assets/img.png");
    assert!(scan.snapshot.tree.iter().any(|n| n.name == "notes"));
    assert!(!scan.known_dirs.contains("assets"));
    assert!(scan.known_dirs.contains("notes"));
    assert!(!scan
        .snapshot
        .pages
        .iter()
        .any(|p| p.rel_path.starts_with("assets/")));
    assert_eq!(
        scan.known_pages.get("notes/spec.md").map(String::as_str),
        Some("notes/Spec.md")
    );

    let empty_assets = temp_vault("empty_assets");
    fs::create_dir_all(empty_assets.join("assets")).unwrap();
    let empty_scan = snapshot_vault_with_known(&empty_assets, None).unwrap();
    assert!(!empty_scan.snapshot.tree.iter().any(|n| n.name == "assets"));

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&empty_assets);
}

#[test]
fn resolve_block_reference_finds_table_block_id() {
    let root = temp_vault("table_ref");
    create_note(&root, "hero").unwrap();
    create_note(&root, "matrix").unwrap();

    write_note(
        &root,
        "matrix.md",
        "# Matrix\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n^tbl123\n",
    )
    .unwrap();

    let table_ref = resolve_block_reference(&root, Some("hero.md"), "matrix#^tbl123")
        .unwrap()
        .unwrap();
    assert_eq!(table_ref.rel_path, "matrix.md");
    assert!(table_ref.content.contains("| Col A | Col B |"));
    assert!(table_ref.content.contains("| 1 | 2 |"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn content_hash_is_deterministic_and_sensitive() {
    let h1 = content_hash("# Hello\n\nWorld\n");
    let h2 = content_hash("# Hello\n\nWorld\n");
    let h3 = content_hash("# Hello\n\nWorld!\n");
    assert_eq!(h1, h2);
    assert_ne!(h1, h3);
    assert_eq!(h1.len(), 16);
    assert!(h1
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
}

#[test]
fn read_note_mtime_ms_returns_some_for_existing_and_none_for_missing() {
    let root = temp_vault("mtime");
    create_note(&root, "alpha").unwrap();
    write_note(&root, "alpha.md", "hello").unwrap();

    assert!(read_note_mtime_ms(&root, "alpha.md").is_some());
    assert!(read_note_mtime_ms(&root, "missing.md").is_none());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn folder_rename_rewrites_multiple_links_in_single_pass_with_hashes() {
    let root = temp_vault("dir_rename_batch");
    create_note(&root, "hub").unwrap();
    create_note(&root, "lore/alpha").unwrap();
    create_note(&root, "lore/beta").unwrap();

    write_note(
        &root,
        "hub.md",
        "See [[lore/alpha]], [[alpha|A]], and [[lore/beta]].\n",
    )
    .unwrap();

    let outcome = rename_entry_tracked(&root, "lore", "world").unwrap();
    assert_eq!(outcome.new_rel_path, "world");
    assert_eq!(outcome.rewritten_notes.len(), 1);
    assert_eq!(outcome.rewritten_notes[0].rel_path, "hub.md");

    let hub_after = read_note(&root, "hub.md").unwrap();
    assert!(hub_after.contains("[[world/alpha]]"));
    assert!(hub_after.contains("[[world/alpha|A]]"));
    assert!(hub_after.contains("[[world/beta]]"));
    assert_eq!(
        outcome.rewritten_notes[0].content_hash,
        content_hash(&hub_after)
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn read_git_branch_parses_branch_detached_and_worktree_gitdir() {
    let root = temp_vault("git_branch");
    assert_eq!(read_git_branch(&root), None);

    // Standard .git directory with branch ref
    let dot_git = root.join(".git");
    fs::create_dir_all(&dot_git).unwrap();
    fs::write(dot_git.join("HEAD"), "ref: refs/heads/feature/skills-v2\n").unwrap();
    assert_eq!(read_git_branch(&root).as_deref(), Some("feature/skills-v2"));

    // Subdirectory inside repo walks upward
    let nested = root.join("chapters").join("arc1");
    fs::create_dir_all(&nested).unwrap();
    assert_eq!(
        read_git_branch(&nested).as_deref(),
        Some("feature/skills-v2")
    );

    // Detached HEAD commit hash shortens to 7 chars
    fs::write(
        dot_git.join("HEAD"),
        "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n",
    )
    .unwrap();
    assert_eq!(read_git_branch(&root).as_deref(), Some("a1b2c3d"));

    // Worktree-style .git file pointing to relative gitdir
    let wt = temp_vault("git_worktree");
    let external_git = wt.join("actual-gitdir");
    fs::create_dir_all(&external_git).unwrap();
    fs::write(external_git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    fs::write(wt.join(".git"), "gitdir: actual-gitdir\n").unwrap();
    assert_eq!(read_git_branch(&wt).as_deref(), Some("main"));

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&wt);
}

#[test]
fn resolve_vault_path_rejects_external_junctions_and_create_note_refuses_overwrite() {
    let root = temp_vault("adv_vault");
    let outside = temp_vault("adv_vault_out");

    create_note(&root, "keep").unwrap();
    write_note(&root, "keep.md", "Original content").unwrap();
    assert!(create_note(&root, "keep").is_err());
    assert_eq!(read_note(&root, "keep.md").unwrap(), "Original content");

    fs::write(outside.join("secret.md"), "Outside secret").unwrap();

    #[cfg(windows)]
    {
        let junc_out = root.join("junc_out");
        let junc_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                junc_out.to_str().unwrap(),
                outside.to_str().unwrap(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        if junc_ok {
            assert!(resolve_vault_path(&root, "junc_out/secret.md").is_err());
            assert!(resolve_vault_path(&root, "junc_out/nonexistent/new.md").is_err());
            assert!(read_note(&root, "junc_out/secret.md").is_err());
            let _ = fs::remove_dir(&junc_out);
        }
    }

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn normalize_rel_path_rejects_windows_reserved_names_trailing_dots_and_unc() {
    for bad in [
        "CON",
        "con.md",
        "notes/NUL.md",
        "prn.txt",
        "aux",
        "COM1",
        "com9.md",
        "LPT1.md",
        "notes/lpt9",
        "note.md.",
        "notes/bad .",
        "folder /note.md",
        "folder./note.md",
        "note.md:stream",
        "\\\\server\\share\\note.md",
        "//server/share/note.md",
    ] {
        assert!(
            normalize_rel_path(bad).is_err(),
            "expected normalize_rel_path({bad:?}) to fail"
        );
    }
    assert_eq!(normalize_rel_path("note.md ").unwrap(), "note.md");

    for ok in [
        "console.md",
        "community/notes.md",
        "nullify.md",
        "my-com10.md",
    ] {
        assert!(
            normalize_rel_path(ok).is_ok(),
            "expected normalize_rel_path({ok:?}) to succeed"
        );
    }
}

#[test]
fn note_outline_returns_section_tokens_and_block_anchors() {
    let root = temp_vault("outline");
    create_note(&root, "notes/design").unwrap();
    write_note(
        &root,
        "notes/design.md",
        "\
# Architecture ^arch1
Introductory note on core design.

## Storage Layer
Plain Markdown files on disk with atomic writes. ^store1

# Roadmap
Future ideas here.
",
    )
    .unwrap();

    let outline = get_note_outline(&root, "design").unwrap().unwrap();
    assert_eq!(outline.rel_path, "notes/design.md");
    assert_eq!(outline.headings.len(), 3);
    assert_eq!(outline.headings[0].text, "Architecture");
    assert_eq!(outline.headings[0].target_ref, "notes/design#Architecture");
    assert_eq!(outline.headings[1].text, "Storage Layer");
    assert_eq!(outline.headings[1].target_ref, "notes/design#Storage Layer");
    assert!(outline.headings[0].est_tokens > outline.headings[1].est_tokens);
    assert_eq!(outline.anchored_blocks.len(), 2);
    assert_eq!(outline.anchored_blocks[0].target_ref, "notes/design#^arch1");
    assert_eq!(
        outline.anchored_blocks[1].target_ref,
        "notes/design#^store1"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn persistent_index_serves_backlinks_and_tracks_external_and_watcher_updates() {
    let root = temp_vault("persistent_backlinks");
    create_note(&root, "hub").unwrap();
    create_note(&root, "source_a").unwrap();
    create_note(&root, "source_b").unwrap();
    write_note(&root, "hub.md", "# Hub\nMain destination.\n").unwrap();
    write_note(&root, "source_a.md", "Mentions [[hub]] in alpha.\n").unwrap();
    write_note(&root, "source_b.md", "No links yet.\n").unwrap();

    let bl1 = find_backlinks(&root, "hub.md").unwrap();
    assert_eq!(bl1.len(), 1);
    assert_eq!(bl1[0].source_rel_path, "source_a.md");

    // Warm call from persistent derived index
    let bl2 = find_backlinks(&root, "hub.md").unwrap();
    assert_eq!(bl2.len(), 1);

    // External fs::write without watcher active must still invalidate via mtime check
    std::thread::sleep(std::time::Duration::from_millis(20));
    fs::write(root.join("source_b.md"), "Added [[hub]] externally.\n").unwrap();
    let bl3 = find_backlinks(&root, "hub.md").unwrap();
    assert_eq!(bl3.len(), 2);

    // When watcher mode is active, notify_vault_fs_changes updates index and resolve_link/graph
    let _ = snapshot_vault_with_known(&root, None).unwrap();
    set_vault_watcher_active(&root, true);
    let _ = build_vault_graph(&root).unwrap();
    assert_eq!(
        resolve_link(&root, None, "hub").unwrap().as_deref(),
        Some("hub.md")
    );

    fs::write(root.join("source_a.md"), "Removed the link.\n").unwrap();
    notify_vault_fs_changes(&root, false, &["source_a.md".to_string()]);
    let bl4 = find_backlinks(&root, "hub.md").unwrap();
    assert_eq!(bl4.len(), 1);
    assert_eq!(bl4[0].source_rel_path, "source_b.md");

    let g4 = build_vault_graph(&root).unwrap();
    assert_eq!(g4.edges.len(), 1);

    set_vault_watcher_active(&root, false);
    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn lazy_tree_list_dir_children_and_quick_search_work() {
    let root = temp_vault("lazy_tree_quick");
    create_folder(&root, "alpha/nested").unwrap();
    create_folder(&root, "empty_dir").unwrap();
    create_note(&root, "alpha/first").unwrap();
    create_note(&root, "alpha/nested/deep").unwrap();
    create_note(&root, "zeta").unwrap();
    write_note(&root, "alpha/first.md", "# Alpha First\nDetails.\n").unwrap();
    write_note(&root, "alpha/nested/deep.md", "# Deep Thought\nContent.\n").unwrap();
    write_note(&root, "zeta.md", "# Zeta Note\nContent.\n").unwrap();

    let top = list_dir_children(&root, "").unwrap();
    let top_names: Vec<&str> = top.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(top_names, vec!["alpha", "empty_dir", "zeta.md"]);
    assert!(top[0].is_dir && top[0].has_children);
    assert!(top[1].is_dir && !top[1].has_children);
    assert!(!top[2].is_dir && !top[2].has_children);

    let sub = list_dir_children(&root, "alpha").unwrap();
    let sub_names: Vec<&str> = sub.iter().map(|n| n.name.as_str()).collect();
    assert_eq!(sub_names, vec!["nested", "first.md"]);
    assert!(sub[0].has_children);

    let hits_deep = search_pages_quick(&root, "deep", 5).unwrap();
    assert_eq!(hits_deep.len(), 1);
    assert_eq!(hits_deep[0].rel_path, "alpha/nested/deep.md");

    let hits_all = search_pages_quick(&root, "", 2).unwrap();
    assert_eq!(hits_all.len(), 2);

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn search_vault_bm25_phrase_and_stemmer_cases_pass() {
    let root = temp_vault("search_bm25");
    for i in 0..520usize {
        fs::write(
            root.join(format!("john_{i:03}.md")),
            format!("# John Topic {i:03}\n\nGeneral note mentioning john only.\n"),
        )
        .unwrap();
    }
    fs::write(
        root.join("Saint John.md"),
        "# Saint John\n\nHistorical note about Saint John.\n",
    )
    .unwrap();
    fs::write(
        root.join("John McCarthy.md"),
        "# John McCarthy\n\nComputer scientist who coined artificial intelligence.\n",
    )
    .unwrap();
    fs::write(
        root.join("Recognition.md"),
        "# Recognition\n\nPattern recognition overview only.\n",
    )
    .unwrap();
    fs::write(
        root.join("Cognitive Science.md"),
        "# Cognitive Science\n\nStudy of cognitive processes.\n",
    )
    .unwrap();
    fs::write(
        root.join("Code Only.md"),
        "# Code Only\n\n```rust\nlet hidden_phrase = \"john mccarthy lisp\";\n```\n",
    )
    .unwrap();
    fs::write(root.join("Lisp Only.md"), "# Lisp Only\n\nLisp dialects.\n").unwrap();

    let mc = search_vault(&root, "John McCarthy", None, 10).unwrap();
    assert!(!mc.is_empty());
    assert_eq!(mc[0].rel_path, "John McCarthy.md");

    let cog = search_vault(&root, "cognition", None, 10).unwrap();
    assert!(cog.iter().any(|h| h.rel_path == "Cognitive Science.md"));
    assert!(!cog.iter().any(|h| h.rel_path == "Recognition.md"));

    // 2-of-3 coverage beats 1-of-3 coverage when no 3-term doc exists; fenced code skipped.
    let partial = search_vault(&root, "john mccarthy lisp", None, 10).unwrap();
    assert_eq!(partial[0].rel_path, "John McCarthy.md");
    let lisp_pos = partial
        .iter()
        .position(|h| h.rel_path == "Lisp Only.md")
        .unwrap_or(partial.len());
    assert!(lisp_pos > 0);
    assert!(!partial.iter().any(|h| h.rel_path == "Code Only.md"));

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn durable_block_sidecars_migrate_on_folder_rename_and_cleanup_on_folder_delete() {
    let root = temp_vault("blocks_folder_lifecycle");
    create_note(&root, "alpha/guide").unwrap();
    write_note(
        &root,
        "alpha/guide.md",
        "# Storage Layer\n\nPrimary persistence rule. ^rule77\n",
    )
    .unwrap();
    assert!(load_note_block_sidecar(&root, "alpha/guide.md").is_some());

    // Heading slug fallback when ^id does not match any inline or sidecar anchor
    let slug_ref = resolve_block_reference(&root, None, "alpha/guide#^storage-layer")
        .unwrap()
        .unwrap();
    assert!(slug_ref.content.contains("Storage Layer"));
    assert_eq!(slug_ref.block_index, Some(0));

    // Folder rename migrates sidecar
    rename_entry(&root, "alpha", "beta").unwrap();
    assert!(load_note_block_sidecar(&root, "alpha/guide.md").is_none());
    assert!(load_note_block_sidecar(&root, "beta/guide.md").is_some());

    // Folder delete cleans sidecar
    delete_entry(&root, "beta").unwrap();
    assert!(load_note_block_sidecar(&root, "beta/guide.md").is_none());

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn block_math_durable_sidecar_resolution_and_search_indexing() {
    let root = temp_vault("math_sidecar_search");
    create_note(&root, "physics/maxwell").unwrap();
    write_note(
        &root,
        "physics/maxwell.md",
        "# Electromagnetism\n\n$$\n\\nabla \\times \\mathbf{B} = \\mu_0 \\mathbf{J}\n$$\n^maxwell4\n",
    )
    .unwrap();

    let sidecar = load_note_block_sidecar(&root, "physics/maxwell.md").unwrap();
    assert_eq!(sidecar.anchors.len(), 1);
    assert_eq!(sidecar.anchors[0].block_id, "maxwell4");

    // External write strips inline ^maxwell4 -> sidecar still resolves Block::Math
    fs::write(
        root.join("physics/maxwell.md"),
        "# Electromagnetism\n\n$$\n\\nabla \\times \\mathbf{B} = \\mu_0 \\mathbf{J}\n$$\n",
    )
    .unwrap();
    let resolved = resolve_block_reference(&root, None, "physics/maxwell#^maxwell4")
        .unwrap()
        .unwrap();
    assert!(resolved.content.contains("\\nabla \\times \\mathbf{B}"));
    assert_eq!(resolved.block_index, Some(1));

    // Search indexes Block::Math equation text
    let hits = search_vault(&root, "nabla", None, 10).unwrap();
    assert!(hits.iter().any(|h| h.rel_path == "physics/maxwell.md"));

    invalidate_vault_cache(&root);
    let _ = fs::remove_dir_all(&root);
}
