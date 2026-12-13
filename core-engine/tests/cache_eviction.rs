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

use skillweaver_lib::vault::{
    build_vault_graph_if_changed, evict_other_vault_caches, invalidate_vault_cache,
    set_vault_watcher_active,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_vault(name: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "skillweaver_evict_{name}_{}_{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

fn swidx_disk_cache_path(canon_root: &Path) -> PathBuf {
    let key = canon_root.to_string_lossy().to_ascii_lowercase();
    let hash = fnv1a_64(key.as_bytes());
    dirs::home_dir()
        .unwrap()
        .join(".skillweaver")
        .join("cache")
        .join(format!("vault-{hash:016x}.swidx"))
}

#[test]
fn evict_other_vault_caches_drops_inactive_vault_ram_but_keeps_disk_cache() {
    let v1 = temp_vault("v1");
    let v2 = temp_vault("v2");
    for i in 0..32 {
        fs::write(v1.join(format!("n{i}.md")), format!("# V1 {i}\nNote.\n")).unwrap();
    }
    fs::write(v2.join("b.md"), "# V2\nNote two.\n").unwrap();

    let g1 = build_vault_graph_if_changed(&v1, None).unwrap();
    let g2 = build_vault_graph_if_changed(&v2, None).unwrap();
    let swidx_v1 = swidx_disk_cache_path(&v1);
    assert!(
        swidx_v1.is_file(),
        "expected .swidx at {}",
        swidx_v1.display()
    );

    set_vault_watcher_active(&v1, true);
    set_vault_watcher_active(&v2, true);
    assert!(
        build_vault_graph_if_changed(&v1, Some(g1.generation))
            .unwrap()
            .unchanged
    );
    assert!(
        build_vault_graph_if_changed(&v2, Some(g2.generation))
            .unwrap()
            .unchanged
    );

    evict_other_vault_caches(&v2);

    assert!(
        swidx_v1.is_file(),
        ".swidx disk cache must remain after RAM eviction"
    );

    // Fetch the full graph because rebuilding the cache can reuse its previous generation.
    fs::write(v2.join("untracked.md"), "# Untracked").unwrap();
    let retained_nodes = build_vault_graph_if_changed(&v2, None)
        .unwrap()
        .nodes
        .unwrap();
    assert_eq!(
        retained_nodes.len(),
        1,
        "the retained Vault B cache must exclude the disk-only note"
    );
    assert_eq!(retained_nodes[0].rel_path.as_deref(), Some("b.md"));

    // V1 was evicted from RAM, so a graph query reloads it from disk + .swidx and sees added.md.
    fs::write(v1.join("added.md"), "# Added").unwrap();
    let g1_reloaded = build_vault_graph_if_changed(&v1, None).unwrap();
    assert!(!g1_reloaded.unchanged);
    assert_eq!(g1_reloaded.nodes.unwrap().len(), 33);

    set_vault_watcher_active(&v1, false);
    set_vault_watcher_active(&v2, false);
    invalidate_vault_cache(&v1);
    invalidate_vault_cache(&v2);
    let _ = fs::remove_dir_all(&v1);
    let _ = fs::remove_dir_all(&v2);
}
