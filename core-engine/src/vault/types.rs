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

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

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

/// Node in the sidebar file tree.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileTreeNode {
    pub name: String,
    pub rel_path: String,
    pub is_dir: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_children: bool,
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
    #[serde(default)]
    pub rank: usize,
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

/// Optional scoping and graph-seeding parameters for [`super::search_vault_with_options`].
#[derive(Debug, Clone, Default)]
pub struct SearchVaultOptions<'a> {
    pub exclude_rel: Option<&'a str>,
    pub folder: Option<&'a str>,
    pub center: Option<&'a str>,
    pub max_files: usize,
}

/// Paginated note summary returned by [`super::list_notes_paginated`].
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

/// Heading entry returned by [`super::get_note_outline`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OutlineHeading {
    pub level: u8,
    pub text: String,
    pub target_ref: String,
    pub est_tokens: usize,
}

/// Anchored `^block-id` block summary returned by [`super::get_note_outline`].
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

/// Center node metadata returned by [`super::build_graph_neighborhood`].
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

/// Ranked 1-hop or 2-hop neighbor returned by [`super::build_graph_neighborhood`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct NeighborhoodNode {
    #[serde(default)]
    pub rank: usize,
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

/// A neighbor omitted because the flat metadata budget was already spent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SkippedNeighbor {
    pub rel_path: String,
    pub edge_weight: usize,
    pub est_tokens: usize,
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
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_reason: Option<String>,
    #[serde(default)]
    pub offset: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_for_budget: Vec<SkippedNeighbor>,
}

/// Macro topic cluster detected by citation-weighted Leiden community detection.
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
    pub note_count: usize,
    pub ghost_node_count: usize,
    pub omitted_ghost_count: usize,
    pub resolved_edge_count: usize,
    pub raw_wikilink_count: usize,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_index: Option<usize>,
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
    #[serde(default)]
    pub omitted_ghost_count: usize,
    #[serde(default)]
    pub raw_wikilink_count: usize,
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

/// Compact generation-aware graph payload sending flat integer edge triples `[src, dst, weight]`
/// instead of repeating full node ID strings over desktop IPC.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CompactVersionedVaultGraph {
    pub generation: u64,
    pub unchanged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nodes: Option<Vec<GraphNode>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_triples: Option<Vec<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub communities: Option<Vec<GraphCommunitySummary>>,
    #[serde(default)]
    pub omitted_ghost_count: usize,
}

/// Focused 1-hop graph payload for a single open note, capped at `max_neighbors`
/// highest-PageRank direct neighbors while preserving the real vault node count
/// so rankings and dot sizes match the whole-vault view identically.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LocalNoteGraph {
    pub generation: u64,
    pub center_id: String,
    pub nodes: Vec<GraphNode>,
    pub edge_triples: Vec<u32>,
    pub communities: Vec<GraphCommunitySummary>,
    pub total_vault_nodes: usize,
    pub total_neighbor_count: usize,
    pub shown_neighbor_count: usize,
    pub truncated: bool,
}

/// Real-time background vault indexing progress emitted to the desktop UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultIndexProgress {
    pub phase: String,
    pub done: usize,
    pub total: usize,
    pub detail: String,
}

/// Note whose incoming wikilinks were rewritten during a rename or move.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RewrittenNote {
    pub rel_path: String,
    pub content_hash: String,
}

/// Result of renaming or moving a vault entry with tracked wikilink rewrites.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RenameOutcome {
    pub new_rel_path: String,
    pub rewritten_notes: Vec<RewrittenNote>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeleteOutcome {
    pub warnings: Vec<String>,
    pub trash_id: Option<String>,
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
    #[serde(default)]
    pub tree_lazy: bool,
    #[serde(default)]
    pub total_pages: usize,
}

/// Result of a single-pass vault traversal pairing the UI snapshot with watcher index maps.
pub struct VaultScan {
    pub snapshot: VaultSnapshot,
    pub known_pages: HashMap<String, String>,
    pub known_dirs: HashSet<String>,
}
