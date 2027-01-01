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
mod history;
mod layout;
mod links;
mod neighborhood;
mod notes;
mod paths;
mod paths_graph;
mod remote_image;
mod search;
mod search_index;
mod trash;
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
    invalidate_vault_cache_entry, mark_vault_needs_rescan, notify_graph_closed,
    notify_vault_fs_changes, prewarm_vault_index, prewarm_vault_index_with_progress,
    set_vault_watcher_active,
};
pub use graph::{
    build_capped_vault_graph, build_compact_vault_graph_if_changed, build_note_local_graph,
    build_vault_graph, build_vault_graph_if_changed, cap_vault_graph,
    encode_compact_vault_graph_binary, encode_graph_layout_binary,
};
pub use history::{
    acquire_vault_write_lock, begin_journal_op_locked, capture_pre_write_locked,
    capture_pre_write_locked_at, clear_history_mem_cache_for_tests, clear_journal_op_locked,
    commit_delete_locked, commit_rename_locked, get_history_settings, history_dir_for_root,
    history_index_exists, list_deleted_notes, list_note_versions,
    list_recoverable_notes_with_limits, list_versions_by_note_id, mark_paths_deleted_on_disk,
    preview_history_retention_limit, purge_note_history, purge_vault_history, read_version_content,
    reconcile_deleted_entries_if_present, record_external_reload_baseline,
    record_external_reload_baseline_detailed, restore_history_version,
    restore_history_version_checked, restore_history_version_with_limits,
    set_history_retention_limit, update_history_settings, vault_lock_path_for_root, CaptureOutcome,
    DeletedNoteHistoryItem, ExternalReloadOutcome, HistoryRequirement, HistoryRetentionLimits,
    HistoryRetentionPreview, HistoryRetentionUpdateOutcome, HistorySnapshotContent, HistoryTrigger,
    HistoryVersionMeta, NoteHistoryList, NoteHistoryStatus, PendingJournalOp, PurgeHistoryOutcome,
    RestoreHistoryOutcome, VaultHistoryConfig, HISTORY_SUBDIR, MAX_SNAPSHOTS_PER_NOTE,
    VALID_RETENTION_LIMITS,
};
pub use links::{find_backlinks, resolve_link};
pub use neighborhood::{build_graph_neighborhood, build_graph_neighborhood_page};
pub use notes::{
    append_to_note_with_history, append_to_note_with_history_with_retry_hook, content_hash,
    create_folder, create_note, create_note_with_content, create_note_with_content_locked,
    create_unique_note_with_content, delete_entry, delete_entry_with_options, hash_note_streaming,
    read_note, read_note_mtime_ms, rename_entry, rename_entry_tracked, write_note,
    write_note_detailed, write_note_with_history, write_note_with_history_checked,
    write_note_with_history_with_retry_hook, AppendNoteOutcome, CheckedWriteOutcome,
    CreatedNoteOutcome, WriteNoteOutcome,
};
pub(crate) use paths::is_ignored_name;
pub use paths::{
    canonical_rel_path, display_path_string, normalize_folder_filter, normalize_rel_path,
    read_git_branch, resolve_vault_path,
};
pub use paths_graph::find_graph_paths;
pub use remote_image::{fetch_remote_image, validate_raster_image, RemoteImagePayload};
pub use search::{
    get_note_outline, list_notes_paginated, resolve_block_reference, search_vault,
    search_vault_with_options,
};
pub use trash::{
    count_notes_in_folder, delete_trashed_entry_forever, list_trashed_entries,
    read_trashed_entry_preview, restore_trashed_entry, RestoreTrashOutcome, TrashedEntryMeta,
    TRASH_ENTRIES_SUBDIR, TRASH_SUBDIR,
};
pub use tree::{
    build_tree, list_dir_children, list_pages, pick_initial_file, search_pages_quick,
    snapshot_vault, snapshot_vault_with_known,
};
pub use types::{
    AssetKind, BacklinkEntry, CappedVaultGraph, CompactVersionedVaultGraph, DeleteOutcome,
    FileTreeNode, GraphCommunitySummary, GraphEdge, GraphNeighborhood, GraphNode, LinkAnchorRef,
    LocalNoteGraph, NeighborhoodCenter, NeighborhoodNode, NoteListPage, NoteOutline, NoteSummary,
    OutlineAnchor, OutlineHeading, PageEntry, RenameOutcome, ResolvedBlockRef, RewrittenNote,
    SavedPastedImage, SearchVaultOptions, VaultGraph, VaultIndexProgress, VaultScan,
    VaultSearchHit, VaultSnapshot, VersionedVaultGraph,
};

#[cfg(test)]
mod tests;
