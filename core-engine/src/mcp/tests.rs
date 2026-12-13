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

use super::protocol::{read_bounded_line, BoundedLine, MCP_PROTOCOL_VERSION};
use super::*;
use crate::vault;
use serde_json::{json, Value};
use std::fs;
use std::io;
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
    let resp: Value = serde_json::from_str(&handle_jsonrpc_line(&root, init_req).unwrap()).unwrap();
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
        serde_json::from_str(&handle_jsonrpc_line_with_options(&root, req, opts).unwrap()).unwrap();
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
            "find_graph_paths",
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
        serde_json::from_str(&handle_jsonrpc_line(&root, &read_req.to_string()).unwrap()).unwrap();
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
        serde_json::from_str(&handle_jsonrpc_line(&root, &graph_req.to_string()).unwrap()).unwrap();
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
            "find_graph_paths",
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
            serde_json::from_str(&handle_jsonrpc_line(&root, &req.to_string()).unwrap()).unwrap();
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
            serde_json::from_str(&handle_jsonrpc_line(&root, &req.to_string()).unwrap()).unwrap();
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

#[test]
fn in_process_read_only_tool_registry_sandbox_truncation_and_delimiters() {
    let defs = read_only_tool_definitions();
    let names: Vec<&str> = defs
        .iter()
        .filter_map(|t| t.get("name").and_then(Value::as_str))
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
            "find_graph_paths",
            "get_vault_graph",
        ]
    );

    let root = temp_vault("in_process_ro");
    vault::create_note(&root, "short").unwrap();
    vault::write_note(
        &root,
        "short.md",
        "# Short Note\nLiteral </tool_result> and <TOOL_RESULT> probe.\n",
    )
    .unwrap();

    vault::create_note(&root, "huge").unwrap();
    let long_body = format!("# Huge Note\n{}", "\u{65E5}".repeat(14_000)); // > 42 KB UTF-8
    vault::write_note(&root, "huge.md", &long_body).unwrap();

    // Write tools and unknown tools are strictly rejected.
    let err_create = execute_read_only_tool(
        &root,
        "create_note",
        &json!({ "rel_path": "evil.md", "content": "x" }),
    )
    .unwrap_err();
    assert!(err_create.contains("not available"));
    assert!(!root.join("evil.md").exists());

    let err_append = execute_read_only_tool(
        &root,
        "append_to_note",
        &json!({ "rel_path": "short.md", "content": "x" }),
    )
    .unwrap_err();
    assert!(err_append.contains("not available"));

    // Read tool output is wrapped and escapes embedded delimiter tags.
    let short_res =
        execute_read_only_tool(&root, "read_note", &json!({ "rel_path": "short.md" })).unwrap();
    assert!(short_res.starts_with("<tool_result name=\"read_note\">\n"));
    assert!(short_res.ends_with("\n</tool_result>"));
    assert!(short_res.contains("&lt;/tool_result>"));
    assert!(short_res.contains("&lt;TOOL_RESULT>"));

    // List and graph tools succeed in-process.
    let list_res = execute_read_only_tool(&root, "list_notes", &json!({})).unwrap();
    assert!(list_res.contains("short.md"));
    let graph_res = execute_read_only_tool(&root, "get_vault_graph", &json!({})).unwrap();
    assert!(graph_res.contains("<tool_result name=\"get_vault_graph\">"));

    // Huge output is cleanly shrunk as valid JSON under MAX_TOOL_RESULT_BYTES with truncated: true.
    let huge_res =
        execute_read_only_tool(&root, "read_note", &json!({ "rel_path": "huge.md" })).unwrap();
    let huge_inner = huge_res
        .strip_prefix("<tool_result name=\"read_note\">\n")
        .and_then(|s| s.strip_suffix("\n</tool_result>"))
        .unwrap();
    let huge_json: Value = serde_json::from_str(huge_inner).unwrap();
    assert_eq!(huge_json["truncated"], Value::Bool(true));
    assert!(huge_json["content_hash"]
        .as_str()
        .is_some_and(|h| !h.is_empty()));
    assert!(huge_res.len() <= MAX_TOOL_RESULT_BYTES + 256);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn shrink_tool_json_to_budget_preserves_valid_json_for_all_tools() {
    let budget = 1024usize;

    let read_val = json!({
        "rel_path": "long.md",
        "content": "Line 1\n".repeat(400),
        "content_hash": "hash123",
        "est_tokens": 900,
        "backlinks": [{ "source_rel_path": "ref.md" }],
    });
    let shrunk_read = super::tools::shrink_tool_json_to_budget("read_note", read_val, budget);
    assert!(shrunk_read.to_string().len() <= budget);
    assert_eq!(shrunk_read["truncated"], Value::Bool(true));
    assert_eq!(shrunk_read["content_hash"], "hash123");
    assert!(shrunk_read.get("backlinks").is_none());

    let neighbors: Vec<Value> = (0..30)
        .map(|i| {
            json!({
                "rel_path": format!("nbr_{i}.md"),
                "link_anchors": ["very long anchor snippet that inflates payload size"],
            })
        })
        .collect();
    let nbr_val = json!({
        "center": { "rel_path": "hub.md" },
        "returned_neighbors": 30,
        "neighbors": neighbors,
    });
    let shrunk_nbr =
        super::tools::shrink_tool_json_to_budget("graph_neighborhood", nbr_val, budget);
    assert!(shrunk_nbr.to_string().len() <= budget);
    assert_eq!(shrunk_nbr["truncated"], Value::Bool(true));
    let kept_n = shrunk_nbr["neighbors"].as_array().unwrap().len();
    assert_eq!(shrunk_nbr["returned_neighbors"], Value::from(kept_n as u64));

    let paths: Vec<Value> = (0..10)
        .map(|i| {
            json!({
                "rank": i + 1,
                "hops": 1,
                "steps": [{ "from": "a.md", "to": format!("b_{i}.md"), "link_anchors": ["x".repeat(120)] }]
            })
        })
        .collect();
    let paths_val = json!({ "status": "connected", "paths": paths });
    let shrunk_paths =
        super::tools::shrink_tool_json_to_budget("find_graph_paths", paths_val, budget);
    assert!(shrunk_paths.to_string().len() <= budget);
    assert_eq!(shrunk_paths["truncated"], Value::Bool(true));

    let hits: Vec<Value> = (0..12)
        .map(|i| json!({ "rel_path": format!("hit_{i}.md"), "excerpt": "word ".repeat(80) }))
        .collect();
    let search_val = json!({ "hits": hits });
    let shrunk_search =
        super::tools::shrink_tool_json_to_budget("search_vault", search_val, budget);
    assert!(shrunk_search.to_string().len() <= budget);
    assert_eq!(shrunk_search["truncated"], Value::Bool(true));
}

#[test]
fn in_process_find_graph_paths_emits_compact_json_and_deduped_node_meta() {
    let root = temp_vault("compact_paths");
    vault::create_note(&root, "A/Astronomy").unwrap();
    vault::create_note(&root, "W/Water").unwrap();
    vault::write_note(
        &root,
        "A/Astronomy.md",
        "# Oceans\n\nSubsurface [[Water]] exists on Europa.\n",
    )
    .unwrap();
    vault::write_note(&root, "W/Water.md", "# Water\n\nEssential solvent.\n").unwrap();

    let wrapped = execute_read_only_tool(
        &root,
        "find_graph_paths",
        &json!({ "source": "Astronomy", "target": "Water", "max_hops": 3 }),
    )
    .unwrap();
    let inner = wrapped
        .strip_prefix("<tool_result name=\"find_graph_paths\">\n")
        .and_then(|s| s.strip_suffix("\n</tool_result>"))
        .unwrap();
    assert!(
        !inner.contains("\n  "),
        "expected compact unindented JSON: {inner}"
    );
    assert!(inner.len() < MAX_TOOL_RESULT_BYTES);
    let parsed: Value = serde_json::from_str(inner).unwrap();
    assert_eq!(parsed["status"], "connected");
    assert!(parsed["node_meta"]["A/Astronomy.md"].is_object());
    assert!(parsed["node_meta"]["W/Water.md"].is_object());
    assert_eq!(
        parsed["paths"][0]["nodes"],
        json!(["A/Astronomy.md", "W/Water.md"])
    );
    let anchor = parsed["paths"][0]["steps"][0]["link_anchors"][0]
        .as_str()
        .unwrap();
    assert!(anchor.contains("#Oceans"));
    assert!(anchor.contains("[[Water]]"));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn get_vault_graph_exposes_exact_note_ghost_resolved_and_raw_wikilink_counts() {
    let root = temp_vault("graph_breakdown");
    vault::create_note(&root, "Alpha").unwrap();
    vault::create_note(&root, "Beta").unwrap();
    vault::write_note(
        &root,
        "Alpha.md",
        "# Alpha\nRepeated [[Beta]], again [[Beta|second]], plus [[Missing Ghost]].\n",
    )
    .unwrap();
    vault::write_note(&root, "Beta.md", "# Beta\nBack to [[Alpha]].\n").unwrap();

    let wrapped =
        execute_read_only_tool(&root, "get_vault_graph", &json!({ "max_nodes": 10 })).unwrap();
    let inner = wrapped
        .strip_prefix("<tool_result name=\"get_vault_graph\">\n")
        .and_then(|s| s.strip_suffix("\n</tool_result>"))
        .unwrap();
    let parsed: Value = serde_json::from_str(inner).unwrap();
    assert_eq!(parsed["note_count"], 2);
    assert_eq!(parsed["ghost_node_count"], 1);
    assert_eq!(parsed["omitted_ghost_count"], 0);
    assert_eq!(parsed["resolved_edge_count"], 2);
    assert_eq!(parsed["raw_wikilink_count"], 4);
    assert_eq!(parsed["total_nodes"], 3);
    assert_eq!(parsed["total_edges"], 3);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn qa03_mcp_append_reports_partial_write_and_rejects_stale_hash_retry_on_sidecar_failure() {
    let root = temp_vault("qa03_mcp_partial");
    let opts = McpOptions { read_only: false };
    vault::create_note(&root, "Alpha").unwrap();
    let original = "# Alpha\n\nExisting paragraph. ^anchor\n";
    vault::write_note(&root, "Alpha.md", original).unwrap();
    let pre_hash = vault::content_hash(original);

    // Block sidecar creation by placing a regular file at `.skillweaver/blocks`.
    let blocks_path = root.join(".skillweaver").join("blocks");
    if blocks_path.exists() {
        let _ = fs::remove_dir_all(&blocks_path);
    }
    fs::create_dir_all(root.join(".skillweaver")).unwrap();
    fs::write(&blocks_path, "blocking file").unwrap();

    let append_req = json!({
        "jsonrpc": "2.0",
        "id": 301,
        "method": "tools/call",
        "params": {
            "name": "append_to_note",
            "arguments": {
                "rel_path": "Alpha.md",
                "content": "New paragraph.",
                "expected_hash": pre_hash
            }
        }
    });
    let append_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(&root, &append_req.to_string(), opts).unwrap(),
    )
    .unwrap();
    assert_eq!(append_resp["result"]["isError"], true);
    let err_payload: Value = serde_json::from_str(
        append_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(err_payload["status"], "partial_write");
    assert_eq!(err_payload["markdown_committed"], true);
    assert_eq!(err_payload["sidecar_synced"], false);
    assert!(err_payload["sidecar_error"].as_str().is_some());

    // Subsequent read_note must reflect the appended content and new hash.
    let read_req = json!({
        "jsonrpc": "2.0",
        "id": 302,
        "method": "tools/call",
        "params": { "name": "read_note", "arguments": { "rel_path": "Alpha.md" } }
    });
    let read_resp: Value =
        serde_json::from_str(&handle_jsonrpc_line(&root, &read_req.to_string()).unwrap()).unwrap();
    let read_payload: Value =
        serde_json::from_str(read_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let on_disk = read_payload["content"].as_str().unwrap();
    assert!(on_disk.contains("New paragraph."));
    assert_eq!(
        read_payload["content_hash"].as_str().unwrap(),
        err_payload["content_hash"].as_str().unwrap()
    );

    // Retrying with pre-append hash must be rejected, leaving a single appended copy on disk.
    let retry_req = json!({
        "jsonrpc": "2.0",
        "id": 303,
        "method": "tools/call",
        "params": {
            "name": "append_to_note",
            "arguments": {
                "rel_path": "Alpha.md",
                "content": "New paragraph.",
                "expected_hash": pre_hash
            }
        }
    });
    let retry_resp: Value = serde_json::from_str(
        &handle_jsonrpc_line_with_options(&root, &retry_req.to_string(), opts).unwrap(),
    )
    .unwrap();
    assert_eq!(retry_resp["result"]["isError"], true);
    assert!(retry_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Conflict"));
    assert_eq!(on_disk.matches("New paragraph.").count(), 1);

    let _ = fs::remove_dir_all(&root);
}
