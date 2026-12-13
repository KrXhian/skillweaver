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

//! Traversal-guarded vault operations, persistent parallel indexing, asset storage,
//! authority search, neighborhood traversal, and graph clustering.

mod assets;
mod blocks;
mod cache;
mod community;
mod disk_cache;
mod graph;
mod layout;
mod links;
mod neighborhood;
mod notes;
mod paths;
mod paths_graph;
mod search;
mod search_index;
mod tree;
mod types;

pub const DEFAULT_ASSETS_DIR: &str = "_assets";
pub(super) const LEGACY_ASSETS_DIR: &str = "assets";
pub(super) const VAULT_CONFIG_REL: &str = ".skillweaver/config.yml";
pub(super) const MAX_IMAGE_BYTES: usize = 25 * 1024 * 1024;
pub(super) const MAX_CACHED_TEXT_BYTES: usize = 0;

pub use assets::{
    classify_asset_rel_path, invalidate_asset_index, purge_asset_trash, read_image_data_url,
    resolve_vault_assets_dir, restore_trashed_asset, save_pasted_image, trash_unused_asset,
};
pub use blocks::{
    load_note_block_sidecar, resolve_sidecar_block, sync_note_block_sidecar,
    sync_note_block_sidecar_from_markdown, DurableBlockAnchor, NoteBlockSidecar,
};
pub use cache::{
    evict_other_vault_caches, get_cached_note_content, invalidate_vault_cache,
    invalidate_vault_cache_entry, mark_vault_needs_rescan, notify_vault_fs_changes,
    prewarm_vault_index, prewarm_vault_index_with_progress, set_vault_watcher_active,
};
pub use graph::{
    build_capped_vault_graph, build_compact_vault_graph_if_changed, build_vault_graph,
    build_vault_graph_if_changed, cap_vault_graph, encode_compact_vault_graph_binary,
    encode_graph_layout_binary,
};
pub use links::{find_backlinks, resolve_link};
pub use neighborhood::{build_graph_neighborhood, build_graph_neighborhood_page};
pub use notes::{
    content_hash, create_folder, create_note, create_note_with_content, delete_entry, read_note,
    read_note_mtime_ms, rename_entry, rename_entry_tracked, write_note, write_note_detailed,
    CreatedNoteOutcome, WriteNoteOutcome,
};
pub(crate) use paths::is_ignored_name;
pub use paths::{
    canonical_rel_path, display_path_string, normalize_folder_filter, normalize_rel_path,
    read_git_branch, resolve_vault_path,
};
pub use paths_graph::find_graph_paths;
pub use search::{
    get_note_outline, list_notes_paginated, resolve_block_reference, search_vault,
    search_vault_with_options,
};
pub use tree::{
    build_tree, list_dir_children, list_pages, pick_initial_file, search_pages_quick,
    snapshot_vault, snapshot_vault_with_known,
};
pub use types::{
    AssetKind, BacklinkEntry, CappedVaultGraph, CompactVersionedVaultGraph, FileTreeNode,
    GraphCommunitySummary, GraphEdge, GraphNeighborhood, GraphNode, LinkAnchorRef,
    NeighborhoodCenter, NeighborhoodNode, NoteListPage, NoteOutline, NoteSummary, OutlineAnchor,
    OutlineHeading, PageEntry, RenameOutcome, ResolvedBlockRef, RewrittenNote, SavedPastedImage,
    SearchVaultOptions, VaultGraph, VaultIndexProgress, VaultScan, VaultSearchHit, VaultSnapshot,
    VersionedVaultGraph,
};

#[cfg(test)]
mod tests;
