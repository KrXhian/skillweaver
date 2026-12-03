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

use super::schema::tools_definitions;
use super::tools::call_tool;
use super::{McpOptions, MAX_JSONRPC_LINE_BYTES};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::path::Path;

pub(super) const MCP_PROTOCOL_VERSION: &str = "2024-11-05";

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

#[derive(Debug, PartialEq, Eq)]
pub(super) enum BoundedLine {
    Eof,
    Line(String),
    TooLarge,
}

pub(super) fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<BoundedLine> {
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
