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

use super::*;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_vault(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("skillweaver_folder_{name}_{nanos}"));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn extract_fast_note_title_strips_frontmatter_comments_markup_and_block_id() {
    let root = temp_vault("fast_title");
    let note = root.join("01 - Rust Loader Main Data.md");
    let content = concat!(
        "---\n",
        "status: draft\n",
        "owner: Frobbly Foundation\n",
        "---\n",
        "<!-- internal comment\n",
        "spanning two lines -->\n",
        "style:color=blue;bg=blue\n\n",
        "# **Rust Data Pipelines** [[Core|Core]] ^showcase-top\n\n",
        "Body paragraph below.\n"
    );
    fs::write(&note, content).unwrap();

    let title = extract_fast_note_title(&note, "01 - Rust Loader Main Data");
    assert_eq!(title, "Rust Data Pipelines Core");

    let fallback_note = root.join("empty.md");
    fs::write(&fallback_note, "---\ntags: a\n---\n\n").unwrap();
    assert_eq!(extract_fast_note_title(&fallback_note, "empty"), "empty");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn folder_properties_yaml_round_trip_and_cleanup_when_empty() {
    let root = temp_vault("props");
    let folder = root.join("01 - Rust Data Loader");
    fs::create_dir_all(&folder).unwrap();

    let saved = save_folder_properties(
        &folder,
        vec![
            FolderProperty {
                key: "status".to_string(),
                value: "active".to_string(),
            },
            FolderProperty {
                key: "summary".to_string(),
                value: "Phase 1: core #pipeline".to_string(),
            },
            FolderProperty {
                key: "status".to_string(),
                value: "reviewed".to_string(),
            },
        ],
    )
    .unwrap();

    assert_eq!(saved.len(), 2);
    assert_eq!(saved[0].value, "reviewed");

    let loaded = read_folder_properties(&folder).unwrap();
    assert_eq!(loaded, saved);
    assert!(folder.join(".skillweaver/frontmatter.yml").is_file());

    let cleared = save_folder_properties(&folder, Vec::new()).unwrap();
    assert!(cleared.is_empty());
    assert!(!folder.join(".skillweaver/frontmatter.yml").exists());
    assert!(!folder.join(".skillweaver").exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn folder_template_crud_and_create_note_substitutes_placeholders_and_frontmatter() {
    let root = temp_vault("templates");
    let sub = root.join("Pipelines");
    fs::create_dir_all(&sub).unwrap();

    save_folder_properties(
        &sub,
        vec![FolderProperty {
            key: "area".to_string(),
            value: "Data Loader".to_string(),
        }],
    )
    .unwrap();

    let tpl = save_folder_template(
        &sub,
        "Pipelines",
        None,
        "Design Spec",
        "Architecture note template",
        "# {{title}}\n\nCreated on {{date}}.\n",
    )
    .unwrap();
    assert_eq!(tpl.file_name, "design-spec.md");
    assert_eq!(
        tpl.rel_path,
        "Pipelines/.skillweaver/templates/design-spec.md"
    );

    let list = read_folder_templates(&sub, "Pipelines").unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].name, "Design Spec");

    let rel = create_note_from_template(&root, "Pipelines", "CSV Ingestion", Some(&tpl.file_name))
        .unwrap();
    assert_eq!(rel, "Pipelines/CSV Ingestion.md");

    let disk = fs::read_to_string(sub.join("CSV Ingestion.md")).unwrap();
    assert!(disk.starts_with("---\narea: Data Loader\n---\n\n# CSV Ingestion"));
    assert!(!disk.contains("{{title}}"));
    assert!(!disk.contains("{{date}}"));

    delete_folder_template(&sub, &tpl.file_name).unwrap();
    assert!(read_folder_templates(&sub, "Pipelines").unwrap().is_empty());
    assert!(!sub.join(".skillweaver/templates").exists());
    // frontmatter.yml still exists, so .skillweaver dir stays intact
    assert!(sub.join(".skillweaver/frontmatter.yml").exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn get_folder_overview_skips_dotfiles_and_collects_dirs_and_notes() {
    let root = temp_vault("overview");
    let sub = root.join("Submodule");
    let nested = sub.join("Nested");
    let hidden = root.join(".skillweaver");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir_all(&hidden).unwrap();
    fs::write(hidden.join("ignored.md"), "# Secret").unwrap();
    fs::write(nested.join("inner.md"), "# Inner").unwrap();
    fs::write(sub.join("deep.md"), "# Deep").unwrap();
    fs::write(root.join("alpha.md"), "# Alpha Title ^top").unwrap();
    fs::write(root.join("notes.txt"), "not markdown").unwrap();

    let overview = get_folder_overview(&root, "").unwrap();
    assert_eq!(overview.folder_rel, "");
    assert_eq!(overview.props_rel_path, ".skillweaver/frontmatter.yml");
    assert_eq!(overview.entries.len(), 2);

    assert_eq!(overview.entries[0].kind, "dir");
    assert_eq!(overview.entries[0].name, "Submodule");
    assert_eq!(overview.entries[0].child_count, 2);

    assert_eq!(overview.entries[1].kind, "note");
    assert_eq!(overview.entries[1].file_name, "alpha.md");
    assert_eq!(overview.entries[1].title.as_deref(), Some("Alpha Title"));

    let _ = fs::remove_dir_all(&root);
}
