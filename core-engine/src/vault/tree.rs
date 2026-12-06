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

use super::assets::{
    build_asset_index_from_paths, is_under_configured_or_legacy_assets, is_under_dir_prefix,
    resolve_vault_assets_dir, should_index_asset_file,
};
use super::cache::vault_cache_map;
use super::paths::{
    canonical_rel_path, display_path_string, is_ignored_name, is_markdown_file, normalize_rel_path,
    read_git_branch, resolve_vault_path, strip_md_ext,
};
use super::types::{FileTreeNode, PageEntry, VaultScan, VaultSnapshot};
use super::LEGACY_ASSETS_DIR;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use walkdir::{DirEntry, WalkDir};

const LAZY_TREE_THRESHOLD: usize = 1_500;

fn build_tree_dir(
    canon_root: &Path,
    dir: &Path,
    rel_prefix: &str,
    assets_dir: &str,
    visited: &mut HashSet<PathBuf>,
) -> Result<Vec<FileTreeNode>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory {}: {e}", dir.display()))?;

    let mut dirs = Vec::new();
    let mut files = Vec::new();

    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let file_name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&file_name) {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            let Ok(canon_entry) = fs::canonicalize(entry.path()) else {
                continue;
            };
            if !canon_entry.starts_with(canon_root) {
                continue;
            }
        }

        let rel_path = if rel_prefix.is_empty() {
            file_name.clone()
        } else {
            format!("{rel_prefix}/{file_name}")
        };

        let entry_path = entry.path();
        if entry_path.is_dir() {
            let Ok(canon_dir) = fs::canonicalize(&entry_path) else {
                continue;
            };
            if !canon_dir.starts_with(canon_root) || !visited.insert(canon_dir) {
                continue;
            }
            let children = build_tree_dir(canon_root, &entry_path, &rel_path, assets_dir, visited)?;
            let is_empty_assets_subdir = children.is_empty()
                && ((rel_prefix.is_empty()
                    && (file_name.eq_ignore_ascii_case(LEGACY_ASSETS_DIR)
                        || rel_path.eq_ignore_ascii_case(assets_dir)))
                    || is_under_dir_prefix(&rel_path, assets_dir));
            if is_empty_assets_subdir {
                continue;
            }
            dirs.push(FileTreeNode {
                name: file_name,
                rel_path,
                is_dir: true,
                has_children: !children.is_empty(),
                children,
            });
        } else if entry_path.is_file() {
            let in_assets = is_under_configured_or_legacy_assets(&rel_path, assets_dir);
            if (!in_assets && is_markdown_file(&entry_path))
                || (in_assets && should_index_asset_file(&rel_path, &entry_path, assets_dir))
            {
                files.push(FileTreeNode {
                    name: file_name,
                    rel_path,
                    is_dir: false,
                    has_children: false,
                    children: Vec::new(),
                });
            }
        }
    }

    let cmp_name = |a: &FileTreeNode, b: &FileTreeNode| -> Ordering {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
    };
    dirs.sort_by(cmp_name);
    files.sort_by(cmp_name);

    dirs.extend(files);
    Ok(dirs)
}

/// Builds the recursive sidebar tree of folders and `.md` files.
pub fn build_tree(root: &Path) -> Result<Vec<FileTreeNode>, String> {
    if !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let mut visited = HashSet::new();
    visited.insert(canon_root.clone());
    build_tree_dir(&canon_root, &canon_root, "", &assets_dir, &mut visited)
}

fn should_visit_entry(entry: &DirEntry, root_depth: usize) -> bool {
    if entry.depth() <= root_depth {
        return true;
    }
    let name = entry.file_name().to_string_lossy();
    !is_ignored_name(&name)
}

pub(super) fn metadata_stamp(meta: &fs::Metadata) -> (u128, u64) {
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (mtime_nanos, meta.len())
}

pub(super) type PageStampMap = HashMap<String, (u128, u64)>;

pub(super) fn list_pages_with_stamps(
    canon_root: &Path,
) -> Result<(Vec<PageEntry>, PageStampMap), String> {
    let mut pages = Vec::new();
    let mut stamps = HashMap::new();
    let walker = WalkDir::new(canon_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| should_visit_entry(e, 0));

    for entry_res in walker {
        let Ok(entry) = entry_res else {
            continue;
        };
        if !entry.file_type().is_file() || !is_markdown_file(entry.path()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(canon_root) else {
            continue;
        };
        let rel_path = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        if rel_path.is_empty() {
            continue;
        }

        if let Ok(meta) = entry.metadata() {
            stamps.insert(rel_path.clone(), metadata_stamp(&meta));
        }

        let link_target = strip_md_ext(&rel_path);
        let title = entry
            .path()
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| link_target.clone());
        let folder = match rel_path.rsplit_once('/') {
            Some((parent, _)) => parent.to_string(),
            None => String::new(),
        };

        pages.push(PageEntry {
            rel_path,
            title,
            link_target,
            folder,
        });
    }

    pages.sort_by(|a, b| {
        a.rel_path
            .to_ascii_lowercase()
            .cmp(&b.rel_path.to_ascii_lowercase())
    });

    Ok((pages, stamps))
}

/// Returns all `.md` files in the vault as a sorted flat list of `PageEntry`.
pub fn list_pages(root: &Path) -> Result<Vec<PageEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    Ok(list_pages_with_stamps(&canon_root)?.0)
}

/// Picks the initial `.md` file to open when loading a vault.
pub fn pick_initial_file(
    _root: &Path,
    pages: &[PageEntry],
    remembered_file: Option<&str>,
) -> Option<String> {
    if let Some(remembered) = remembered_file {
        if let Ok(norm) = normalize_rel_path(remembered) {
            if let Some(found) = pages
                .iter()
                .find(|p| p.rel_path.eq_ignore_ascii_case(&norm))
            {
                return Some(found.rel_path.clone());
            }
        }
    }

    if let Some(hero) = pages
        .iter()
        .find(|p| p.rel_path.eq_ignore_ascii_case("hero.md"))
    {
        return Some(hero.rel_path.clone());
    }

    pages.first().map(|p| p.rel_path.clone())
}

#[derive(Default)]
struct VaultScanAcc {
    pages: Vec<PageEntry>,
    page_stamps: HashMap<String, (u128, u64)>,
    known_pages: HashMap<String, String>,
    known_dirs: HashSet<String>,
    asset_paths: Vec<String>,
}

fn scan_vault_dir(
    dir: &Path,
    rel_prefix: &str,
    assets_dir: &str,
    acc: &mut VaultScanAcc,
) -> Result<Vec<FileTreeNode>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory {}: {e}", dir.display()))?;

    let mut nodes = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let rel_path = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let path = entry.path();
        let in_assets = is_under_configured_or_legacy_assets(&rel_path, assets_dir);

        if file_type.is_dir() {
            if !in_assets {
                acc.known_dirs.insert(rel_path.to_ascii_lowercase());
            }
            let children = scan_vault_dir(&path, &rel_path, assets_dir, acc)?;
            let is_empty_assets_subdir = children.is_empty()
                && ((rel_prefix.is_empty()
                    && (name.eq_ignore_ascii_case(LEGACY_ASSETS_DIR)
                        || rel_path.eq_ignore_ascii_case(assets_dir)))
                    || is_under_dir_prefix(&rel_path, assets_dir));
            if is_empty_assets_subdir {
                continue;
            }
            nodes.push(FileTreeNode {
                name,
                rel_path,
                is_dir: true,
                has_children: !children.is_empty(),
                children,
            });
        } else if file_type.is_file() && !in_assets && is_markdown_file(&path) {
            let link_target = strip_md_ext(&rel_path);
            let title = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| link_target.clone());
            let folder = rel_prefix.to_string();

            acc.known_pages
                .insert(rel_path.to_ascii_lowercase(), rel_path.clone());
            if let Ok(meta) = entry.metadata() {
                acc.page_stamps
                    .insert(rel_path.clone(), metadata_stamp(&meta));
            }

            acc.pages.push(PageEntry {
                rel_path: rel_path.clone(),
                title,
                link_target,
                folder,
            });
            nodes.push(FileTreeNode {
                name,
                rel_path,
                is_dir: false,
                has_children: false,
                children: Vec::new(),
            });
        } else if file_type.is_file()
            && in_assets
            && should_index_asset_file(&rel_path, &path, assets_dir)
        {
            acc.asset_paths.push(rel_path.clone());
            nodes.push(FileTreeNode {
                name,
                rel_path,
                is_dir: false,
                has_children: false,
                children: Vec::new(),
            });
        }
    }

    nodes.sort_by(|a, b| {
        (!a.is_dir).cmp(&!b.is_dir).then_with(|| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
        })
    });

    Ok(nodes)
}

/// Scans an opened vault in a single traversal, returning snapshot and watcher index maps.
pub fn snapshot_vault_with_known(
    root: &Path,
    remembered_file: Option<&str>,
) -> Result<VaultScan, String> {
    let _test_guard = super::cache::vault_test_guard();
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Failed to open folder {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let mut acc = VaultScanAcc::default();
    let tree = scan_vault_dir(&canon_root, "", &assets_dir, &mut acc)?;

    acc.pages.sort_by(|a, b| {
        a.rel_path
            .to_ascii_lowercase()
            .cmp(&b.rel_path.to_ascii_lowercase())
    });

    let asset_index = Arc::new(build_asset_index_from_paths(
        assets_dir.clone(),
        acc.asset_paths,
    ));

    if let Ok(mut map) = vault_cache_map().lock() {
        let cache = map.entry(canon_root.clone()).or_default();
        if !cache.pages_valid || cache.pages.as_ref() != acc.pages.as_slice() {
            cache.generation = cache.generation.saturating_add(1);
            cache.derived = None;
            cache.pages = Arc::from(acc.pages.as_slice());
            cache.pages_valid = true;
        }
        cache.page_stamps = acc.page_stamps;
        cache.asset_index = Some(asset_index);
    }

    let initial_file = pick_initial_file(&canon_root, &acc.pages, remembered_file);
    let total_pages = acc.pages.len();
    let tree_lazy = total_pages > LAZY_TREE_THRESHOLD;
    let (tree_out, pages_out) = if tree_lazy {
        let mut keep_expanded = HashSet::new();
        if let Some(ref init_rel) = initial_file {
            let parts: Vec<&str> = init_rel.split('/').collect();
            for i in 1..parts.len() {
                keep_expanded.insert(parts[..i].join("/").to_ascii_lowercase());
            }
        }
        (prune_lazy_tree(tree, &keep_expanded), Vec::new())
    } else {
        (tree, acc.pages)
    };
    let root_name = canon_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| display_path_string(&canon_root));
    let git_branch = read_git_branch(&canon_root);

    Ok(VaultScan {
        snapshot: VaultSnapshot {
            root_path: display_path_string(&canon_root),
            root_name,
            tree: tree_out,
            pages: pages_out,
            initial_file,
            git_branch,
            assets_dir,
            tree_lazy,
            total_pages,
        },
        known_pages: acc.known_pages,
        known_dirs: acc.known_dirs,
    })
}

fn prune_lazy_tree(nodes: Vec<FileTreeNode>, keep_expanded: &HashSet<String>) -> Vec<FileTreeNode> {
    nodes
        .into_iter()
        .map(|mut node| {
            if node.is_dir {
                let has_children = !node.children.is_empty();
                node.has_children = has_children;
                if keep_expanded.contains(&node.rel_path.to_ascii_lowercase()) {
                    node.children = prune_lazy_tree(node.children, keep_expanded);
                } else {
                    node.children = Vec::new();
                }
            }
            node
        })
        .collect()
}

fn dir_has_visible_child(dir: &Path, rel_prefix: &str, assets_dir: &str) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        let rel_path = if rel_prefix.is_empty() {
            name
        } else {
            format!("{rel_prefix}/{name}")
        };
        if ft.is_dir() {
            return true;
        }
        if ft.is_file() {
            let in_assets = is_under_configured_or_legacy_assets(&rel_path, assets_dir);
            if (!in_assets && is_markdown_file(&path))
                || (in_assets && should_index_asset_file(&rel_path, &path, assets_dir))
            {
                return true;
            }
        }
    }
    false
}

/// Lists immediate sorted children of a vault directory for lazy sidebar expansion.
pub fn list_dir_children(root: &Path, rel_dir: &str) -> Result<Vec<FileTreeNode>, String> {
    if !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let trimmed = rel_dir.trim().replace('\\', "/");
    let clean_rel = trimmed.trim_matches('/');
    let (target_dir, prefix) = if clean_rel.is_empty() {
        (canon_root.clone(), String::new())
    } else {
        let canon_rel = canonical_rel_path(&canon_root, clean_rel)?;
        let dir_path = resolve_vault_path(&canon_root, &canon_rel)?;
        if !dir_path.is_dir() {
            return Err(format!("Directory not found: {canon_rel}"));
        }
        (dir_path, canon_rel)
    };

    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let entries = fs::read_dir(&target_dir)
        .map_err(|e| format!("Failed to read directory {}: {e}", target_dir.display()))?;
    let mut nodes = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let rel_path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        let path = entry.path();
        let in_assets = is_under_configured_or_legacy_assets(&rel_path, &assets_dir);
        if ft.is_dir() {
            let has_children = dir_has_visible_child(&path, &rel_path, &assets_dir);
            if !has_children
                && ((prefix.is_empty()
                    && (name.eq_ignore_ascii_case(LEGACY_ASSETS_DIR)
                        || rel_path.eq_ignore_ascii_case(&assets_dir)))
                    || is_under_dir_prefix(&rel_path, &assets_dir))
            {
                continue;
            }
            nodes.push(FileTreeNode {
                name,
                rel_path,
                is_dir: true,
                has_children,
                children: Vec::new(),
            });
        } else if ft.is_file()
            && ((!in_assets && is_markdown_file(&path))
                || (in_assets && should_index_asset_file(&rel_path, &path, &assets_dir)))
        {
            nodes.push(FileTreeNode {
                name,
                rel_path,
                is_dir: false,
                has_children: false,
                children: Vec::new(),
            });
        }
    }
    nodes.sort_by(|a, b| {
        (!a.is_dir).cmp(&!b.is_dir).then_with(|| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
        })
    });
    Ok(nodes)
}

fn fuzzy_subsequence(needle: &[u8], haystack: &[u8]) -> bool {
    let mut ni = 0usize;
    for &hb in haystack {
        if ni < needle.len() && hb == needle[ni] {
            ni += 1;
        }
    }
    ni == needle.len()
}

/// Fast Rust-side quick-switcher search over cached vault pages (`Ctrl+P` / `@@` autocomplete).
pub fn search_pages_quick(
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<Vec<PageEntry>, String> {
    let cap = limit.clamp(1, 100);
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let pages: Arc<[PageEntry]> = {
        let cached = vault_cache_map().lock().ok().and_then(|map| {
            map.get(&canon_root)
                .filter(|c| !c.pages.is_empty())
                .map(|c| Arc::clone(&c.pages))
        });
        match cached {
            Some(p) => p,
            None => Arc::from(list_pages(&canon_root)?),
        }
    };

    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Ok(pages.iter().take(cap).cloned().collect());
    }

    let mut b100: Vec<usize> = Vec::new();
    let mut b80: Vec<usize> = Vec::new();
    let mut b60: Vec<usize> = Vec::new();
    let mut b40: Vec<usize> = Vec::new();
    let mut b20: Vec<usize> = Vec::new();
    let q_bytes = q.as_bytes();

    for (idx, p) in pages.iter().enumerate() {
        let title_low = p.title.to_ascii_lowercase();
        let rel_low = p.rel_path.to_ascii_lowercase();
        if title_low == q {
            b100.push(idx);
        } else if title_low.starts_with(&q) {
            b80.push(idx);
        } else if title_low.contains(&q) {
            b60.push(idx);
        } else if rel_low.contains(&q) {
            b40.push(idx);
        } else if b100.len() + b80.len() + b60.len() + b40.len() < cap
            && fuzzy_subsequence(q_bytes, rel_low.as_bytes())
        {
            b20.push(idx);
        }
    }

    let mut out = Vec::with_capacity(cap);
    for bucket in [b100, b80, b60, b40, b20] {
        for idx in bucket {
            if out.len() >= cap {
                return Ok(out);
            }
            out.push(pages[idx].clone());
        }
    }
    Ok(out)
}

/// Builds a complete `VaultSnapshot` for an opened folder.
pub fn snapshot_vault(root: &Path, remembered_file: Option<&str>) -> Result<VaultSnapshot, String> {
    Ok(snapshot_vault_with_known(root, remembered_file)?.snapshot)
}
