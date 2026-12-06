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

use super::cache::{CachedNoteEntry, VaultStringPool};
use crate::fs_util::write_atomic;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

const SWIDX_MAGIC: &[u8; 8] = b"SWIDX001";
const SWIDX_VERSION: u32 = 2;
const MAX_STRING_TABLE_BYTES: usize = 64 * 1024 * 1024;
const MAX_DECODED_LINK_IDS: usize = 16_000_000;
const MAX_DECODED_LINK_BYTES: usize = 256 * 1024 * 1024;
const SWIDX_HEADER_LEN: usize = 20;

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

pub(super) fn disk_cache_path(canon_root: &Path) -> Option<PathBuf> {
    let key = canon_root.to_string_lossy().to_ascii_lowercase();
    let hash = fnv1a_64(key.as_bytes());
    dirs::home_dir().map(|home| {
        home.join(".skillweaver")
            .join("cache")
            .join(format!("vault-{hash:016x}.swidx"))
    })
}

fn push_str(buf: &mut Vec<u8>, s: &str) {
    let len = u32::try_from(s.len()).unwrap_or(u32::MAX);
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(&s.as_bytes()[..len as usize]);
}

fn intern_owned(map: &mut HashMap<String, u32>, vec: &mut Vec<String>, s: &str) -> u32 {
    if let Some(&id) = map.get(s) {
        return id;
    }
    let id = u32::try_from(vec.len()).unwrap_or(u32::MAX);
    vec.push(s.to_string());
    map.insert(s.to_string(), id);
    id
}

fn encode_entries(entries: &HashMap<String, Arc<CachedNoteEntry>>) -> Vec<u8> {
    let mut intern_map: HashMap<String, u32> = HashMap::new();
    let mut strings: Vec<String> = Vec::new();

    let mut payload = Vec::with_capacity(entries.len().saturating_mul(96).max(64));

    // Reserve two-pass structure cleanly by building entry body first
    let mut body = Vec::with_capacity(entries.len().saturating_mul(64));
    let count = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    body.extend_from_slice(&count.to_le_bytes());

    for (rel_path, entry) in entries.iter().take(count as usize) {
        push_str(&mut body, rel_path);
        body.extend_from_slice(&entry.mtime_nanos.to_le_bytes());
        body.extend_from_slice(&entry.byte_len.to_le_bytes());
        let est_tokens = u32::try_from(entry.est_tokens).unwrap_or(u32::MAX);
        body.extend_from_slice(&est_tokens.to_le_bytes());
        match entry.skill_slug.as_deref() {
            Some(slug) => {
                body.push(1);
                push_str(&mut body, slug);
            }
            None => {
                body.push(0);
            }
        }

        let pool = entry
            .pool
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let links_len = u32::try_from(entry.raw_links.len()).unwrap_or(u32::MAX);
        body.extend_from_slice(&links_len.to_le_bytes());
        for &link_id in entry.raw_links.iter().take(links_len as usize) {
            let sid = intern_owned(&mut intern_map, &mut strings, pool.get(link_id));
            body.extend_from_slice(&sid.to_le_bytes());
        }

        let assets_len = u32::try_from(entry.raw_asset_names.len()).unwrap_or(u32::MAX);
        body.extend_from_slice(&assets_len.to_le_bytes());
        for &asset_id in entry.raw_asset_names.iter().take(assets_len as usize) {
            let sid = intern_owned(&mut intern_map, &mut strings, pool.get(asset_id));
            body.extend_from_slice(&sid.to_le_bytes());
        }
    }

    let str_count = u32::try_from(strings.len()).unwrap_or(u32::MAX);
    payload.extend_from_slice(&str_count.to_le_bytes());
    for s in strings.iter().take(str_count as usize) {
        push_str(&mut payload, s);
    }
    payload.extend_from_slice(&body);

    let checksum = fnv1a_64(&payload);
    let mut out = Vec::with_capacity(SWIDX_HEADER_LEN + payload.len());
    out.extend_from_slice(SWIDX_MAGIC);
    out.extend_from_slice(&SWIDX_VERSION.to_le_bytes());
    out.extend_from_slice(&checksum.to_le_bytes());
    out.extend_from_slice(&payload);
    out
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Option<u8> {
        let b = *self.data.get(self.pos)?;
        self.pos += 1;
        Some(b)
    }

    fn read_u32(&mut self) -> Option<u32> {
        let slice = self.data.get(self.pos..self.pos + 4)?;
        self.pos += 4;
        Some(u32::from_le_bytes(slice.try_into().ok()?))
    }

    fn read_u64(&mut self) -> Option<u64> {
        let slice = self.data.get(self.pos..self.pos + 8)?;
        self.pos += 8;
        Some(u64::from_le_bytes(slice.try_into().ok()?))
    }

    fn read_u128(&mut self) -> Option<u128> {
        let slice = self.data.get(self.pos..self.pos + 16)?;
        self.pos += 16;
        Some(u128::from_le_bytes(slice.try_into().ok()?))
    }

    fn read_str(&mut self) -> Option<String> {
        let len = self.read_u32()? as usize;
        let bytes = self.data.get(self.pos..self.pos + len)?;
        self.pos += len;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }
    fn read_str_into(&mut self, arena: &mut String, max_total_bytes: usize) -> Option<()> {
        let len = self.read_u32()? as usize;
        if arena.len().saturating_add(len) > max_total_bytes {
            return None;
        }
        let bytes = self.data.get(self.pos..self.pos + len)?;
        self.pos += len;
        let s = std::str::from_utf8(bytes).ok()?;
        arena.push_str(s);
        Some(())
    }
}

#[cfg(test)]
fn decode_entries(bytes: &[u8]) -> Option<HashMap<String, Arc<CachedNoteEntry>>> {
    decode_entries_with_pool(bytes, MAX_DECODED_LINK_BYTES, MAX_DECODED_LINK_IDS).map(|(m, _)| m)
}

#[cfg(test)]
fn decode_entries_limited(
    bytes: &[u8],
    max_decoded_bytes: usize,
) -> Option<HashMap<String, Arc<CachedNoteEntry>>> {
    decode_entries_with_pool(bytes, max_decoded_bytes, MAX_DECODED_LINK_IDS).map(|(m, _)| m)
}

type DecodedDiskCache = (
    HashMap<String, Arc<CachedNoteEntry>>,
    Arc<RwLock<VaultStringPool>>,
);

fn decode_entries_with_pool(
    bytes: &[u8],
    max_decoded_bytes: usize,
    max_id_count: usize,
) -> Option<DecodedDiskCache> {
    if bytes.len() < SWIDX_HEADER_LEN || &bytes[..8] != SWIDX_MAGIC {
        return None;
    }
    let version = u32::from_le_bytes(bytes[8..12].try_into().ok()?);
    if version != SWIDX_VERSION {
        return None;
    }
    let expected_sum = u64::from_le_bytes(bytes[12..20].try_into().ok()?);
    let payload = &bytes[SWIDX_HEADER_LEN..];
    if fnv1a_64(payload) != expected_sum {
        return None;
    }

    let mut cur = Cursor::new(payload);
    let str_count = cur.read_u32()? as usize;
    if str_count > 2_000_000 {
        return None;
    }
    let mut arena_data = String::new();
    let mut arena_offsets = Vec::with_capacity(str_count.saturating_add(1));
    if str_count > 0 {
        arena_offsets.push(0);
    }
    for _ in 0..str_count {
        cur.read_str_into(&mut arena_data, MAX_STRING_TABLE_BYTES)?;
        let end_u32 = u32::try_from(arena_data.len()).ok()?;
        arena_offsets.push(end_u32);
    }
    let pool = Arc::new(RwLock::new(VaultStringPool::from_arena(
        arena_data,
        arena_offsets,
    )));

    let entry_count = cur.read_u32()? as usize;
    if entry_count > 1_000_000 {
        return None;
    }
    let mut map = HashMap::with_capacity(entry_count);
    let mut total_decoded_bytes = 0usize;
    let mut total_id_count = 0usize;
    let pool_read = pool.read().unwrap_or_else(|poisoned| poisoned.into_inner());
    for _ in 0..entry_count {
        let rel_path = cur.read_str()?;
        let mtime_nanos = cur.read_u128()?;
        let byte_len = cur.read_u64()?;
        let est_tokens = cur.read_u32()? as usize;
        let has_slug = cur.read_u8()?;
        let skill_slug = if has_slug != 0 {
            Some(cur.read_str()?)
        } else {
            None
        };

        let links_len = cur.read_u32()? as usize;
        if links_len > 100_000 {
            return None;
        }
        total_id_count = total_id_count.saturating_add(links_len);
        if total_id_count > max_id_count {
            return None;
        }
        let mut raw_links = Vec::with_capacity(links_len);
        for _ in 0..links_len {
            let sid = cur.read_u32()?;
            if (sid as usize) >= str_count {
                return None;
            }
            total_decoded_bytes = total_decoded_bytes.saturating_add(pool_read.get(sid).len());
            if total_decoded_bytes > max_decoded_bytes {
                return None;
            }
            raw_links.push(sid);
        }

        let assets_len = cur.read_u32()? as usize;
        if assets_len > 100_000 {
            return None;
        }
        total_id_count = total_id_count.saturating_add(assets_len);
        if total_id_count > max_id_count {
            return None;
        }
        let mut raw_asset_names = Vec::with_capacity(assets_len);
        for _ in 0..assets_len {
            let sid = cur.read_u32()?;
            if (sid as usize) >= str_count {
                return None;
            }
            total_decoded_bytes = total_decoded_bytes.saturating_add(pool_read.get(sid).len());
            if total_decoded_bytes > max_decoded_bytes {
                return None;
            }
            raw_asset_names.push(sid);
        }

        map.insert(
            rel_path,
            Arc::new(CachedNoteEntry {
                mtime_nanos,
                byte_len,
                est_tokens,
                skill_slug,
                pool: Arc::clone(&pool),
                raw_links: raw_links.into_boxed_slice(),
                raw_asset_names: raw_asset_names.into_boxed_slice(),
                content: None,
            }),
        );
    }
    drop(pool_read);

    Some((map, pool))
}

pub(super) fn load_vault_disk_cache(canon_root: &Path) -> DecodedDiskCache {
    let empty = || {
        (
            HashMap::new(),
            Arc::new(RwLock::new(VaultStringPool::default())),
        )
    };
    let Some(path) = disk_cache_path(canon_root) else {
        return empty();
    };
    let Ok(bytes) = fs::read(&path) else {
        return empty();
    };
    decode_entries_with_pool(&bytes, MAX_DECODED_LINK_BYTES, MAX_DECODED_LINK_IDS)
        .unwrap_or_else(empty)
}

pub(super) fn save_vault_disk_cache(
    canon_root: &Path,
    entries: &HashMap<String, Arc<CachedNoteEntry>>,
) {
    let Some(path) = disk_cache_path(canon_root) else {
        return;
    };
    let bytes = encode_entries(entries);
    let _ = write_atomic(&path, &bytes);
}

pub(super) fn remove_vault_disk_cache(canon_root: &Path) {
    if let Some(path) = disk_cache_path(canon_root) {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pooled_entry(
        mtime_nanos: u128,
        byte_len: u64,
        est_tokens: usize,
        skill_slug: Option<String>,
        links: &[&str],
        assets: &[&str],
        content: Option<Arc<String>>,
    ) -> Arc<CachedNoteEntry> {
        let pool = Arc::new(RwLock::new(VaultStringPool::default()));
        let (raw_links, raw_asset_names) = {
            let mut guard = pool.write().unwrap();
            (
                guard.intern_all(links.iter().copied()),
                guard.intern_all(assets.iter().copied()),
            )
        };
        Arc::new(CachedNoteEntry {
            mtime_nanos,
            byte_len,
            est_tokens,
            skill_slug,
            pool,
            raw_links,
            raw_asset_names,
            content,
        })
    }

    fn texts(entry: &CachedNoteEntry, ids: &[u32]) -> Vec<String> {
        let pool = entry.pool.read().unwrap();
        ids.iter().map(|&id| pool.get(id).to_string()).collect()
    }

    #[test]
    fn swidx_round_trips_and_rejects_corruption() {
        let mut entries = HashMap::new();
        entries.insert(
            "A/Alpha.md".to_string(),
            pooled_entry(
                123_456_789_012_345,
                987,
                247,
                Some("alpha-skill".to_string()),
                &["Beta", "Gamma"],
                &["diagram.png"],
                Some(Arc::new("ignored raw body".to_string())),
            ),
        );
        entries.insert(
            "B/Beta.md".to_string(),
            pooled_entry(555_666, 120, 30, None, &["Alpha"], &[], None),
        );

        let mut encoded = encode_entries(&entries);
        let decoded = decode_entries(&encoded).expect("valid SWIDX payload should decode");
        assert_eq!(decoded.len(), 2);

        let alpha = decoded.get("A/Alpha.md").unwrap();
        assert_eq!(alpha.mtime_nanos, 123_456_789_012_345);
        assert_eq!(alpha.byte_len, 987);
        assert_eq!(alpha.est_tokens, 247);
        assert_eq!(alpha.skill_slug.as_deref(), Some("alpha-skill"));
        assert_eq!(texts(alpha, &alpha.raw_links), vec!["Beta", "Gamma"]);
        assert_eq!(texts(alpha, &alpha.raw_asset_names), vec!["diagram.png"]);
        assert!(alpha.content.is_none());

        // Single-bit corruption is caught cleanly by FNV-1a checksum.
        let last_idx = encoded.len() - 1;
        encoded[last_idx] ^= 0x01;
        assert!(decode_entries(&encoded).is_none());
        assert!(decode_entries(&encoded[..10]).is_none());
    }

    #[test]
    fn swidx_version_1_is_rejected_so_links_are_reextracted() {
        assert_eq!(SWIDX_VERSION, 2);
        let mut entries = HashMap::new();
        entries.insert(
            "A.md".to_string(),
            pooled_entry(1, 2, 1, None, &["B"], &[], None),
        );
        let mut encoded = encode_entries(&entries);
        encoded[8..12].copy_from_slice(&1u32.to_le_bytes());
        assert!(decode_entries(&encoded).is_none());
    }

    #[test]
    fn swidx_over_decoded_string_budget_returns_none() {
        assert_eq!(MAX_DECODED_LINK_BYTES, 256 * 1024 * 1024);
        let mut entries = HashMap::new();
        entries.insert(
            "A.md".to_string(),
            pooled_entry(1, 2, 1, None, &["0123456789"], &[], None),
        );
        let encoded = encode_entries(&entries);
        assert!(decode_entries_limited(&encoded, 8).is_none());
        assert!(decode_entries(&encoded).is_some());
    }

    #[test]
    fn swidx_decode_entries_with_pool_shares_frozen_arena_and_enforces_caps() {
        let mut entries = HashMap::new();
        entries.insert(
            "One.md".to_string(),
            pooled_entry(10, 20, 5, None, &["Shared", "Two"], &["img.png"], None),
        );
        entries.insert(
            "Two.md".to_string(),
            pooled_entry(11, 21, 6, Some("skill".into()), &["Shared"], &[], None),
        );

        let encoded = encode_entries(&entries);
        let (decoded, shared_pool) =
            decode_entries_with_pool(&encoded, MAX_DECODED_LINK_BYTES, MAX_DECODED_LINK_IDS)
                .unwrap();
        assert_eq!(decoded.len(), 2);
        let one = decoded.get("One.md").unwrap();
        let two = decoded.get("Two.md").unwrap();
        assert_eq!(Arc::as_ptr(&one.pool), Arc::as_ptr(&shared_pool));
        assert_eq!(Arc::as_ptr(&two.pool), Arc::as_ptr(&shared_pool));
        assert!(shared_pool.read().unwrap().is_frozen());
        assert_eq!(texts(one, &one.raw_links), vec!["Shared", "Two"]);
        assert_eq!(texts(two, &two.raw_links), vec!["Shared"]);
        assert_eq!(MAX_STRING_TABLE_BYTES, 64 * 1024 * 1024);
        assert_eq!(MAX_DECODED_LINK_IDS, 16_000_000);
    }
}
