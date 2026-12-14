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

use super::McpOptions;
use crate::vault;
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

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
    let text = serde_json::to_string(val).unwrap_or_else(|_| val.to_string());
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

fn tool_err_json(val: &Value) -> Value {
    let text = serde_json::to_string(val).unwrap_or_else(|_| val.to_string());
    tool_err_text(&text)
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

fn tool_list_notes(vault_root: &Path, args: &Value) -> Value {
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

fn tool_read_note(vault_root: &Path, args: &Value) -> Value {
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
    let est_tokens = (raw_md.chars().count() / 4).max(usize::from(!raw_md.trim().is_empty()));
    tool_ok_json(&json!({
        "rel_path": resolved_rel,
        "content": raw_md,
        "content_hash": content_hash,
        "est_tokens": est_tokens,
        "backlinks": backlinks,
    }))
}

fn tool_get_note_outline(vault_root: &Path, args: &Value) -> Value {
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

fn tool_search_vault(vault_root: &Path, args: &Value) -> Value {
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
        Some(raw) if !raw.trim().is_empty() => match validate_mcp_note_ref_arg(vault_root, raw) {
            Ok(c) => Some(c),
            Err(e) => return tool_err_text(&e),
        },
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

fn tool_resolve_block(vault_root: &Path, args: &Value) -> Value {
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
            if let Err(e) = verify_mcp_canonical_path(vault_root, &resolved.rel_path, true) {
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

fn tool_graph_neighborhood(vault_root: &Path, args: &Value) -> Value {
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
        .unwrap_or(12_000);
    let max_nodes = args
        .get("max_nodes")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 100) as usize)
        .unwrap_or(24);
    let direction = args
        .get("direction_filter")
        .and_then(Value::as_str)
        .unwrap_or("all");
    let cursor = args.get("cursor").and_then(Value::as_str);
    match vault::build_graph_neighborhood_page(
        vault_root,
        &safe_center,
        depth,
        max_tokens,
        max_nodes,
        direction,
        cursor,
    ) {
        Ok(Some(res)) => {
            if let Err(e) = verify_mcp_canonical_path(vault_root, &res.center.rel_path, true) {
                return tool_err_text(&e);
            }
            tool_ok_json(&json!(res))
        }
        Ok(None) => tool_err_text(&format!("Note not found in graph: {center}")),
        Err(e) => tool_err_text(&e),
    }
}

fn tool_find_graph_paths(vault_root: &Path, args: &Value) -> Value {
    let Some(source) = args.get("source").and_then(Value::as_str) else {
        return tool_err_text("Missing required string argument: source");
    };
    let Some(target) = args.get("target").and_then(Value::as_str) else {
        return tool_err_text("Missing required string argument: target");
    };
    let safe_source = match validate_mcp_note_ref_arg(vault_root, source) {
        Ok(value) => value,
        Err(e) => return tool_err_text(&e),
    };
    let safe_target = match validate_mcp_note_ref_arg(vault_root, target) {
        Ok(value) => value,
        Err(e) => return tool_err_text(&e),
    };
    let max_hops = args
        .get("max_hops")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 6) as u8)
        .unwrap_or(4);
    let max_paths = args
        .get("max_paths")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 10) as usize)
        .unwrap_or(5);
    let directed = args
        .get("directed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    match vault::find_graph_paths(
        vault_root,
        &safe_source,
        &safe_target,
        max_hops,
        max_paths,
        directed,
    ) {
        Ok(result) => tool_ok_json(&serde_json::json!(result)),
        Err(e) => tool_err_text(&e),
    }
}

fn tool_get_vault_graph(vault_root: &Path, args: &Value) -> Value {
    let max_nodes = args
        .get("max_nodes")
        .and_then(Value::as_u64)
        .map(|n| n.clamp(1, 2000) as usize)
        .unwrap_or(200);
    match vault::build_capped_vault_graph(vault_root, max_nodes) {
        Ok(capped) => {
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

fn tool_create_note(vault_root: &Path, args: &Value) -> Value {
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
    match vault::create_note_with_content(vault_root, &norm, content) {
        Ok(outcome) => {
            if let Some(sidecar_err) = outcome.sidecar_error {
                let mut payload = json!({
                    "status": "partial_write",
                    "created": outcome.rel_path,
                    "bytes": content.len(),
                    "content_hash": outcome.content_hash,
                    "markdown_committed": true,
                    "sidecar_synced": false,
                    "sidecar_error": sidecar_err,
                    "warning": "Markdown note was created and committed to disk, but syncing the block anchor sidecar failed. Re-read the note before modifying it.",
                });
                if let Some(pub_warn) = outcome.publish_warning {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("publish_warning".to_string(), Value::String(pub_warn));
                    }
                }
                return tool_err_json(&payload);
            }
            let mut payload = json!({
                "created": outcome.rel_path,
                "bytes": content.len(),
                "content_hash": outcome.content_hash,
            });
            if let Some(pub_warn) = outcome.publish_warning {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("publish_warning".to_string(), Value::String(pub_warn));
                }
            }
            tool_ok_json(&payload)
        }
        Err(e) => tool_err_text(&e),
    }
}

fn tool_append_to_note(vault_root: &Path, args: &Value) -> Value {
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
    match vault::append_to_note_with_history(vault_root, &norm, addition, expected_hash) {
        Ok(vault::AppendNoteOutcome::Conflict) => tool_err_text(
            "Conflict: note was modified on disk since expected_hash was read. Re-read the note and retry.",
        ),
        Ok(vault::AppendNoteOutcome::Appended {
            rel_path,
            bytes,
            content_hash,
            sidecar_error,
            publish_warning,
            history_warning,
        }) => {
            if let Some(sidecar_err) = sidecar_error {
                let mut payload = json!({
                    "status": "partial_write",
                    "rel_path": rel_path,
                    "bytes": bytes,
                    "content_hash": content_hash,
                    "markdown_committed": true,
                    "sidecar_synced": false,
                    "sidecar_error": sidecar_err,
                    "warning": "Appended Markdown was committed to disk, but syncing the block anchor sidecar failed. Subsequent reads reflect the appended content and new content_hash; re-read before retrying.",
                });
                if let Some(obj) = payload.as_object_mut() {
                    if let Some(w) = publish_warning {
                        obj.insert("publish_warning".to_string(), Value::String(w));
                    }
                    if let Some(w) = history_warning {
                        obj.insert("history_warning".to_string(), Value::String(w));
                    }
                }
                return tool_err_json(&payload);
            }
            let mut payload = json!({
                "rel_path": rel_path,
                "bytes": bytes,
                "content_hash": content_hash,
            });
            if let Some(obj) = payload.as_object_mut() {
                if let Some(w) = publish_warning {
                    obj.insert("publish_warning".to_string(), Value::String(w));
                }
                if let Some(w) = history_warning {
                    obj.insert("history_warning".to_string(), Value::String(w));
                }
            }
            tool_ok_json(&payload)
        }
        Err(e) => tool_err_text(&e),
    }
}

/// Maximum UTF-8 byte length returned to the in-process AI tool loop per tool call.
pub const MAX_TOOL_RESULT_BYTES: usize = 32_768;

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

fn escaped_json_len(val: &Value) -> usize {
    escape_tool_result_delimiters(&val.to_string()).len()
}

fn clip_utf8_line_boundary(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    let head = &s[..end];
    if let Some(nl) = head.rfind('\n') {
        if nl > end / 4 {
            return head[..nl].to_string();
        }
    }
    head.to_string()
}

fn clip_utf8_chars(s: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = s.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}...")
    } else {
        taken
    }
}

/// Structurally shrinks a serialized tool JSON payload to fit within `max_bytes`
/// without ever slicing JSON syntax mid-string.
pub(crate) fn shrink_tool_json_to_budget(
    tool_name: &str,
    mut val: Value,
    max_bytes: usize,
) -> Value {
    if escaped_json_len(&val) <= max_bytes {
        return val;
    }

    if let Some(obj) = val.as_object_mut() {
        if obj.remove("backlinks").is_some() && escaped_json_len(&val) <= max_bytes {
            return val;
        }
    }

    if let Some(obj) = val.as_object_mut() {
        obj.insert("truncated".to_string(), Value::Bool(true));
    }

    match tool_name {
        "read_note" => {
            for _ in 0..8 {
                let len_now = escaped_json_len(&val);
                if len_now <= max_bytes {
                    break;
                }
                let excess = len_now - max_bytes;
                let Some(cur) = val
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                else {
                    break;
                };
                if cur.is_empty() {
                    break;
                }
                let budget = cur.len().saturating_sub(excess + 64);
                let next = clip_utf8_line_boundary(&cur, budget);
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("content".to_string(), Value::String(next));
                }
            }
        }
        "graph_neighborhood" => {
            if let Some(neighbors) = val.get_mut("neighbors").and_then(Value::as_array_mut) {
                for item in neighbors.iter_mut() {
                    if let Some(obj) = item.as_object_mut() {
                        obj.remove("link_anchors");
                    }
                }
            }
            while escaped_json_len(&val) > max_bytes {
                let empty_after = {
                    let Some(neighbors) = val.get_mut("neighbors").and_then(Value::as_array_mut)
                    else {
                        break;
                    };
                    if neighbors.pop().is_none() {
                        break;
                    }
                    neighbors.len()
                };
                if let Some(obj) = val.as_object_mut() {
                    if obj.contains_key("returned_neighbors") {
                        obj.insert(
                            "returned_neighbors".to_string(),
                            Value::from(empty_after as u64),
                        );
                    }
                }
            }
        }
        "find_graph_paths" => {
            if let Some(paths) = val.get_mut("paths").and_then(Value::as_array_mut) {
                for path in paths.iter_mut() {
                    if let Some(steps) = path.get_mut("steps").and_then(Value::as_array_mut) {
                        for step in steps.iter_mut() {
                            if let Some(obj) = step.as_object_mut() {
                                obj.remove("link_anchors");
                            }
                        }
                    }
                }
            }
            while escaped_json_len(&val) > max_bytes {
                let remaining_nodes: Option<Vec<String>> = {
                    let Some(paths) = val.get_mut("paths").and_then(Value::as_array_mut) else {
                        break;
                    };
                    if paths.pop().is_none() {
                        break;
                    }
                    Some(
                        paths
                            .iter()
                            .filter_map(|p| p.get("nodes").and_then(Value::as_array))
                            .flat_map(|arr| {
                                arr.iter().filter_map(Value::as_str).map(str::to_string)
                            })
                            .collect(),
                    )
                };
                if let Some(active) = remaining_nodes {
                    if let Some(meta) = val.get_mut("node_meta").and_then(Value::as_object_mut) {
                        meta.retain(|k, _| active.iter().any(|n| n == k));
                    }
                }
            }
        }
        "search_vault" => {
            for cap in [240usize, 100, 0] {
                if escaped_json_len(&val) <= max_bytes {
                    break;
                }
                if let Some(hits) = val.get_mut("hits").and_then(Value::as_array_mut) {
                    for hit in hits.iter_mut() {
                        if let Some(excerpt) = hit.get("excerpt").and_then(Value::as_str) {
                            let clipped = clip_utf8_chars(excerpt, cap);
                            if let Some(obj) = hit.as_object_mut() {
                                obj.insert("excerpt".to_string(), Value::String(clipped));
                            }
                        }
                    }
                }
            }
            while escaped_json_len(&val) > max_bytes {
                let Some(hits) = val.get_mut("hits").and_then(Value::as_array_mut) else {
                    break;
                };
                if hits.pop().is_none() {
                    break;
                }
            }
        }
        _ => {
            for key in [
                "edges",
                "nodes",
                "notes",
                "communities",
                "hits",
                "paths",
                "neighbors",
            ] {
                while escaped_json_len(&val) > max_bytes {
                    let Some(arr) = val.get_mut(key).and_then(Value::as_array_mut) else {
                        break;
                    };
                    if arr.pop().is_none() {
                        break;
                    }
                }
            }
        }
    }

    val
}

fn escape_tool_result_delimiters(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;

    while cursor < text.len() {
        let rest_lower = &lower[cursor..];
        let next_open = rest_lower.find("<tool_result");
        let next_close = rest_lower.find("</tool_result");
        let rel_pos = match (next_open, next_close) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        let Some(pos) = rel_pos else {
            out.push_str(&text[cursor..]);
            break;
        };
        let abs_pos = cursor + pos;
        out.push_str(&text[cursor..abs_pos]);
        out.push_str("&lt;");
        cursor = abs_pos + 1;
    }

    out
}

/// Executes one of the 8 read-only vault/graph tools in-process for the AI assistant,
/// capping output size and wrapping it in `<tool_result>` delimiters.
pub fn execute_read_only_tool(
    vault_root: &Path,
    name: &str,
    args: &Value,
) -> Result<String, String> {
    let allowed = matches!(
        name,
        "list_notes"
            | "read_note"
            | "get_note_outline"
            | "search_vault"
            | "resolve_block"
            | "graph_neighborhood"
            | "find_graph_paths"
            | "get_vault_graph"
    );
    if !allowed {
        return Err(format!(
            "Tool '{name}' is not available in read-only vault tools mode"
        ));
    }

    let resp = call_tool(vault_root, name, args, McpOptions { read_only: true });
    let is_error = resp
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = resp
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");

    if is_error {
        return Err(if text.is_empty() {
            format!("Tool '{name}' failed")
        } else {
            text.to_string()
        });
    }

    let escaped = if let Ok(val) = serde_json::from_str::<Value>(text) {
        let compact_escaped = escape_tool_result_delimiters(&val.to_string());
        if compact_escaped.len() <= MAX_TOOL_RESULT_BYTES {
            compact_escaped
        } else {
            let shrunk = shrink_tool_json_to_budget(name, val, MAX_TOOL_RESULT_BYTES);
            escape_tool_result_delimiters(&shrunk.to_string())
        }
    } else {
        let (capped, truncated) = truncate_utf8_bytes(text, MAX_TOOL_RESULT_BYTES);
        let esc = escape_tool_result_delimiters(capped);
        if truncated {
            format!(
                "{esc}\n... [truncated: tool output exceeded {MAX_TOOL_RESULT_BYTES} bytes; narrow your query, max_nodes, or use get_note_outline + resolve_block]"
            )
        } else {
            esc
        }
    };

    Ok(format!(
        "<tool_result name=\"{name}\">\n{escaped}\n</tool_result>"
    ))
}

pub(super) fn call_tool(vault_root: &Path, name: &str, args: &Value, options: McpOptions) -> Value {
    if options.read_only && matches!(name, "create_note" | "append_to_note") {
        return tool_err_text(
            "Write tools are disabled because Skillweaver MCP runs in read-only mode by default. Restart with --allow-writes to enable create_note and append_to_note.",
        );
    }

    match name {
        "list_notes" => tool_list_notes(vault_root, args),
        "read_note" => tool_read_note(vault_root, args),
        "get_note_outline" => tool_get_note_outline(vault_root, args),
        "search_vault" => tool_search_vault(vault_root, args),
        "resolve_block" => tool_resolve_block(vault_root, args),
        "graph_neighborhood" => tool_graph_neighborhood(vault_root, args),
        "find_graph_paths" => tool_find_graph_paths(vault_root, args),
        "get_vault_graph" => tool_get_vault_graph(vault_root, args),
        "create_note" => tool_create_note(vault_root, args),
        "append_to_note" => tool_append_to_note(vault_root, args),
        _ => tool_err_text(&format!("Unknown tool: {name}")),
    }
}
