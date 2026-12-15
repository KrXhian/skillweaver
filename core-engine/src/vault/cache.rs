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
    ensure_asset_index, extract_asset_ref_names_fast, is_under_configured_or_legacy_assets,
    AssetIndex,
};
use super::disk_cache::{load_vault_disk_cache, remove_vault_disk_cache, save_vault_disk_cache};
use super::graph::{
    collect_note_and_ghost_edges_by_maps, compute_weighted_authority_csr, prewarm_full_graph,
    CachedFullGraph,
};
use super::links::resolve_in_lookup_maps;
use super::paths::normalize_rel_path;
use super::search::{detect_vault_skill_slug, estimate_tokens_fast, is_external_or_asset_target};
use super::tree::{list_pages_with_stamps, PageStampMap};
use super::types::{PageEntry, VaultIndexProgress};
use super::{DEFAULT_ASSETS_DIR, MAX_CACHED_TEXT_BYTES, VAULT_CONFIG_REL};
use crate::markdown;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

pub(super) struct CachedNoteEntry {
    pub mtime_nanos: u128,
    pub byte_len: u64,
    pub est_tokens: usize,
    pub skill_slug: Option<String>,
    pub pool: Arc<RwLock<VaultStringPool>>,
    pub raw_links: Box<[u32]>,
    pub raw_asset_names: Box<[u32]>,
    pub content: Option<Arc<String>>,
}

pub(super) struct VaultStringPool {
    data: String,
    offsets: Vec<u32>,
    dedup: Option<HashMap<u64, Vec<u32>>>,
    recent_dedup: HashMap<u64, u32>,
}

impl Default for VaultStringPool {
    fn default() -> Self {
        Self {
            data: String::new(),
            offsets: Vec::new(),
            dedup: Some(HashMap::new()),
            recent_dedup: HashMap::new(),
        }
    }
}

fn fnv_str(value: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in value.as_bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

impl VaultStringPool {
    pub(super) fn from_arena(data: String, offsets: Vec<u32>) -> Self {
        Self {
            data,
            offsets,
            dedup: None,
            recent_dedup: HashMap::new(),
        }
    }

    pub(super) fn freeze(&mut self) {
        self.dedup = None;
        self.recent_dedup.clear();
        self.recent_dedup.shrink_to_fit();
    }

    #[cfg(test)]
    pub(super) fn is_frozen(&self) -> bool {
        self.dedup.is_none()
    }

    #[cfg(test)]
    pub(super) fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    #[cfg(test)]
    pub(super) fn arena_bytes(&self) -> usize {
        self.data.len()
    }

    pub(super) fn get(&self, id: u32) -> &str {
        let idx = id as usize;
        let Some(&start) = self.offsets.get(idx) else {
            return "";
        };
        let Some(&end) = self.offsets.get(idx + 1) else {
            return "";
        };
        self.data.get(start as usize..end as usize).unwrap_or("")
    }

    pub(super) fn intern(&mut self, value: &str) -> u32 {
        let hash = fnv_str(value);
        if let Some(ref buckets) = self.dedup {
            if let Some(ids) = buckets.get(&hash) {
                for &id in ids {
                    let idx = id as usize;
                    if let (Some(&s), Some(&e)) = (self.offsets.get(idx), self.offsets.get(idx + 1))
                    {
                        if self.data.get(s as usize..e as usize) == Some(value) {
                            return id;
                        }
                    }
                }
            }
        } else if let Some(&id) = self.recent_dedup.get(&hash) {
            let idx = id as usize;
            if let (Some(&s), Some(&e)) = (self.offsets.get(idx), self.offsets.get(idx + 1)) {
                if self.data.get(s as usize..e as usize) == Some(value) {
                    return id;
                }
            }
        }

        if self.data.len().saturating_add(value.len()) > u32::MAX as usize {
            return u32::MAX;
        }
        if self.offsets.is_empty() {
            self.offsets.push(0);
        }
        let id = u32::try_from(self.offsets.len() - 1).unwrap_or(u32::MAX);
        if id as usize != self.offsets.len() - 1 {
            return u32::MAX;
        }
        self.data.push_str(value);
        let end_u32 = u32::try_from(self.data.len()).unwrap_or(u32::MAX);
        self.offsets.push(end_u32);

        if let Some(ref mut buckets) = self.dedup {
            buckets.entry(hash).or_default().push(id);
        } else {
            if self.recent_dedup.len() >= 4096 {
                self.recent_dedup.clear();
            }
            self.recent_dedup.insert(hash, id);
        }
        id
    }

    pub(super) fn intern_all(
        &mut self,
        values: impl IntoIterator<Item = impl AsRef<str>>,
    ) -> Box<[u32]> {
        values
            .into_iter()
            .map(|value| self.intern(value.as_ref()))
            .collect()
    }
}

pub(super) struct ReleasableSlot<T> {
    value: RwLock<Option<Arc<T>>>,
    touch_seq: AtomicU64,
    build_lock: Mutex<()>,
}

impl<T> ReleasableSlot<T> {
    pub(super) fn new() -> Self {
        Self {
            value: RwLock::new(None),
            touch_seq: AtomicU64::new(0),
            build_lock: Mutex::new(()),
        }
    }

    pub(super) fn get(&self) -> Option<Arc<T>> {
        self.value.read().ok().and_then(|g| g.clone())
    }

    pub(super) fn current_seq(&self) -> u64 {
        self.touch_seq.load(Ordering::SeqCst)
    }

    pub(super) fn touch(&self) -> u64 {
        self.touch_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(super) fn get_or_init<F>(&self, init: F) -> Arc<T>
    where
        F: FnOnce() -> Arc<T>,
    {
        if let Ok(guard) = self.value.read() {
            if let Some(existing) = guard.as_ref() {
                self.touch();
                return Arc::clone(existing);
            }
        }
        let _build_guard = self.build_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(guard) = self.value.read() {
            if let Some(existing) = guard.as_ref() {
                self.touch();
                return Arc::clone(existing);
            }
        }
        let built = init();
        if let Ok(mut guard) = self.value.write() {
            *guard = Some(Arc::clone(&built));
            self.touch();
        }
        built
    }

    pub(super) fn clear_if_unmodified(&self, expected_seq: u64) -> bool {
        let _build_guard = self.build_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(mut guard) = self.value.write() {
            // Re-check touch_seq while holding the exclusive write guard so a concurrent
            // cache-hit reader holding the read guard cannot be evicted mid-read.
            if self.touch_seq.load(Ordering::SeqCst) != expected_seq {
                return false;
            }
            return guard.take().is_some();
        }
        false
    }
}

pub(super) struct DerivedVaultIndex {
    pub pages: Arc<[PageEntry]>,
    pub by_link_target: HashMap<String, usize>,
    pub by_title: HashMap<String, Vec<usize>>,
    pub index_by_rel_lower: HashMap<String, usize>,
    pub ghost_nodes: Vec<(String, String)>,
    pub ghost_edges: Vec<(usize, usize, usize)>,
    pub omitted_ghost_count: usize,
    pub raw_wikilink_count: usize,
    pub global_pagerank: Vec<f64>,
    pub asset_ref_notes_by_name: HashMap<String, Vec<usize>>,
    pub full_graph: ReleasableSlot<CachedFullGraph>,
    pub generation: u64,
    pub csr: CsrGraph,
    pub search_index: ReleasableSlot<super::search_index::SearchPostingsIndex>,
}

pub(super) struct CsrGraph {
    pub out_off: Vec<u32>,
    pub out_to: Vec<u32>,
    pub out_w: Vec<u32>,
    pub in_off: Vec<u32>,
    pub in_to: Vec<u32>,
    pub in_w: Vec<u32>,
}

impl CsrGraph {
    pub fn node_count(&self) -> usize {
        self.out_off.len().saturating_sub(1)
    }

    pub fn edge_count(&self) -> usize {
        self.out_to.len()
    }

    pub fn out_degree(&self, idx: usize) -> usize {
        let Some(&start) = self.out_off.get(idx) else {
            return 0;
        };
        let Some(&end) = self.out_off.get(idx + 1) else {
            return 0;
        };
        (end as usize).saturating_sub(start as usize)
    }

    pub fn in_degree(&self, idx: usize) -> usize {
        let Some(&start) = self.in_off.get(idx) else {
            return 0;
        };
        let Some(&end) = self.in_off.get(idx + 1) else {
            return 0;
        };
        (end as usize).saturating_sub(start as usize)
    }

    pub fn in_neighbors(&self, idx: usize) -> &[u32] {
        let Some(&start) = self.in_off.get(idx) else {
            return &[];
        };
        let Some(&end) = self.in_off.get(idx + 1) else {
            return &[];
        };
        self.in_to.get(start as usize..end as usize).unwrap_or(&[])
    }

    pub fn out_neighbors_weighted(&self, idx: usize) -> (&[u32], &[u32]) {
        let Some(&start) = self.out_off.get(idx) else {
            return (&[], &[]);
        };
        let Some(&end) = self.out_off.get(idx + 1) else {
            return (&[], &[]);
        };
        let s = start as usize;
        let e = end as usize;
        (
            self.out_to.get(s..e).unwrap_or(&[]),
            self.out_w.get(s..e).unwrap_or(&[]),
        )
    }
}

#[cfg(test)]
pub(super) static PANIC_ON_MARKER: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(test)]
pub(super) static BUMP_GENERATION_BEFORE_STORE: Mutex<Option<PathBuf>> = Mutex::new(None);
#[cfg(test)]
pub(super) static MERGE_INVALIDATE_REL: Mutex<Option<(PathBuf, String)>> = Mutex::new(None);

#[cfg(test)]
thread_local! {
    static VAULT_TEST_DEPTH: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
static VAULT_TEST_LOCK: Mutex<()> = Mutex::new(());

pub(super) struct VaultTestGuard {
    #[cfg(test)]
    _guard: Option<std::sync::MutexGuard<'static, ()>>,
}

pub(super) fn vault_test_guard() -> VaultTestGuard {
    #[cfg(test)]
    {
        let depth = VAULT_TEST_DEPTH.with(|depth| {
            let current = depth.get();
            depth.set(current + 1);
            current
        });
        let guard = if depth == 0 {
            Some(
                VAULT_TEST_LOCK
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()),
            )
        } else {
            None
        };
        VaultTestGuard { _guard: guard }
    }
    #[cfg(not(test))]
    VaultTestGuard {}
}

impl Drop for VaultTestGuard {
    fn drop(&mut self) {
        #[cfg(test)]
        VAULT_TEST_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

impl DerivedVaultIndex {
    pub fn resolve_idx(&self, current_rel: Option<&str>, raw_target: &str) -> Option<usize> {
        resolve_in_lookup_maps(
            &self.pages,
            &self.by_link_target,
            &self.by_title,
            current_rel,
            raw_target,
        )
    }

    pub fn resolve(&self, current_rel: Option<&str>, raw_target: &str) -> Option<&str> {
        self.resolve_idx(current_rel, raw_target)
            .map(|idx| self.pages[idx].rel_path.as_str())
    }
}

pub(super) struct VaultIndexCache {
    pub generation: u64,
    pub watcher_active: bool,
    pub pages_valid: bool,
    pub disk_cache_loaded: bool,
    pub disk_cache_verified: bool,
    pub pages: Arc<[PageEntry]>,
    pub page_stamps: HashMap<String, (u128, u64)>,
    pub entries: HashMap<String, Arc<CachedNoteEntry>>,
    pub string_pool: Arc<RwLock<VaultStringPool>>,
    pub dirty_entries: HashSet<String>,
    pub cached_text_bytes: usize,
    pub derived: Option<Arc<DerivedVaultIndex>>,
    pub last_search_index: Option<Arc<super::search_index::SearchPostingsIndex>>,
    pub asset_index: Option<Arc<AssetIndex>>,
}

impl Default for VaultIndexCache {
    fn default() -> Self {
        Self {
            generation: 0,
            watcher_active: false,
            pages_valid: false,
            disk_cache_loaded: false,
            disk_cache_verified: false,
            pages: Arc::from([]),
            page_stamps: HashMap::new(),
            entries: HashMap::new(),
            string_pool: Arc::new(RwLock::new(VaultStringPool::default())),
            dirty_entries: HashSet::new(),
            cached_text_bytes: 0,
            derived: None,
            last_search_index: None,
            asset_index: None,
        }
    }
}

fn stash_derived_search_index(cache: &mut VaultIndexCache) {
    if let Some(derived) = cache.derived.take() {
        if let Some(si) = derived.search_index.get() {
            cache.last_search_index = Some(si);
        }
    }
}

const GRAPH_IDLE_RELEASE_DELAY: Duration = Duration::from_secs(60);
const SEARCH_IDLE_RELEASE_DELAY: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum ReleaseKind {
    FullGraph,
    SearchIndex,
}

#[derive(Clone, Copy)]
struct PendingRelease {
    generation: u64,
    slot_seq: u64,
    deadline: Instant,
}

struct IdleReleaseScheduler {
    pending: Mutex<HashMap<(PathBuf, ReleaseKind), PendingRelease>>,
    cvar: Condvar,
}

static IDLE_RELEASE_SCHEDULER: OnceLock<IdleReleaseScheduler> = OnceLock::new();

fn idle_release_scheduler() -> &'static IdleReleaseScheduler {
    IDLE_RELEASE_SCHEDULER.get_or_init(|| {
        let sched = IdleReleaseScheduler {
            pending: Mutex::new(HashMap::new()),
            cvar: Condvar::new(),
        };
        let _ = std::thread::Builder::new()
            .name("sw-idle-release".to_string())
            .spawn(idle_release_worker);
        sched
    })
}

fn idle_release_worker() {
    let sched = idle_release_scheduler();
    loop {
        let mut due: Vec<((PathBuf, ReleaseKind), PendingRelease)> = Vec::new();
        {
            let Ok(mut guard) = sched.pending.lock() else {
                return;
            };
            loop {
                if guard.is_empty() {
                    let Ok(next) = sched.cvar.wait(guard) else {
                        return;
                    };
                    guard = next;
                    continue;
                }
                let now = Instant::now();
                let next_deadline = guard.values().map(|p| p.deadline).min();
                if let Some(earliest) = next_deadline {
                    if earliest > now {
                        let wait_for = earliest.saturating_duration_since(now);
                        let Ok((next, _)) = sched.cvar.wait_timeout(guard, wait_for) else {
                            return;
                        };
                        guard = next;
                        continue;
                    }
                }
                let ready_keys: Vec<(PathBuf, ReleaseKind)> = guard
                    .iter()
                    .filter(|(_, p)| p.deadline <= now)
                    .map(|(k, _)| k.clone())
                    .collect();
                for k in ready_keys {
                    if let Some(entry) = guard.remove(&k) {
                        due.push((k, entry));
                    }
                }
                break;
            }
        }

        for ((canon_root, kind), task) in due {
            execute_idle_release(&canon_root, kind, task.generation, task.slot_seq);
        }
    }
}

fn execute_idle_release(canon_root: &Path, kind: ReleaseKind, generation: u64, slot_seq: u64) {
    let derived = {
        let Ok(map) = vault_cache_map().lock() else {
            return;
        };
        let Some(cache) = map.get(canon_root) else {
            return;
        };
        if cache.generation != generation {
            return;
        }
        let Some(derived) = cache.derived.as_ref() else {
            return;
        };
        Arc::clone(derived)
    };

    match kind {
        ReleaseKind::FullGraph => {
            let _ = derived.full_graph.clear_if_unmodified(slot_seq);
        }
        ReleaseKind::SearchIndex => {
            if derived.search_index.clear_if_unmodified(slot_seq) {
                if let Ok(mut map) = vault_cache_map().lock() {
                    if let Some(cache) = map.get_mut(canon_root) {
                        if cache.generation == generation
                            && cache
                                .derived
                                .as_ref()
                                .is_some_and(|d| Arc::ptr_eq(d, &derived))
                            && derived.search_index.get().is_none()
                        {
                            cache.last_search_index = None;
                        }
                    }
                }
            }
        }
    }
}

pub(super) fn schedule_idle_release_with_delay(
    canon_root: PathBuf,
    kind: ReleaseKind,
    generation: u64,
    slot_seq: u64,
    delay: Duration,
) {
    let sched = idle_release_scheduler();
    if let Ok(mut guard) = sched.pending.lock() {
        guard.insert(
            (canon_root, kind),
            PendingRelease {
                generation,
                slot_seq,
                deadline: Instant::now() + delay,
            },
        );
        sched.cvar.notify_all();
    }
}

pub(super) fn schedule_search_index_idle_release(canon_root: &Path, derived: &DerivedVaultIndex) {
    let slot_seq = derived.search_index.current_seq();
    schedule_idle_release_with_delay(
        canon_root.to_path_buf(),
        ReleaseKind::SearchIndex,
        derived.generation,
        slot_seq,
        SEARCH_IDLE_RELEASE_DELAY,
    );
}

/// Schedules delayed release of cached full-graph structures after the Graph panel closes.
pub fn notify_graph_closed(root: &Path) {
    let canon_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let info = {
        let Ok(map) = vault_cache_map().lock() else {
            return;
        };
        let Some(cache) = map.get(&canon_root) else {
            return;
        };
        let Some(derived) = cache.derived.as_ref() else {
            return;
        };
        if derived.full_graph.get().is_none() {
            return;
        }
        (cache.generation, derived.full_graph.current_seq())
    };
    schedule_idle_release_with_delay(
        canon_root,
        ReleaseKind::FullGraph,
        info.0,
        info.1,
        GRAPH_IDLE_RELEASE_DELAY,
    );
}

pub(super) fn take_last_search_index(
    canon_root: &Path,
) -> Option<Arc<super::search_index::SearchPostingsIndex>> {
    let mut map = vault_cache_map().lock().ok()?;
    map.get_mut(canon_root)?.last_search_index.take()
}

static VAULT_INDEX_CACHE: OnceLock<Mutex<HashMap<PathBuf, VaultIndexCache>>> = OnceLock::new();
static VAULT_BUILD_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

pub(super) fn vault_cache_map() -> &'static Mutex<HashMap<PathBuf, VaultIndexCache>> {
    VAULT_INDEX_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn vault_build_lock(canon_root: &Path) -> Arc<Mutex<()>> {
    let locks = VAULT_BUILD_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut map) = locks.lock() {
        return Arc::clone(
            map.entry(canon_root.to_path_buf())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        );
    }
    Arc::new(Mutex::new(()))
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
    let matched_key = cache
        .entries
        .keys()
        .find(|k| k.eq_ignore_ascii_case(rel_path))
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
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let norm = normalize_rel_path(rel_path).unwrap_or_else(|_| rel_path.to_string());
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            stash_derived_search_index(cache);
            cache.dirty_entries.insert(norm.to_ascii_lowercase());
            remove_cached_entry(cache, &norm);
        }
    }
}

pub(super) fn invalidate_vault_structure_and_entry(root: &Path, rel_path: &str) {
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let norm = normalize_rel_path(rel_path).unwrap_or_else(|_| rel_path.to_string());
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.pages_valid = false;
            stash_derived_search_index(cache);
            cache.dirty_entries.insert(norm.to_ascii_lowercase());
            remove_cached_entry(cache, &norm);
        }
    }
}

/// Marks whether an active OS filesystem watcher keeps the cached vault list fresh for `root`.
pub fn set_vault_watcher_active(root: &Path, active: bool) {
    let _test_guard = vault_test_guard();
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
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            cache.pages_valid = false;
            stash_derived_search_index(cache);
        }
    }
}

/// Updates the persistent cache immediately when the OS watcher detects external filesystem changes.
pub fn notify_vault_fs_changes(root: &Path, tree_changed: bool, changed_rels: &[String]) {
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let mut missing_rels = Vec::new();
    for raw in changed_rels {
        let norm = normalize_rel_path(raw)
            .unwrap_or_else(|_| raw.replace('\\', "/").trim_matches('/').to_string());
        if !norm.is_empty() && !canon_root.join(&norm).is_file() {
            missing_rels.push(norm);
        }
    }
    if let Ok(mut map) = vault_cache_map().lock() {
        if let Some(cache) = map.get_mut(&canon_root) {
            cache.generation = cache.generation.saturating_add(1);
            stash_derived_search_index(cache);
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
    if !missing_rels.is_empty() {
        let _ = super::history::mark_paths_deleted_on_disk(&canon_root, &missing_rels);
    } else if tree_changed && changed_rels.is_empty() {
        let _ = super::history::reconcile_deleted_entries_if_present(&canon_root);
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

/// Pre-warms note metadata, link graph, reverse backlinks, PageRank, Leiden clusters, and AssetIndex in RAM.
pub fn prewarm_vault_index_with_progress<F>(root: &Path, on_progress: F)
where
    F: Fn(VaultIndexProgress) + Sync + Send + 'static,
{
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    let _ = ensure_vault_state_with_progress(&canon_root, false, Some(&on_progress));
    let _ = prewarm_full_graph(&canon_root);
    let _ = ensure_asset_index(&canon_root);
    on_progress(VaultIndexProgress {
        phase: "ready".to_string(),
        done: 1,
        total: 1,
        detail: "Ready".to_string(),
    });
}

/// Pre-warms note metadata, link graph, reverse backlinks, PageRank, and AssetIndex in RAM.
pub fn prewarm_vault_index(root: &Path) {
    prewarm_vault_index_with_progress(root, |_| {});
}

/// Evicts all inactive vaults from the in-memory cache while preserving on-disk `.swidx`/`.swftx`.
pub fn evict_other_vault_caches(keep_root: &Path) {
    let _test_guard = vault_test_guard();
    let Ok(canon_keep) = fs::canonicalize(keep_root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        map.retain(|k, _| k == &canon_keep);
    }
}

#[cfg(test)]
pub(super) fn clear_memory_vault_cache(root: &Path) {
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        map.remove(&canon_root);
    }
}

/// Clears all cached note entries for `root` (in memory and `.swidx` disk cache).
pub fn invalidate_vault_cache(root: &Path) {
    let _test_guard = vault_test_guard();
    let Ok(canon_root) = fs::canonicalize(root) else {
        return;
    };
    if let Ok(mut map) = vault_cache_map().lock() {
        map.remove(&canon_root);
    }
    remove_vault_disk_cache(&canon_root);
    super::search_index::remove_swftx_cache(&canon_root);
}

struct NoteBuild {
    entry: Option<Arc<CachedNoteEntry>>,
    struct_changed: bool,
    removed: bool,
    content_only: bool,
}

fn unchanged_note(cached: &Arc<CachedNoteEntry>) -> NoteBuild {
    NoteBuild {
        entry: Some(Arc::clone(cached)),
        struct_changed: false,
        removed: false,
        content_only: false,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_cached_note_entry(
    canon_root: &Path,
    page: &PageEntry,
    known_stamp: Option<(u128, u64)>,
    cached_opt: Option<&Arc<CachedNoteEntry>>,
    need_content: bool,
    trust_clean: bool,
    text_budget: Option<&AtomicUsize>,
    string_pool: &Arc<RwLock<VaultStringPool>>,
) -> NoteBuild {
    let full_path = canon_root.join(&page.rel_path);
    let stamp_opt = if trust_clean {
        known_stamp.or_else(|| note_file_stamp(&full_path))
    } else {
        note_file_stamp(&full_path).or(known_stamp)
    };

    if let (Some(cached), Some((mtime_nanos, byte_len))) = (cached_opt, stamp_opt) {
        if cached.mtime_nanos == mtime_nanos
            && cached.byte_len == byte_len
            && (!need_content || cached.content.is_some())
        {
            return unchanged_note(cached);
        }
    } else if trust_clean {
        if let Some(cached) = cached_opt {
            if !need_content || cached.content.is_some() {
                return unchanged_note(cached);
            }
        }
    }

    let Some((mtime_nanos, byte_len)) = stamp_opt else {
        return NoteBuild {
            entry: None,
            struct_changed: false,
            removed: cached_opt.is_some(),
            content_only: false,
        };
    };

    let content_only = cached_opt.is_some_and(|cached| {
        cached.mtime_nanos == mtime_nanos
            && cached.byte_len == byte_len
            && cached.content.is_none()
            && need_content
    });

    let Ok(raw_md) = fs::read_to_string(&full_path) else {
        return NoteBuild {
            entry: None,
            struct_changed: false,
            removed: cached_opt.is_some(),
            content_only: false,
        };
    };

    #[cfg(test)]
    if PANIC_ON_MARKER.load(Ordering::Relaxed) && raw_md.contains("PANIC_PARSE_MARKER") {
        panic!("intentional vault parse panic");
    }

    let est_tokens = estimate_tokens_fast(&raw_md);
    let skill_slug = detect_vault_skill_slug(&page.rel_path, &raw_md);
    let raw_links: Vec<String> = markdown::extract_link_targets(&raw_md)
        .into_iter()
        .filter_map(|target| {
            let base_target = target.split('#').next().unwrap_or(&target).trim();
            if base_target.is_empty() || is_external_or_asset_target(base_target) {
                None
            } else if base_target.len() == target.len() {
                Some(target)
            } else {
                Some(base_target.to_string())
            }
        })
        .collect();
    let raw_asset_names = extract_asset_ref_names_fast(&raw_md);
    let (raw_links, raw_asset_names) = {
        let mut pool = string_pool
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (pool.intern_all(raw_links), pool.intern_all(raw_asset_names))
    };

    let keep_content = if need_content {
        true
    } else if let Some(budget) = text_budget {
        let prev = budget.fetch_add(raw_md.len(), Ordering::Relaxed);
        if note_text_fits(prev, raw_md.len()) {
            true
        } else {
            budget.fetch_sub(raw_md.len(), Ordering::Relaxed);
            false
        }
    } else {
        false
    };

    let entry = Arc::new(CachedNoteEntry {
        mtime_nanos,
        byte_len,
        est_tokens,
        skill_slug,
        pool: Arc::clone(string_pool),
        raw_links,
        raw_asset_names,
        content: keep_content.then(|| Arc::new(raw_md)),
    });
    if content_only {
        NoteBuild {
            entry: Some(entry),
            struct_changed: false,
            removed: false,
            content_only: true,
        }
    } else {
        NoteBuild {
            entry: Some(entry),
            struct_changed: true,
            removed: false,
            content_only: false,
        }
    }
}

struct CachedChunkOutput {
    results: Vec<Option<Arc<CachedNoteEntry>>>,
    updates: Vec<(String, Arc<CachedNoteEntry>)>,
    content_fills: Vec<(String, Arc<CachedNoteEntry>)>,
    missing_paths: Vec<String>,
    any_changed: bool,
}

pub(super) type CachedNotesVec = Vec<Option<Arc<CachedNoteEntry>>>;
pub(super) type VaultStateTuple = (Arc<DerivedVaultIndex>, CachedNotesVec, u64);
type ProgressCb<'a> = Option<&'a (dyn Fn(VaultIndexProgress) + Sync)>;

fn report_indexing_step(progress: ProgressCb<'_>, count: usize, total: usize) {
    if let Some(cb) = progress {
        cb(VaultIndexProgress {
            phase: "indexing".to_string(),
            done: count.min(total),
            total: total.max(1),
            detail: format!("{} / {} notes", count.min(total), total),
        });
    }
}

fn note_text_fits(used: usize, extra: usize) -> bool {
    let limit = MAX_CACHED_TEXT_BYTES;
    limit > 0 && used.saturating_add(extra) <= limit
}

#[allow(clippy::too_many_arguments)]
fn record_note_build(
    rel_path: &str,
    cached_opt: &Option<Arc<CachedNoteEntry>>,
    built: NoteBuild,
    results: &mut Vec<Option<Arc<CachedNoteEntry>>>,
    updates: &mut Vec<(String, Arc<CachedNoteEntry>)>,
    content_fills: &mut Vec<(String, Arc<CachedNoteEntry>)>,
    missing_paths: &mut Vec<String>,
    any_changed: &mut bool,
) {
    if built.struct_changed {
        if let Some(ref entry) = built.entry {
            updates.push((rel_path.to_string(), Arc::clone(entry)));
        }
        *any_changed = true;
    } else if built.content_only {
        if let Some(ref entry) = built.entry {
            content_fills.push((rel_path.to_string(), Arc::clone(entry)));
        }
    } else if built.removed {
        missing_paths.push(rel_path.to_string());
        *any_changed = true;
    }
    if built.entry.is_none() && cached_opt.is_none() {
        missing_paths.push(rel_path.to_string());
    }
    results.push(built.entry);
}

fn collect_cached_notes_with_change(
    canon_root: &Path,
    pages: &[PageEntry],
    page_stamps: &HashMap<String, (u128, u64)>,
    need_content: bool,
    progress: ProgressCb<'_>,
) -> (Vec<Option<Arc<CachedNoteEntry>>>, bool) {
    let (
        snapshots,
        watcher_active,
        dirty_entries,
        snapshot_gen,
        disk_cache_verified,
        initial_text_bytes,
        string_pool,
    ) = {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(canon_root) {
                let snaps = pages
                    .iter()
                    .map(|p| cache.entries.get(&p.rel_path).cloned())
                    .collect();
                (
                    snaps,
                    cache.watcher_active,
                    cache.dirty_entries.clone(),
                    cache.generation,
                    cache.disk_cache_verified,
                    cache.cached_text_bytes,
                    Arc::clone(&cache.string_pool),
                )
            } else {
                (
                    vec![None; pages.len()],
                    false,
                    HashSet::new(),
                    0,
                    false,
                    0,
                    Arc::new(RwLock::new(VaultStringPool::default())),
                )
            }
        } else {
            (
                vec![None; pages.len()],
                false,
                HashSet::new(),
                0,
                false,
                0,
                Arc::new(RwLock::new(VaultStringPool::default())),
            )
        }
    };

    if disk_cache_verified && watcher_active && dirty_entries.is_empty() {
        let all_valid = snapshots
            .iter()
            .all(|opt| matches!(opt, Some(c) if !need_content || c.content.is_some()));
        if all_valid {
            return (snapshots, false);
        }
    }

    let mut results: Vec<Option<Arc<CachedNoteEntry>>> = Vec::with_capacity(pages.len());
    let mut updates: Vec<(String, Arc<CachedNoteEntry>)> = Vec::new();
    let mut content_fills: Vec<(String, Arc<CachedNoteEntry>)> = Vec::new();
    let mut missing_paths: Vec<String> = Vec::new();
    let mut any_changed = false;
    let total_pages = pages.len();
    let approx_text_bytes = AtomicUsize::new(initial_text_bytes);
    let text_budget = (!need_content).then_some(&approx_text_bytes);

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
        let done_counter_slot = AtomicUsize::new(0);
        let done_counter = &done_counter_slot;
        let progress_step = (total_pages / 24).clamp(150, 500);
        report_indexing_step(progress, 0, total_pages);

        let chunk_outputs: Vec<CachedChunkOutput> = std::thread::scope(|scope| {
            let handles: Vec<_> = pages
                .chunks(chunk_size)
                .zip(snapshots.chunks(chunk_size))
                .map(|(page_chunk, snap_chunk)| {
                    let chunk_len = page_chunk.len();
                    let pool = Arc::clone(&string_pool);
                    let handle = scope.spawn(move || {
                        let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            let mut c_res = Vec::with_capacity(chunk_len);
                            let mut c_upd = Vec::new();
                            let mut c_fill = Vec::new();
                            let mut c_miss = Vec::new();
                            let mut c_changed = false;
                            for (page, cached_opt) in page_chunk.iter().zip(snap_chunk.iter()) {
                                let is_dirty = watcher_active
                                    && dirty_ref.contains(&page.rel_path.to_ascii_lowercase());
                                let trust_clean = watcher_active && !is_dirty;
                                let known_stamp = page_stamps.get(&page.rel_path).copied();
                                let parsed =
                                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                        build_cached_note_entry(
                                            canon_root,
                                            page,
                                            known_stamp,
                                            cached_opt.as_ref(),
                                            need_content,
                                            trust_clean,
                                            text_budget,
                                            &pool,
                                        )
                                    }));
                                let built_note = match parsed {
                                    Ok(note) => note,
                                    Err(_) => {
                                        eprintln!(
                                            "warning: vault note parse panicked for {}",
                                            page.rel_path
                                        );
                                        NoteBuild {
                                            entry: None,
                                            struct_changed: false,
                                            removed: cached_opt.is_some(),
                                            content_only: false,
                                        }
                                    }
                                };
                                record_note_build(
                                    &page.rel_path,
                                    cached_opt,
                                    built_note,
                                    &mut c_res,
                                    &mut c_upd,
                                    &mut c_fill,
                                    &mut c_miss,
                                    &mut c_changed,
                                );
                                if progress.is_some() {
                                    let count = done_counter.fetch_add(1, Ordering::Relaxed) + 1;
                                    if count.is_multiple_of(progress_step) {
                                        report_indexing_step(progress, count, total_pages);
                                    }
                                }
                            }
                            CachedChunkOutput {
                                results: c_res,
                                updates: c_upd,
                                content_fills: c_fill,
                                missing_paths: c_miss,
                                any_changed: c_changed,
                            }
                        }));
                        match built {
                            Ok(output) => output,
                            Err(_) => {
                                eprintln!("warning: vault index worker chunk panicked");
                                CachedChunkOutput {
                                    results: vec![None; chunk_len],
                                    updates: Vec::new(),
                                    content_fills: Vec::new(),
                                    missing_paths: Vec::new(),
                                    any_changed: false,
                                }
                            }
                        }
                    });
                    (chunk_len, handle)
                })
                .collect();

            let mut outputs = Vec::with_capacity(handles.len());
            for (chunk_len, handle) in handles {
                match handle.join() {
                    Ok(output) => outputs.push(output),
                    Err(_) => {
                        eprintln!("warning: vault index worker join panicked");
                        outputs.push(CachedChunkOutput {
                            results: vec![None; chunk_len],
                            updates: Vec::new(),
                            content_fills: Vec::new(),
                            missing_paths: Vec::new(),
                            any_changed: false,
                        });
                    }
                }
            }
            outputs
        });

        for chunk in chunk_outputs {
            results.extend(chunk.results);
            updates.extend(chunk.updates);
            content_fills.extend(chunk.content_fills);
            missing_paths.extend(chunk.missing_paths);
            any_changed = any_changed || chunk.any_changed;
        }
        report_indexing_step(progress, total_pages, total_pages);
    } else {
        for (page, cached_opt) in pages.iter().zip(snapshots.iter()) {
            let is_dirty =
                watcher_active && dirty_entries.contains(&page.rel_path.to_ascii_lowercase());
            let trust_clean = watcher_active && !is_dirty;
            let known_stamp = page_stamps.get(&page.rel_path).copied();
            let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                build_cached_note_entry(
                    canon_root,
                    page,
                    known_stamp,
                    cached_opt.as_ref(),
                    need_content,
                    trust_clean,
                    text_budget,
                    &string_pool,
                )
            }));
            let built_note = match built {
                Ok(note) => note,
                Err(_) => {
                    eprintln!("warning: vault note parse panicked for {}", page.rel_path);
                    NoteBuild {
                        entry: None,
                        struct_changed: false,
                        removed: cached_opt.is_some(),
                        content_only: false,
                    }
                }
            };
            record_note_build(
                &page.rel_path,
                cached_opt,
                built_note,
                &mut results,
                &mut updates,
                &mut content_fills,
                &mut missing_paths,
                &mut any_changed,
            );
        }
    }

    if !updates.is_empty() {
        string_pool
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .freeze();
    }

    let updates_len = updates.len();
    let mut disk_snapshot: Option<HashMap<String, Arc<CachedNoteEntry>>> = None;

    #[cfg(test)]
    if let Some((root, rel)) = MERGE_INVALIDATE_REL.lock().ok().and_then(|mut guard| {
        if guard.as_ref().is_some_and(|(root, _)| root == canon_root) {
            guard.take()
        } else {
            None
        }
    }) {
        invalidate_vault_cache_entry(&root, &rel);
    }

    if !updates.is_empty()
        || !content_fills.is_empty()
        || !missing_paths.is_empty()
        || !dirty_entries.is_empty()
    {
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
            if !cache.entries.is_empty() {
                for missing in missing_paths {
                    if let Some(prev) = cache.entries.remove(&missing) {
                        if let Some(ref txt) = prev.content {
                            cache.cached_text_bytes =
                                cache.cached_text_bytes.saturating_sub(txt.len());
                        }
                    }
                }
            }
            cache.entries.reserve(updates.len());
            let mut refreshed: HashSet<String> = HashSet::new();
            for (rel, mut entry) in updates {
                let rel_lower = rel.to_ascii_lowercase();
                if cache.generation != snapshot_gen && cache.dirty_entries.contains(&rel_lower) {
                    continue;
                }
                if let Some(prev) = cache.entries.remove(&rel) {
                    if let Some(ref txt) = prev.content {
                        cache.cached_text_bytes = cache.cached_text_bytes.saturating_sub(txt.len());
                    }
                }
                let text_len = entry.content.as_ref().map(|c| c.len()).unwrap_or(0);
                if note_text_fits(cache.cached_text_bytes, text_len) {
                    cache.cached_text_bytes += text_len;
                } else {
                    entry = Arc::new(CachedNoteEntry {
                        mtime_nanos: entry.mtime_nanos,
                        byte_len: entry.byte_len,
                        est_tokens: entry.est_tokens,
                        skill_slug: entry.skill_slug.clone(),
                        pool: Arc::clone(&entry.pool),
                        raw_links: entry.raw_links.clone(),
                        raw_asset_names: entry.raw_asset_names.clone(),
                        content: None,
                    });
                }
                cache
                    .page_stamps
                    .insert(rel.clone(), (entry.mtime_nanos, entry.byte_len));
                cache.entries.insert(rel, entry);
                refreshed.insert(rel_lower);
            }
            for (rel, entry) in content_fills {
                let rel_lower = rel.to_ascii_lowercase();
                if cache.generation != snapshot_gen && cache.dirty_entries.contains(&rel_lower) {
                    continue;
                }
                let Some(prev) = cache.entries.get(&rel) else {
                    continue;
                };
                if prev.mtime_nanos != entry.mtime_nanos || prev.byte_len != entry.byte_len {
                    continue;
                }
                if prev.content.is_some() {
                    continue;
                }
                let Some(ref text) = entry.content else {
                    continue;
                };
                if !note_text_fits(cache.cached_text_bytes, text.len()) {
                    continue;
                }
                cache.cached_text_bytes += text.len();
                cache.entries.insert(rel, entry);
            }
            if cache.generation == snapshot_gen {
                for key in &dirty_entries {
                    if refreshed.contains(key) {
                        cache.dirty_entries.remove(key);
                    }
                }
            }
            if any_changed {
                cache.derived = None;
            }
            if updates_len > 0 || cache.entries.len() != prev_len {
                disk_snapshot = Some(cache.entries.clone());
            }
        }
    }

    if let Some(entries_to_save) = disk_snapshot {
        if updates_len >= 32 {
            save_vault_disk_cache(canon_root, &entries_to_save);
        } else {
            let root_owned = canon_root.to_path_buf();
            std::thread::spawn(move || {
                save_vault_disk_cache(&root_owned, &entries_to_save);
            });
        }
    }

    (results, any_changed)
}

fn build_csr_graph(node_count: usize, edges: &[(usize, usize, usize)]) -> CsrGraph {
    let mut out_rows: Vec<Vec<(u32, u32)>> = vec![Vec::new(); node_count];
    let mut in_rows: Vec<Vec<(u32, u32)>> = vec![Vec::new(); node_count];
    for &(src, dst, weight) in edges {
        if src >= node_count || dst >= node_count || src == dst || weight == 0 {
            continue;
        }
        let (Ok(src_u), Ok(dst_u)) = (u32::try_from(src), u32::try_from(dst)) else {
            continue;
        };
        let weight_u = u32::try_from(weight).unwrap_or(u32::MAX);
        out_rows[src].push((dst_u, weight_u));
        in_rows[dst].push((src_u, weight_u));
    }
    fn pack(rows: &mut [Vec<(u32, u32)>]) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
        let mut off = Vec::with_capacity(rows.len() + 1);
        let mut to = Vec::new();
        let mut weights = Vec::new();
        off.push(0);
        for row in rows.iter_mut() {
            row.sort_unstable_by_key(|pair| pair.0);
            let mut compacted: Vec<(u32, u32)> = Vec::new();
            for (dest, weight) in row.drain(..) {
                if let Some(last) = compacted.last_mut() {
                    if last.0 == dest {
                        last.1 = last.1.saturating_add(weight);
                        continue;
                    }
                }
                compacted.push((dest, weight));
            }
            for (dest, weight) in compacted {
                to.push(dest);
                weights.push(weight);
            }
            off.push(u32::try_from(to.len()).unwrap_or(u32::MAX));
        }
        (off, to, weights)
    }
    let (out_off, out_to, out_w) = pack(&mut out_rows);
    let (in_off, in_to, in_w) = pack(&mut in_rows);
    CsrGraph {
        out_off,
        out_to,
        out_w,
        in_off,
        in_to,
        in_w,
    }
}

fn build_derived_index(
    pages: Arc<[PageEntry]>,
    cached_notes: &[Option<Arc<CachedNoteEntry>>],
    generation: u64,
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
            let pool = cached
                .pool
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            for &asset_id in cached.raw_asset_names.iter() {
                asset_ref_notes_by_name
                    .entry(pool.get(asset_id).to_string())
                    .or_default()
                    .push(idx);
            }
        }
    }

    let collected =
        collect_note_and_ghost_edges_by_maps(&pages, cached_notes, &by_link_target, &by_title);
    let raw_wikilink_count: usize = cached_notes
        .iter()
        .filter_map(|c| c.as_ref())
        .map(|c| c.raw_links.len())
        .sum();
    let csr = build_csr_graph(pages.len(), &collected.note_edges);
    let global_pagerank = compute_weighted_authority_csr(&csr, None);

    DerivedVaultIndex {
        pages,
        by_link_target,
        by_title,
        index_by_rel_lower,
        ghost_nodes: collected.ghost_nodes,
        ghost_edges: collected.ghost_edges,
        omitted_ghost_count: collected.omitted_ghost_count,
        raw_wikilink_count,
        global_pagerank,
        asset_ref_notes_by_name,
        full_graph: ReleasableSlot::new(),
        generation,
        csr,
        search_index: ReleasableSlot::new(),
    }
}

pub(super) fn ensure_vault_state(
    canon_root: &Path,
    need_content: bool,
) -> Result<VaultStateTuple, String> {
    ensure_vault_state_with_progress(canon_root, need_content, None)
}

fn ensure_vault_state_with_progress(
    canon_root: &Path,
    need_content: bool,
    progress: ProgressCb<'_>,
) -> Result<VaultStateTuple, String> {
    let _test_guard = vault_test_guard();
    // Lock-free fast path when OS watcher guarantees everything is up to date.
    if let Ok(map) = vault_cache_map().lock() {
        if let Some(cache) = map.get(canon_root) {
            if cache.disk_cache_verified
                && cache.watcher_active
                && cache.pages_valid
                && cache.dirty_entries.is_empty()
            {
                if let Some(ref derived) = cache.derived {
                    let cached_notes: CachedNotesVec = cache
                        .pages
                        .iter()
                        .map(|p| cache.entries.get(&p.rel_path).cloned())
                        .collect();
                    let all_valid = cached_notes
                        .iter()
                        .all(|opt| matches!(opt, Some(c) if !need_content || c.content.is_some()));
                    if all_valid {
                        return Ok((Arc::clone(derived), cached_notes, cache.generation));
                    }
                }
            }
        }
    }

    let build_lock = vault_build_lock(canon_root);
    let _build_guard = build_lock.lock();

    struct CacheStateSnapshot {
        need_disk_load: bool,
        cached_pages: Option<(Arc<[PageEntry]>, PageStampMap)>,
        existing_derived: Option<Arc<DerivedVaultIndex>>,
        gen_before: u64,
    }

    let snapshot = {
        if let Ok(map) = vault_cache_map().lock() {
            if let Some(cache) = map.get(canon_root) {
                let p_opt =
                    (cache.watcher_active && cache.pages_valid && !cache.page_stamps.is_empty())
                        .then(|| (Arc::clone(&cache.pages), cache.page_stamps.clone()));
                CacheStateSnapshot {
                    need_disk_load: !cache.disk_cache_loaded && cache.entries.is_empty(),
                    cached_pages: p_opt,
                    existing_derived: cache.derived.as_ref().map(Arc::clone),
                    gen_before: cache.generation,
                }
            } else {
                CacheStateSnapshot {
                    need_disk_load: true,
                    cached_pages: None,
                    existing_derived: None,
                    gen_before: 0,
                }
            }
        } else {
            CacheStateSnapshot {
                need_disk_load: false,
                cached_pages: None,
                existing_derived: None,
                gen_before: 0,
            }
        }
    };
    let need_disk_load = snapshot.need_disk_load;
    let cached_pages_opt = snapshot.cached_pages;
    let existing_derived = snapshot.existing_derived;
    let gen_before = snapshot.gen_before;

    if need_disk_load {
        let (loaded, loaded_pool) = load_vault_disk_cache(canon_root);
        if let Ok(mut map) = vault_cache_map().lock() {
            let cache = map.entry(canon_root.to_path_buf()).or_default();
            if !cache.disk_cache_loaded && cache.entries.is_empty() && !loaded.is_empty() {
                cache.entries = loaded;
                cache.string_pool = loaded_pool;
            }
            cache.disk_cache_loaded = true;
        }
    }

    let (pages, page_stamps, pages_changed): (Arc<[PageEntry]>, PageStampMap, bool) =
        match cached_pages_opt {
            Some((p, s)) => (p, s, false),
            None => {
                if let Some(cb) = progress {
                    cb(VaultIndexProgress {
                        phase: "scanning".to_string(),
                        done: 0,
                        total: 1,
                        detail: "Scanning Markdown files...".to_string(),
                    });
                }
                let (fresh_pages, fresh_stamps) = list_pages_with_stamps(canon_root)?;
                let changed = existing_derived
                    .as_ref()
                    .map(|d| d.pages.as_ref() != fresh_pages.as_slice())
                    .unwrap_or(true);
                (Arc::from(fresh_pages), fresh_stamps, changed)
            }
        };

    let (cached_notes, entries_changed) =
        collect_cached_notes_with_change(canon_root, &pages, &page_stamps, need_content, progress);

    if !pages_changed && !entries_changed {
        if let Some(derived) = existing_derived {
            let cur_gen = vault_cache_map()
                .lock()
                .ok()
                .and_then(|m| m.get(canon_root).map(|c| c.generation))
                .unwrap_or(gen_before);
            if cur_gen == gen_before {
                if let Ok(mut map) = vault_cache_map().lock() {
                    if let Some(cache) = map.get_mut(canon_root) {
                        cache.disk_cache_verified = true;
                    }
                }
                return Ok((derived, cached_notes, cur_gen));
            }
        }
    }

    if let Some(cb) = progress {
        cb(VaultIndexProgress {
            phase: "graph".to_string(),
            done: pages.len(),
            total: pages.len().max(1),
            detail: "Building graph and Leiden communities...".to_string(),
        });
    }

    #[cfg(test)]
    if BUMP_GENERATION_BEFORE_STORE
        .lock()
        .ok()
        .and_then(|mut guard| {
            if guard.as_ref().is_some_and(|root| root == canon_root) {
                guard.take()
            } else {
                None
            }
        })
        .is_some()
    {
        if let Ok(mut map) = vault_cache_map().lock() {
            if let Some(cache) = map.get_mut(canon_root) {
                cache.generation = cache.generation.saturating_add(1);
            }
        }
    }

    let derived = Arc::new(build_derived_index(
        Arc::clone(&pages),
        &cached_notes,
        gen_before,
    ));
    let stored_gen = if let Ok(mut map) = vault_cache_map().lock() {
        let cache = map.entry(canon_root.to_path_buf()).or_default();
        cache.disk_cache_verified = true;
        if cache.generation == gen_before {
            cache.pages = pages;
            cache.page_stamps = page_stamps;
            cache.pages_valid = true;
            cache.derived = Some(Arc::clone(&derived));
            cache.generation
        } else {
            gen_before
        }
    } else {
        gen_before
    };

    Ok((derived, cached_notes, stored_gen))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::Ordering;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_cache_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn stale_generation_reports_the_generation_that_was_built() {
        let root = temp_vault("g1");
        fs::write(root.join("a.md"), "hello\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        let (_, _, gen0) = ensure_vault_state(&canon, false).unwrap();
        invalidate_vault_cache_entry(&canon, "a.md");
        *BUMP_GENERATION_BEFORE_STORE.lock().unwrap() = Some(canon.clone());
        let (_, _, reported) = ensure_vault_state(&canon, false).unwrap();
        let (generation, derived_is_none) = {
            let map = vault_cache_map().lock().unwrap();
            let cache = map.get(&canon).unwrap();
            (cache.generation, cache.derived.is_none())
        };
        assert_eq!(reported, gen0 + 1);
        assert!(generation > reported);
        assert!(derived_is_none);
    }

    #[test]
    fn rebuild_keeps_a_save_that_lands_during_the_merge() {
        let root = temp_vault("c1");
        fs::write(root.join("a.md"), "one\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        ensure_vault_state(&canon, false).unwrap();
        invalidate_vault_cache_entry(&canon, "a.md");
        *MERGE_INVALIDATE_REL.lock().unwrap() = Some((canon.clone(), "a.md".to_string()));
        fs::write(root.join("a.md"), "two [[b]]\n").unwrap();
        ensure_vault_state(&canon, false).unwrap();
        let (dirty, has_entry) = {
            let map = vault_cache_map().lock().unwrap();
            let cache = map.get(&canon).unwrap();
            (
                cache.dirty_entries.contains("a.md"),
                cache.entries.contains_key("a.md"),
            )
        };
        assert!(dirty);
        assert!(!has_entry);
    }

    #[test]
    fn offline_edit_is_reread_when_watcher_flips_before_verification() {
        let root = temp_vault("c2");
        fs::write(root.join("a.md"), "plain\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        ensure_vault_state(&canon, false).unwrap();
        let entries = {
            let map = vault_cache_map().lock().unwrap();
            map.get(&canon).unwrap().entries.clone()
        };
        save_vault_disk_cache(&canon, &entries);
        clear_memory_vault_cache(&canon);
        fs::write(root.join("a.md"), "see [[other]]\n").unwrap();
        set_vault_watcher_active(&canon, true);
        ensure_vault_state(&canon, false).unwrap();
        let map = vault_cache_map().lock().unwrap();
        let entry = map
            .get(&canon)
            .unwrap()
            .entries
            .get("a.md")
            .unwrap()
            .clone();
        let pool = entry
            .pool
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(entry
            .raw_links
            .iter()
            .any(|&link| pool.get(link) == "other"));
    }

    #[test]
    fn content_only_reload_does_not_drop_derived() {
        let root = temp_vault("c3");
        fs::write(root.join("a.md"), "body [[b]]\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        ensure_vault_state(&canon, false).unwrap();
        let ptr = {
            let mut map = vault_cache_map().lock().unwrap();
            let cache = map.get_mut(&canon).unwrap();
            let old = cache.entries.get("a.md").unwrap().clone();
            cache.entries.insert(
                "a.md".to_string(),
                Arc::new(CachedNoteEntry {
                    mtime_nanos: old.mtime_nanos,
                    byte_len: old.byte_len,
                    est_tokens: old.est_tokens,
                    skill_slug: old.skill_slug.clone(),
                    pool: Arc::clone(&old.pool),
                    raw_links: old.raw_links.clone(),
                    raw_asset_names: old.raw_asset_names.clone(),
                    content: None,
                }),
            );
            Arc::as_ptr(cache.derived.as_ref().unwrap()) as usize
        };
        ensure_vault_state(&canon, true).unwrap();
        let map = vault_cache_map().lock().unwrap();
        let cache = map.get(&canon).unwrap();
        assert_eq!(Arc::as_ptr(cache.derived.as_ref().unwrap()) as usize, ptr);
        assert!(cache.entries.get("a.md").unwrap().content.is_none());
    }

    #[test]
    fn panicking_note_parse_keeps_neighbor_indexes_aligned() {
        let root = temp_vault("g2");
        fs::write(root.join("a.md"), "hello [[b]]\n").unwrap();
        fs::write(root.join("b.md"), "PANIC_PARSE_MARKER\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        PANIC_ON_MARKER.store(true, Ordering::SeqCst);
        let built = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            ensure_vault_state(&canon, false)
        }));
        PANIC_ON_MARKER.store(false, Ordering::SeqCst);
        let (derived, notes, _) = built.expect("ensure must not panic").unwrap();
        assert_eq!(derived.pages.len(), notes.len());
        let b_idx = derived
            .pages
            .iter()
            .position(|page| page.rel_path == "b.md")
            .unwrap();
        let a_idx = derived
            .pages
            .iter()
            .position(|page| page.rel_path == "a.md")
            .unwrap();
        assert!(notes[b_idx].is_none());
        assert!(notes[a_idx].is_some());
        assert!(!derived.csr.out_off.is_empty());
    }

    #[test]
    fn vault_string_pool_flat_arena_freeze_and_csr_queries_work() {
        let mut pool = VaultStringPool::default();
        let a1 = pool.intern("Alpha");
        let a2 = pool.intern("Alpha");
        let b1 = pool.intern("Beta");
        assert_eq!(a1, a2);
        assert_ne!(a1, b1);
        assert_eq!(pool.len(), 2);
        assert_eq!(pool.arena_bytes(), "AlphaBeta".len());
        assert!(!pool.is_frozen());

        pool.freeze();
        assert!(pool.is_frozen());
        assert_eq!(pool.get(a1), "Alpha");
        assert_eq!(pool.get(b1), "Beta");
        // Frozen pool dedupes within recent_dedup window without unbounded full-arena map.
        let c1 = pool.intern("Gamma");
        let c2 = pool.intern("Gamma");
        assert_eq!(c1, c2);
        assert_eq!(pool.get(c1), "Gamma");
        assert_eq!(pool.len(), 3);

        let raw_pool = VaultStringPool::from_arena("OneTwo".to_string(), vec![0, 3, 6]);
        assert_eq!(raw_pool.get(0), "One");
        assert_eq!(raw_pool.get(1), "Two");

        let root = temp_vault("csr_arc");
        fs::write(root.join("hub.md"), "# Hub\nTarget.\n").unwrap();
        fs::write(root.join("leaf1.md"), "[[hub]]\n[[hub]]\n").unwrap();
        fs::write(root.join("leaf2.md"), "[[hub]]\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();
        let (derived, _, _) = ensure_vault_state(&canon, false).unwrap();

        let hub_idx = derived
            .pages
            .iter()
            .position(|p| p.rel_path == "hub.md")
            .unwrap();
        let leaf1_idx = derived
            .pages
            .iter()
            .position(|p| p.rel_path == "leaf1.md")
            .unwrap();
        assert_eq!(derived.csr.node_count(), 3);
        assert_eq!(derived.csr.edge_count(), 2);
        assert_eq!(derived.csr.in_degree(hub_idx), 2);
        assert_eq!(derived.csr.out_degree(leaf1_idx), 1);
        assert_eq!(derived.csr.in_neighbors(hub_idx).len(), 2);
        assert_eq!(
            derived.csr.out_neighbors_weighted(leaf1_idx),
            (&[hub_idx as u32][..], &[2u32][..])
        );

        let snap_pages_ptr = {
            let map = vault_cache_map().lock().unwrap();
            Arc::as_ptr(&map.get(&canon).unwrap().derived.as_ref().unwrap().pages)
        };
        assert_eq!(snap_pages_ptr, Arc::as_ptr(&derived.pages));
        assert!(derived.search_index.get().is_none());

        invalidate_vault_cache(&canon);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lazy_search_index_builds_once_on_first_search() {
        let root = temp_vault("lazy_search");
        fs::write(root.join("alpha.md"), "# Alpha\nUnique quantum token.\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();

        let _ = super::super::graph::build_vault_graph(&canon).unwrap();
        {
            let map = vault_cache_map().lock().unwrap();
            let derived = map.get(&canon).unwrap().derived.as_ref().unwrap();
            assert!(derived.search_index.get().is_none());
        }

        let hits = super::super::search::search_vault(&canon, "quantum", None, 5).unwrap();
        assert_eq!(hits.len(), 1);
        {
            let map = vault_cache_map().lock().unwrap();
            let derived = map.get(&canon).unwrap().derived.as_ref().unwrap();
            assert!(derived.search_index.get().is_some());
        }

        invalidate_vault_cache(&canon);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn releasable_slot_preserves_outstanding_arc_and_rejects_stale_seq() {
        let slot: ReleasableSlot<String> = ReleasableSlot::new();
        let first = slot.get_or_init(|| Arc::new("v1".to_string()));
        let seq1 = slot.current_seq();

        // Stale sequence cannot clear after a reader re-touches the slot.
        let second = slot.get_or_init(|| Arc::new("should_not_rebuild".to_string()));
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!slot.clear_if_unmodified(seq1));
        assert!(slot.get().is_some());

        // Matching sequence clears the slot while existing Arc readers remain valid.
        let seq2 = slot.current_seq();
        assert!(slot.clear_if_unmodified(seq2));
        assert!(slot.get().is_none());
        assert_eq!(&*first, "v1");
    }

    #[test]
    fn idle_release_clears_graph_and_search_slots_and_reloads_from_swftx() {
        let root = temp_vault("idle_release_swftx");
        fs::write(
            root.join("alpha.md"),
            "# Alpha\nNeutrino lattice search term.\n",
        )
        .unwrap();
        let canon = fs::canonicalize(&root).unwrap();

        let _ = super::super::graph::build_vault_graph(&canon).unwrap();
        let hits = super::super::search::search_vault(&canon, "neutrino", None, 5).unwrap();
        assert_eq!(hits.len(), 1);

        let (generation, graph_arc, graph_seq, search_arc, search_seq) = {
            let map = vault_cache_map().lock().unwrap();
            let cache = map.get(&canon).unwrap();
            let derived = cache.derived.as_ref().unwrap();
            (
                cache.generation,
                derived.full_graph.get().expect("full_graph populated"),
                derived.full_graph.current_seq(),
                derived.search_index.get().expect("search_index populated"),
                derived.search_index.current_seq(),
            )
        };

        // Trigger background .swftx write completion, then schedule short idle releases.
        for _ in 0..40 {
            if super::super::search_index::swftx_path(&canon).is_some_and(|p| p.exists()) {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(super::super::search_index::swftx_path(&canon).is_some_and(|p| p.exists()));

        schedule_idle_release_with_delay(
            canon.clone(),
            ReleaseKind::FullGraph,
            generation,
            graph_seq,
            Duration::from_millis(25),
        );
        schedule_idle_release_with_delay(
            canon.clone(),
            ReleaseKind::SearchIndex,
            generation,
            search_seq,
            Duration::from_millis(25),
        );

        let mut cleared = false;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(15));
            let map = vault_cache_map().lock().unwrap();
            let cache = map.get(&canon).unwrap();
            let derived = cache.derived.as_ref().unwrap();
            if derived.full_graph.get().is_none()
                && derived.search_index.get().is_none()
                && cache.last_search_index.is_none()
            {
                cleared = true;
                break;
            }
        }
        assert!(
            cleared,
            "expected idle release to clear full_graph, search_index, and last_search_index"
        );
        assert!(!graph_arc.nodes.is_empty());
        assert!(search_arc.doc_count >= 1);

        // Next search succeeds and repopulates from .swftx or rebuild cleanly.
        let hits2 = super::super::search::search_vault(&canon, "neutrino", None, 5).unwrap();
        assert_eq!(hits2.len(), 1);
        {
            let map = vault_cache_map().lock().unwrap();
            let derived = map.get(&canon).unwrap().derived.as_ref().unwrap();
            assert!(derived.search_index.get().is_some());
        }

        invalidate_vault_cache(&canon);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn idle_release_stale_timer_does_not_clear_refreshed_slot() {
        let root = temp_vault("idle_release_stale");
        fs::write(root.join("alpha.md"), "# Alpha\nStale timer token test.\n").unwrap();
        let canon = fs::canonicalize(&root).unwrap();

        let _ = super::super::graph::build_vault_graph(&canon).unwrap();
        let (generation, stale_seq) = {
            let map = vault_cache_map().lock().unwrap();
            let cache = map.get(&canon).unwrap();
            let derived = cache.derived.as_ref().unwrap();
            (cache.generation, derived.full_graph.current_seq())
        };

        // Schedule stale sequence, then touch slot before timer expires.
        schedule_idle_release_with_delay(
            canon.clone(),
            ReleaseKind::FullGraph,
            generation,
            stale_seq,
            Duration::from_millis(35),
        );
        {
            let map = vault_cache_map().lock().unwrap();
            let derived = map.get(&canon).unwrap().derived.as_ref().unwrap();
            let _ = derived.full_graph.touch();
        }

        std::thread::sleep(Duration::from_millis(90));
        {
            let map = vault_cache_map().lock().unwrap();
            let derived = map.get(&canon).unwrap().derived.as_ref().unwrap();
            assert!(derived.full_graph.get().is_some());
        }

        invalidate_vault_cache(&canon);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn releasable_slot_clear_barrier_race_blocks_eviction_when_reader_touches() {
        use std::sync::{Arc, Barrier};

        // Side A: reader acquires read guard, blocks cleaner on write lock, touches, and releases.
        let slot: Arc<ReleasableSlot<String>> = Arc::new(ReleasableSlot::new());
        let first = slot.get_or_init(|| Arc::new("first".to_string()));
        let seq_before = slot.current_seq();
        assert_eq!(seq_before, 1);

        let reader_entered = Arc::new(Barrier::new(2));
        let cleaner_spawned = Arc::new(Barrier::new(2));

        let slot_r = Arc::clone(&slot);
        let b_in = Arc::clone(&reader_entered);
        let b_go = Arc::clone(&cleaner_spawned);
        let reader_handle = std::thread::spawn(move || {
            let guard = slot_r.value.read().unwrap();
            b_in.wait();
            b_go.wait();
            // Sleep briefly so cleaner reaches value.write() and blocks on our read guard.
            std::thread::sleep(Duration::from_millis(20));
            let val = guard.as_ref().map(Arc::clone);
            slot_r.touch();
            drop(guard);
            val
        });

        reader_entered.wait();
        cleaner_spawned.wait();
        let cleared = slot.clear_if_unmodified(seq_before);
        let read_arc = reader_handle.join().unwrap().unwrap();
        assert!(
            !cleared,
            "cleaner must see bumped touch_seq under write guard"
        );
        assert!(
            slot.get().is_some(),
            "slot must stay populated after concurrent touch"
        );
        assert_eq!(&*read_arc, "first");

        // Side B: when seq matches under write guard, clear succeeds while outstanding Arc survives.
        let seq_now = slot.current_seq();
        assert_eq!(seq_now, 2);
        assert!(slot.clear_if_unmodified(seq_now));
        assert!(slot.get().is_none());
        assert_eq!(&*first, "first");
        assert_eq!(&*read_arc, "first");
    }
}
