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

use serde_json::{json, Value};

/// Returns the 8 read-only Skillweaver vault/graph tool definitions shared by MCP and in-process AI tools.
pub fn read_only_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "list_notes",
            "description": "List Markdown (.md) notes in the vault with optional folder scoping, cursor pagination, estimated token counts, and in/out link degrees.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "folder": {
                        "type": "string",
                        "description": "Optional vault-relative folder path to filter results (e.g. '02 - Knowledge')."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of notes per page (1-500, default 100).",
                        "minimum": 1,
                        "maximum": 500
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Pagination cursor returned as next_cursor by a previous list_notes call."
                    }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_note",
            "description": "Read the raw Markdown contents and est_tokens of a note. Accepts exact relative paths or wikilink targets.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "Relative path or note title/link target (e.g. '01 - Data/overview.md' or 'overview')."
                    },
                    "include_backlinks": {
                        "type": "boolean",
                        "description": "Include incoming backlinks (default false; prefer graph_neighborhood for ranked links)."
                    }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "get_note_outline",
            "description": "Return a note's heading hierarchy (with per-section token estimates and resolve_block target_refs) and anchored ^block-id summaries without loading full body text.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "Relative path or note title/link target (e.g. 'notes/spec.md' or 'spec')."
                    }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "search_vault",
            "description": "Search notes by keyword, title, heading, and wikilink target with optional folder scoping and center-seeded authority ranking. Returns scored excerpts, est_tokens, and target_ref pointers for resolve_block.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query text."
                    },
                    "max_files": {
                        "type": "integer",
                        "description": "Maximum number of matching notes to return (1-20, default 8).",
                        "minimum": 1,
                        "maximum": 20
                    },
                    "folder": {
                        "type": "string",
                        "description": "Optional vault-relative folder path to restrict search scope."
                    },
                    "center": {
                        "type": "string",
                        "description": "Optional center note path or title to bias graph authority ties toward notes near your current working context."
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "resolve_block",
            "description": "Resolve a page reference, heading section ('page#Heading'), or block anchor ('page#^block-id') to its exact Markdown content.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target_ref": {
                        "type": "string",
                        "description": "Reference to resolve, e.g. 'notes/spec#^api-v2' or 'notes/spec#Architecture'."
                    },
                    "current_rel": {
                        "type": "string",
                        "description": "Optional current note relative path for resolving relative/same-page #anchors."
                    }
                },
                "required": ["target_ref"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "graph_neighborhood",
            "description": "Walk 1-2 hops from a center note. Each neighbor costs a flat 80 metadata tokens (the center is free). At the defaults, max_nodes binds (24 * 80 = 1920 <= 12000). max_tokens binds when set below max_nodes * 80.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "center": {
                        "type": "string",
                        "description": "Center note relative path or wikilink target (e.g. 'notes/spec.md' or 'spec')."
                    },
                    "depth": {
                        "type": "integer",
                        "description": "Traversal depth from center (1-2, default 1).",
                        "minimum": 1,
                        "maximum": 2
                    },
                    "max_tokens": {
                        "type": "integer",
                        "description": "Flat metadata budget. Each returned neighbor costs 80. Clamp 100-32000, default 12000. Example: 1500 yields at most 18 neighbors.",
                        "minimum": 100,
                        "maximum": 32000
                    },
                    "direction_filter": {
                        "type": "string",
                        "description": "Optional edge direction: all (default), bidirectional, outgoing, or incoming.",
                        "enum": ["all", "bidirectional", "outgoing", "incoming"]
                    },
                    "cursor": {
                        "type": "string",
                        "description": "Opaque pagination cursor from a previous graph_neighborhood result. A stale vault generation returns status cursor_stale."
                    },
                    "max_nodes": {
                        "type": "integer",
                        "description": "Maximum number of neighbor nodes to include (1-100, default 24).",
                        "minimum": 1,
                        "maximum": 100
                    }
                },
                "required": ["center"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "find_graph_paths",
            "description": "Find the shortest simple link paths between two notes. Undirected search merges bidirectional edges into one step. Returns source_not_found, target_not_found, connected, or no_path_within_max_hops.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "source": { "type": "string", "description": "Source note path or title." },
                    "target": { "type": "string", "description": "Target note path or title." },
                    "max_hops": { "type": "integer", "description": "Maximum hops, 1-6, default 4.", "minimum": 1, "maximum": 6 },
                    "max_paths": { "type": "integer", "description": "Maximum paths, 1-10, default 5.", "minimum": 1, "maximum": 10 },
                    "directed": { "type": "boolean", "description": "When true, follow outgoing links only. Default false." }
                },
                "required": ["source", "target"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "get_vault_graph",
            "description": "Return a hub-capped overview of the vault link graph plus pre-indexed citation-weighted Leiden communities (topic labels, sizes, top hubs, and inter-community bridges). Use note_count for real .md notes, ghost_node_count for unresolved placeholders, resolved_edge_count for unique note-to-note links, and raw_wikilink_count for total [[wikilink]] occurrences. Use graph_neighborhood for local token-budgeted traversal.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_nodes": {
                        "type": "integer",
                        "description": "Maximum number of top hub nodes to return (1-2000, default 200).",
                        "minimum": 1,
                        "maximum": 2000
                    }
                },
                "additionalProperties": false
            }
        }),
    ]
}

pub(super) fn tools_definitions(read_only: bool) -> Value {
    let mut tools = read_only_tool_definitions();

    if !read_only {
        tools.push(json!({
            "name": "create_note",
            "description": "Create a new Markdown note inside the vault (rejects overwrites and path traversal).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "Relative path for the new note ('.md' appended automatically if omitted)."
                    },
                    "content": {
                        "type": "string",
                        "description": "Optional initial Markdown content."
                    }
                },
                "required": ["rel_path"],
                "additionalProperties": false
            }
        }));
        tools.push(json!({
            "name": "append_to_note",
            "description": "Append Markdown content to the end of an existing note in the vault.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rel_path": {
                        "type": "string",
                        "description": "Relative path of the existing note (e.g. 'notes/daily.md')."
                    },
                    "content": {
                        "type": "string",
                        "description": "Markdown text to append."
                    },
                    "expected_hash": {
                        "type": "string",
                        "description": "Optional FNV-1a content_hash from read_note; rejects append if the note changed on disk."
                    }
                },
                "required": ["rel_path", "content"],
                "additionalProperties": false
            }
        }));
    }

    Value::Array(tools)
}
