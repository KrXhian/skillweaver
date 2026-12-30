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

use super::cache::{ensure_vault_state, vault_cache_map};
use super::paths::{is_image_file, is_in_assets_dir, normalize_rel_path, resolve_vault_path};
use super::tree::list_pages;
use super::types::{AssetKind, SavedPastedImage};
use super::{DEFAULT_ASSETS_DIR, LEGACY_ASSETS_DIR, MAX_IMAGE_BYTES, VAULT_CONFIG_REL};
use crate::markdown::{self, Block};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

static IMAGE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Default)]
pub(super) struct AssetIndex {
    pub assets_dir: String,
    pub by_rel_lower: HashMap<String, String>,
    pub by_filename_lower: HashMap<String, Vec<String>>,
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

pub(super) fn is_under_dir_prefix(rel_path: &str, dir_prefix: &str) -> bool {
    let r = rel_path.as_bytes();
    let p = dir_prefix.as_bytes();
    r.eq_ignore_ascii_case(p)
        || (r.len() > p.len() && r[p.len()] == b'/' && r[..p.len()].eq_ignore_ascii_case(p))
}

pub(super) fn is_under_configured_or_legacy_assets(rel_path: &str, assets_dir: &str) -> bool {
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

pub(super) fn should_index_asset_file(rel_path: &str, path: &Path, assets_dir: &str) -> bool {
    if is_under_dir_prefix(rel_path, assets_dir) {
        AssetKind::from_path(path).is_some()
    } else if is_under_dir_prefix(rel_path, LEGACY_ASSETS_DIR) || is_in_assets_dir(rel_path) {
        is_classified_legacy_asset(rel_path, path)
    } else {
        false
    }
}

pub(super) fn build_asset_index_from_paths(
    assets_dir: String,
    mut rel_paths: Vec<String>,
) -> AssetIndex {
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

pub(super) fn ensure_asset_index(canon_root: &Path) -> Arc<AssetIndex> {
    let _test_guard = super::cache::vault_test_guard();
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
    let _test_guard = super::cache::vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.asset_index = None;
        }
    }
}

fn push_asset_name_candidate(raw_target: &str, out: &mut Vec<String>) {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() || !trimmed.contains('.') {
        return;
    }
    let no_frag = trimmed
        .split('#')
        .next()
        .unwrap_or("")
        .split('?')
        .next()
        .unwrap_or("")
        .trim();
    if no_frag.is_empty()
        || !no_frag.contains('.')
        || no_frag
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("http://"))
        || no_frag
            .get(..8)
            .is_some_and(|p| p.eq_ignore_ascii_case("https://"))
        || no_frag
            .get(..5)
            .is_some_and(|p| p.eq_ignore_ascii_case("data:"))
        || no_frag
            .get(..7)
            .is_some_and(|p| p.eq_ignore_ascii_case("mailto:"))
    {
        return;
    }
    let raw_fname = no_frag.rsplit(['/', '\\']).next().unwrap_or(no_frag).trim();
    if raw_fname.is_empty() || !raw_fname.contains('.') {
        return;
    }
    let decoded;
    let fname = if raw_fname.contains('%') {
        decoded = decode_percent_spaces(raw_fname);
        decoded.as_str()
    } else {
        raw_fname
    };
    if AssetKind::from_path(Path::new(fname)).is_none() {
        return;
    }
    let lower = fname.to_ascii_lowercase();
    if !out.contains(&lower) {
        out.push(lower);
    }
}

pub(super) fn extract_asset_ref_names_fast(raw_md: &str) -> Vec<String> {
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
    let trash_rel = format!(".skillweaver/.trash/_session_assets/{rel_asset}");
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
            let trash_rel = format!(".skillweaver/.trash/_session_assets/{norm}");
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

/// Permanently deletes session asset trash (`.skillweaver/.trash/_session_assets/`),
/// leaving recoverable deleted notes under `.skillweaver/.trash/entries/` intact.
pub fn purge_asset_trash(root: &Path) {
    let sw_dir = root.join(".skillweaver");
    let trash_dir = sw_dir.join(".trash");
    let session_dir = trash_dir.join("_session_assets");
    if session_dir.exists() {
        let _ = fs::remove_dir_all(&session_dir);
    }
    if trash_dir.is_dir() {
        let only_gitignore = fs::read_dir(&trash_dir)
            .ok()
            .map(|rd| rd.flatten().count() == 0)
            .unwrap_or(false);
        if only_gitignore {
            let _ = fs::remove_dir(&trash_dir);
        }
    }
    if sw_dir.is_dir() {
        let _ = fs::remove_dir(&sw_dir);
    }
}
