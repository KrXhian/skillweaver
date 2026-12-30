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

use super::super::assets::is_under_dir_prefix;
use super::super::paths::{ensure_md_ext, strip_md_ext};
use super::super::*;
use super::temp_vault;
use std::fs;
use std::path::Path;

#[test]
fn save_pasted_image_and_read_data_url_with_assets_tree_omission() {
    let root = temp_vault("images");
    create_note(&root, "hero").unwrap();
    create_note(&root, "notes/sub").unwrap();

    let png_bytes = vec![137u8, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4];
    let input_url = format!(
        "data:image/png;base64,{}",
        crate::base64::encode(&png_bytes)
    );

    let saved_root = save_pasted_image(&root, Some("hero.md"), &input_url).unwrap();
    assert!(
        saved_root
            .markdown_src
            .starts_with("_assets/images/pasted-")
            && saved_root.markdown_src.ends_with(".png")
    );
    assert_eq!(
        read_image_data_url(&root, Some("hero.md"), &saved_root.markdown_src).unwrap(),
        input_url
    );
    // Bare filename resolution works via AssetIndex across _assets/images/
    let bare_name = Path::new(&saved_root.markdown_src)
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    assert_eq!(
        read_image_data_url(&root, Some("notes/sub.md"), bare_name).unwrap(),
        input_url
    );

    let saved_sub = save_pasted_image(&root, Some("notes/sub.md"), &input_url).unwrap();
    assert!(
        saved_sub
            .markdown_src
            .starts_with("../_assets/images/pasted-")
            && saved_sub.markdown_src.ends_with(".png")
    );
    assert_eq!(
        read_image_data_url(&root, Some("notes/sub.md"), &saved_sub.markdown_src).unwrap(),
        input_url
    );

    // Traversal outside vault must fail
    assert!(read_image_data_url(&root, Some("notes/sub.md"), "../../secret.png").is_err());

    // Populated _assets/images/ folder appears in sidebar tree with its image files (but not as .md pages)
    let tree = build_tree(&root).unwrap();
    let assets_dir = tree
        .iter()
        .find(|n| n.is_dir && n.name.eq_ignore_ascii_case("_assets"))
        .expect("populated _assets/ should appear in sidebar tree");
    let images_dir = assets_dir
        .children
        .iter()
        .find(|n| n.is_dir && n.name.eq_ignore_ascii_case("images"))
        .expect("populated _assets/images/ should appear in sidebar tree");
    assert_eq!(images_dir.children.len(), 2);
    assert!(list_pages(&root)
        .unwrap()
        .iter()
        .all(|p| !p.rel_path.starts_with("_assets/")));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn asset_trash_restore_respects_other_notes_and_purge_preserves_dot_skillweaver() {
    let root = temp_vault("asset_trash");
    create_note(&root, "hero").unwrap();
    create_note(&root, "notes/other").unwrap();
    fs::create_dir_all(root.join(".skillweaver")).unwrap();
    fs::write(
        root.join(".skillweaver").join("frontmatter.yml"),
        "title: Test\n",
    )
    .unwrap();

    let png_bytes = vec![137u8, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6];
    let input_url = format!(
        "data:image/png;base64,{}",
        crate::base64::encode(&png_bytes)
    );
    let saved_unused = save_pasted_image(&root, Some("hero.md"), &input_url).unwrap();
    let saved_shared = save_pasted_image(&root, Some("hero.md"), &input_url).unwrap();
    write_note(
        &root,
        "notes/other.md",
        &format!("# Other\n\n![shared](../{})\n", saved_shared.markdown_src),
    )
    .unwrap();

    // Shared asset referenced in another note must NOT be trashed
    assert!(!trash_unused_asset(&root, Some("hero.md"), &saved_shared.markdown_src).unwrap());
    assert!(root.join(&saved_shared.markdown_src).is_file());

    // Unreferenced asset moves into .skillweaver/.trash/_session_assets/_assets/images/ and vanishes from tree
    assert!(trash_unused_asset(&root, Some("hero.md"), &saved_unused.markdown_src).unwrap());
    assert!(!root.join(&saved_unused.markdown_src).exists());
    let trash_rel = &saved_unused.markdown_src;
    assert!(root
        .join(".skillweaver")
        .join(".trash")
        .join("_session_assets")
        .join(trash_rel)
        .is_file());
    let tree_after_trash = build_tree(&root).unwrap();
    let assets_after_trash = tree_after_trash
        .iter()
        .find(|n| n.name == "_assets")
        .unwrap()
        .children
        .iter()
        .find(|n| n.name == "images")
        .unwrap();
    assert_eq!(assets_after_trash.children.len(), 1);
    assert_eq!(
        assets_after_trash.children[0].rel_path,
        saved_shared.markdown_src
    );

    // Undo restores the trashed asset back into _assets/images/ and tree
    assert!(restore_trashed_asset(&root, Some("hero.md"), &saved_unused.markdown_src).unwrap());
    assert!(root.join(&saved_unused.markdown_src).is_file());
    assert!(!root
        .join(".skillweaver")
        .join(".trash")
        .join("_session_assets")
        .join(trash_rel)
        .exists());
    let tree_after_restore = build_tree(&root).unwrap();
    let assets_after_restore = tree_after_restore
        .iter()
        .find(|n| n.name == "_assets")
        .unwrap()
        .children
        .iter()
        .find(|n| n.name == "images")
        .unwrap();
    assert_eq!(assets_after_restore.children.len(), 2);

    // Trash again, then purge: removes .skillweaver/.trash/_session_assets/ while keeping frontmatter.yml
    assert!(trash_unused_asset(&root, Some("hero.md"), &saved_unused.markdown_src).unwrap());
    purge_asset_trash(&root);
    assert!(!root
        .join(".skillweaver")
        .join(".trash")
        .join("_session_assets")
        .exists());
    assert!(root.join(".skillweaver").join("frontmatter.yml").is_file());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn classified_assets_config_override_and_legacy_assets_fallback_work() {
    let root = temp_vault("assets_cfg_legacy");
    create_note(&root, "hero").unwrap();

    // Invalid dotfolder config falls back safely to _assets
    fs::create_dir_all(root.join(".skillweaver")).unwrap();
    fs::write(
        root.join(".skillweaver/config.yml"),
        "assets_dir: .assets\n",
    )
    .unwrap();
    assert_eq!(resolve_vault_assets_dir(&root), "_assets");
    assert_eq!(
        classify_asset_rel_path(&root, "demo.png").unwrap(),
        "_assets/images/demo.png"
    );
    assert_eq!(
        classify_asset_rel_path(&root, "clip.mp3").unwrap(),
        "_assets/audio/clip.mp3"
    );
    assert_eq!(
        classify_asset_rel_path(&root, "walkthrough.mp4").unwrap(),
        "_assets/video/walkthrough.mp4"
    );
    assert_eq!(
        classify_asset_rel_path(&root, "spec.pdf").unwrap(),
        "_assets/files/spec.pdf"
    );

    // Valid per-vault override in config.yml
    fs::write(
        root.join(".skillweaver/config.yml"),
        "assets_dir: \"attachments\"\n",
    )
    .unwrap();
    assert_eq!(resolve_vault_assets_dir(&root), "attachments");
    let png_bytes = vec![137u8, 80, 78, 71, 13, 10, 26, 10, 4, 3, 2, 1];
    let input_url = format!(
        "data:image/png;base64,{}",
        crate::base64::encode(&png_bytes)
    );
    let saved = save_pasted_image(&root, Some("hero.md"), &input_url).unwrap();
    assert!(saved.markdown_src.starts_with("attachments/images/pasted-"));

    // Legacy flat assets/ file still resolves and can be trashed/restored
    fs::create_dir_all(root.join("assets")).unwrap();
    fs::write(root.join("assets/legacy-diagram.png"), &png_bytes).unwrap();
    invalidate_asset_index(&root);
    assert_eq!(
        read_image_data_url(&root, Some("hero.md"), "legacy-diagram.png").unwrap(),
        input_url
    );
    assert!(trash_unused_asset(&root, Some("hero.md"), "assets/legacy-diagram.png").unwrap());
    assert!(root
        .join(".skillweaver/.trash/_session_assets/assets/legacy-diagram.png")
        .is_file());
    assert!(restore_trashed_asset(&root, Some("hero.md"), "assets/legacy-diagram.png").unwrap());
    assert!(root.join("assets/legacy-diagram.png").is_file());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn unicode_emoji_filenames_and_wikilinks_never_panic_on_byte_boundaries() {
    assert!(!is_under_dir_prefix(
        "\u{1F5C2}\u{FE0F} Plugins.md",
        "assets"
    ));
    assert!(!is_under_dir_prefix(
        "\u{1F5C2}\u{FE0F} Plugins.md",
        "_assets"
    ));
    assert!(is_under_dir_prefix(
        "_assets/\u{1F5C2}\u{FE0F} Diagram.png",
        "_assets"
    ));
    assert_eq!(strip_md_ext("\u{1F4CC}"), "\u{1F4CC}");
    assert_eq!(
        strip_md_ext("\u{1F5C2}\u{FE0F} Plugins.md"),
        "\u{1F5C2}\u{FE0F} Plugins"
    );
    assert_eq!(
        ensure_md_ext("Notes \u{1F5C2}\u{FE0F}"),
        "Notes \u{1F5C2}\u{FE0F}.md"
    );

    let root = temp_vault("emoji_utf8");
    fs::create_dir_all(root.join("\u{1F5C2}\u{FE0F} Folder")).unwrap();
    fs::write(
        root.join("\u{1F5C2}\u{FE0F} Plugins.md"),
        "# Plugins\nSee [[\u{1F4CC}]].\n",
    )
    .unwrap();
    fs::write(
        root.join("\u{1F4CC}.md"),
        "# Pin\nSee [[\u{1F5C2}\u{FE0F} Plugins]].\n",
    )
    .unwrap();
    fs::write(
        root.join("\u{1F5C2}\u{FE0F} Folder/Notes \u{1F5C2}\u{FE0F}.md"),
        "# Folder Note\nLinks [[\u{1F5C2}\u{FE0F} Plugins]] and [[\u{1F4CC}]].\n",
    )
    .unwrap();

    let tree = build_tree(&root).unwrap();
    assert!(!tree.is_empty());

    let scan = snapshot_vault_with_known(&root, None).unwrap();
    assert_eq!(scan.snapshot.pages.len(), 3);

    let graph = build_vault_graph(&root).unwrap();
    assert_eq!(graph.nodes.len(), 3);
    assert_eq!(graph.edges.len(), 4);

    let _ = fs::remove_dir_all(&root);
}
