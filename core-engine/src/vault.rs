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

use crate::markdown::{self, Block};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::{DirEntry, WalkDir};

const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
const MAX_CACHED_TEXT_BYTES: usize = 128 * 1024 * 1024;
pub const DEFAULT_ASSETS_DIR: &str = "_assets";
const LEGACY_ASSETS_DIR: &str = "assets";
const VAULT_CONFIG_REL: &str = ".skillweaver/config.yml";
static IMAGE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Classified vault asset media categories for structured `<assets_dir>/<subdir>/` storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssetKind {
    Image,
    Audio,
    Video,
    File,
}

impl AssetKind {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" | "avif" => {
                Some(Self::Image)
            }
            "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "opus" => Some(Self::Audio),
            "mp4" | "webm" | "mov" | "mkv" | "avi" => Some(Self::Video),
            "pdf" | "csv" | "tsv" | "txt" | "json" | "xml" | "yaml" | "yml" | "zip" | "tar"
            | "gz" | "7z" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "epub" => {
                Some(Self::File)
            }
            _ => None,
        }
    }

    pub fn subdir(self) -> &'static str {
        match self {
            Self::Image => "images",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::File => "files",
        }
    }
}

#[derive(Clone, Default)]
struct AssetIndex {
    assets_dir: String,
    by_rel_lower: HashMap<String, String>,
    by_filename_lower: HashMap<String, Vec<String>>,
}

struct CachedNoteEntry {
    mtime_nanos: u128,
    byte_len: u64,
    est_tokens: usize,
    skill_slug: Option<String>,
    raw_links: Vec<String>,
    raw_asset_names: Vec<String>,
    content: Option<Arc<String>>,
}

#[derive(Clone)]
struct DerivedVaultIndex {
    pages: Vec<PageEntry>,
    by_link_target: HashMap<String, usize>,
    by_title: HashMap<String, Vec<usize>>,
    index_by_rel_lower: HashMap<String, usize>,
    note_edges: Vec<(usize, usize, usize)>,
    in_deg: Vec<usize>,
    out_deg: Vec<usize>,
    reverse_links: Vec<Vec<usize>>,
    global_pagerank: Vec<f64>,
    asset_ref_notes_by_name: HashMap<String, Vec<usize>>,
    full_graph: Option<Arc<VaultGraph>>,
}

impl DerivedVaultIndex {
    fn resolve_idx(&self, current_rel: Option<&str>, raw_target: &str) -> Option<usize> {
        resolve_in_lookup_maps(
            &self.pages,
            &self.by_link_target,
            &self.by_title,
            current_rel,
            raw_target,
        )
    }

    fn resolve(&self, current_rel: Option<&str>, raw_target: &str) -> Option<&str> {
        self.resolve_idx(current_rel, raw_target)
            .map(|idx| self.pages[idx].rel_path.as_str())
    }
}

#[derive(Default)]
struct VaultIndexCache {
    generation: u64,
    watcher_active: bool,
    pages_valid: bool,
    pages: Vec<PageEntry>,
    entries: HashMap<String, Arc<CachedNoteEntry>>,
    dirty_entries: HashSet<String>,
    cached_text_bytes: usize,
    derived: Option<Arc<DerivedVaultIndex>>,
    asset_index: Option<Arc<AssetIndex>>,
}

static VAULT_INDEX_CACHE: OnceLock<Mutex<HashMap<PathBuf, VaultIndexCache>>> = OnceLock::new();

fn vault_cache_map() -> &'static Mutex<HashMap<PathBuf, VaultIndexCache>> {
    VAULT_INDEX_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Resolves the configured vault assets directory from `.skillweaver/config.yml`, defaulting to `_assets`.
pub fn resolve_vault_assets_dir(root: &Path) -> String {
    let config_path = root.join(VAULT_CONFIG_REL);
    let Ok(raw) = fs::read_to_string(config_path) else {
        return DEFAULT_ASSETS_DIR.to_string();
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, val)) = trimmed.split_once(':') else {
            continue;
        };
        let key_clean = key.trim();
        if !key_clean.eq_ignore_ascii_case("assets_dir")
            && !key_clean.eq_ignore_ascii_case("attachments_dir")
        {
            continue;
        }
        let unquoted = val
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .replace('\\', "/");
        let cleaned = unquoted.trim().trim_matches('/');
        if cleaned.is_empty() || cleaned.eq_ignore_ascii_case(".skillweaver") {
            return DEFAULT_ASSETS_DIR.to_string();
        }
        if let Ok(norm) = normalize_rel_path(cleaned) {
            if !norm.split('/').any(|s| s.starts_with('.'))
                && norm.split('/').count() <= 3
                && !norm.eq_ignore_ascii_case("node_modules")
                && !norm.eq_ignore_ascii_case("target")
            {
                return norm;
            }
        }
    }
    DEFAULT_ASSETS_DIR.to_string()
}

/// Maps an asset filename to its classified vault-relative destination (`<assets_dir>/<subdir>/<file_name>`).
pub fn classify_asset_rel_path(root: &Path, file_name: &str) -> Result<String, String> {
    let clean_name = file_name.trim();
    if clean_name.is_empty()
        || clean_name.contains('/')
        || clean_name.contains('\\')
        || clean_name.starts_with('.')
    {
        return Err("Invalid asset file name".to_string());
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let kind = AssetKind::from_path(Path::new(clean_name)).unwrap_or(AssetKind::File);
    normalize_rel_path(&format!("{assets_dir}/{}/{clean_name}", kind.subdir()))
}

fn is_under_dir_prefix(rel_path: &str, dir_prefix: &str) -> bool {
    let r = rel_path.as_bytes();
    let p = dir_prefix.as_bytes();
    r.eq_ignore_ascii_case(p)
        || (r.len() > p.len() && r[p.len()] == b'/' && r[..p.len()].eq_ignore_ascii_case(p))
}

fn is_under_configured_or_legacy_assets(rel_path: &str, assets_dir: &str) -> bool {
    is_under_dir_prefix(rel_path, assets_dir)
        || is_under_dir_prefix(rel_path, LEGACY_ASSETS_DIR)
        || is_in_assets_dir(rel_path)
}

fn is_classified_legacy_asset(rel_path: &str, path: &Path) -> bool {
    if is_image_file(path) {
        return true;
    }
    let Some((dir, _)) = rel_path.rsplit_once('/') else {
        return false;
    };
    let in_typed_subdir = dir.split('/').any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "images" | "audio" | "video" | "files"
        )
    });
    in_typed_subdir && AssetKind::from_path(path).is_some()
}

fn should_index_asset_file(rel_path: &str, path: &Path, assets_dir: &str) -> bool {
    if is_under_dir_prefix(rel_path, assets_dir) {
        AssetKind::from_path(path).is_some()
    } else if is_under_dir_prefix(rel_path, LEGACY_ASSETS_DIR) || is_in_assets_dir(rel_path) {
        is_classified_legacy_asset(rel_path, path)
    } else {
        false
    }
}

fn build_asset_index_from_paths(assets_dir: String, mut rel_paths: Vec<String>) -> AssetIndex {
    let primary_prefix = format!("{assets_dir}/");
    rel_paths.sort_by(|a, b| {
        let a_primary = is_under_dir_prefix(a, &assets_dir) || a.starts_with(&primary_prefix);
        let b_primary = is_under_dir_prefix(b, &assets_dir) || b.starts_with(&primary_prefix);
        b_primary
            .cmp(&a_primary)
            .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
    });

    let mut by_rel_lower = HashMap::with_capacity(rel_paths.len());
    let mut by_filename_lower: HashMap<String, Vec<String>> = HashMap::new();
    for rel in rel_paths {
        let rel_lower = rel.to_ascii_lowercase();
        if by_rel_lower.contains_key(&rel_lower) {
            continue;
        }
        if let Some(fname) = Path::new(&rel).file_name().and_then(|n| n.to_str()) {
            let fname_lower = fname.to_ascii_lowercase();
            let list = by_filename_lower.entry(fname_lower).or_default();
            if !list
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(&rel))
            {
                list.push(rel.clone());
            }
        }
        by_rel_lower.insert(rel_lower, rel);
    }

    AssetIndex {
        assets_dir,
        by_rel_lower,
        by_filename_lower,
    }
}

fn collect_disk_asset_paths(canon_root: &Path, assets_dir: &str) -> Vec<String> {
    let mut scan_roots: Vec<(String, PathBuf)> = Vec::new();
    let configured_dir = canon_root.join(assets_dir);
    if configured_dir.is_dir() {
        scan_roots.push((assets_dir.to_string(), configured_dir));
    }
    if !assets_dir.eq_ignore_ascii_case(LEGACY_ASSETS_DIR) {
        let legacy_dir = canon_root.join(LEGACY_ASSETS_DIR);
        if legacy_dir.is_dir() {
            scan_roots.push((LEGACY_ASSETS_DIR.to_string(), legacy_dir));
        }
    }

    let mut out = Vec::new();
    let mut seen_dirs = HashSet::new();
    for (_, dir_path) in scan_roots {
        let walker = WalkDir::new(&dir_path)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                !name.starts_with('.')
            });
        for entry in walker.flatten() {
            if entry.file_type().is_dir() {
                if let Ok(cd) = fs::canonicalize(entry.path()) {
                    if !cd.starts_with(canon_root) || !seen_dirs.insert(cd) {
                        continue;
                    }
                }
                continue;
            }
            if !entry.file_type().is_file() {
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
            if !rel_path.is_empty() && should_index_asset_file(&rel_path, entry.path(), assets_dir)
            {
                out.push(rel_path);
            }
        }
    }
    out
}

fn ensure_asset_index(canon_root: &Path) -> Arc<AssetIndex> {
    let assets_dir = resolve_vault_assets_dir(canon_root);
    if let Ok(map) = vault_cache_map().lock() {
        if let Some(cache) = map.get(canon_root) {
            if let Some(ref existing) = cache.asset_index {
                if existing.assets_dir.eq_ignore_ascii_case(&assets_dir) {
                    return Arc::clone(existing);
                }
            }
        }
    }
    let paths = collect_disk_asset_paths(canon_root, &assets_dir);
    let idx = Arc::new(build_asset_index_from_paths(assets_dir, paths));
    if let Ok(mut map) = vault_cache_map().lock() {
        let cache = map.entry(canon_root.to_path_buf()).or_default();
        cache.asset_index = Some(Arc::clone(&idx));
    }
    idx
}

/// Invalidates only the cached asset index for `root` (called on external asset/config changes).
pub fn invalidate_asset_index(root: &Path) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.asset_index = None;
        }
    }
}

fn note_file_stamp(full_path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(full_path).ok()?;
    let mtime_nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((mtime_nanos, meta.len()))
}

fn remove_cached_entry(cache: &mut VaultIndexCache, rel_path: &str) {
    if let Some(prev) = cache.entries.remove(rel_path) {
        if let Some(ref txt) = prev.content {
            cache.cached_text_bytes = cache.cached_text_bytes.saturating_sub(txt.len());
        }
        return;
    }
    let target_lower = rel_path.to_ascii_lowercase();
    let matched_key = cache
        .entries
        .keys()
        .find(|k| k.to_ascii_lowercase() == target_lower)
        .cloned();
    if let Some(key) = matched_key {
        if let Some(prev) = cache.entries.remove(&key) {
            if let Some(ref txt) = prev.content {
                cache.cached_text_bytes = cache.cached_text_bytes.saturating_sub(txt.len());
            }
        }
    }
}

/// Invalidates a single cached note entry for `root` after a write, create, or delete.
pub fn invalidate_vault_cache_entry(root: &Path, rel_path: &str) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let norm = normalize_rel_path(rel_path).unwrap_or_else(|_| rel_path.to_string());
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.derived = None;
            cache.dirty_entries.insert(norm.to_ascii_lowercase());
            remove_cached_entry(cache, &norm);
        }
    }
}

fn invalidate_vault_structure_and_entry(root: &Path, rel_path: &str) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let norm = normalize_rel_path(rel_path).unwrap_or_else(|_| rel_path.to_string());
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.pages_valid = false;
            cache.derived = None;
            cache.dirty_entries.insert(norm.to_ascii_lowercase());
            remove_cached_entry(cache, &norm);
        }
    }
}

/// Marks whether an active OS filesystem watcher keeps the cached vault list fresh for `root`.
pub fn set_vault_watcher_active(root: &Path, active: bool) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        let cache = map.entry(canon_root).or_default();
        cache.watcher_active = active;
        if !active {
            cache.pages_valid = false;
            cache.dirty_entries.clear();
        }
    }
}

/// Marks the cached page list for `root` stale so the next access rescans disk cleanly.
pub fn mark_vault_needs_rescan(root: &Path) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.pages_valid = false;
            cache.derived = None;
        }
    }
}

/// Updates the persistent cache immediately when the OS watcher detects external filesystem changes.
pub fn notify_vault_fs_changes(root: &Path, tree_changed: bool, changed_rels: &[String]) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.derived = None;
            if tree_changed {
                cache.pages_valid = false;
            }
            let cur_assets_dir = cache
                .asset_index
                .as_ref()
                .map(|a| a.assets_dir.clone())
                .unwrap_or_else(|| DEFAULT_ASSETS_DIR.to_string());
            for raw in changed_rels {
                let norm = normalize_rel_path(raw)
                    .unwrap_or_else(|_| raw.replace('\\', "/").trim_matches('/').to_string());
                if norm.is_empty() {
                    continue;
                }
                if norm.eq_ignore_ascii_case(VAULT_CONFIG_REL)
                    || is_under_configured_or_legacy_assets(&norm, &cur_assets_dir)
                {
                    cache.asset_index = None;
                }
                cache.dirty_entries.insert(norm.to_ascii_lowercase());
                remove_cached_entry(cache, &norm);
            }
        }
    }
}

/// Returns cached raw Markdown for `rel_path` if already indexed in memory (zero disk I/O).
pub fn get_cached_note_content(root: &Path, rel_path: &str) -> Option<Arc<String>> {
    let canon_root = fs::canonicalize(root).ok()?;
    let norm = normalize_rel_path(rel_path).ok()?;
    let map = vault_cache_map().lock().ok()?;
    let cache = map.get(&canon_root)?;
    cache
        .entries
        .get(&norm)
        .and_then(|entry| entry.content.as_ref().map(Arc::clone))
}

/// Pre-warms note contents, link graph, reverse backlinks, PageRank, and AssetIndex in RAM.
pub fn prewarm_vault_index(root: &Path) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let _ = ensure_vault_state(&canon_root, true);
    let _ = build_vault_graph(&canon_root);
    let _ = ensure_asset_index(&canon_root);
}

/// Clears all cached note entries for `root` (used after multi-file renames or folder deletes).
pub fn invalidate_vault_cache(root: &Path) {
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        map.remove(&canon_root);
    }
}

fn push_asset_name_candidate(raw_target: &str, out: &mut Vec<String>) {
    let trimmed = decode_percent_spaces(raw_target.trim()).replace('\\', "/");
    let no_frag = trimmed
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim();
    if no_frag.is_empty()
        || no_frag.starts_with("http://")
        || no_frag.starts_with("https://")
        || no_frag.starts_with("data:")
        || no_frag.starts_with("mailto:")
    {
        return;
    }
    let fname = no_frag.rsplit('/').next().unwrap_or(no_frag).trim();
    if fname.is_empty() || AssetKind::from_path(Path::new(fname)).is_none() {
        return;
    }
    let lower = fname.to_ascii_lowercase();
    if !out.contains(&lower) {
        out.push(lower);
    }
}

fn extract_asset_ref_names_fast(raw_md: &str) -> Vec<String> {
    if !raw_md.contains("](") && !raw_md.contains("[[") {
        return Vec::new();
    }
    let mut names = Vec::new();

    let mut rest = raw_md;
    while let Some(pos) = rest.find("](") {
        let after = &rest[pos + 2..];
        let end = after.find([')', '\n']).unwrap_or(after.len());
        let inside = after[..end].trim();
        let target = if let Some(inner) = inside.strip_prefix('<') {
            inner.split('>').next().unwrap_or(inner)
        } else if let Some((path_only, _)) = inside.split_once(" \"") {
            path_only
        } else {
            inside
        };
        push_asset_name_candidate(target, &mut names);
        rest = &after[end..];
    }

    let mut wiki_rest = raw_md;
    while let Some(pos) = wiki_rest.find("[[") {
        let after = &wiki_rest[pos + 2..];
        let Some(end) = after.find("]]") else {
            break;
        };
        let inner = &after[..end];
        if !inner.contains('\n') {
            let target = inner.split('|').next().unwrap_or(inner);
            push_asset_name_candidate(target, &mut names);
        }
        wiki_rest = &after[end + 2..];
    }

    names
}

fn build_cached_note_entry(
    canon_root: &Path,
    page: &PageEntry,
    cached_opt: Option<&Arc<CachedNoteEntry>>,
    need_content: bool,
    trust_clean: bool,
) -> (Option<Arc<CachedNoteEntry>>, bool, bool) {
    if trust_clean {
        if let Some(cached) = cached_opt {
            if !need_content || cached.content.is_some() {
                return (Some(Arc::clone(cached)), false, false);
            }
        }
    }

    let full_path = canon_root.join(&page.rel_path);
    let Some((mtime_nanos, byte_len)) = note_file_stamp(&full_path) else {
        return (None, false, cached_opt.is_some());
    };

    if let Some(cached) = cached_opt {
        if cached.mtime_nanos == mtime_nanos
            && cached.byte_len == byte_len
            && (!need_content || cached.content.is_some())
        {
            return (Some(Arc::clone(cached)), false, false);
        }
    }

    let Ok(raw_md) = fs::read_to_string(&full_path) else {
        return (None, false, cached_opt.is_some());
    };

    let est_tokens = estimate_tokens_fast(&raw_md);
    let skill_slug = detect_vault_skill_slug(&page.rel_path, &raw_md);
    let raw_links: Vec<String> = markdown::extract_links(&raw_md)
        .into_iter()
        .filter_map(|link| {
            let base_target = link.target.split('#').next().unwrap_or(&link.target).trim();
            if base_target.is_empty() || is_external_or_asset_target(base_target) {
                None
            } else {
                Some(base_target.to_string())
            }
        })
        .collect();
    let raw_asset_names = extract_asset_ref_names_fast(&raw_md);

    let entry = Arc::new(CachedNoteEntry {
        mtime_nanos,
        byte_len,
        est_tokens,
        skill_slug,
        raw_links,
        raw_asset_names,
        content: Some(Arc::new(raw_md)),
    });
    (Some(entry), true, false)
}

struct CachedChunkOutput {
    results: Vec<Option<Arc<CachedNoteEntry>>>,
    updates: Vec<(String, Arc<CachedNoteEntry>)>,
    missing_paths: Vec<String>,
    any_changed: bool,
}

type CachedNotesVec = Vec<Option<Arc<CachedNoteEntry>>>;
type VaultStateTuple = (Arc<DerivedVaultIndex>, CachedNotesVec, u64);

fn collect_cached_notes_with_change(
    canon_root: &Path,
    pages: &[PageEntry],
    need_content: bool,
) -> (Vec<Option<Arc<CachedNoteEntry>>>, bool) {
    let (snapshots, watcher_active, dirty_entries): (
        Vec<Option<Arc<CachedNoteEntry>>>,
        bool,
        HashSet<String>,
    ) = {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(canon_root) {
                let snaps = pages
                    .iter()
                    .map(|p| cache.entries.get(&p.rel_path).cloned())
                    .collect();
                (snaps, cache.watcher_active, cache.dirty_entries.clone())
            } else {
                (vec![None; pages.len()], false, HashSet::new())
            }
        } else {
            (vec![None; pages.len()], false, HashSet::new())
        }
    };

    if watcher_active && dirty_entries.is_empty() {
        let all_valid = snapshots
            .iter()
            .all(|opt| matches!(opt, Some(c) if !need_content || c.content.is_some()));
        if all_valid {
            return (snapshots, false);
        }
    }

    let mut results: Vec<Option<Arc<CachedNoteEntry>>> = Vec::with_capacity(pages.len());
    let mut updates: Vec<(String, Arc<CachedNoteEntry>)> = Vec::new();
    let mut missing_paths: Vec<String> = Vec::new();
    let mut any_changed = false;

    if pages.len() >= 128
        && (!watcher_active
            || dirty_entries.len() > 16
            || snapshots.iter().filter(|s| s.is_none()).count() > 32)
    {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 12)
            .min(pages.len());
        let chunk_size = pages.len().div_ceil(num_threads);
        let dirty_ref = &dirty_entries;
        let chunk_outputs: Vec<CachedChunkOutput> = std::thread::scope(|scope| {
            let handles: Vec<_> = pages
                .chunks(chunk_size)
                .zip(snapshots.chunks(chunk_size))
                .map(|(page_chunk, snap_chunk)| {
                    scope.spawn(move || {
                        let mut c_res = Vec::with_capacity(page_chunk.len());
                        let mut c_upd = Vec::new();
                        let mut c_miss = Vec::new();
                        let mut c_changed = false;
                        for (page, cached_opt) in page_chunk.iter().zip(snap_chunk.iter()) {
                            let is_dirty = watcher_active
                                && dirty_ref.contains(&page.rel_path.to_ascii_lowercase());
                            let trust_clean = watcher_active && !is_dirty;
                            let (entry_opt, updated, removed) = build_cached_note_entry(
                                canon_root,
                                page,
                                cached_opt.as_ref(),
                                need_content,
                                trust_clean,
                            );
                            if updated {
                                if let Some(ref e) = entry_opt {
                                    c_upd.push((page.rel_path.clone(), Arc::clone(e)));
                                }
                                c_changed = true;
                            } else if removed {
                                c_miss.push(page.rel_path.clone());
                                c_changed = true;
                            }
                            if entry_opt.is_none() && cached_opt.is_none() {
                                c_miss.push(page.rel_path.clone());
                            }
                            c_res.push(entry_opt);
                        }
                        CachedChunkOutput {
                            results: c_res,
                            updates: c_upd,
                            missing_paths: c_miss,
                            any_changed: c_changed,
                        }
                    })
                })
                .collect();

            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });

        for chunk in chunk_outputs {
            results.extend(chunk.results);
            updates.extend(chunk.updates);
            missing_paths.extend(chunk.missing_paths);
            any_changed = any_changed || chunk.any_changed;
        }
    } else {
        for (page, cached_opt) in pages.iter().zip(snapshots.iter()) {
            let is_dirty =
                watcher_active && dirty_entries.contains(&page.rel_path.to_ascii_lowercase());
            let trust_clean = watcher_active && !is_dirty;
            let (entry_opt, updated, removed) = build_cached_note_entry(
                canon_root,
                page,
                cached_opt.as_ref(),
                need_content,
                trust_clean,
            );
            if updated {
                if let Some(ref e) = entry_opt {
                    updates.push((page.rel_path.clone(), Arc::clone(e)));
                }
                any_changed = true;
            } else if removed {
                missing_paths.push(page.rel_path.clone());
                any_changed = true;
            }
            if entry_opt.is_none() && cached_opt.is_none() {
                missing_paths.push(page.rel_path.clone());
            }
            results.push(entry_opt);
        }
    }

    if !updates.is_empty() || !missing_paths.is_empty() || !dirty_entries.is_empty() {
        if let Ok(mut map) = vault_cache_map().lock() {
            let cache = map.entry(canon_root.to_path_buf()).or_default();
            let active_set: HashSet<&str> = pages.iter().map(|p| p.rel_path.as_str()).collect();
            let prev_len = cache.entries.len();
            cache.entries.retain(|k, v| {
                let keep = active_set.contains(k.as_str());
                if !keep {
                    if let Some(ref txt) = v.content {
                        cache.cached_text_bytes = cache.cached_text_bytes.saturating_sub(txt.len());
                    }
                }
                keep
            });
            if cache.entries.len() != prev_len {
                any_changed = true;
            }
            for missing in missing_paths {
                remove_cached_entry(cache, &missing);
            }
            for (rel, mut entry) in updates {
                remove_cached_entry(cache, &rel);
                let text_len = entry.content.as_ref().map(|c| c.len()).unwrap_or(0);
                if cache.cached_text_bytes + text_len <= MAX_CACHED_TEXT_BYTES {
                    cache.cached_text_bytes += text_len;
                } else {
                    entry = Arc::new(CachedNoteEntry {
                        mtime_nanos: entry.mtime_nanos,
                        byte_len: entry.byte_len,
                        est_tokens: entry.est_tokens,
                        skill_slug: entry.skill_slug.clone(),
                        raw_links: entry.raw_links.clone(),
                        raw_asset_names: entry.raw_asset_names.clone(),
                        content: None,
                    });
                }
                cache.entries.insert(rel, entry);
            }
            cache.dirty_entries.clear();
            if any_changed {
                cache.derived = None;
            }
        }
    }

    (results, any_changed)
}

fn build_derived_index(
    pages: Vec<PageEntry>,
    cached_notes: &[Option<Arc<CachedNoteEntry>>],
) -> DerivedVaultIndex {
    let mut by_link_target = HashMap::with_capacity(pages.len());
    let mut by_title: HashMap<String, Vec<usize>> = HashMap::with_capacity(pages.len());
    let mut index_by_rel_lower = HashMap::with_capacity(pages.len());
    let mut asset_ref_notes_by_name: HashMap<String, Vec<usize>> = HashMap::new();

    for (idx, page) in pages.iter().enumerate() {
        by_link_target
            .entry(page.link_target.to_ascii_lowercase())
            .or_insert(idx);
        by_title
            .entry(page.title.to_ascii_lowercase())
            .or_default()
            .push(idx);
        index_by_rel_lower.insert(page.rel_path.to_ascii_lowercase(), idx);
        if let Some(cached) = cached_notes[idx].as_ref() {
            for asset_name in &cached.raw_asset_names {
                asset_ref_notes_by_name
                    .entry(asset_name.clone())
                    .or_default()
                    .push(idx);
            }
        }
    }

    let note_edges =
        collect_note_weighted_edges_by_maps(&pages, cached_notes, &by_link_target, &by_title);
    let mut in_deg = vec![0usize; pages.len()];
    let mut out_deg = vec![0usize; pages.len()];
    let mut reverse_links = vec![Vec::new(); pages.len()];

    for &(src, dst, _) in &note_edges {
        out_deg[src] += 1;
        in_deg[dst] += 1;
        reverse_links[dst].push(src);
    }

    let global_pagerank = compute_weighted_pagerank(pages.len(), &note_edges);

    DerivedVaultIndex {
        pages,
        by_link_target,
        by_title,
        index_by_rel_lower,
        note_edges,
        in_deg,
        out_deg,
        reverse_links,
        global_pagerank,
        asset_ref_notes_by_name,
        full_graph: None,
    }
}

fn ensure_vault_state(canon_root: &Path, need_content: bool) -> Result<VaultStateTuple, String> {
    let (cached_pages_opt, existing_derived, gen_before): (
        Option<Vec<PageEntry>>,
        Option<Arc<DerivedVaultIndex>>,
        u64,
    ) = {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(canon_root) {
                let p_opt =
                    (cache.watcher_active && cache.pages_valid).then(|| cache.pages.clone());
                (
                    p_opt,
                    cache.derived.as_ref().map(Arc::clone),
                    cache.generation,
                )
            } else {
                (None, None, 0)
            }
        } else {
            (None, None, 0)
        }
    };

    let (pages, pages_changed) = match cached_pages_opt {
        Some(p) => (p, false),
        None => {
            let fresh = list_pages(canon_root)?;
            let changed = existing_derived
                .as_ref()
                .map(|d| d.pages != fresh)
                .unwrap_or(true);
            (fresh, changed)
        }
    };

    let (cached_notes, entries_changed) =
        collect_cached_notes_with_change(canon_root, &pages, need_content);

    if !pages_changed && !entries_changed {
        if let Some(derived) = existing_derived {
            let cur_gen = vault_cache_map()
                .lock()
                .ok()
                .and_then(|m| m.get(canon_root).map(|c| c.generation))
                .unwrap_or(gen_before);
            if cur_gen == gen_before {
                return Ok((derived, cached_notes, cur_gen));
            }
        }
    }

    let derived = Arc::new(build_derived_index(pages.clone(), &cached_notes));
    let stored_gen = if let Ok(mut map) = vault_cache_map().lock() {
        let cache = map.entry(canon_root.to_path_buf()).or_default();
        if cache.generation == gen_before {
            cache.pages = pages;
            cache.pages_valid = true;
            cache.derived = Some(Arc::clone(&derived));
        }
        cache.generation
    } else {
        gen_before
    };

    Ok((derived, cached_notes, stored_gen))
}

/// Node in the sidebar file tree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileTreeNode {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    pub children: Vec<FileTreeNode>,
}

/// Flat index entry for `@@` autocomplete, `Ctrl+P` quick switcher, and link resolution.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PageEntry {
    pub rel_path: String,
    pub title: String,
    pub link_target: String,
    pub folder: String,
}

/// Incoming reference from another `.md` file in the vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BacklinkEntry {
    pub source_rel_path: String,
    pub source_title: String,
    pub snippet: String,
}

/// Vault-wide search hit returned for AI context retrieval.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VaultSearchHit {
    pub rel_path: String,
    pub title: String,
    pub score: u32,
    pub excerpt: String,
    #[serde(default)]
    pub pagerank: f64,
    #[serde(default)]
    pub est_tokens: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_ref: Option<String>,
}

/// Optional scoping and graph-seeding parameters for [`search_vault_with_options`].
#[derive(Debug, Clone, Default)]
pub struct SearchVaultOptions<'a> {
    pub exclude_rel: Option<&'a str>,
    pub folder: Option<&'a str>,
    pub center: Option<&'a str>,
    pub max_files: usize,
}

/// Paginated note summary returned by [`list_notes_paginated`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteSummary {
    pub rel_path: String,
    pub title: String,
    pub link_target: String,
    pub folder: String,
    pub est_tokens: usize,
    pub in_degree: usize,
    pub out_degree: usize,
}

/// Page of notes with total match count and next offset cursor.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteListPage {
    pub notes: Vec<NoteSummary>,
    pub total: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Heading entry returned by [`get_note_outline`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineHeading {
    pub level: u8,
    pub text: String,
    pub target_ref: String,
    pub est_tokens: usize,
}

/// Anchored `^block-id` block summary returned by [`get_note_outline`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineAnchor {
    pub block_id: String,
    pub block_type: String,
    pub preview: String,
    pub target_ref: String,
}

/// Structural outline of a Markdown note (headings and anchored blocks without full body text).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteOutline {
    pub rel_path: String,
    pub title: String,
    pub est_tokens: usize,
    pub headings: Vec<OutlineHeading>,
    pub anchored_blocks: Vec<OutlineAnchor>,
}

/// Citation location connecting two notes inside a local graph neighborhood.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LinkAnchorRef {
    pub source_rel_path: String,
    pub target_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_id: Option<String>,
}

/// Center node metadata returned by [`build_graph_neighborhood`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NeighborhoodCenter {
    pub rel_path: String,
    pub title: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    pub folder: String,
    pub est_tokens: usize,
    pub in_degree: usize,
    pub out_degree: usize,
    pub authority: f64,
}

/// Ranked 1-hop or 2-hop neighbor returned by [`build_graph_neighborhood`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NeighborhoodNode {
    pub rel_path: String,
    pub title: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    pub folder: String,
    pub hop: u8,
    pub direction: String,
    pub edge_weight: usize,
    pub est_tokens: usize,
    pub authority: f64,
    pub link_anchors: Vec<LinkAnchorRef>,
}

/// Token-budgeted local subgraph slice centered on a single note.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphNeighborhood {
    pub center: NeighborhoodCenter,
    pub depth: u8,
    pub budget_max_tokens: usize,
    pub budget_used_tokens: usize,
    pub total_candidates: usize,
    pub truncated_count: usize,
    pub neighbors: Vec<NeighborhoodNode>,
}

/// Macro topic cluster detected by citation-weighted Louvain community detection.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphCommunitySummary {
    pub id: usize,
    pub label: String,
    pub node_count: usize,
    pub existing_count: usize,
    pub top_hubs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bridge_communities: Vec<usize>,
}

/// Hub-capped graph payload safe for LLM inspection on large vaults.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CappedVaultGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub communities: Vec<GraphCommunitySummary>,
    pub total_nodes: usize,
    pub total_edges: usize,
    pub truncated: bool,
}

/// Resolved page, heading section, or `^block-id` block excerpt.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvedBlockRef {
    pub rel_path: String,
    pub title: String,
    pub anchor: Option<String>,
    pub content: String,
}

/// Node in the vault knowledge graph.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GraphNode {
    pub id: String,
    pub rel_path: Option<String>,
    pub label: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill_slug: Option<String>,
    pub folder: String,
    pub exists: bool,
    pub degree: usize,
    #[serde(default)]
    pub in_degree: usize,
    #[serde(default)]
    pub out_degree: usize,
    #[serde(default)]
    pub est_tokens: usize,
    #[serde(default)]
    pub pagerank: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_id: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub community_label: Option<String>,
}

fn default_edge_weight() -> usize {
    1
}

/// Directed link edge in the vault knowledge graph.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
    #[serde(default = "default_edge_weight")]
    pub weight: usize,
}

/// Complete link graph for all `.md` files and unresolved wikilinks in a vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VaultGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub communities: Vec<GraphCommunitySummary>,
}

/// Generation-aware graph payload returned to the desktop UI to skip duplicate transfers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VersionedVaultGraph {
    pub generation: u64,
    pub unchanged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nodes: Option<Vec<GraphNode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edges: Option<Vec<GraphEdge>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub communities: Option<Vec<GraphCommunitySummary>>,
}

/// Note whose incoming wikilinks were rewritten during a rename or move.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RewrittenNote {
    pub rel_path: String,
    pub content_hash: String,
}

/// Result of renaming or moving a vault entry with tracked wikilink rewrites.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameOutcome {
    pub new_rel_path: String,
    pub rewritten_notes: Vec<RewrittenNote>,
}

/// Result of saving a pasted image into the vault's configured assets directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedPastedImage {
    pub markdown_src: String,
    pub data_url: String,
}

/// Complete snapshot of an opened folder/vault.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultSnapshot {
    pub root_path: String,
    pub root_name: String,
    pub tree: Vec<FileTreeNode>,
    pub pages: Vec<PageEntry>,
    pub initial_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(default)]
    pub assets_dir: String,
}

fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.')
        || name.eq_ignore_ascii_case("node_modules")
        || name.eq_ignore_ascii_case("target")
}

fn is_markdown_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("md"))
        .unwrap_or(false)
}

fn is_image_file(path: &Path) -> bool {
    matches!(AssetKind::from_path(path), Some(AssetKind::Image))
}

fn is_in_assets_dir(rel_path: &str) -> bool {
    rel_path
        .rsplit_once('/')
        .map(|(dir, _)| dir.split('/').any(|s| s.eq_ignore_ascii_case("assets")))
        .unwrap_or(false)
}

fn strip_md_ext(rel_path: &str) -> String {
    let b = rel_path.as_bytes();
    if b.len() >= 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md") {
        rel_path[..rel_path.len() - 3].to_string()
    } else {
        rel_path.to_string()
    }
}

fn ensure_md_ext(rel_path: &str) -> String {
    let b = rel_path.as_bytes();
    if b.len() >= 3 && b[b.len() - 3..].eq_ignore_ascii_case(b".md") {
        rel_path.to_string()
    } else {
        format!("{rel_path}.md")
    }
}

fn is_windows_reserved_segment(seg: &str) -> bool {
    if seg.ends_with('.') || seg.ends_with(' ') {
        return true;
    }
    let stem = seg.split('.').next().unwrap_or(seg);
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Normalizes a vault-relative path, rejecting traversal (`..`), drive prefixes, null bytes,
/// Windows reserved device names, and trailing dots/spaces.
pub fn normalize_rel_path(rel: &str) -> Result<String, String> {
    if rel.contains('\0') {
        return Err("Invalid path: null byte not allowed".to_string());
    }
    let replaced = rel.replace('\\', "/");
    if replaced.starts_with("//") {
        return Err("Invalid path: UNC paths are not allowed".to_string());
    }
    let trimmed = replaced
        .trim()
        .trim_start_matches('/')
        .trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let mut clean_parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("Invalid path: '..' traversal is not allowed".to_string());
        }
        if seg.contains(':') {
            return Err("Invalid path: drive prefixes are not allowed".to_string());
        }
        if is_windows_reserved_segment(seg) {
            return Err(format!(
                "Invalid path: reserved or malformed filename '{seg}'"
            ));
        }
        clean_parts.push(seg);
    }
    if clean_parts.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    Ok(clean_parts.join("/"))
}

/// Resolves a vault-relative path safely inside `root`, verifying canonical ancestry
/// and rejecting symlinks, NTFS junctions, and dangling reparse points that escape `root`.
pub fn resolve_vault_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let normalized = normalize_rel_path(rel)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    let mut candidate = canon_root.clone();
    for seg in normalized.split('/') {
        candidate.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&candidate) {
            if meta.file_type().is_symlink() {
                let canon_step = fs::canonicalize(&candidate).map_err(|_| {
                    "Access denied: dangling symlink or invalid reparse point".to_string()
                })?;
                if !canon_step.starts_with(&canon_root) {
                    return Err("Access denied: symlink escapes vault root".to_string());
                }
            }
        }
    }

    if candidate.exists() {
        let canon_target = fs::canonicalize(&candidate)
            .map_err(|e| format!("Failed to resolve path {}: {e}", candidate.display()))?;
        if !canon_target.starts_with(&canon_root) {
            return Err("Access denied: path escapes vault root".to_string());
        }
        return Ok(canon_target);
    }

    // Walk up to nearest existing ancestor and verify it stays inside `canon_root`.
    let mut ancestor = candidate.as_path();
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "Invalid path: no existing ancestor".to_string())?;
    }
    let canon_ancestor = fs::canonicalize(ancestor)
        .map_err(|e| format!("Failed to resolve ancestor {}: {e}", ancestor.display()))?;
    if !canon_ancestor.starts_with(&canon_root) {
        return Err("Access denied: path escapes vault root".to_string());
    }

    Ok(candidate)
}

/// Resolves `rel` inside `root` and returns the canonical vault-relative path (`/`-separated).
pub fn canonical_rel_path(root: &Path, rel: &str) -> Result<String, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let resolved = resolve_vault_path(&canon_root, rel)?;
    let stripped = resolved
        .strip_prefix(&canon_root)
        .map_err(|_| "Access denied: path escapes vault root".to_string())?;
    let rel_str = stripped
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/");
    if rel_str.is_empty() {
        return Err("Access denied: path refers to vault root".to_string());
    }
    Ok(rel_str)
}

#[cfg(windows)]
mod win_handle {
    use std::ffi::{c_void, OsString};
    use std::fs::File;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::PathBuf;

    const VOLUME_NAME_DOS: u32 = 0x0;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            h_file: *mut c_void,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
    }

    pub fn final_path_of_file(file: &File) -> std::io::Result<PathBuf> {
        let handle = file.as_raw_handle();
        // SAFETY: Passing a null buffer with length 0 queries the required UTF-16 buffer length.
        let needed =
            unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, VOLUME_NAME_DOS) };
        if needed == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut buf = vec![0u16; needed as usize];
        // SAFETY: `buf` is allocated with `needed` UTF-16 code units as returned above.
        let written =
            unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), needed, VOLUME_NAME_DOS) };
        if written == 0 || written as usize >= buf.len() {
            return Err(std::io::Error::last_os_error());
        }
        Ok(PathBuf::from(OsString::from_wide(&buf[..written as usize])))
    }
}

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

/// Returns all `.md` files in the vault as a sorted flat list of `PageEntry`.
pub fn list_pages(root: &Path) -> Result<Vec<PageEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Folder does not exist: {}", root.display()));
    }
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    let mut pages = Vec::new();
    let walker = WalkDir::new(&canon_root)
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
        let Ok(rel) = entry.path().strip_prefix(&canon_root) else {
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

    Ok(pages)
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

/// Converts a canonicalized path to a clean display string without Windows `\\?\` prefixes.
pub fn display_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw.into_owned()
    }
}

fn parse_git_head_branch(raw_head: &str) -> Option<String> {
    let line = raw_head.lines().next()?.trim();
    if let Some(ref_target) = line.strip_prefix("ref:") {
        let ref_path = ref_target.trim();
        if let Some(branch) = ref_path.strip_prefix("refs/heads/") {
            let trimmed = branch.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        if let Some(other) = ref_path.strip_prefix("refs/") {
            let trimmed = other.trim();
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        return (!ref_path.is_empty()).then(|| ref_path.to_string());
    }
    if line.len() >= 7 && line.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(line[..7].to_string());
    }
    None
}

/// Reads the active Git branch (or short detached SHA) without spawning `git.exe`.
pub fn read_git_branch(root: &Path) -> Option<String> {
    let mut cursor = Some(root);
    for _ in 0..6 {
        let dir = cursor?;
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            let head = fs::read_to_string(dot_git.join("HEAD")).ok()?;
            return parse_git_head_branch(&head);
        }
        if dot_git.is_file() {
            let dot_git_raw = fs::read_to_string(&dot_git).ok()?;
            let gitdir_spec = dot_git_raw
                .lines()
                .find_map(|line| line.trim().strip_prefix("gitdir:"))?
                .trim();
            if gitdir_spec.is_empty() {
                return None;
            }
            let gitdir_path = Path::new(gitdir_spec);
            let resolved = if gitdir_path.is_absolute() {
                gitdir_path.to_path_buf()
            } else {
                dir.join(gitdir_path)
            };
            let head = fs::read_to_string(resolved.join("HEAD")).ok()?;
            return parse_git_head_branch(&head);
        }
        cursor = dir.parent();
    }
    None
}

#[derive(Default)]
struct VaultScanAcc {
    pages: Vec<PageEntry>,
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

/// Result of a single-pass vault traversal pairing the UI snapshot with watcher index maps.
pub struct VaultScan {
    pub snapshot: VaultSnapshot,
    pub known_pages: HashMap<String, String>,
    pub known_dirs: HashSet<String>,
}

/// Scans an opened vault in a single traversal, returning snapshot and watcher index maps.
pub fn snapshot_vault_with_known(
    root: &Path,
    remembered_file: Option<&str>,
) -> Result<VaultScan, String> {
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
        if !cache.pages_valid || cache.pages != acc.pages {
            cache.generation = cache.generation.saturating_add(1);
            cache.derived = None;
            cache.pages = acc.pages.clone();
            cache.pages_valid = true;
        }
        cache.asset_index = Some(asset_index);
    }

    let initial_file = pick_initial_file(&canon_root, &acc.pages, remembered_file);
    let root_name = canon_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| display_path_string(&canon_root));
    let git_branch = read_git_branch(&canon_root);

    Ok(VaultScan {
        snapshot: VaultSnapshot {
            root_path: display_path_string(&canon_root),
            root_name,
            tree,
            pages: acc.pages,
            initial_file,
            git_branch,
            assets_dir,
        },
        known_pages: acc.known_pages,
        known_dirs: acc.known_dirs,
    })
}

/// Builds a complete `VaultSnapshot` for an opened folder.
pub fn snapshot_vault(root: &Path, remembered_file: Option<&str>) -> Result<VaultSnapshot, String> {
    Ok(snapshot_vault_with_known(root, remembered_file)?.snapshot)
}

pub fn read_note(root: &Path, rel_path: &str) -> crate::error::Result<String> {
    let canon_root = fs::canonicalize(root).map_err(crate::error::Error::from)?;
    let full =
        resolve_vault_path(&canon_root, rel_path).map_err(crate::error::Error::InvalidPath)?;
    if full.is_dir() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    let mut file = match fs::File::open(&full) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(crate::error::Error::NotFound(format!(
                "Note does not exist: {rel_path}"
            )));
        }
        Err(err) => return Err(crate::error::Error::from(err)),
    };
    let meta = file.metadata().map_err(crate::error::Error::from)?;
    if !meta.is_file() {
        return Err(crate::error::Error::InvalidPath(format!(
            "Path is not a file: {rel_path}"
        )));
    }
    #[cfg(windows)]
    {
        let final_path =
            win_handle::final_path_of_file(&file).map_err(crate::error::Error::from)?;
        if !final_path.starts_with(&canon_root) {
            return Err(crate::error::Error::InvalidPath(
                "Access denied: file handle escapes vault root".to_string(),
            ));
        }
    }
    let mut out = String::new();
    file.read_to_string(&mut out)
        .map_err(crate::error::Error::from)?;
    Ok(out)
}

/// Computes a fast deterministic 64-bit FNV-1a hex hash of file contents.
pub fn content_hash(content: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in content.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Returns the file modification timestamp in Unix epoch milliseconds, if available.
pub fn read_note_mtime_ms(root: &Path, rel_path: &str) -> Option<u64> {
    let full = resolve_vault_path(root, rel_path).ok()?;
    let meta = fs::metadata(&full).ok()?;
    let modified = meta.modified().ok()?;
    let millis = modified.duration_since(UNIX_EPOCH).ok()?.as_millis();
    u64::try_from(millis).ok()
}

pub fn write_note(root: &Path, rel_path: &str, content: &str) -> Result<(), String> {
    let full = resolve_vault_path(root, rel_path)?;
    crate::fs_util::write_atomic(&full, content.as_bytes())
        .map_err(|e| format!("Failed to save {rel_path}: {e}"))?;
    invalidate_vault_cache_entry(root, rel_path);
    Ok(())
}

pub fn create_note(root: &Path, rel_path: &str) -> Result<String, String> {
    let normalized = ensure_md_ext(&normalize_rel_path(rel_path)?);
    let full = resolve_vault_path(root, &normalized)?;
    if full.exists() {
        return Err(format!("Note already exists: {normalized}"));
    }
    if let Some(parent) = full.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create parent folder for {normalized}: {e}"))?;
    }
    let rechecked = resolve_vault_path(root, &normalized)?;
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&rechecked)
    {
        Ok(_) => {
            invalidate_vault_structure_and_entry(root, &normalized);
            Ok(normalized)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            Err(format!("Note already exists: {normalized}"))
        }
        Err(err) => Err(format!("Failed to create {normalized}: {err}")),
    }
}

pub fn create_folder(root: &Path, rel_path: &str) -> Result<String, String> {
    let normalized = normalize_rel_path(rel_path)?;
    let full = resolve_vault_path(root, &normalized)?;
    if full.exists() {
        return Err(format!("Folder already exists: {normalized}"));
    }
    fs::create_dir_all(&full).map_err(|e| format!("Failed to create folder {normalized}: {e}"))?;
    Ok(normalized)
}

struct LinkRewriteSpec {
    old_target: String,
    old_basename: String,
    new_target: String,
    basename_match: markdown::BasenameMatch,
}

fn rewrite_links_across_vault_batch(
    root: &Path,
    specs: &[LinkRewriteSpec],
) -> Result<Vec<RewrittenNote>, String> {
    if specs.is_empty() {
        return Ok(Vec::new());
    }
    let pages = list_pages(root)?;
    let mut rewritten = Vec::new();
    for page in pages {
        let Ok(original) = read_note(root, &page.rel_path) else {
            continue;
        };
        let mut current = original;
        let mut any_changed = false;
        for spec in specs {
            let res = markdown::rewrite_wikilinks(
                &current,
                &spec.old_target,
                &spec.old_basename,
                &spec.new_target,
                spec.basename_match,
            );
            if res.changed {
                current = res.markdown;
                any_changed = true;
            }
        }
        if any_changed {
            write_note(root, &page.rel_path, &current)?;
            rewritten.push(RewrittenNote {
                rel_path: page.rel_path,
                content_hash: content_hash(&current),
            });
        }
    }
    Ok(rewritten)
}

/// Renames a `.md` file or folder inside the vault, updating incoming `[[wikilinks]]`
/// in a single vault pass and returning the new path alongside hashes of rewritten notes.
pub fn rename_entry_tracked(
    root: &Path,
    old_rel: &str,
    new_rel: &str,
) -> Result<RenameOutcome, String> {
    let old_norm = normalize_rel_path(old_rel)?;
    let old_full = resolve_vault_path(root, &old_norm)?;
    if !old_full.exists() {
        return Err(format!("Path does not exist: {old_norm}"));
    }

    let is_dir = old_full.is_dir();
    let is_md = !is_dir && is_markdown_file(&old_full);
    let new_norm = if is_dir || !is_md {
        normalize_rel_path(new_rel)?
    } else {
        ensure_md_ext(&normalize_rel_path(new_rel)?)
    };

    if old_norm.eq_ignore_ascii_case(&new_norm) && old_norm == new_norm {
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
        });
    }

    if is_dir
        && new_norm
            .to_ascii_lowercase()
            .starts_with(&format!("{}/", old_norm.to_ascii_lowercase()))
    {
        return Err("Cannot move a folder into itself".to_string());
    }

    let new_full = resolve_vault_path(root, &new_norm)?;
    // Allow case-only renames on Windows where old_full and new_full refer to the same file.
    if new_full.exists() && !old_norm.eq_ignore_ascii_case(&new_norm) {
        return Err(format!("Destination already exists: {new_norm}"));
    }

    if let Some(parent) = new_full.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create destination folder: {e}"))?;
    }

    // Collect pre-rename page metadata so we can update wikilinks accurately.
    let pages_before = list_pages(root)?;

    fs::rename(&old_full, &new_full)
        .map_err(|e| format!("Failed to rename {old_norm} to {new_norm}: {e}"))?;

    if !is_dir && !is_md {
        invalidate_asset_index(root);
        return Ok(RenameOutcome {
            new_rel_path: new_norm,
            rewritten_notes: Vec::new(),
        });
    }

    let mut specs = Vec::new();
    if !is_dir && is_markdown_file(&new_full) {
        let old_target = strip_md_ext(&old_norm);
        let new_target = strip_md_ext(&new_norm);
        let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
        let basename_count = pages_before
            .iter()
            .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
            .count();
        specs.push(LinkRewriteSpec {
            old_target: old_target.clone(),
            old_basename: old_basename.to_string(),
            new_target,
            basename_match: if basename_count <= 1 {
                markdown::BasenameMatch::UniqueOnly
            } else {
                markdown::BasenameMatch::IgnoreAmbiguous
            },
        });
    } else if is_dir {
        let prefix = format!("{old_norm}/");
        for page in &pages_before {
            if let Some(rest) = page.rel_path.strip_prefix(&prefix) {
                let old_target = strip_md_ext(&page.rel_path);
                let new_rel_child = format!("{new_norm}/{rest}");
                let new_target = strip_md_ext(&new_rel_child);
                let old_basename = old_target.rsplit('/').next().unwrap_or(&old_target);
                let basename_count = pages_before
                    .iter()
                    .filter(|p| p.title.eq_ignore_ascii_case(old_basename))
                    .count();
                specs.push(LinkRewriteSpec {
                    old_target: old_target.clone(),
                    old_basename: old_basename.to_string(),
                    new_target,
                    basename_match: if basename_count <= 1 {
                        markdown::BasenameMatch::UniqueOnly
                    } else {
                        markdown::BasenameMatch::IgnoreAmbiguous
                    },
                });
            }
        }
    }

    let rewritten_notes = rewrite_links_across_vault_batch(root, &specs)?;
    invalidate_vault_cache(root);
    Ok(RenameOutcome {
        new_rel_path: new_norm,
        rewritten_notes,
    })
}

/// Renames a `.md` file or folder inside the vault, automatically updating incoming `[[wikilinks]]`.
pub fn rename_entry(root: &Path, old_rel: &str, new_rel: &str) -> Result<String, String> {
    rename_entry_tracked(root, old_rel, new_rel).map(|outcome| outcome.new_rel_path)
}

pub fn delete_entry(root: &Path, rel_path: &str) -> Result<(), String> {
    let norm = normalize_rel_path(rel_path)?;
    let full = resolve_vault_path(root, &norm)?;
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    if full == canon_root {
        return Err("Cannot delete the vault root folder".to_string());
    }
    if !full.exists() {
        return Err(format!("Path does not exist: {norm}"));
    }
    if full.is_dir() {
        fs::remove_dir_all(&full).map_err(|e| format!("Failed to delete folder {norm}: {e}"))?;
        invalidate_vault_cache(root);
    } else {
        let was_md = is_markdown_file(&full);
        fs::remove_file(&full).map_err(|e| format!("Failed to delete file {norm}: {e}"))?;
        if was_md {
            invalidate_vault_structure_and_entry(root, &norm);
        } else {
            invalidate_asset_index(root);
        }
    }
    Ok(())
}

fn clean_link_target(raw_target: &str) -> String {
    let no_anchor = raw_target.split('#').next().unwrap_or(raw_target).trim();
    let slashed = no_anchor.replace('\\', "/");
    let trimmed = slashed.trim_start_matches("./").trim_start_matches('/');
    strip_md_ext(trimmed)
}

fn resolve_in_lookup_maps(
    pages: &[PageEntry],
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
    current_rel: Option<&str>,
    raw_target: &str,
) -> Option<usize> {
    let target = clean_link_target(raw_target);
    if target.is_empty() {
        return None;
    }
    let target_lower = target.to_ascii_lowercase();

    // 1. Exact vault-relative `link_target` match (case-insensitive)
    if let Some(&idx) = by_link_target.get(&target_lower) {
        return Some(idx);
    }

    let current_folder = current_rel
        .and_then(|r| normalize_rel_path(r).ok())
        .and_then(|r| r.rsplit_once('/').map(|(dir, _)| dir.to_string()))
        .unwrap_or_default();

    // 2. Relative to current file's folder
    if !current_folder.is_empty() {
        let rel_candidate = format!("{}/{}", current_folder.to_ascii_lowercase(), target_lower);
        if let Some(&idx) = by_link_target.get(&rel_candidate) {
            return Some(idx);
        }
    }

    // 3. Basename match (prefer same folder, then shortest rel_path)
    let basename_lower = target_lower.rsplit('/').next().unwrap_or(&target_lower);
    let matches = by_title.get(basename_lower)?;
    matches.iter().copied().min_by(|&ai, &bi| {
        let a = &pages[ai];
        let b = &pages[bi];
        let a_same = a.folder.eq_ignore_ascii_case(&current_folder);
        let b_same = b.folder.eq_ignore_ascii_case(&current_folder);
        b_same
            .cmp(&a_same)
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| {
                a.rel_path
                    .to_ascii_lowercase()
                    .cmp(&b.rel_path.to_ascii_lowercase())
            })
    })
}

struct PageIndex<'a> {
    pages: &'a [PageEntry],
    by_link_target: HashMap<String, usize>,
    by_title: HashMap<String, Vec<usize>>,
}

impl<'a> PageIndex<'a> {
    fn new(pages: &'a [PageEntry]) -> Self {
        let mut by_link_target = HashMap::with_capacity(pages.len());
        let mut by_title: HashMap<String, Vec<usize>> = HashMap::new();
        for (idx, page) in pages.iter().enumerate() {
            by_link_target
                .entry(page.link_target.to_ascii_lowercase())
                .or_insert(idx);
            by_title
                .entry(page.title.to_ascii_lowercase())
                .or_default()
                .push(idx);
        }
        Self {
            pages,
            by_link_target,
            by_title,
        }
    }

    fn resolve(&self, current_rel: Option<&str>, raw_target: &str) -> Option<String> {
        resolve_in_lookup_maps(
            self.pages,
            &self.by_link_target,
            &self.by_title,
            current_rel,
            raw_target,
        )
        .map(|idx| self.pages[idx].rel_path.clone())
    }
}

/// Resolves a wikilink or relative markdown link target to a vault-relative `.md` path.
pub fn resolve_link(
    root: &Path,
    current_rel: Option<&str>,
    raw_target: &str,
) -> Result<Option<String>, String> {
    if clean_link_target(raw_target).is_empty() {
        return Ok(None);
    }
    if let Ok(canon_root) = fs::canonicalize(root) {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(&canon_root) {
                if cache.watcher_active && cache.pages_valid {
                    if let Some(ref derived) = cache.derived {
                        return Ok(derived.resolve(current_rel, raw_target).map(str::to_string));
                    }
                    let pages = cache.pages.clone();
                    drop(map);
                    return Ok(PageIndex::new(&pages).resolve(current_rel, raw_target));
                }
            }
        }
    }
    let pages = list_pages(root)?;
    Ok(PageIndex::new(&pages).resolve(current_rel, raw_target))
}

/// Finds all notes in the vault that link to `target_rel`.
pub fn find_backlinks(root: &Path, target_rel: &str) -> Result<Vec<BacklinkEntry>, String> {
    let target_norm = normalize_rel_path(target_rel)?;
    let target_no_ext = strip_md_ext(&target_norm);
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, true)?;

    let Some(&target_idx) = derived
        .index_by_rel_lower
        .get(&target_norm.to_ascii_lowercase())
    else {
        return Ok(Vec::new());
    };
    let canonical_target_rel = &derived.pages[target_idx].rel_path;

    let mut backlinks = Vec::new();
    let mut seen_sources = HashSet::new();

    for &src_idx in &derived.reverse_links[target_idx] {
        if src_idx == target_idx {
            continue;
        }
        let page = &derived.pages[src_idx];
        let owned_content;
        let content: &str = if let Some(cached) = cached_notes[src_idx].as_ref() {
            if let Some(ref txt) = cached.content {
                txt.as_str()
            } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
                owned_content = txt;
                owned_content.as_str()
            } else {
                continue;
            }
        } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
            owned_content = txt;
            owned_content.as_str()
        } else {
            continue;
        };

        let links = markdown::extract_links(content);
        let mut matched_needle: Option<String> = None;
        for link in links {
            if let Some(resolved_idx) = derived.resolve_idx(Some(&page.rel_path), &link.target) {
                if resolved_idx == target_idx
                    || derived.pages[resolved_idx]
                        .rel_path
                        .eq_ignore_ascii_case(canonical_target_rel)
                {
                    matched_needle = Some(link.target);
                    break;
                }
            }
        }

        if let Some(needle) = matched_needle {
            if seen_sources.insert(page.rel_path.to_ascii_lowercase()) {
                let mut snippet = markdown::extract_snippet(content, &needle);
                if snippet.is_empty() {
                    snippet = markdown::extract_snippet(content, &target_no_ext);
                }
                backlinks.push(BacklinkEntry {
                    source_rel_path: page.rel_path.clone(),
                    source_title: page.title.clone(),
                    snippet,
                });
            }
        }
    }

    Ok(backlinks)
}

fn decode_percent_spaces(s: &str) -> String {
    s.replace("%20", " ")
}

fn resolve_relative_stack(base_segments: &[&str], rel_src: &str) -> Result<String, String> {
    if rel_src.contains('\0') || rel_src.contains(':') {
        return Err("Invalid image path".to_string());
    }
    let mut stack: Vec<String> = base_segments.iter().map(|s| (*s).to_string()).collect();
    for seg in rel_src.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if stack.pop().is_none() {
                return Err("Image path escapes vault root".to_string());
            }
        } else {
            stack.push(seg.to_string());
        }
    }
    if stack.is_empty() {
        return Err("Image path cannot be empty".to_string());
    }
    Ok(stack.join("/"))
}

fn push_unique_candidate(candidates: &mut Vec<String>, cand: String) {
    if !candidates.iter().any(|c| c.eq_ignore_ascii_case(&cand)) {
        candidates.push(cand);
    }
}

fn push_bare_asset_variants(candidates: &mut Vec<String>, norm: &str, assets_dir: &str) {
    if !norm.contains('/') {
        let subdir = AssetKind::from_path(Path::new(norm))
            .map(|k| k.subdir())
            .unwrap_or("images");
        push_unique_candidate(candidates, format!("{assets_dir}/{subdir}/{norm}"));
        push_unique_candidate(candidates, format!("{assets_dir}/{norm}"));
        push_unique_candidate(candidates, format!("{LEGACY_ASSETS_DIR}/{subdir}/{norm}"));
        push_unique_candidate(candidates, format!("{LEGACY_ASSETS_DIR}/{norm}"));
    }
}

fn collect_asset_candidates(
    current_rel: Option<&str>,
    src: &str,
    assets_dir: &str,
) -> Option<Vec<String>> {
    let trimmed = decode_percent_spaces(src.trim()).replace('\\', "/");
    let clean = trimmed
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim();
    if clean.is_empty() || clean.contains('\0') || clean.contains(':') {
        return None;
    }

    let mut candidates: Vec<String> = Vec::new();
    let current_dir_segments: Vec<String> = current_rel
        .and_then(|r| normalize_rel_path(r).ok())
        .and_then(|r| r.rsplit_once('/').map(|(d, _)| d.to_string()))
        .map(|d| d.split('/').map(|s| s.to_string()).collect())
        .unwrap_or_default();

    if !clean.starts_with('/') && !current_dir_segments.is_empty() {
        let refs: Vec<&str> = current_dir_segments.iter().map(String::as_str).collect();
        if let Ok(rel_joined) = resolve_relative_stack(&refs, clean) {
            push_unique_candidate(&mut candidates, rel_joined);
        }
    }

    let root_trimmed = clean.trim_start_matches('/');
    if let Ok(root_norm) = resolve_relative_stack(&[], root_trimmed) {
        push_unique_candidate(&mut candidates, root_norm.clone());
        push_bare_asset_variants(&mut candidates, &root_norm, assets_dir);
    }

    let stripped_up = root_trimmed.trim_start_matches("../");
    if stripped_up != root_trimmed {
        if let Ok(up_norm) = resolve_relative_stack(&[], stripped_up) {
            push_unique_candidate(&mut candidates, up_norm.clone());
            push_bare_asset_variants(&mut candidates, &up_norm, assets_dir);
        }
    }

    (!candidates.is_empty()).then_some(candidates)
}

fn resolve_image_path(
    root: &Path,
    current_rel: Option<&str>,
    src: &str,
) -> Result<PathBuf, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let Some(candidates) = collect_asset_candidates(current_rel, src, &assets_dir) else {
        return Err("Invalid image path".to_string());
    };

    for rel_candidate in &candidates {
        if let Ok(resolved) = resolve_vault_path(&canon_root, rel_candidate) {
            if resolved.is_file() {
                return Ok(resolved);
            }
        }
    }

    // Fast O(1) lookup via persistent AssetIndex for moved or bare-filename asset references
    let clean = decode_percent_spaces(src.trim()).replace('\\', "/");
    let clean_path = clean
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('/');
    let asset_index = ensure_asset_index(&canon_root);

    for rel_candidate in &candidates {
        let key = rel_candidate.to_ascii_lowercase();
        if let Some(indexed_rel) = asset_index.by_rel_lower.get(&key) {
            if let Ok(resolved) = resolve_vault_path(&canon_root, indexed_rel) {
                if resolved.is_file() {
                    return Ok(resolved);
                }
            }
        }
    }

    if let Some(fname) = Path::new(clean_path).file_name().and_then(|n| n.to_str()) {
        if let Some(matches) = asset_index
            .by_filename_lower
            .get(&fname.to_ascii_lowercase())
        {
            for indexed_rel in matches {
                if let Ok(resolved) = resolve_vault_path(&canon_root, indexed_rel) {
                    if resolved.is_file() {
                        return Ok(resolved);
                    }
                }
            }
        }
    }

    Err(format!("Image file not found: {src}"))
}

fn image_ext_from_mime(subtype: &str) -> Result<&'static str, String> {
    match subtype.to_ascii_lowercase().as_str() {
        "png" => Ok("png"),
        "jpeg" | "jpg" => Ok("jpg"),
        "gif" => Ok("gif"),
        "webp" => Ok("webp"),
        "bmp" => Ok("bmp"),
        other => Err(format!("Unsupported pasted image type: image/{other}")),
    }
}

fn mime_from_image_ext(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

/// Saves a pasted `data:image/...;base64,...` image into `<vault>/<assets_dir>/images/` and returns
/// `markdown_src` relative to `current_rel` alongside the original `data_url`.
pub fn save_pasted_image(
    root: &Path,
    current_rel: Option<&str>,
    data_url: &str,
) -> Result<SavedPastedImage, String> {
    let rest = data_url
        .strip_prefix("data:image/")
        .ok_or_else(|| "Expected data:image/... URL".to_string())?;
    let (meta, payload) = rest
        .split_once(',')
        .ok_or_else(|| "Malformed image data URL".to_string())?;
    let subtype = meta
        .split(';')
        .next()
        .ok_or_else(|| "Missing image MIME subtype".to_string())?
        .trim();
    if !meta.to_ascii_lowercase().contains(";base64") {
        return Err("Only base64 image data URLs are supported".to_string());
    }

    let ext = image_ext_from_mime(subtype)?;
    let bytes = crate::base64::decode(payload)?;
    if bytes.is_empty() {
        return Err("Image data is empty".to_string());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("Image exceeds 25 MB limit".to_string());
    }

    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);

    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = IMAGE_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
    let rel_asset = format!("{assets_dir}/images/pasted-{epoch_ms}-{seq}.{ext}");

    let dest = resolve_vault_path(&canon_root, &rel_asset)?;
    crate::fs_util::write_atomic(&dest, &bytes)
        .map_err(|e| format!("Failed to write image {rel_asset}: {e}"))?;
    invalidate_asset_index(&canon_root);

    let depth = current_rel
        .and_then(|r| normalize_rel_path(r).ok())
        .map(|r| r.matches('/').count())
        .unwrap_or(0);
    let markdown_src = if depth == 0 {
        rel_asset
    } else {
        format!("{}{}", "../".repeat(depth), rel_asset)
    };

    Ok(SavedPastedImage {
        markdown_src,
        data_url: data_url.to_string(),
    })
}

/// Reads an image inside the vault and returns a `data:<mime>;base64,...` URL.
pub fn read_image_data_url(
    root: &Path,
    current_rel: Option<&str>,
    src: &str,
) -> Result<String, String> {
    let path = resolve_image_path(root, current_rel, src)?;
    let meta = fs::metadata(&path).map_err(|e| format!("Failed to stat image: {e}"))?;
    if meta.len() > MAX_IMAGE_BYTES as u64 {
        return Err("Image exceeds 25 MB limit".to_string());
    }
    let bytes = fs::read(&path).map_err(|e| format!("Failed to read image: {e}"))?;
    let mime = mime_from_image_ext(&path);
    Ok(format!(
        "data:{mime};base64,{}",
        crate::base64::encode(&bytes)
    ))
}

fn resolve_asset_rel_for_vault(
    canon_root: &Path,
    current_rel: Option<&str>,
    src: &str,
    assets_dir: &str,
) -> Option<String> {
    let candidates = collect_asset_candidates(current_rel, src, assets_dir)?;
    let valid_norms: Vec<String> = candidates
        .into_iter()
        .filter_map(|cand| normalize_rel_path(&cand).ok())
        .filter(|norm| {
            is_under_configured_or_legacy_assets(norm, assets_dir)
                && AssetKind::from_path(Path::new(norm)).is_some()
        })
        .collect();

    for norm in &valid_norms {
        if let Ok(resolved) = resolve_vault_path(canon_root, norm) {
            if resolved.is_file() {
                return Some(norm.clone());
            }
        }
    }

    let asset_index = ensure_asset_index(canon_root);
    for norm in &valid_norms {
        if let Some(indexed) = asset_index.by_rel_lower.get(&norm.to_ascii_lowercase()) {
            return Some(indexed.clone());
        }
    }

    let trimmed = decode_percent_spaces(src.trim()).replace('\\', "/");
    let clean = trimmed
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim();
    if !clean.contains('/') {
        if let Some(matches) = asset_index
            .by_filename_lower
            .get(&clean.to_ascii_lowercase())
        {
            if let Some(first) = matches.first() {
                return Some(first.clone());
            }
        }
    }

    valid_norms.into_iter().next()
}

fn note_content_matches_asset(
    canon_root: &Path,
    note_rel: &str,
    content: &str,
    rel_asset: &str,
    assets_dir: &str,
) -> bool {
    let check_src = |raw_src: &str| -> bool {
        let Some(cands) = collect_asset_candidates(Some(note_rel), raw_src, assets_dir) else {
            return false;
        };
        if cands
            .iter()
            .any(|cand| cand.eq_ignore_ascii_case(rel_asset))
        {
            return true;
        }
        resolve_asset_rel_for_vault(canon_root, Some(note_rel), raw_src, assets_dir)
            .map(|resolved| resolved.eq_ignore_ascii_case(rel_asset))
            .unwrap_or(false)
    };

    for block in markdown::parse_markdown(content) {
        if let Block::Image { src, .. } = block {
            if check_src(&src) {
                return true;
            }
        }
    }

    for link in markdown::extract_links(content) {
        let base = link.target.split('#').next().unwrap_or(&link.target).trim();
        if check_src(base) {
            return true;
        }
    }

    false
}

fn is_asset_referenced_in_other_notes(
    canon_root: &Path,
    exclude_rel: Option<&str>,
    rel_asset: &str,
    assets_dir: &str,
) -> bool {
    let exclude_norm = exclude_rel.and_then(|r| normalize_rel_path(r).ok());
    let file_name = Path::new(rel_asset)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(rel_asset);
    let needle_lower = file_name.to_ascii_lowercase();

    if AssetKind::from_path(Path::new(rel_asset)).is_some() {
        if let Ok((derived, cached_notes, _)) = ensure_vault_state(canon_root, false) {
            let Some(candidate_idxs) = derived.asset_ref_notes_by_name.get(&needle_lower) else {
                return false;
            };
            for &idx in candidate_idxs {
                let page = &derived.pages[idx];
                if let Some(ref ex) = exclude_norm {
                    if page.rel_path.eq_ignore_ascii_case(ex) {
                        continue;
                    }
                }
                let owned;
                let content: &str = if let Some(c) = cached_notes[idx].as_ref() {
                    if let Some(ref txt) = c.content {
                        txt.as_str()
                    } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
                        owned = txt;
                        owned.as_str()
                    } else {
                        continue;
                    }
                } else if let Ok(txt) = fs::read_to_string(canon_root.join(&page.rel_path)) {
                    owned = txt;
                    owned.as_str()
                } else {
                    continue;
                };
                if note_content_matches_asset(
                    canon_root,
                    &page.rel_path,
                    content,
                    rel_asset,
                    assets_dir,
                ) {
                    return true;
                }
            }
            return false;
        }
    }

    let Ok(pages) = list_pages(canon_root) else {
        return true;
    };
    for page in pages {
        if let Some(ref ex) = exclude_norm {
            if page.rel_path.eq_ignore_ascii_case(ex) {
                continue;
            }
        }
        let Ok(content) = fs::read_to_string(canon_root.join(&page.rel_path)) else {
            continue;
        };
        if !content.to_ascii_lowercase().contains(&needle_lower) {
            continue;
        }
        if note_content_matches_asset(canon_root, &page.rel_path, &content, rel_asset, assets_dir) {
            return true;
        }
    }

    false
}

fn move_file_across(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    fs::copy(src, dst).map_err(|e| format!("Failed to copy asset: {e}"))?;
    fs::remove_file(src).map_err(|e| format!("Failed to remove source asset: {e}"))?;
    Ok(())
}

/// Moves an unreferenced local asset inside `<assets_dir>/` or `assets/` into `.skillweaver/.trash/`.
pub fn trash_unused_asset(
    root: &Path,
    current_rel: Option<&str>,
    src: &str,
) -> Result<bool, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let Some(rel_asset) = resolve_asset_rel_for_vault(&canon_root, current_rel, src, &assets_dir)
    else {
        return Ok(false);
    };
    let src_path = resolve_vault_path(&canon_root, &rel_asset)?;
    if !src_path.is_file() {
        return Ok(false);
    }
    if is_asset_referenced_in_other_notes(&canon_root, current_rel, &rel_asset, &assets_dir) {
        return Ok(false);
    }
    let trash_rel = format!(".skillweaver/.trash/{rel_asset}");
    let trash_path = resolve_vault_path(&canon_root, &trash_rel)?;
    move_file_across(&src_path, &trash_path)?;
    invalidate_asset_index(&canon_root);
    Ok(true)
}

/// Restores a session-trashed asset from `.skillweaver/.trash/` back to its original vault asset path.
pub fn restore_trashed_asset(
    root: &Path,
    current_rel: Option<&str>,
    src: &str,
) -> Result<bool, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let assets_dir = resolve_vault_assets_dir(&canon_root);
    let Some(cands) = collect_asset_candidates(current_rel, src, &assets_dir) else {
        return Ok(false);
    };
    let mut matched: Option<(String, PathBuf)> = None;
    for cand in cands {
        if let Ok(norm) = normalize_rel_path(&cand) {
            if !is_under_configured_or_legacy_assets(&norm, &assets_dir)
                || AssetKind::from_path(Path::new(&norm)).is_none()
            {
                continue;
            }
            let trash_rel = format!(".skillweaver/.trash/{norm}");
            if let Ok(trash_path) = resolve_vault_path(&canon_root, &trash_rel) {
                if trash_path.is_file() {
                    matched = Some((norm, trash_path));
                    break;
                }
            }
        }
    }
    let Some((rel_asset, trash_path)) = matched else {
        return Ok(false);
    };
    let dest_path = resolve_vault_path(&canon_root, &rel_asset)?;
    if dest_path.exists() {
        return Ok(false);
    }
    move_file_across(&trash_path, &dest_path)?;
    invalidate_asset_index(&canon_root);
    Ok(true)
}

/// Permanently deletes `.skillweaver/.trash/` for a vault, removing `.skillweaver/` if empty.
pub fn purge_asset_trash(root: &Path) {
    let sw_dir = root.join(".skillweaver");
    let trash_dir = sw_dir.join(".trash");
    if trash_dir.exists() {
        let _ = fs::remove_dir_all(&trash_dir);
    }
    if sw_dir.is_dir() {
        let _ = fs::remove_dir(&sw_dir);
    }
}

fn is_stopword(term: &str) -> bool {
    matches!(
        term,
        "the"
            | "and"
            | "for"
            | "with"
            | "this"
            | "that"
            | "from"
            | "what"
            | "when"
            | "where"
            | "which"
            | "who"
            | "how"
            | "can"
            | "you"
            | "are"
            | "was"
            | "were"
            | "have"
            | "has"
            | "not"
            | "but"
            | "into"
            | "about"
    )
}

fn tokenize_search_query(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    for raw in query.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-') {
        let lower = raw.trim().to_ascii_lowercase();
        if lower.len() >= 2 && !is_stopword(&lower) && !terms.contains(&lower) {
            terms.push(lower);
        }
    }
    terms
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let s: String = text.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{s}…")
    }
}

fn compute_weighted_authority(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
    center_seed: Option<usize>,
) -> Vec<f64> {
    if node_count == 0 {
        return Vec::new();
    }
    const DAMPING: f64 = 0.85;
    const MAX_ITERS: usize = 40;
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

fn compute_weighted_pagerank(
    node_count: usize,
    directed_edges: &[(usize, usize, usize)],
) -> Vec<f64> {
    compute_weighted_authority(node_count, directed_edges, None)
}

/// Validates and normalizes an optional relative folder filter, rejecting hidden or unsafe segments.
pub fn normalize_folder_filter(folder: &str) -> Result<Option<String>, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() || trimmed == "/" || trimmed == "\\" {
        return Ok(None);
    }
    let clean = normalize_rel_path(trimmed)?;
    if clean.split('/').any(is_ignored_name) {
        return Err(format!("Access denied for protected folder: {folder}"));
    }
    Ok(Some(clean))
}

fn folder_matches_filter(note_folder: &str, filter_lower: &str) -> bool {
    let f = note_folder.to_ascii_lowercase();
    if f == filter_lower {
        return true;
    }
    f.strip_prefix(filter_lower)
        .map(|rest| rest.starts_with('/'))
        .unwrap_or(false)
}

fn collect_edges_for_slice(
    all_pages: &[PageEntry],
    cached_slice: &[Option<Arc<CachedNoteEntry>>],
    start_idx: usize,
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
) -> Vec<(usize, usize, usize)> {
    let mut pr_edges = Vec::new();
    let mut targets: Vec<usize> = Vec::new();

    for (local_i, cached_opt) in cached_slice.iter().enumerate() {
        let src_idx = start_idx + local_i;
        let Some(cached) = cached_opt else {
            continue;
        };
        let page = &all_pages[src_idx];
        targets.clear();
        for base_target in &cached.raw_links {
            if let Some(dst_idx) = resolve_in_lookup_maps(
                all_pages,
                by_link_target,
                by_title,
                Some(&page.rel_path),
                base_target,
            ) {
                if dst_idx != src_idx {
                    targets.push(dst_idx);
                }
            }
        }
        if targets.is_empty() {
            continue;
        }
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

    pr_edges
}

fn collect_note_weighted_edges_by_maps(
    pages: &[PageEntry],
    cached_notes: &[Option<Arc<CachedNoteEntry>>],
    by_link_target: &HashMap<String, usize>,
    by_title: &HashMap<String, Vec<usize>>,
) -> Vec<(usize, usize, usize)> {
    if pages.len() < 256 {
        return collect_edges_for_slice(pages, cached_notes, 0, by_link_target, by_title);
    }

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
                    collect_edges_for_slice(pages, cached_chunk, start, by_link_target, by_title)
                })
            })
            .collect();

        let mut merged = Vec::new();
        for h in handles {
            if let Ok(chunk_edges) = h.join() {
                merged.extend(chunk_edges);
            }
        }
        merged
    })
}

/// Parses an `#Heading` header line outside fenced code blocks.
fn parse_heading_line_text(trimmed_start: &str) -> Option<(u8, &str)> {
    let hashes = trimmed_start.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &trimmed_start[hashes..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let clean = rest.trim();
    (!clean.is_empty()).then_some((hashes as u8, clean))
}

fn update_fence_state(trimmed_start: &str, in_fence: &mut Option<(char, usize)>) -> bool {
    let first = trimmed_start.chars().next();
    if let Some((fc, flen)) = *in_fence {
        let count = trimmed_start.chars().take_while(|&c| c == fc).count();
        if count >= flen && trimmed_start[count * fc.len_utf8()..].trim().is_empty() {
            *in_fence = None;
        }
        return true;
    }
    if matches!(first, Some('`') | Some('~')) {
        let fc = first.unwrap_or('`');
        let count = trimmed_start.chars().take_while(|&c| c == fc).count();
        if count >= 3 {
            *in_fence = Some((fc, count));
            return true;
        }
    }
    false
}

/// Returns paginated `.md` notes with estimated token counts and unique in/out link degrees.
pub fn list_notes_paginated(
    root: &Path,
    folder: Option<&str>,
    limit: usize,
    cursor: Option<&str>,
) -> Result<NoteListPage, String> {
    let folder_filter = match folder {
        Some(raw) => normalize_folder_filter(raw)?.map(|f| f.to_ascii_lowercase()),
        None => None,
    };
    let offset = match cursor.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| format!("Invalid cursor '{raw}': expected non-negative integer offset"))?,
        None => 0,
    };
    let page_limit = limit.clamp(1, 500);

    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;
    let pages = &derived.pages;

    let matching_indices: Vec<usize> = pages
        .iter()
        .enumerate()
        .filter_map(|(idx, p)| {
            if let Some(ref f_low) = folder_filter {
                if !folder_matches_filter(&p.folder, f_low) {
                    return None;
                }
            }
            Some(idx)
        })
        .collect();

    let total = matching_indices.len();
    let start = offset.min(total);
    let end = start.saturating_add(page_limit).min(total);
    let next_cursor = (end < total).then(|| end.to_string());

    let notes = matching_indices[start..end]
        .iter()
        .map(|&idx| {
            let p = &pages[idx];
            let est_tokens = cached_notes[idx]
                .as_ref()
                .map(|c| c.est_tokens)
                .unwrap_or(0);
            NoteSummary {
                rel_path: p.rel_path.clone(),
                title: p.title.clone(),
                link_target: p.link_target.clone(),
                folder: p.folder.clone(),
                est_tokens,
                in_degree: derived.in_deg[idx],
                out_degree: derived.out_deg[idx],
            }
        })
        .collect();

    Ok(NoteListPage {
        notes,
        total,
        next_cursor,
    })
}

#[derive(Clone, Copy)]
struct SearchScanContext<'a> {
    canon_root: &'a Path,
    terms: &'a [String],
    folder_filter: Option<&'a str>,
    exclude_norm: Option<&'a str>,
}

fn score_search_candidate(
    ctx: SearchScanContext<'_>,
    src_idx: usize,
    page: &PageEntry,
    cached_opt: Option<&Arc<CachedNoteEntry>>,
    links_buf: &mut String,
) -> Option<(usize, VaultSearchHit)> {
    let cached = cached_opt?;
    if let Some(f_low) = ctx.folder_filter {
        if !folder_matches_filter(&page.folder, f_low) {
            return None;
        }
    }
    if let Some(ex) = ctx.exclude_norm {
        if page.rel_path.eq_ignore_ascii_case(ex) {
            return None;
        }
    }

    let owned_content;
    let content: &str = if let Some(ref c) = cached.content {
        c.as_str()
    } else if let Ok(txt) = fs::read_to_string(ctx.canon_root.join(&page.rel_path)) {
        owned_content = txt;
        owned_content.as_str()
    } else {
        return None;
    };

    let terms = ctx.terms;

    let mut score = 0u32;
    let title_lower = page.title.to_ascii_lowercase();
    let path_lower = page.rel_path.to_ascii_lowercase();
    links_buf.clear();
    for link in &cached.raw_links {
        links_buf.push_str(link);
        links_buf.push('\n');
    }
    let links_lower = links_buf.to_ascii_lowercase();

    for term in terms {
        if title_lower.contains(term) {
            score += 6;
        } else if path_lower.contains(term) {
            score += 4;
        }
        if !links_lower.is_empty() && links_lower.contains(term) {
            score += 3;
        }
    }

    let lines: Vec<&str> = content.lines().collect();
    let mut matched_indices = HashSet::new();
    let mut in_fence: Option<(char, usize)> = None;
    let mut current_heading: Option<String> = None;
    let mut best_line_score = 0u32;
    let mut best_heading: Option<String> = None;
    let mut best_block_id: Option<String> = None;

    for (idx, line) in lines.iter().enumerate() {
        let trimmed_start = line.trim_start();
        let is_fence_line = update_fence_state(trimmed_start, &mut in_fence);
        let mut is_heading_line = false;
        if in_fence.is_none() && !is_fence_line {
            if let Some((_lvl, htxt)) = parse_heading_line_text(trimmed_start) {
                let (clean_h, _) = markdown::strip_trailing_block_id(htxt);
                let heading_clean = clean_h.trim();
                if !heading_clean.is_empty() {
                    current_heading = Some(heading_clean.to_string());
                    is_heading_line = true;
                }
            }
        }

        let lower = line.to_ascii_lowercase();
        let mut line_hits = 0u32;
        for term in terms {
            if lower.contains(term) {
                line_hits += 1;
            }
        }
        if line_hits > 0 {
            let pts = line_hits * if is_heading_line { 5 } else { 2 };
            score += pts;
            if pts > best_line_score {
                best_line_score = pts;
                best_heading = current_heading.clone();
                let (_, bid) = markdown::strip_trailing_block_id(line);
                best_block_id = bid;
            }
            matched_indices.insert(idx);
            if idx + 1 < lines.len() && !lines[idx + 1].trim().is_empty() {
                matched_indices.insert(idx + 1);
            }
        }
    }

    if score == 0 {
        return None;
    }

    let mut sorted_idxs: Vec<usize> = matched_indices.into_iter().collect();
    sorted_idxs.sort_unstable();
    let mut excerpt_lines = Vec::new();
    let mut total_len = 0usize;
    for idx in sorted_idxs {
        let line = lines[idx].trim_end();
        if line.is_empty() {
            continue;
        }
        if total_len + line.len() > 1100 {
            break;
        }
        total_len += line.len() + 1;
        excerpt_lines.push(line);
    }

    let excerpt = if excerpt_lines.is_empty() {
        truncate_chars(content.trim(), 400)
    } else {
        truncate_chars(&excerpt_lines.join("\n"), 1200)
    };

    let target_ref = if let Some(ref bid) = best_block_id {
        Some(format!("{}#^{bid}", page.link_target))
    } else if let Some(ref heading) = best_heading {
        Some(format!("{}#{heading}", page.link_target))
    } else {
        Some(page.link_target.clone())
    };

    Some((
        src_idx,
        VaultSearchHit {
            rel_path: page.rel_path.clone(),
            title: page.title.clone(),
            score,
            excerpt,
            pagerank: 0.0,
            est_tokens: cached.est_tokens,
            target_ref,
        },
    ))
}

/// Searches matching `.md` notes with structured scoring, optional folder scope, and center authority.
pub fn search_vault_with_options(
    root: &Path,
    query: &str,
    options: SearchVaultOptions<'_>,
) -> Result<Vec<VaultSearchHit>, String> {
    let terms = tokenize_search_query(query);
    if terms.is_empty() || options.max_files == 0 {
        return Ok(Vec::new());
    }

    let folder_filter = match options.folder {
        Some(raw) => normalize_folder_filter(raw)?.map(|f| f.to_ascii_lowercase()),
        None => None,
    };
    let exclude_norm = options.exclude_rel.and_then(|r| normalize_rel_path(r).ok());
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, true)?;
    let pages = &derived.pages;

    let center_idx = options.center.and_then(|raw| {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        if let Ok(norm) = normalize_rel_path(trimmed) {
            if let Some(&pos) = derived.index_by_rel_lower.get(&norm.to_ascii_lowercase()) {
                return Some(pos);
            }
        }
        derived.resolve_idx(None, trimmed)
    });

    let scan_ctx = SearchScanContext {
        canon_root: &canon_root,
        terms: &terms,
        folder_filter: folder_filter.as_deref(),
        exclude_norm: exclude_norm.as_deref(),
    };

    let raw_hits: Vec<(usize, VaultSearchHit)> = if pages.len() >= 512 {
        let num_threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 12)
            .min(pages.len());
        let chunk_size = pages.len().div_ceil(num_threads);
        std::thread::scope(|scope| {
            let handles: Vec<_> = pages
                .chunks(chunk_size)
                .zip(cached_notes.chunks(chunk_size))
                .enumerate()
                .map(|(chunk_idx, (page_chunk, cached_chunk))| {
                    let start = chunk_idx * chunk_size;
                    scope.spawn(move || {
                        let mut links_buf = String::new();
                        let mut hits = Vec::new();
                        for (local_i, (page, cached_opt)) in
                            page_chunk.iter().zip(cached_chunk.iter()).enumerate()
                        {
                            if let Some(hit) = score_search_candidate(
                                scan_ctx,
                                start + local_i,
                                page,
                                cached_opt.as_ref(),
                                &mut links_buf,
                            ) {
                                hits.push(hit);
                            }
                        }
                        hits
                    })
                })
                .collect();
            let mut merged = Vec::new();
            for h in handles {
                if let Ok(chunk_hits) = h.join() {
                    merged.extend(chunk_hits);
                }
            }
            merged
        })
    } else {
        let mut raw = Vec::new();
        let mut links_buf = String::new();
        for (src_idx, (page, cached_opt)) in pages.iter().zip(cached_notes.iter()).enumerate() {
            if let Some(hit) =
                score_search_candidate(scan_ctx, src_idx, page, cached_opt.as_ref(), &mut links_buf)
            {
                raw.push(hit);
            }
        }
        raw
    };

    if raw_hits.is_empty() {
        return Ok(Vec::new());
    }

    let computed_ranks;
    let ranks: &[f64] = if center_idx.is_some() {
        computed_ranks = compute_weighted_authority(pages.len(), &derived.note_edges, center_idx);
        &computed_ranks
    } else {
        &derived.global_pagerank
    };

    let n_f64 = pages.len() as f64;
    let mut hits: Vec<VaultSearchHit> = raw_hits
        .into_iter()
        .map(|(page_idx, mut hit)| {
            let pr = ranks.get(page_idx).copied().unwrap_or(0.0);
            hit.pagerank = pr;
            let pr_ratio = pr * n_f64;
            if pr_ratio > 1.0 {
                hit.score += ((pr_ratio - 1.0).sqrt() * 2.5).round().min(6.0) as u32;
            }
            hit
        })
        .collect();

    hits.sort_by(|a, b| {
        b.score
            .cmp(&a.score)
            .then_with(|| {
                b.pagerank
                    .partial_cmp(&a.pagerank)
                    .unwrap_or(Ordering::Equal)
            })
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    hits.truncate(options.max_files);
    Ok(hits)
}

/// Searches all `.md` files in the vault and returns top matching excerpts for AI context.
pub fn search_vault(
    root: &Path,
    query: &str,
    exclude_rel: Option<&str>,
    max_files: usize,
) -> Result<Vec<VaultSearchHit>, String> {
    search_vault_with_options(
        root,
        query,
        SearchVaultOptions {
            exclude_rel,
            folder: None,
            center: None,
            max_files,
        },
    )
}

fn block_ref_id(block: &Block) -> Option<&str> {
    match block {
        Block::Heading { block_id, .. }
        | Block::Paragraph { block_id, .. }
        | Block::BulletList { block_id, .. }
        | Block::NumberedList { block_id, .. }
        | Block::Todo { block_id, .. }
        | Block::Quote { block_id, .. }
        | Block::Divider { block_id, .. }
        | Block::Code { block_id, .. }
        | Block::Image { block_id, .. }
        | Block::Table { block_id, .. } => block_id.as_deref(),
    }
}

/// Resolves a page, heading section, or `^block-id` reference for AI context or previews.
pub fn resolve_block_reference(
    root: &Path,
    current_rel: Option<&str>,
    raw_ref: &str,
) -> Result<Option<ResolvedBlockRef>, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let (page_part, anchor_opt) = match trimmed.split_once('#') {
        Some((p, a)) => (
            p.trim(),
            Some(a.trim().to_string()).filter(|s| !s.is_empty()),
        ),
        None => (trimmed, None),
    };

    let target_rel = if page_part.is_empty() {
        match current_rel.and_then(|r| normalize_rel_path(r).ok()) {
            Some(rel) => {
                if rel.split('/').any(is_ignored_name) || !is_markdown_file(Path::new(&rel)) {
                    return Err(format!("Access denied for protected path: {rel}"));
                }
                rel
            }
            None => return Ok(None),
        }
    } else {
        match resolve_link(root, current_rel, page_part)? {
            Some(rel) => rel,
            None => return Ok(None),
        }
    };

    let raw_md = read_note(root, &target_rel)?;
    let title = Path::new(&target_rel)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| target_rel.clone());

    let content = if let Some(ref anchor) = anchor_opt {
        let blocks = markdown::parse_markdown(&raw_md);
        if let Some(bid) = anchor.strip_prefix('^') {
            if let Some(found) = blocks.into_iter().find(|b| {
                block_ref_id(b)
                    .map(|x| x.eq_ignore_ascii_case(bid))
                    .unwrap_or(false)
            }) {
                markdown::serialize_markdown(&[found]).trim().to_string()
            } else {
                return Ok(None);
            }
        } else {
            let mut section_blocks = Vec::new();
            let mut active_level: Option<u8> = None;
            for b in blocks {
                if let Some(lvl) = active_level {
                    if let Block::Heading { level, .. } = &b {
                        if *level <= lvl {
                            break;
                        }
                    }
                    section_blocks.push(b);
                } else if let Block::Heading { level, content, .. } = &b {
                    if content.trim().eq_ignore_ascii_case(anchor) {
                        active_level = Some(*level);
                        section_blocks.push(b);
                    }
                }
            }
            if section_blocks.is_empty() {
                return Ok(None);
            }
            truncate_chars(markdown::serialize_markdown(&section_blocks).trim(), 4000)
        }
    } else {
        truncate_chars(raw_md.trim(), 4000)
    };

    Ok(Some(ResolvedBlockRef {
        rel_path: target_rel,
        title,
        anchor: anchor_opt,
        content,
    }))
}

fn is_external_or_asset_target(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("data:")
    {
        return true;
    }
    AssetKind::from_path(Path::new(&lower)).is_some()
}

/// Builds the full note/wikilink graph across all `.md` files in the vault.
fn is_cjk_or_fullwidth(ch: char) -> bool {
    let u = ch as u32;
    (0x3000..=0x9fff).contains(&u)
        || (0xac00..=0xd7af).contains(&u)
        || (0xff00..=0xffef).contains(&u)
}

fn estimate_tokens_fast(text: &str) -> usize {
    let mut halves = 0usize;
    let mut has_content = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if ch == '\r' || ch == '\u{200B}' || ch.is_whitespace() {
            continue;
        }
        has_content = true;
        if is_cjk_or_fullwidth(ch) {
            halves += 3;
        } else if ch.is_ascii_alphanumeric() {
            let mut len = 1usize;
            while let Some(&next) = chars.peek() {
                if next.is_ascii_alphanumeric() {
                    chars.next();
                    len += 1;
                } else {
                    break;
                }
            }
            let tok = if len <= 7 { 1 } else { (len * 2).div_ceil(9) };
            halves += tok * 2;
        } else {
            let mut len = 1usize;
            while let Some(&next) = chars.peek() {
                if next == '\r'
                    || next == '\u{200B}'
                    || next.is_whitespace()
                    || next.is_ascii_alphanumeric()
                    || is_cjk_or_fullwidth(next)
                {
                    break;
                }
                chars.next();
                len += 1;
            }
            if len == 1 {
                halves += 1;
            } else {
                halves += len.div_ceil(2) * 2;
            }
        }
    }

    if !has_content {
        0
    } else {
        halves.div_ceil(2).max(1)
    }
}

fn detect_vault_skill_slug(rel_path: &str, raw_md: &str) -> Option<String> {
    let mut parts = rel_path.split('/');
    let first = parts.next()?;
    let slug = parts.next()?;
    let file = parts.next()?;
    if parts.next().is_some()
        || !first.eq_ignore_ascii_case("skills")
        || !file.eq_ignore_ascii_case("SKILL.md")
        || slug.is_empty()
    {
        return None;
    }
    let parsed = crate::ai::parse_skill_markdown(raw_md, slug);
    parsed.has_frontmatter.then(|| slug.to_string())
}

/// Scans all `.md` files and wikilinks to produce nodes (notes, `@skills`, and ghosts) and directed edges.
pub fn build_vault_graph(root: &Path) -> Result<VaultGraph, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let (graph, _) = build_vault_graph_arc_with_gen(&canon_root)?;
    Ok((*graph).clone())
}

/// Returns the vault graph only when `known_generation` differs from the current cached cache generation.
pub fn build_vault_graph_if_changed(
    root: &Path,
    known_generation: Option<u64>,
) -> Result<VersionedVaultGraph, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;

    if let Some(known_gen) = known_generation {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(&canon_root) {
                if cache.generation == known_gen
                    && cache.watcher_active
                    && cache.pages_valid
                    && cache.dirty_entries.is_empty()
                    && cache
                        .derived
                        .as_ref()
                        .and_then(|d| d.full_graph.as_ref())
                        .is_some()
                {
                    return Ok(VersionedVaultGraph {
                        generation: known_gen,
                        unchanged: true,
                        nodes: None,
                        edges: None,
                        communities: None,
                    });
                }
            }
        }
    }

    let (graph, gen_now) = build_vault_graph_arc_with_gen(&canon_root)?;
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
        nodes: Some(graph.nodes.clone()),
        edges: Some(graph.edges.clone()),
        communities: Some(graph.communities.clone()),
    })
}

const MAX_LABELED_COMMUNITIES: usize = 12;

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

fn compute_weighted_louvain(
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
    let has_links: Vec<bool> = k.iter().map(|&deg| deg > 0.0).collect();
    let mut orig_comm: Vec<usize> = (0..node_count).collect();
    let mut cur_n = node_count;

    for _level in 0..4 {
        let mut comm: Vec<usize> = (0..cur_n).collect();
        let mut sigma_tot = k.clone();
        let mut k_in = vec![0.0_f64; cur_n];
        let mut touched: Vec<usize> = Vec::new();
        let min_move_threshold = (cur_n / 200).max(1);

        for pass in 0..20 {
            let mut moves = 0usize;
            for u in 0..cur_n {
                let k_u = k[u];
                if k_u <= 0.0 || adj[u].is_empty() {
                    continue;
                }
                let old_c = comm[u];
                sigma_tot[old_c] -= k_u;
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
                let mut best_c = old_c;
                let mut best_score = old_k_in - sigma_tot[old_c] * ku_over_m2;

                for &c in &touched {
                    let c_in = k_in[c];
                    k_in[c] = 0.0;
                    let score = c_in - sigma_tot[c] * ku_over_m2;
                    if score > best_score + 1e-12
                        || ((score - best_score).abs() <= 1e-12 && c < best_c)
                    {
                        best_score = score;
                        best_c = c;
                    }
                }
                touched.clear();

                comm[u] = best_c;
                sigma_tot[best_c] += k_u;
                if best_c != old_c {
                    moves += 1;
                }
            }
            if moves == 0 || (pass >= 2 && moves <= min_move_threshold) {
                break;
            }
        }

        let mut remap = vec![usize::MAX; cur_n];
        let mut next_n = 0usize;
        for u in 0..cur_n {
            if k[u] <= 0.0 && adj[u].is_empty() {
                continue;
            }
            let c = comm[u];
            if remap[c] == usize::MAX {
                remap[c] = next_n;
                next_n += 1;
            }
        }

        if next_n == 0 || next_n >= cur_n {
            break;
        }

        for oc in &mut orig_comm {
            let mapped = if *oc < remap.len() {
                let c = comm[*oc];
                remap[c]
            } else {
                usize::MAX
            };
            if mapped != usize::MAX {
                *oc = mapped;
            }
        }

        if next_n <= 2 {
            break;
        }

        let mut next_adj: Vec<Vec<(usize, f64)>> = vec![Vec::new(); next_n];
        let mut next_k: Vec<f64> = vec![0.0; next_n];
        for u in 0..cur_n {
            let cu = if comm[u] < remap.len() {
                remap[comm[u]]
            } else {
                usize::MAX
            };
            if cu == usize::MAX {
                continue;
            }
            next_k[cu] += k[u];
            for &(v, w) in &adj[u] {
                let cv = remap[comm[v]];
                if cu != cv && cv != usize::MAX {
                    next_adj[cu].push((cv, w));
                }
            }
        }

        adj = coalesce_undirected_adj(next_adj);
        k = next_k;
        cur_n = next_n;
    }

    has_links
        .into_iter()
        .enumerate()
        .map(|(idx, linked)| linked.then(|| orig_comm[idx]))
        .collect()
}

fn assign_top_communities(
    nodes: &mut [GraphNode],
    edge_pairs: &[(usize, usize, usize)],
) -> Vec<GraphCommunitySummary> {
    let raw_comm = compute_weighted_louvain(nodes.len(), edge_pairs);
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

fn build_vault_graph_arc_with_gen(canon_root: &Path) -> Result<(Arc<VaultGraph>, u64), String> {
    let (derived, cached_notes, gen_at_start) = ensure_vault_state(canon_root, false)?;
    if let Some(ref cached_graph) = derived.full_graph {
        return Ok((Arc::clone(cached_graph), gen_at_start));
    }

    let pages = &derived.pages;
    let mut nodes: Vec<GraphNode> = Vec::with_capacity(pages.len());
    let mut ghost_index_by_id: HashMap<String, usize> = HashMap::new();

    for (idx, page) in pages.iter().enumerate() {
        let cached = cached_notes[idx].as_ref();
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

    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut edge_index: HashMap<(usize, usize), usize> = HashMap::new();

    for (src_idx, (page, cached_opt)) in pages.iter().zip(cached_notes.iter()).enumerate() {
        let Some(cached) = cached_opt else {
            continue;
        };

        for base_target in &cached.raw_links {
            let (dst_idx, target_id) = if let Some(resolved_idx) =
                derived.resolve_idx(Some(&page.rel_path), base_target)
            {
                (resolved_idx, pages[resolved_idx].rel_path.clone())
            } else {
                let clean_label = base_target
                    .trim_matches('/')
                    .strip_suffix(".md")
                    .unwrap_or(base_target.trim_matches('/'))
                    .trim();
                if clean_label.is_empty() {
                    continue;
                }
                let ghost_id = format!("unresolved:{}", clean_label.to_ascii_lowercase());
                let g_idx = if let Some(&existing_idx) = ghost_index_by_id.get(&ghost_id) {
                    existing_idx
                } else {
                    let next_idx = nodes.len();
                    ghost_index_by_id.insert(ghost_id.clone(), next_idx);
                    nodes.push(GraphNode {
                        id: ghost_id.clone(),
                        rel_path: None,
                        label: clean_label.to_string(),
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
                    next_idx
                };
                (g_idx, ghost_id)
            };

            if dst_idx == src_idx {
                continue;
            }
            if let Some(&edge_idx) = edge_index.get(&(src_idx, dst_idx)) {
                edges[edge_idx].weight += 1;
            } else {
                let next_idx = edges.len();
                edge_index.insert((src_idx, dst_idx), next_idx);
                nodes[src_idx].out_degree += 1;
                nodes[src_idx].degree += 1;
                nodes[dst_idx].in_degree += 1;
                nodes[dst_idx].degree += 1;
                edges.push(GraphEdge {
                    source: page.rel_path.clone(),
                    target: target_id,
                    weight: 1,
                });
            }
        }
    }

    let mut pr_edges: Vec<(usize, usize, usize)> = Vec::with_capacity(edges.len());
    for ((src, dst), &e_idx) in &edge_index {
        pr_edges.push((*src, *dst, edges[e_idx].weight));
    }
    let ranks = compute_weighted_pagerank(nodes.len(), &pr_edges);
    for (node, rank) in nodes.iter_mut().zip(ranks) {
        node.pagerank = rank;
    }

    let communities = assign_top_communities(&mut nodes, &pr_edges);

    let arc_graph = Arc::new(VaultGraph {
        nodes,
        edges,
        communities,
    });
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(canon_root) {
            if cache.generation == gen_at_start {
                let mut updated = (*derived).clone();
                updated.full_graph = Some(Arc::clone(&arc_graph));
                cache.derived = Some(Arc::new(updated));
            }
        }
    }

    Ok((arc_graph, gen_at_start))
}

/// Caps a full [`VaultGraph`] to the top `max_nodes` hubs by centrality and degree.
pub fn cap_vault_graph(mut graph: VaultGraph, max_nodes: usize) -> CappedVaultGraph {
    let total_nodes = graph.nodes.len();
    let total_edges = graph.edges.len();
    let cap = max_nodes.clamp(1, 2000);
    if total_nodes <= cap {
        return CappedVaultGraph {
            nodes: graph.nodes,
            edges: graph.edges,
            communities: graph.communities,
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
        total_nodes,
        total_edges,
        truncated: true,
    }
}

fn block_est_tokens(block: &Block) -> usize {
    match block {
        Block::Heading { content, .. }
        | Block::Paragraph { content, .. }
        | Block::BulletList { content, .. }
        | Block::NumberedList { content, .. }
        | Block::Todo { content, .. }
        | Block::Quote { content, .. }
        | Block::Code { content, .. } => estimate_tokens_fast(content),
        Block::Image { alt, src, .. } => estimate_tokens_fast(alt) + estimate_tokens_fast(src),
        Block::Table { rows, .. } => rows
            .iter()
            .flat_map(|r| r.iter())
            .map(|c| estimate_tokens_fast(c))
            .sum(),
        Block::Divider { .. } => 1,
    }
}

fn block_type_and_preview(block: &Block) -> (&'static str, String) {
    let (kind, raw) = match block {
        Block::Heading { content, .. } => ("heading", content.as_str()),
        Block::Paragraph { content, .. } => ("paragraph", content.as_str()),
        Block::BulletList { content, .. } => ("bullet_list", content.as_str()),
        Block::NumberedList { content, .. } => ("numbered_list", content.as_str()),
        Block::Todo { content, .. } => ("todo", content.as_str()),
        Block::Quote { content, .. } => ("quote", content.as_str()),
        Block::Divider { .. } => ("divider", "---"),
        Block::Code { content, .. } => ("code", content.as_str()),
        Block::Image { alt, src, .. } => {
            if alt.trim().is_empty() {
                ("image", src.as_str())
            } else {
                ("image", alt.as_str())
            }
        }
        Block::Table { rows, .. } => {
            let first_row = rows.first().map(|r| r.join(" | ")).unwrap_or_default();
            return ("table", truncate_chars(first_row.trim(), 120));
        }
    };
    let single_line = raw.lines().next().unwrap_or("").trim();
    (kind, truncate_chars(single_line, 120))
}

fn resolve_note_ref_safe(canon_root: &Path, raw_ref: &str) -> Result<Option<String>, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let norm = normalize_rel_path(trimmed)?;
    if norm.split('/').any(is_ignored_name) {
        return Err(format!("Access denied for protected path: {raw_ref}"));
    }
    if norm.to_ascii_lowercase().ends_with(".md") {
        let resolved = resolve_vault_path(canon_root, &norm)?;
        if resolved.is_file() {
            return Ok(Some(norm));
        }
    }
    let Some(found) = resolve_link(canon_root, None, trimmed)? else {
        return Ok(None);
    };
    if found.split('/').any(is_ignored_name) || !is_markdown_file(Path::new(&found)) {
        return Err(format!("Access denied for protected path: {found}"));
    }
    Ok(Some(found))
}

/// Returns headings (with section token estimates) and `^block-id` anchors for one note.
pub fn get_note_outline(root: &Path, raw_ref: &str) -> Result<Option<NoteOutline>, String> {
    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let Some(rel_path) = resolve_note_ref_safe(&canon_root, raw_ref)? else {
        return Ok(None);
    };
    let raw_md = read_note(&canon_root, &rel_path).map_err(|e| e.to_string())?;
    let est_tokens = estimate_tokens_fast(&raw_md);
    let link_target = strip_md_ext(&rel_path);
    let title = Path::new(&rel_path)
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| link_target.clone());

    let blocks = markdown::parse_markdown(&raw_md);
    let mut headings: Vec<OutlineHeading> = Vec::new();
    let mut anchored_blocks: Vec<OutlineAnchor> = Vec::new();
    let mut active_stack: Vec<(u8, usize)> = Vec::new();

    for block in &blocks {
        let tok = block_est_tokens(block);
        if let Block::Heading { level, content, .. } = block {
            while let Some(&(top_lvl, _)) = active_stack.last() {
                if top_lvl >= *level {
                    active_stack.pop();
                } else {
                    break;
                }
            }
            for &(_, ancestor_idx) in &active_stack {
                headings[ancestor_idx].est_tokens += tok;
            }
            let text = content.trim().to_string();
            let heading_idx = headings.len();
            headings.push(OutlineHeading {
                level: *level,
                target_ref: if text.is_empty() {
                    link_target.clone()
                } else {
                    format!("{link_target}#{text}")
                },
                text,
                est_tokens: tok,
            });
            active_stack.push((*level, heading_idx));
        } else {
            for &(_, ancestor_idx) in &active_stack {
                headings[ancestor_idx].est_tokens += tok;
            }
        }

        if let Some(bid) = block_ref_id(block) {
            let (block_type, preview) = block_type_and_preview(block);
            anchored_blocks.push(OutlineAnchor {
                block_id: bid.to_string(),
                block_type: block_type.to_string(),
                preview,
                target_ref: format!("{link_target}#^{bid}"),
            });
        }
    }

    Ok(Some(NoteOutline {
        rel_path,
        title,
        est_tokens,
        headings,
        anchored_blocks,
    }))
}

fn note_node_kind_and_label(
    page: &PageEntry,
    cached: Option<&Arc<CachedNoteEntry>>,
) -> (String, Option<String>, String, String) {
    if let Some(slug) = cached.and_then(|c| c.skill_slug.as_ref()) {
        return (
            "skill".to_string(),
            Some(slug.clone()),
            format!("@{slug}"),
            "skills".to_string(),
        );
    }
    (
        "note".to_string(),
        None,
        page.title.clone(),
        page.folder.clone(),
    )
}

fn extract_link_anchors_between(
    source_page: &PageEntry,
    target_rel: &str,
    source_text: &str,
    derived: &DerivedVaultIndex,
    max_anchors: usize,
) -> Vec<LinkAnchorRef> {
    let mut anchors = Vec::new();
    let mut in_fence: Option<(char, usize)> = None;
    let mut current_heading: Option<String> = None;

    for line in source_text.lines() {
        let trimmed_start = line.trim_start();
        let is_fence = update_fence_state(trimmed_start, &mut in_fence);
        if in_fence.is_some() || is_fence {
            continue;
        }
        if let Some((_lvl, htxt)) = parse_heading_line_text(trimmed_start) {
            let (clean_h, _) = markdown::strip_trailing_block_id(htxt);
            let h_clean = clean_h.trim();
            if !h_clean.is_empty() {
                current_heading = Some(h_clean.to_string());
            }
        }
        if !line.contains("[[") {
            continue;
        }
        let mut matched_line = false;
        for link in markdown::extract_links(line) {
            let base_target = link.target.split('#').next().unwrap_or(&link.target).trim();
            if base_target.is_empty() || is_external_or_asset_target(base_target) {
                continue;
            }
            if derived.resolve(Some(&source_page.rel_path), base_target) == Some(target_rel) {
                matched_line = true;
                break;
            }
        }
        if !matched_line {
            continue;
        }

        let (_, block_id) = markdown::strip_trailing_block_id(line);
        let heading = current_heading.clone();
        let target_ref = if let Some(ref bid) = block_id {
            format!("{}#^{bid}", source_page.link_target)
        } else if let Some(ref h) = heading {
            format!("{}#{h}", source_page.link_target)
        } else {
            source_page.link_target.clone()
        };

        if !anchors
            .iter()
            .any(|a: &LinkAnchorRef| a.target_ref == target_ref)
        {
            anchors.push(LinkAnchorRef {
                source_rel_path: source_page.rel_path.clone(),
                target_ref,
                heading,
                block_id,
            });
            if anchors.len() >= max_anchors {
                break;
            }
        }
    }

    anchors
}

/// Walks 1-2 hops from `center_raw`, ranking neighbors by citation weight and seeded authority inside a token budget.
pub fn build_graph_neighborhood(
    root: &Path,
    center_raw: &str,
    depth: u8,
    max_tokens: usize,
    max_nodes: usize,
) -> Result<Option<GraphNeighborhood>, String> {
    let walk_depth = depth.clamp(1, 2);
    let budget_max_tokens = max_tokens.clamp(100, 32_000);
    let node_cap = max_nodes.clamp(1, 100);

    let canon_root = fs::canonicalize(root)
        .map_err(|e| format!("Invalid vault root {}: {e}", root.display()))?;
    let trimmed = center_raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    let (derived, cached_notes, _) = ensure_vault_state(&canon_root, false)?;
    let pages = &derived.pages;
    if pages.is_empty() {
        return Ok(None);
    }

    let center_idx = if let Ok(norm) = normalize_rel_path(trimmed) {
        if norm.split('/').any(is_ignored_name) {
            return Err(format!("Access denied for protected path: {center_raw}"));
        }
        derived
            .index_by_rel_lower
            .get(&norm.to_ascii_lowercase())
            .copied()
            .or_else(|| derived.resolve_idx(None, trimmed))
    } else {
        let _ = normalize_rel_path(trimmed)?;
        None
    };

    let Some(center_idx) = center_idx else {
        return Ok(None);
    };

    let pr_edges = &derived.note_edges;
    let authorities = compute_weighted_authority(pages.len(), pr_edges, Some(center_idx));

    let mut out_adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); pages.len()];
    let mut in_adj: Vec<Vec<(usize, usize)>> = vec![Vec::new(); pages.len()];
    for &(src, dst, w) in pr_edges {
        out_adj[src].push((dst, w));
        in_adj[dst].push((src, w));
    }

    #[derive(Clone)]
    struct Cand {
        idx: usize,
        hop: u8,
        out_w: usize,
        in_w: usize,
        bridge_idx: usize,
    }

    let mut cand_map: HashMap<usize, Cand> = HashMap::new();
    for &(dst, w) in &out_adj[center_idx] {
        if dst == center_idx {
            continue;
        }
        cand_map
            .entry(dst)
            .and_modify(|c| c.out_w += w)
            .or_insert(Cand {
                idx: dst,
                hop: 1,
                out_w: w,
                in_w: 0,
                bridge_idx: center_idx,
            });
    }
    for &(src, w) in &in_adj[center_idx] {
        if src == center_idx {
            continue;
        }
        cand_map
            .entry(src)
            .and_modify(|c| c.in_w += w)
            .or_insert(Cand {
                idx: src,
                hop: 1,
                out_w: 0,
                in_w: w,
                bridge_idx: center_idx,
            });
    }

    if walk_depth >= 2 {
        let hop1_indices: Vec<usize> = cand_map.keys().copied().collect();
        for u in hop1_indices {
            for &(v, w) in &out_adj[u] {
                if v == center_idx || cand_map.get(&v).is_some_and(|c| c.hop == 1) {
                    continue;
                }
                cand_map
                    .entry(v)
                    .and_modify(|c| {
                        if c.bridge_idx == u {
                            c.out_w += w;
                        } else if w > (c.out_w + c.in_w) {
                            c.out_w = w;
                            c.in_w = 0;
                            c.bridge_idx = u;
                        }
                    })
                    .or_insert(Cand {
                        idx: v,
                        hop: 2,
                        out_w: w,
                        in_w: 0,
                        bridge_idx: u,
                    });
            }
            for &(v, w) in &in_adj[u] {
                if v == center_idx || cand_map.get(&v).is_some_and(|c| c.hop == 1) {
                    continue;
                }
                cand_map
                    .entry(v)
                    .and_modify(|c| {
                        if c.bridge_idx == u {
                            c.in_w += w;
                        } else if w > (c.out_w + c.in_w) {
                            c.out_w = 0;
                            c.in_w = w;
                            c.bridge_idx = u;
                        }
                    })
                    .or_insert(Cand {
                        idx: v,
                        hop: 2,
                        out_w: 0,
                        in_w: w,
                        bridge_idx: u,
                    });
            }
        }
    }

    let mut candidates: Vec<Cand> = cand_map.into_values().collect();
    candidates.sort_by(|a, b| {
        let aw = a.out_w + a.in_w;
        let bw = b.out_w + b.in_w;
        let aa = authorities.get(a.idx).copied().unwrap_or(0.0);
        let ba = authorities.get(b.idx).copied().unwrap_or(0.0);
        a.hop
            .cmp(&b.hop)
            .then_with(|| bw.cmp(&aw))
            .then_with(|| ba.partial_cmp(&aa).unwrap_or(Ordering::Equal))
            .then_with(|| pages[a.idx].rel_path.cmp(&pages[b.idx].rel_path))
    });

    let center_tokens = cached_notes[center_idx]
        .as_ref()
        .map(|c| c.est_tokens)
        .unwrap_or(0);
    let mut budget_used_tokens = center_tokens;
    let total_candidates = candidates.len();
    let mut selected: Vec<Cand> = Vec::new();
    let mut truncated_count = 0usize;

    for cand in candidates {
        let cand_tokens = cached_notes[cand.idx]
            .as_ref()
            .map(|c| c.est_tokens)
            .unwrap_or(0);
        if selected.len() < node_cap
            && budget_used_tokens.saturating_add(cand_tokens) <= budget_max_tokens
        {
            budget_used_tokens = budget_used_tokens.saturating_add(cand_tokens);
            selected.push(cand);
        } else {
            truncated_count += 1;
        }
    }

    let mut text_cache: HashMap<usize, String> = HashMap::new();
    let load_note_text = |idx: usize, cache: &mut HashMap<usize, String>| -> Option<String> {
        if let Some(txt) = cache.get(&idx) {
            return Some(txt.clone());
        }
        if let Some(cached) = cached_notes.get(idx).and_then(|c| c.as_ref()) {
            if let Some(ref txt) = cached.content {
                cache.insert(idx, txt.as_ref().clone());
                return Some(txt.as_ref().clone());
            }
        }
        let full = canon_root.join(&pages[idx].rel_path);
        let txt = fs::read_to_string(full).ok()?;
        cache.insert(idx, txt.clone());
        Some(txt)
    };

    let mut neighbors = Vec::with_capacity(selected.len());
    for cand in selected {
        let page = &pages[cand.idx];
        let cached = cached_notes[cand.idx].as_ref();
        let (kind, skill_slug, title, folder) = note_node_kind_and_label(page, cached);
        let direction = if cand.out_w > 0 && cand.in_w > 0 {
            "bidirectional"
        } else if cand.out_w > 0 {
            "outgoing"
        } else {
            "incoming"
        };
        let mut link_anchors = Vec::new();
        if cand.out_w > 0 {
            if let Some(src_txt) = load_note_text(cand.bridge_idx, &mut text_cache) {
                link_anchors.extend(extract_link_anchors_between(
                    &pages[cand.bridge_idx],
                    &page.rel_path,
                    &src_txt,
                    &derived,
                    3,
                ));
            }
        }
        if link_anchors.len() < 3 && cand.in_w > 0 {
            if let Some(src_txt) = load_note_text(cand.idx, &mut text_cache) {
                let remaining = 3 - link_anchors.len();
                link_anchors.extend(extract_link_anchors_between(
                    page,
                    &pages[cand.bridge_idx].rel_path,
                    &src_txt,
                    &derived,
                    remaining,
                ));
            }
        }

        neighbors.push(NeighborhoodNode {
            rel_path: page.rel_path.clone(),
            title,
            kind,
            skill_slug,
            folder,
            hop: cand.hop,
            direction: direction.to_string(),
            edge_weight: cand.out_w + cand.in_w,
            est_tokens: cached.map(|c| c.est_tokens).unwrap_or(0),
            authority: authorities.get(cand.idx).copied().unwrap_or(0.0),
            link_anchors,
        });
    }

    let center_page = &pages[center_idx];
    let (center_kind, center_slug, center_title, center_folder) =
        note_node_kind_and_label(center_page, cached_notes[center_idx].as_ref());

    Ok(Some(GraphNeighborhood {
        center: NeighborhoodCenter {
            rel_path: center_page.rel_path.clone(),
            title: center_title,
            kind: center_kind,
            skill_slug: center_slug,
            folder: center_folder,
            est_tokens: center_tokens,
            in_degree: in_adj[center_idx].len(),
            out_degree: out_adj[center_idx].len(),
            authority: authorities.get(center_idx).copied().unwrap_or(0.0),
        },
        depth: walk_depth,
        budget_max_tokens,
        budget_used_tokens,
        total_candidates,
        truncated_count,
        neighbors,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_vault_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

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
        let moved =
            rename_entry(&root, "01 - Data Test.md", "01 - Data/01 - Data Test.md").unwrap();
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

        // Unreferenced asset moves into .skillweaver/.trash/_assets/images/ and vanishes from tree
        assert!(trash_unused_asset(&root, Some("hero.md"), &saved_unused.markdown_src).unwrap());
        assert!(!root.join(&saved_unused.markdown_src).exists());
        let trash_rel = &saved_unused.markdown_src;
        assert!(root
            .join(".skillweaver")
            .join(".trash")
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

        // Trash again, then purge: removes .skillweaver/.trash/ while keeping frontmatter.yml
        assert!(trash_unused_asset(&root, Some("hero.md"), &saved_unused.markdown_src).unwrap());
        purge_asset_trash(&root);
        assert!(!root.join(".skillweaver").join(".trash").exists());
        assert!(root.join(".skillweaver").join("frontmatter.yml").is_file());

        let _ = fs::remove_dir_all(&root);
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

        let t_cold = std::time::Instant::now();
        let cold_graph = build_vault_graph(&root).unwrap();
        let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

        let t_warm = std::time::Instant::now();
        let warm_graph = build_vault_graph(&root).unwrap();
        let warm_ms = t_warm.elapsed().as_secs_f64() * 1000.0;

        assert_eq!(cold_graph.nodes.len(), node_count);
        assert_eq!(warm_graph.nodes.len(), node_count);
        assert_eq!(cold_graph.edges.len(), warm_graph.edges.len());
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

        let t_lv = std::time::Instant::now();
        let _comms = compute_weighted_louvain(node_count, &pr_edges);
        let louvain_ms = t_lv.elapsed().as_secs_f64() * 1000.0;

        eprintln!(
            "BENCH_10K nodes={} edges={} cold_graph_ms={:.2} warm_graph_ms={:.2} incremental_1edit_ms={:.2} warm_search_ms={:.2} center_folder_search_ms={:.2} list_paginated_ms={:.2} neighborhood_2hop_ms={:.2} pagerank_only_ms={:.2} louvain_only_ms={:.2}",
            warm_graph.nodes.len(),
            warm_graph.edges.len(),
            cold_ms,
            warm_ms,
            inc_ms,
            search_ms,
            center_search_ms,
            list_ms,
            nbr_ms,
            pr_ms,
            louvain_ms
        );

        invalidate_vault_cache(&root);
        let _ = fs::remove_dir_all(&root);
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

        let res = build_graph_neighborhood(&root, "center", 2, 220, 10)
            .unwrap()
            .unwrap();
        assert_eq!(res.center.rel_path, "center.md");
        assert_eq!(res.depth, 2);
        assert!(res.budget_used_tokens <= 220);
        assert!(res.truncated_count >= 1);

        assert_eq!(res.neighbors[0].rel_path, "hop1_heavy.md");
        assert_eq!(res.neighbors[0].hop, 1);
        assert_eq!(res.neighbors[0].direction, "bidirectional");
        assert_eq!(res.neighbors[0].edge_weight, 3);
        assert!(res.neighbors[0]
            .link_anchors
            .iter()
            .any(|a| a.target_ref == "center#^c100"));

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
        assert!(!res
            .neighbors
            .iter()
            .any(|n| n.rel_path == "huge_neighbor.md"));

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
        assert_eq!(seeded[0].rel_path, "b/neighbor.md");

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
            .join(".skillweaver/.trash/assets/legacy-diagram.png")
            .is_file());
        assert!(
            restore_trashed_asset(&root, Some("hero.md"), "assets/legacy-diagram.png").unwrap()
        );
        assert!(root.join("assets/legacy-diagram.png").is_file());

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
    fn unicode_emoji_filenames_and_wikilinks_never_panic_on_byte_boundaries() {
        assert!(!is_under_dir_prefix("🗂️ Plugins.md", "assets"));
        assert!(!is_under_dir_prefix("🗂️ Plugins.md", "_assets"));
        assert!(is_under_dir_prefix("_assets/🗂️ Diagram.png", "_assets"));
        assert_eq!(strip_md_ext("📌"), "📌");
        assert_eq!(strip_md_ext("🗂️ Plugins.md"), "🗂️ Plugins");
        assert_eq!(ensure_md_ext("Notes 🗂️"), "Notes 🗂️.md");

        let root = temp_vault("emoji_utf8");
        fs::create_dir_all(root.join("🗂️ Folder")).unwrap();
        fs::write(root.join("🗂️ Plugins.md"), "# Plugins\nSee [[📌]].\n").unwrap();
        fs::write(root.join("📌.md"), "# Pin\nSee [[🗂️ Plugins]].\n").unwrap();
        fs::write(
            root.join("🗂️ Folder/Notes 🗂️.md"),
            "# Folder Note\nLinks [[🗂️ Plugins]] and [[📌]].\n",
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

    #[test]
    fn louvain_separates_citation_weighted_cliques_and_reports_bridges() {
        let root = temp_vault("louvain_clusters");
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
}
