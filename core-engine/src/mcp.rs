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

use crate::vault;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::Path;

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
/// Maximum accepted byte length for a single incoming JSON-RPC request line (2 MiB).
pub const MAX_JSONRPC_LINE_BYTES: usize = 2 * 1024 * 1024;

/// Runtime options for the Skillweaver stdio MCP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct McpOptions {
    pub read_only: bool,
}

impl Default for McpOptions {
    fn default() -> Self {
        Self { read_only: true }
    }
}

fn jsonrpc_result(id: &Value, result: &Value) -> String {
    serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    }))
    .unwrap_or_else(|_| {
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Serialization failure"}}"#
            .to_string()
    })
}

fn jsonrpc_error(id: &Value, code: i64, message: &str) -> String {
    serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message,
        }
    }))
    .unwrap_or_else(|_| {
        r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Serialization failure"}}"#
            .to_string()
    })
}

fn tool_ok_text(text: &str) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": text,
            }
        ],
        "isError": false,
    })
}

fn tool_ok_json(val: &Value) -> Value {
    let text = serde_json::to_string_pretty(val).unwrap_or_else(|_| val.to_string());
    tool_ok_text(&text)
}

fn tool_err_text(err: &str) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": err,
            }
        ],
        "isError": true,
    })
}

/// Validates that an MCP relative path avoids dot-entries, build folders, and non-Markdown files.
fn validate_mcp_rel_path(rel: &str, require_md_or_title: bool) -> Result<String, String> {
    let norm = vault::normalize_rel_path(rel)?;
    for seg in norm.split('/') {
        if seg.starts_with('.')
            || seg.eq_ignore_ascii_case("node_modules")
            || seg.eq_ignore_ascii_case("target")
        {
            return Err(format!("Access denied for protected path: {rel}"));
        }
    }
    if require_md_or_title {
        if let Some(ext) = Path::new(&norm).extension().and_then(|e| e.to_str()) {
            if !ext.eq_ignore_ascii_case("md") {
                return Err(format!("Only Markdown (.md) notes can be accessed: {rel}"));
            }
        }
    }
    Ok(norm)
}

/// Verifies lexical path rules, rejects symlinks/junctions along every segment,
/// and re-validates the resolved canonical relative path inside `vault_root`.
fn verify_mcp_canonical_path(vault_root: &Path, rel: &str, require_md: bool) -> Result<(), String> {
    let norm = validate_mcp_rel_path(rel, require_md)?;
    let canon_root = fs::canonicalize(vault_root)
        .map_err(|e| format!("Invalid vault root {}: {e}", vault_root.display()))?;

    let mut probe = canon_root;
    for seg in norm.split('/') {
        probe.push(seg);
        if let Ok(meta) = fs::symlink_metadata(&probe) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Access denied for symbolic link or junction: {rel}"
                ));
            }
        }
    }

    let canon_rel = vault::canonical_rel_path(vault_root, &norm)?;
    validate_mcp_rel_path(&canon_rel, require_md)?;
    if require_md {
        let target_path = vault::resolve_vault_path(vault_root, &canon_rel)?;
        if target_path.is_file() && !canon_rel.to_ascii_lowercase().ends_with(".md") {
            return Err(format!("Only Markdown (.md) notes can be accessed: {rel}"));
        }
    }
    Ok(())
}

fn validate_mcp_folder_arg(vault_root: &Path, folder: &str) -> Result<Option<String>, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() || trimmed == "/" || trimmed == "\\" {
        return Ok(None);
    }
    verify_mcp_canonical_path(vault_root, trimmed, false)?;
    vault::normalize_folder_filter(trimmed)
}

fn validate_mcp_note_ref_arg(vault_root: &Path, raw_ref: &str) -> Result<String, String> {
    let trimmed = raw_ref.trim();
    if trimmed.is_empty() {
        return Err("Missing required non-empty note reference".to_string());
    }
    verify_mcp_canonical_path(vault_root, trimmed, true)?;
    Ok(trimmed.to_string())
}

fn tools_definitions(read_only: bool) -> Value {
    let mut tools = vec![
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
            "description": "Walk 1-2 hops from a center note ordered by hop, edge citation weight, and seeded link authority, stopping cleanly within a token budget and returning resolve_block citation anchors.",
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
                        "description": "Token budget cap across center and returned neighbors (100-32000, default 2000).",
                        "minimum": 100,
                        "maximum": 32000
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
            "name": "get_vault_graph",
            "description": "Return a hub-capped overview of the vault link graph plus pre-indexed citation-weighted Louvain communities (topic labels, sizes, top hubs, and inter-community bridges). Use graph_neighborhood for local token-budgeted traversal.",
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
    ];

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

fn call_tool(vault_root: &Path, name: &str, args: &Value, options: McpOptions) -> Value {
    if options.read_only && matches!(name, "create_note" | "append_to_note") {
        return tool_err_text(
            "Write tools are disabled because Skillweaver MCP runs in read-only mode by default. Restart with --allow-writes to enable create_note and append_to_note.",
        );
    }

    match name {
        "list_notes" => {
            let folder = match args.get("folder").and_then(Value::as_str) {
                Some(raw) => match validate_mcp_folder_arg(vault_root, raw) {
                    Ok(opt) => opt,
                    Err(e) => return tool_err_text(&e),
                },
                None => None,
            };
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|n| n.clamp(1, 500) as usize)
                .unwrap_or(100);
            let cursor = args.get("cursor").and_then(Value::as_str);
            match vault::list_notes_paginated(vault_root, folder.as_deref(), limit, cursor) {
                Ok(page) => tool_ok_json(&json!(page)),
                Err(e) => tool_err_text(&e),
            }
        }
        "read_note" => {
            let Some(rel) = args.get("rel_path").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: rel_path");
            };
            let include_backlinks = args
                .get("include_backlinks")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let norm = match validate_mcp_rel_path(rel, true) {
                Ok(n) => n,
                Err(e) => return tool_err_text(&e),
            };

            let (resolved_rel, raw_md) = if norm.to_ascii_lowercase().ends_with(".md") {
                if let Err(e) = verify_mcp_canonical_path(vault_root, &norm, true) {
                    return tool_err_text(&e);
                }
                match vault::read_note(vault_root, &norm) {
                    Ok(content) => (norm, content),
                    Err(err) if err.is_not_found() => {
                        let found = match vault::resolve_link(vault_root, None, &norm) {
                            Ok(Some(found)) => found,
                            Ok(None) => return tool_err_text(&format!("Note not found: {rel}")),
                            Err(e) => return tool_err_text(&e),
                        };
                        if let Err(e) = verify_mcp_canonical_path(vault_root, &found, true) {
                            return tool_err_text(&e);
                        }
                        match vault::read_note(vault_root, &found) {
                            Ok(content) => (found, content),
                            Err(e) => return tool_err_text(&e.to_string()),
                        }
                    }
                    Err(err) => return tool_err_text(&err.to_string()),
                }
            } else {
                if let Err(e) = verify_mcp_canonical_path(vault_root, &norm, true) {
                    return tool_err_text(&e);
                }
                let found = match vault::resolve_link(vault_root, None, &norm) {
                    Ok(Some(found)) => found,
                    Ok(None) => return tool_err_text(&format!("Note not found: {rel}")),
                    Err(e) => return tool_err_text(&e),
                };
                if let Err(e) = verify_mcp_canonical_path(vault_root, &found, true) {
                    return tool_err_text(&e);
                }
                match vault::read_note(vault_root, &found) {
                    Ok(content) => (found, content),
                    Err(e) => return tool_err_text(&e.to_string()),
                }
            };

            let backlinks = if include_backlinks {
                vault::find_backlinks(vault_root, &resolved_rel).unwrap_or_default()
            } else {
                Vec::new()
            };
            let content_hash = vault::content_hash(&raw_md);
            let est_tokens =
                (raw_md.chars().count() / 4).max(usize::from(!raw_md.trim().is_empty()));
            tool_ok_json(&json!({
                "rel_path": resolved_rel,
                "content": raw_md,
                "content_hash": content_hash,
                "est_tokens": est_tokens,
                "backlinks": backlinks,
            }))
        }
        "get_note_outline" => {
            let Some(rel) = args.get("rel_path").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: rel_path");
            };
            let safe_ref = match validate_mcp_note_ref_arg(vault_root, rel) {
                Ok(r) => r,
                Err(e) => return tool_err_text(&e),
            };
            match vault::get_note_outline(vault_root, &safe_ref) {
                Ok(Some(outline)) => {
                    if let Err(e) = verify_mcp_canonical_path(vault_root, &outline.rel_path, true) {
                        return tool_err_text(&e);
                    }
                    tool_ok_json(&json!(outline))
                }
                Ok(None) => tool_err_text(&format!("Note not found: {rel}")),
                Err(e) => tool_err_text(&e),
            }
        }
        "search_vault" => {
            let Some(query) = args.get("query").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: query");
            };
            let max_files = args
                .get("max_files")
                .and_then(Value::as_u64)
                .map(|n| n.clamp(1, 20) as usize)
                .unwrap_or(8);
            let folder = match args.get("folder").and_then(Value::as_str) {
                Some(raw) => match validate_mcp_folder_arg(vault_root, raw) {
                    Ok(opt) => opt,
                    Err(e) => return tool_err_text(&e),
                },
                None => None,
            };
            let center = match args.get("center").and_then(Value::as_str) {
                Some(raw) if !raw.trim().is_empty() => {
                    match validate_mcp_note_ref_arg(vault_root, raw) {
                        Ok(c) => Some(c),
                        Err(e) => return tool_err_text(&e),
                    }
                }
                _ => None,
            };
            match vault::search_vault_with_options(
                vault_root,
                query,
                vault::SearchVaultOptions {
                    exclude_rel: None,
                    folder: folder.as_deref(),
                    center: center.as_deref(),
                    max_files,
                },
            ) {
                Ok(hits) => tool_ok_json(&json!({ "hits": hits })),
                Err(e) => tool_err_text(&e),
            }
        }
        "resolve_block" => {
            let Some(target_ref) = args.get("target_ref").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: target_ref");
            };
            let current_rel = args.get("current_rel").and_then(Value::as_str);
            if let Some(cr) = current_rel {
                if !cr.trim().is_empty() {
                    if let Err(e) = verify_mcp_canonical_path(vault_root, cr, true) {
                        return tool_err_text(&e);
                    }
                    match vault::normalize_rel_path(cr) {
                        Ok(norm_cr) if norm_cr.to_ascii_lowercase().ends_with(".md") => {}
                        Ok(_) => {
                            return tool_err_text(&format!(
                                "Only Markdown (.md) notes can be accessed: {cr}"
                            ));
                        }
                        Err(e) => return tool_err_text(&e),
                    }
                }
            }
            let page_part = target_ref.split('#').next().unwrap_or("").trim();
            if !page_part.is_empty() {
                if let Err(e) = verify_mcp_canonical_path(vault_root, page_part, true) {
                    return tool_err_text(&e);
                }
            }
            match vault::resolve_block_reference(vault_root, current_rel, target_ref) {
                Ok(Some(resolved)) => {
                    if let Err(e) = verify_mcp_canonical_path(vault_root, &resolved.rel_path, true)
                    {
                        return tool_err_text(&e);
                    }
                    if !resolved.rel_path.to_ascii_lowercase().ends_with(".md") {
                        return tool_err_text(&format!(
                            "Only Markdown (.md) notes can be accessed: {}",
                            resolved.rel_path
                        ));
                    }
                    tool_ok_json(&json!(resolved))
                }
                Ok(None) => tool_err_text(&format!("Reference not found: {target_ref}")),
                Err(e) => tool_err_text(&e),
            }
        }
        "graph_neighborhood" => {
            let Some(center) = args.get("center").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: center");
            };
            let safe_center = match validate_mcp_note_ref_arg(vault_root, center) {
                Ok(c) => c,
                Err(e) => return tool_err_text(&e),
            };
            let depth = args
                .get("depth")
                .and_then(Value::as_u64)
                .map(|d| d.clamp(1, 2) as u8)
                .unwrap_or(1);
            let max_tokens = args
                .get("max_tokens")
                .and_then(Value::as_u64)
                .map(|t| t.clamp(100, 32_000) as usize)
                .unwrap_or(2000);
            let max_nodes = args
                .get("max_nodes")
                .and_then(Value::as_u64)
                .map(|n| n.clamp(1, 100) as usize)
                .unwrap_or(24);
            match vault::build_graph_neighborhood(
                vault_root,
                &safe_center,
                depth,
                max_tokens,
                max_nodes,
            ) {
                Ok(Some(res)) => {
                    if let Err(e) =
                        verify_mcp_canonical_path(vault_root, &res.center.rel_path, true)
                    {
                        return tool_err_text(&e);
                    }
                    tool_ok_json(&json!(res))
                }
                Ok(None) => tool_err_text(&format!("Note not found in graph: {center}")),
                Err(e) => tool_err_text(&e),
            }
        }
        "get_vault_graph" => {
            let max_nodes = args
                .get("max_nodes")
                .and_then(Value::as_u64)
                .map(|n| n.clamp(1, 2000) as usize)
                .unwrap_or(200);
            match vault::build_vault_graph(vault_root) {
                Ok(graph) => {
                    let capped = vault::cap_vault_graph(graph, max_nodes);
                    let mut payload = json!(capped);
                    if capped.truncated {
                        if let Some(obj) = payload.as_object_mut() {
                            obj.insert(
                                "hint".to_string(),
                                Value::String(
                                    "Graph truncated to top hubs by centrality and degree. Use graph_neighborhood(center, depth, max_tokens) to walk local clusters inside a token budget."
                                        .to_string(),
                                ),
                            );
                        }
                    }
                    tool_ok_json(&payload)
                }
                Err(e) => tool_err_text(&e),
            }
        }
        "create_note" => {
            let Some(rel) = args.get("rel_path").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: rel_path");
            };
            let norm = match validate_mcp_rel_path(rel, true) {
                Ok(n) => n,
                Err(e) => return tool_err_text(&e),
            };
            if let Err(e) = verify_mcp_canonical_path(vault_root, &norm, true) {
                return tool_err_text(&e);
            }
            let content = args.get("content").and_then(Value::as_str).unwrap_or("");
            match vault::create_note(vault_root, &norm) {
                Ok(created) => {
                    if !content.is_empty() {
                        if let Err(e) = vault::write_note(vault_root, &created, content) {
                            return tool_err_text(&e);
                        }
                    }
                    tool_ok_json(&json!({
                        "created": created,
                        "bytes": content.len(),
                        "content_hash": vault::content_hash(content),
                    }))
                }
                Err(e) => tool_err_text(&e),
            }
        }
        "append_to_note" => {
            let Some(rel) = args.get("rel_path").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: rel_path");
            };
            let Some(addition) = args.get("content").and_then(Value::as_str) else {
                return tool_err_text("Missing required string argument: content");
            };
            let expected_hash = args
                .get("expected_hash")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let norm = match validate_mcp_rel_path(rel, true) {
                Ok(n) => n,
                Err(e) => return tool_err_text(&e),
            };
            if !norm.to_ascii_lowercase().ends_with(".md") {
                return tool_err_text(&format!(
                    "Only Markdown (.md) notes can be modified via MCP: {rel}"
                ));
            }
            if let Err(e) = verify_mcp_canonical_path(vault_root, &norm, true) {
                return tool_err_text(&e);
            }
            let existing = match vault::read_note(vault_root, &norm) {
                Ok(txt) => txt,
                Err(e) => return tool_err_text(&e.to_string()),
            };
            if let Some(expected) = expected_hash {
                let actual_hash = vault::content_hash(&existing);
                if actual_hash != expected {
                    return tool_err_text(
                        "Conflict: note was modified on disk since expected_hash was read. Re-read the note and retry.",
                    );
                }
            }
            let trimmed_addition = addition.trim_start_matches(['\r', '\n']);
            let next_content = if existing.trim().is_empty() {
                trimmed_addition.to_string()
            } else {
                format!(
                    "{}\n\n{}",
                    existing.trim_end_matches(['\r', '\n']),
                    trimmed_addition
                )
            };
            match vault::write_note(vault_root, &norm, &next_content) {
                Ok(()) => tool_ok_json(&json!({
                    "rel_path": norm,
                    "bytes": next_content.len(),
                    "content_hash": vault::content_hash(&next_content),
                })),
                Err(e) => tool_err_text(&e),
            }
        }
        _ => tool_err_text(&format!("Unknown tool: {name}")),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BoundedLine {
    Eof,
    Line(String),
    TooLarge,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<BoundedLine> {
    let mut bytes = Vec::new();
    let mut too_large = false;

    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            if bytes.is_empty() && !too_large {
                return Ok(BoundedLine::Eof);
            }
            break;
        }

        if let Some(nl_pos) = buf.iter().position(|&b| b == b'\n') {
            let take = &buf[..nl_pos];
            if !too_large {
                if bytes.len() + take.len() > max_bytes {
                    too_large = true;
                } else {
                    bytes.extend_from_slice(take);
                }
            }
            reader.consume(nl_pos + 1);
            break;
        } else {
            let chunk_len = buf.len();
            if !too_large {
                if bytes.len() + chunk_len > max_bytes {
                    too_large = true;
                    bytes.clear();
                } else {
                    bytes.extend_from_slice(buf);
                }
            }
            reader.consume(chunk_len);
        }
    }

    if too_large {
        return Ok(BoundedLine::TooLarge);
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    Ok(BoundedLine::Line(
        String::from_utf8_lossy(&bytes).into_owned(),
    ))
}

/// Processes a single JSON-RPC 2.0 request/notification line with configurable server options.
/// Returns `None` for notifications or blank lines (which must not emit a response).
pub fn handle_jsonrpc_line_with_options(
    vault_root: &Path,
    line: &str,
    options: McpOptions,
) -> Option<String> {
    if line.len() > MAX_JSONRPC_LINE_BYTES {
        return Some(jsonrpc_error(
            &Value::Null,
            -32600,
            "Invalid Request: payload exceeds 2 MiB limit",
        ));
    }

    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let req: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => {
            return Some(jsonrpc_error(
                &Value::Null,
                -32700,
                &format!("Parse error: {e}"),
            ))
        }
    };

    let Some(obj) = req.as_object() else {
        return Some(jsonrpc_error(
            &Value::Null,
            -32600,
            "Invalid Request: expected JSON object",
        ));
    };

    let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
    let id = obj.get("id").cloned();

    // JSON-RPC notifications have no id and expect no reply.
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let id = id.unwrap_or(Value::Null);

    if method.is_empty() {
        return Some(jsonrpc_error(
            &id,
            -32600,
            "Invalid Request: missing method",
        ));
    }

    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    let response = match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or(MCP_PROTOCOL_VERSION);
            let proto = if client_ver == MCP_PROTOCOL_VERSION {
                client_ver
            } else {
                MCP_PROTOCOL_VERSION
            };
            let instructions = if options.read_only {
                "Skillweaver local-first Markdown vault MCP server (read-only default). Recommended progressive walk: search_vault or list_notes -> get_note_outline -> graph_neighborhood (token-budgeted 1-2 hops) -> resolve_block (#Heading or #^block-id). Pass --allow-writes to enable create_note and append_to_note."
            } else {
                "Skillweaver local-first Markdown vault MCP server (--allow-writes enabled). Recommended progressive walk: search_vault or list_notes -> get_note_outline -> graph_neighborhood (token-budgeted 1-2 hops) -> resolve_block (#Heading or #^block-id), plus create_note and append_to_note."
            };
            jsonrpc_result(
                &id,
                &json!({
                    "protocolVersion": proto,
                    "capabilities": {
                        "tools": {
                            "listChanged": false
                        }
                    },
                    "serverInfo": {
                        "name": "skillweaver",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": instructions
                }),
            )
        }
        "ping" => jsonrpc_result(&id, &json!({})),
        "tools/list" => jsonrpc_result(
            &id,
            &json!({ "tools": tools_definitions(options.read_only) }),
        ),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(jsonrpc_error(
                    &id,
                    -32602,
                    "Invalid params: missing tool name",
                ));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            jsonrpc_result(&id, &call_tool(vault_root, name, &args, options))
        }
        _ => jsonrpc_error(&id, -32601, &format!("Method not found: {method}")),
    };

    Some(response)
}

/// Processes a single JSON-RPC 2.0 request/notification line for the Skillweaver MCP server.
/// Returns `None` for notifications or blank lines (which must not emit a response).
pub fn handle_jsonrpc_line(vault_root: &Path, line: &str) -> Option<String> {
    handle_jsonrpc_line_with_options(vault_root, line, McpOptions::default())
}

/// Runs the blocking newline-delimited MCP JSON-RPC 2.0 server over stdin/stdout.
pub fn run_stdio_with_options(vault_root: &Path, options: McpOptions) -> Result<(), String> {
    if !vault_root.is_dir() {
        return Err(format!(
            "Vault folder does not exist: {}",
            vault_root.display()
        ));
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut out = io::BufWriter::new(stdout.lock());

    loop {
        match read_bounded_line(&mut reader, MAX_JSONRPC_LINE_BYTES)
            .map_err(|e| format!("Failed reading stdin: {e}"))?
        {
            BoundedLine::Eof => break,
            BoundedLine::TooLarge => {
                let err = jsonrpc_error(
                    &Value::Null,
                    -32600,
                    "Invalid Request: payload exceeds 2 MiB limit",
                );
                writeln!(out, "{err}").map_err(|e| format!("Failed writing stdout: {e}"))?;
                out.flush()
                    .map_err(|e| format!("Failed flushing stdout: {e}"))?;
            }
            BoundedLine::Line(line) => {
                if let Some(reply) = handle_jsonrpc_line_with_options(vault_root, &line, options) {
                    writeln!(out, "{reply}").map_err(|e| format!("Failed writing stdout: {e}"))?;
                    out.flush()
                        .map_err(|e| format!("Failed flushing stdout: {e}"))?;
                }
            }
        }
    }

    Ok(())
}

/// Runs the blocking newline-delimited MCP JSON-RPC 2.0 server over stdin/stdout with default options.
pub fn run_stdio(vault_root: &Path) -> Result<(), String> {
    run_stdio_with_options(vault_root, McpOptions::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_vault(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_mcp_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn mcp_initialize_ping_and_notifications() {
        let root = temp_vault("init");
        let init_req = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#;
        let resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, init_req).unwrap()).unwrap();
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["serverInfo"]["name"], "skillweaver");
        assert_eq!(resp["result"]["protocolVersion"], MCP_PROTOCOL_VERSION);

        let notif = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        assert!(handle_jsonrpc_line(&root, notif).is_none());

        let ping = r#"{"jsonrpc":"2.0","id":"p1","method":"ping"}"#;
        let ping_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, ping).unwrap()).unwrap();
        assert_eq!(ping_resp["id"], "p1");
        assert!(ping_resp["result"].is_object());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_tools_list_exposes_all_nine_tools_when_writes_allowed() {
        let root = temp_vault("list");
        let opts = McpOptions { read_only: false };
        let req = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
        let resp: Value =
            serde_json::from_str(&handle_jsonrpc_line_with_options(&root, req, opts).unwrap())
                .unwrap();
        let names: Vec<&str> = resp["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "list_notes",
                "read_note",
                "get_note_outline",
                "search_vault",
                "resolve_block",
                "graph_neighborhood",
                "get_vault_graph",
                "create_note",
                "append_to_note"
            ]
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_tools_end_to_end_and_path_traversal_guard() {
        let root = temp_vault("e2e");
        let opts = McpOptions { read_only: false };

        let create_req = json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "create_note",
                "arguments": {
                    "rel_path": "notes/spec",
                    "content": "# Spec\n\nETL runs nightly. ^spec1\n\nSee [[hero]]."
                }
            }
        });
        let create_resp: Value = serde_json::from_str(
            &handle_jsonrpc_line_with_options(&root, &create_req.to_string(), opts).unwrap(),
        )
        .unwrap();
        assert_eq!(create_resp["result"]["isError"], false);

        let append_req = json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "append_to_note",
                "arguments": {
                    "rel_path": "notes/spec.md",
                    "content": "- [x] Added monitoring"
                }
            }
        });
        let append_resp: Value = serde_json::from_str(
            &handle_jsonrpc_line_with_options(&root, &append_req.to_string(), opts).unwrap(),
        )
        .unwrap();
        assert_eq!(append_resp["result"]["isError"], false);

        let read_req = json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "read_note",
                "arguments": { "rel_path": "spec" }
            }
        });
        let read_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, &read_req.to_string()).unwrap())
                .unwrap();
        let read_text = read_resp["result"]["content"][0]["text"].as_str().unwrap();
        assert!(read_text.contains("Added monitoring"));
        assert!(read_text.contains("content_hash"));

        let resolve_req = json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "resolve_block",
                "arguments": { "target_ref": "notes/spec#^spec1" }
            }
        });
        let resolve_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, &resolve_req.to_string()).unwrap())
                .unwrap();
        assert!(resolve_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("ETL runs nightly."));

        let graph_req = json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "tools/call",
            "params": { "name": "get_vault_graph", "arguments": {} }
        });
        let graph_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, &graph_req.to_string()).unwrap())
                .unwrap();
        assert!(graph_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("notes/spec.md"));
        assert!(graph_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("pagerank"));

        let escape_req = json!({
            "jsonrpc": "2.0",
            "id": 15,
            "method": "tools/call",
            "params": {
                "name": "read_note",
                "arguments": { "rel_path": "../../etc/passwd" }
            }
        });
        let escape_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, &escape_req.to_string()).unwrap())
                .unwrap();
        assert_eq!(escape_resp["result"]["isError"], true);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_blocks_dot_files_git_and_non_markdown_paths() {
        let root = temp_vault("sec_guard");
        let opts = McpOptions { read_only: false };
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git").join("config"), "secret").unwrap();
        fs::write(root.join(".env"), "TOKEN=abc").unwrap();
        fs::write(root.join("secrets.json"), "{}").unwrap();

        for (tool, rel) in [
            ("read_note", ".git/config"),
            ("read_note", ".env"),
            ("read_note", "secrets.json"),
            ("create_note", ".env"),
            ("create_note", "sub/.hidden.md"),
            ("create_note", "config.json"),
            ("append_to_note", ".git/config"),
            ("append_to_note", "secrets.json"),
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 99,
                "method": "tools/call",
                "params": {
                    "name": tool,
                    "arguments": {
                        "rel_path": rel,
                        "content": "ignored"
                    }
                }
            });
            let resp: Value = serde_json::from_str(
                &handle_jsonrpc_line_with_options(&root, &req.to_string(), opts).unwrap(),
            )
            .unwrap();
            assert_eq!(
                resp["result"]["isError"], true,
                "expected error for {tool}({rel})"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_defaults_to_read_only_and_blocks_write_tools() {
        let root = temp_vault("readonly");
        vault::create_note(&root, "existing").unwrap();
        vault::write_note(&root, "existing.md", "Original").unwrap();
        assert!(McpOptions::default().read_only);

        let init_req = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}"#;
        let init_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, init_req).unwrap()).unwrap();
        assert!(init_resp["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("read-only"));

        let list_req = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
        let list_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, list_req).unwrap()).unwrap();
        let names: Vec<&str> = list_resp["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            vec![
                "list_notes",
                "read_note",
                "get_note_outline",
                "search_vault",
                "resolve_block",
                "graph_neighborhood",
                "get_vault_graph"
            ]
        );

        for (tool, rel) in [
            ("create_note", "blocked.md"),
            ("append_to_note", "existing.md"),
        ] {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": tool,
                    "arguments": { "rel_path": rel, "content": "should not write" }
                }
            });
            let resp: Value =
                serde_json::from_str(&handle_jsonrpc_line(&root, &req.to_string()).unwrap())
                    .unwrap();
            assert_eq!(resp["result"]["isError"], true);
            assert!(resp["result"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("--allow-writes"));
        }

        assert!(!root.join("blocked.md").exists());
        assert_eq!(
            fs::read_to_string(root.join("existing.md")).unwrap(),
            "Original"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_append_to_note_enforces_expected_hash_concurrency() {
        let root = temp_vault("optimistic");
        let opts = McpOptions { read_only: false };
        vault::create_note(&root, "shared").unwrap();
        vault::write_note(&root, "shared.md", "Base content").unwrap();
        let h0 = vault::content_hash("Base content");

        // Stale hash is rejected without mutating disk
        let stale_req = json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {
                "name": "append_to_note",
                "arguments": {
                    "rel_path": "shared.md",
                    "content": "Appended",
                    "expected_hash": "0000000000000000"
                }
            }
        });
        let stale_resp: Value = serde_json::from_str(
            &handle_jsonrpc_line_with_options(&root, &stale_req.to_string(), opts).unwrap(),
        )
        .unwrap();
        assert_eq!(stale_resp["result"]["isError"], true);
        assert!(stale_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Conflict"));
        assert_eq!(
            fs::read_to_string(root.join("shared.md")).unwrap(),
            "Base content"
        );

        // Matching hash succeeds and returns updated content_hash
        let ok_req = json!({
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {
                "name": "append_to_note",
                "arguments": {
                    "rel_path": "shared.md",
                    "content": "Safe addition",
                    "expected_hash": h0
                }
            }
        });
        let ok_resp: Value = serde_json::from_str(
            &handle_jsonrpc_line_with_options(&root, &ok_req.to_string(), opts).unwrap(),
        )
        .unwrap();
        assert_eq!(ok_resp["result"]["isError"], false);
        let next_disk = fs::read_to_string(root.join("shared.md")).unwrap();
        assert!(next_disk.contains("Safe addition"));
        assert!(ok_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(&vault::content_hash(&next_disk)));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_jsonrpc_fuzz_malformed_and_bounded_lines() {
        let root = temp_vault("fuzz");

        // Malformed JSON, non-object, empty method, unknown method
        for (bad_line, expected_code) in [
            ("{not valid json", -32700),
            ("[1, 2, 3]", -32600),
            (r#"{"jsonrpc":"2.0","id":1}"#, -32600),
            (r#"{"jsonrpc":"2.0","id":2,"method":"unknown/op"}"#, -32601),
        ] {
            let resp: Value =
                serde_json::from_str(&handle_jsonrpc_line(&root, bad_line).unwrap()).unwrap();
            assert_eq!(resp["error"]["code"], expected_code);
        }

        // Oversized payload triggers clean -32600 error without panicking
        let huge = "x".repeat(MAX_JSONRPC_LINE_BYTES + 64);
        let huge_resp: Value =
            serde_json::from_str(&handle_jsonrpc_line(&root, &huge).unwrap()).unwrap();
        assert_eq!(huge_resp["error"]["code"], -32600);

        // Bounded reader rejects oversized line and resumes cleanly on next valid line
        let mut stream = Vec::new();
        stream.extend_from_slice(&[b'a'; 128]);
        stream.push(b'\n');
        stream.extend_from_slice(br#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#);
        stream.push(b'\n');
        let mut cursor = io::BufReader::new(stream.as_slice());
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::TooLarge
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::Line(r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#.to_string())
        );
        assert_eq!(
            read_bounded_line(&mut cursor, 64).unwrap(),
            BoundedLine::Eof
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mcp_adversarial_resolve_block_and_reparse_point_guards() {
        let root = temp_vault("adv_mcp");
        let opts = McpOptions { read_only: false };
        let outside = temp_vault("adv_outside");

        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git").join("config"), "git-secret").unwrap();
        fs::write(root.join(".git").join("secret.md"), "# Secret Git\n").unwrap();
        fs::write(root.join(".env"), "API_KEY=supersecret\n").unwrap();
        fs::write(root.join("secrets.json"), "{\"secret\":true}\n").unwrap();
        fs::write(outside.join("outside.md"), "# Outside\n\nSensitive\n").unwrap();

        let call_tool_json = |name: &str, args: Value| -> Value {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 777,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            });
            serde_json::from_str(
                &handle_jsonrpc_line_with_options(&root, &req.to_string(), opts).unwrap(),
            )
            .unwrap()
        };

        for bad_curr in [".env", ".git/config", "secrets.json", "../outside.md"] {
            let resp = call_tool_json(
                "resolve_block",
                json!({ "target_ref": "#", "current_rel": bad_curr }),
            );
            assert_eq!(
                resp["result"]["isError"], true,
                "resolve_block(#, current_rel={bad_curr}) must fail"
            );
        }

        let env_ref = call_tool_json("resolve_block", json!({ "target_ref": ".env#Top" }));
        assert_eq!(env_ref["result"]["isError"], true);

        #[cfg(windows)]
        {
            let junc_out = root.join("junc_out");
            let junc_git = root.join("junc_git");

            let out_ok = std::process::Command::new("cmd")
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
            let git_ok = std::process::Command::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    junc_git.to_str().unwrap(),
                    root.join(".git").to_str().unwrap(),
                ])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);

            if out_ok {
                for (tool, args) in [
                    ("read_note", json!({ "rel_path": "junc_out/outside.md" })),
                    (
                        "resolve_block",
                        json!({ "target_ref": "junc_out/outside#Outside" }),
                    ),
                    (
                        "create_note",
                        json!({ "rel_path": "junc_out/pwned.md", "content": "x" }),
                    ),
                    (
                        "append_to_note",
                        json!({ "rel_path": "junc_out/outside.md", "content": "x" }),
                    ),
                ] {
                    let resp = call_tool_json(tool, args);
                    assert_eq!(
                        resp["result"]["isError"], true,
                        "expected {tool} through external junction to be blocked"
                    );
                }
                assert!(!outside.join("pwned.md").exists());
            }

            if git_ok {
                for (tool, args) in [
                    ("read_note", json!({ "rel_path": "junc_git/secret.md" })),
                    (
                        "resolve_block",
                        json!({ "target_ref": "junc_git/secret#Secret Git" }),
                    ),
                    (
                        "create_note",
                        json!({ "rel_path": "junc_git/pwn.md", "content": "x" }),
                    ),
                    (
                        "append_to_note",
                        json!({ "rel_path": "junc_git/secret.md", "content": "x" }),
                    ),
                ] {
                    let resp = call_tool_json(tool, args);
                    assert_eq!(
                        resp["result"]["isError"], true,
                        "expected {tool} through intra-vault .git junction to be blocked"
                    );
                }
            }

            let symlink_path = root.join("innocent.md");
            if std::os::windows::fs::symlink_file(root.join(".env"), &symlink_path).is_ok() {
                let r1 = call_tool_json("read_note", json!({ "rel_path": "innocent.md" }));
                assert_eq!(r1["result"]["isError"], true);
                let r2 = call_tool_json("resolve_block", json!({ "target_ref": "innocent#Top" }));
                assert_eq!(r2["result"]["isError"], true);
                let _ = fs::remove_file(&symlink_path);
            }

            let _ = fs::remove_dir(&junc_out);
            let _ = fs::remove_dir(&junc_git);
        }

        for (tool, args) in [
            ("get_note_outline", json!({ "rel_path": ".env" })),
            (
                "get_note_outline",
                json!({ "rel_path": "../../etc/passwd" }),
            ),
            ("get_note_outline", json!({ "rel_path": "secrets.json" })),
            ("graph_neighborhood", json!({ "center": ".git/secret.md" })),
            ("graph_neighborhood", json!({ "center": "../outside.md" })),
            ("list_notes", json!({ "folder": ".git" })),
            ("list_notes", json!({ "folder": "CON" })),
            (
                "search_vault",
                json!({ "query": "secret", "folder": ".git" }),
            ),
            (
                "search_vault",
                json!({ "query": "secret", "center": ".env" }),
            ),
        ] {
            let resp = call_tool_json(tool, args);
            assert_eq!(
                resp["result"]["isError"], true,
                "expected {tool} adversarial input to be blocked"
            );
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn mcp_progressive_traversal_outline_neighborhood_and_defaults() {
        let root = temp_vault("prog_walk");
        vault::create_note(&root, "hub").unwrap();
        vault::create_note(&root, "sub/worker").unwrap();
        vault::write_note(
            &root,
            "hub.md",
            "# Hub Overview\nMain coordinator.\n\n## Workers\nDelegates to [[sub/worker]]. ^w100\n",
        )
        .unwrap();
        vault::write_note(
            &root,
            "sub/worker.md",
            "# Worker Spec\nRuns pipeline jobs.\n\n## Retries\nExponential backoff. ^ret1\n",
        )
        .unwrap();

        let call = |name: &str, args: Value| -> Value {
            let req = json!({
                "jsonrpc": "2.0",
                "id": 500,
                "method": "tools/call",
                "params": { "name": name, "arguments": args }
            });
            let outer: Value =
                serde_json::from_str(&handle_jsonrpc_line(&root, &req.to_string()).unwrap())
                    .unwrap();
            assert_eq!(
                outer["result"]["isError"], false,
                "tool {name} failed: {outer}"
            );
            serde_json::from_str(outer["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        };

        // 1. read_note defaults include_backlinks to false and includes est_tokens
        let read_worker = call("read_note", json!({ "rel_path": "sub/worker.md" }));
        assert_eq!(read_worker["backlinks"].as_array().unwrap().len(), 0);
        assert!(read_worker["est_tokens"].as_u64().unwrap() > 0);

        // 2. get_note_outline returns headings + anchored blocks without full body
        let outline = call("get_note_outline", json!({ "rel_path": "sub/worker" }));
        assert_eq!(outline["headings"].as_array().unwrap().len(), 2);
        assert_eq!(
            outline["anchored_blocks"][0]["target_ref"],
            "sub/worker#^ret1"
        );

        // 3. search_vault returns target_ref and supports folder filter
        let search = call(
            "search_vault",
            json!({ "query": "backoff", "folder": "sub", "center": "hub.md" }),
        );
        assert_eq!(search["hits"][0]["target_ref"], "sub/worker#^ret1");

        // 4. graph_neighborhood walks within token budget and includes link_anchors
        let nbr = call(
            "graph_neighborhood",
            json!({ "center": "hub.md", "depth": 1, "max_tokens": 1500 }),
        );
        assert_eq!(nbr["neighbors"][0]["rel_path"], "sub/worker.md");
        assert_eq!(
            nbr["neighbors"][0]["link_anchors"][0]["target_ref"],
            "hub#^w100"
        );

        // 5. get_vault_graph caps hubs when max_nodes=1 and preserves topic communities
        let capped = call("get_vault_graph", json!({ "max_nodes": 1 }));
        assert_eq!(capped["nodes"].as_array().unwrap().len(), 1);
        assert_eq!(capped["total_nodes"], 2);
        assert_eq!(capped["truncated"], true);
        assert!(!capped["communities"].as_array().unwrap().is_empty());
        assert!(!capped["communities"][0]["top_hubs"]
            .as_array()
            .unwrap()
            .is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
