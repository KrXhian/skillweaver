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

use super::*;
use crate::ai::sse_tools::SseTurnAccumulator;
use crate::ai::stream::AiChatMessage;
use serde_json::{json, Value};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

fn sample_req(enable_vault_tools: bool) -> AiChatRequest {
    AiChatRequest {
        request_id: "req-tools-1".into(),
        system_prompt: "You are helpful.".into(),
        stable_context: Some("Vault context".into()),
        messages: vec![AiChatMessage {
            role: "user".into(),
            content: "Summarize the graph.".into(),
        }],
        enable_vault_tools,
        enable_web_search: false,
        context_paths: Vec::new(),
        open_note: None,
    }
}

fn has_key_recursive(val: &Value, needle: &str) -> bool {
    match val {
        Value::Object(map) => {
            if map.contains_key(needle) {
                return true;
            }
            map.values().any(|v| has_key_recursive(v, needle))
        }
        Value::Array(arr) => arr.iter().any(|v| has_key_recursive(v, needle)),
        _ => false,
    }
}

#[test]
fn provider_tool_request_builders_attach_read_only_tools_per_protocol() {
    let req_with = sample_req(true);
    let req_without = sample_req(false);

    // Gemini: functionDeclarations without additionalProperties
    let gem_prefs = AiPrefs {
        provider: "gemini".into(),
        api_key: "AIzaTest".into(),
        model: "gemini-2.5-flash".into(),
        ..AiPrefs::default()
    };
    let gem = ProviderConversation::new(&gem_prefs, &req_with, true, false).unwrap();
    let decls = gem.body["tools"][0]["functionDeclarations"]
        .as_array()
        .unwrap();
    assert_eq!(decls.len(), 8);
    assert!(!has_key_recursive(
        &gem.body["tools"],
        "additionalProperties"
    ));
    assert!(!decls.iter().any(|d| d["name"] == "create_note"));

    let gem_off = ProviderConversation::new(&gem_prefs, &req_without, false, false).unwrap();
    assert!(gem_off.body.get("tools").is_none());

    // OpenAI / OpenRouter / Ollama / Custom
    for (prov, key, model) in [
        ("openai", "sk-oa", "gpt-4o-mini"),
        ("openrouter", "sk-or", "openai/gpt-4o-mini"),
        ("ollama", "", "llama3.2"),
        ("custom", "", "local-model"),
    ] {
        let prefs = AiPrefs {
            provider: prov.into(),
            api_key: key.into(),
            model: model.into(),
            ..AiPrefs::default()
        };
        let conv = ProviderConversation::new(&prefs, &req_with, true, false).unwrap();
        let oa_tools = conv.body["tools"].as_array().unwrap();
        assert_eq!(oa_tools.len(), 8, "provider {prov}");
        assert_eq!(oa_tools[0]["type"], "function");
        assert!(oa_tools
            .iter()
            .any(|t| t["function"]["name"] == "resolve_block"));
    }

    // Anthropic
    let ant_prefs = AiPrefs {
        provider: "anthropic".into(),
        api_key: "sk-ant".into(),
        model: "claude-sonnet-4-5".into(),
        ..AiPrefs::default()
    };
    let ant = ProviderConversation::new(&ant_prefs, &req_with, true, false).unwrap();
    let ant_tools = ant.body["tools"].as_array().unwrap();
    assert_eq!(ant_tools.len(), 8);
    assert!(ant_tools[0].get("input_schema").is_some());

    // 4-state (Vault, Web) matrix across all providers
    let web_only_req = AiChatRequest {
        enable_web_search: true,
        ..sample_req(false)
    };
    let both_req = AiChatRequest {
        enable_web_search: true,
        ..sample_req(true)
    };

    // Gemini: (false, true) -> 2 web tools; (true, true) -> 10 tools, zero additionalProperties
    let gem_web_only = ProviderConversation::new(&gem_prefs, &web_only_req, false, true).unwrap();
    let gem_web_decls = gem_web_only.body["tools"][0]["functionDeclarations"]
        .as_array()
        .unwrap();
    assert_eq!(gem_web_decls.len(), 2);
    assert!(gem_web_decls.iter().any(|d| d["name"] == "web_search"));
    assert!(gem_web_decls.iter().any(|d| d["name"] == "fetch_url"));
    assert!(!has_key_recursive(
        &gem_web_only.body["tools"],
        "additionalProperties"
    ));

    let gem_both = ProviderConversation::new(&gem_prefs, &both_req, true, true).unwrap();
    let gem_both_decls = gem_both.body["tools"][0]["functionDeclarations"]
        .as_array()
        .unwrap();
    assert_eq!(gem_both_decls.len(), 10);
    assert!(!has_key_recursive(
        &gem_both.body["tools"],
        "additionalProperties"
    ));

    // OpenAI/OpenRouter/Ollama/Custom: (false, true) -> 2; (true, true) -> 10; (false, false) -> None
    for (prov, key, model) in [
        ("openai", "sk-oa", "gpt-4o-mini"),
        ("openrouter", "sk-or", "openai/gpt-4o-mini"),
        ("ollama", "", "llama3.2"),
        ("custom", "", "local-model"),
    ] {
        let prefs = AiPrefs {
            provider: prov.into(),
            api_key: key.into(),
            model: model.into(),
            ..AiPrefs::default()
        };
        assert!(
            ProviderConversation::new(&prefs, &req_without, false, false)
                .unwrap()
                .body
                .get("tools")
                .is_none()
        );
        let web_only = ProviderConversation::new(&prefs, &web_only_req, false, true).unwrap();
        assert_eq!(web_only.body["tools"].as_array().unwrap().len(), 2);
        let both = ProviderConversation::new(&prefs, &both_req, true, true).unwrap();
        assert_eq!(both.body["tools"].as_array().unwrap().len(), 10);
    }

    // Anthropic: (false, false) -> None; (false, true) -> 2; (true, true) -> 10
    assert!(
        ProviderConversation::new(&ant_prefs, &req_without, false, false)
            .unwrap()
            .body
            .get("tools")
            .is_none()
    );
    let ant_web_only = ProviderConversation::new(&ant_prefs, &web_only_req, false, true).unwrap();
    assert_eq!(ant_web_only.body["tools"].as_array().unwrap().len(), 2);
    let ant_both = ProviderConversation::new(&ant_prefs, &both_req, true, true).unwrap();
    assert_eq!(ant_both.body["tools"].as_array().unwrap().len(), 10);
}

#[test]
fn sse_tool_call_accumulators_and_round_append_work_for_all_protocols() {
    // 1. OpenAI: split chunks across parallel tool_calls by index
    let mut oa_acc = SseTurnAccumulator::new("openai", 0);
    assert_eq!(
        oa_acc.feed_json(r#"{"choices":[{"delta":{"content":"Checking "}}]}"#),
        Some("Checking ".to_string())
    );
    assert!(oa_acc
        .feed_json(r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"search_vault","arguments":"{\"query\":"}}]}}]}"#)
        .is_none());
    assert!(oa_acc
        .feed_json(r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"get_vault_graph","arguments":"{\"max_nodes\":"}}]}}]}"#)
        .is_none());
    assert!(oa_acc
        .feed_json(r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"water\"}"}},{"index":1,"function":{"arguments":"50}"}}]}}]}"#)
        .is_none());
    assert!(oa_acc
        .feed_json(r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#)
        .is_none());
    let oa_turn = oa_acc.finish();
    assert_eq!(oa_turn.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(oa_turn.tool_calls.len(), 2);
    assert_eq!(oa_turn.tool_calls[0].id, "call_a");
    assert_eq!(oa_turn.tool_calls[0].name, "search_vault");
    assert_eq!(oa_turn.tool_calls[0].args, json!({ "query": "water" }));
    assert_eq!(oa_turn.tool_calls[1].id, "call_b");
    assert_eq!(oa_turn.tool_calls[1].args, json!({ "max_nodes": 50 }));

    let mut oa_conv = ProviderConversation::new(
        &AiPrefs {
            provider: "openai".into(),
            api_key: "sk-1".into(),
            model: "gpt-4o-mini".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    oa_conv.append_tool_round(
        &oa_turn,
        &[
            ExecutedToolResult {
                id: "call_a".into(),
                name: "search_vault".into(),
                content: "<tool_result>ok</tool_result>".into(),
                is_error: false,
                duration_ms: 4,
                gemini_has_id: false,
            },
            ExecutedToolResult {
                id: "call_b".into(),
                name: "get_vault_graph".into(),
                content: "<tool_result>graph</tool_result>".into(),
                is_error: false,
                duration_ms: 8,
                gemini_has_id: false,
            },
        ],
    );
    let oa_msgs = oa_conv.body["messages"].as_array().unwrap();
    assert_eq!(oa_msgs[2]["role"], "assistant");
    assert_eq!(oa_msgs[2]["tool_calls"].as_array().unwrap().len(), 2);
    assert_eq!(oa_msgs[3]["role"], "tool");
    assert_eq!(oa_msgs[3]["tool_call_id"], "call_a");
    assert_eq!(oa_msgs[4]["tool_call_id"], "call_b");

    // 2. Anthropic: content_block_start + input_json_delta
    let mut ant_acc = SseTurnAccumulator::new("anthropic", 0);
    assert_eq!(
        ant_acc.feed_json(r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"Let me look."}}"#),
        Some("Let me look.".to_string())
    );
    assert!(ant_acc
        .feed_json(r#"{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"resolve_block","input":{}}}"#)
        .is_none());
    assert!(ant_acc
        .feed_json(r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"target_ref\":\"O/Operating"}}"#)
        .is_none());
    assert!(ant_acc
        .feed_json(r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":" system#Hobbyist\"}"}}"#)
        .is_none());
    assert!(ant_acc
        .feed_json(r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"}}"#)
        .is_none());
    let ant_turn = ant_acc.finish();
    assert_eq!(ant_turn.finish_reason.as_deref(), Some("tool_use"));
    assert_eq!(ant_turn.tool_calls.len(), 1);
    assert_eq!(ant_turn.tool_calls[0].id, "toolu_1");
    assert_eq!(
        ant_turn.tool_calls[0].args,
        json!({ "target_ref": "O/Operating system#Hobbyist" })
    );

    let mut ant_conv = ProviderConversation::new(
        &AiPrefs {
            provider: "anthropic".into(),
            api_key: "sk-ant".into(),
            model: "claude-sonnet-4-5".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    ant_conv.append_tool_round(
        &ant_turn,
        &[ExecutedToolResult {
            id: "toolu_1".into(),
            name: "resolve_block".into(),
            content: "OS dev wiki".into(),
            is_error: false,
            duration_ms: 5,
            gemini_has_id: false,
        }],
    );
    let ant_msgs = ant_conv.body["messages"].as_array().unwrap();
    assert_eq!(ant_msgs[1]["role"], "assistant");
    assert_eq!(ant_msgs[1]["content"][1]["type"], "tool_use");
    assert_eq!(ant_msgs[2]["role"], "user");
    assert_eq!(ant_msgs[2]["content"][0]["type"], "tool_result");
    assert_eq!(ant_msgs[2]["content"][0]["tool_use_id"], "toolu_1");

    // 3. Gemini: functionCall + thoughtSignature preservation + thought suppression
    let mut gem_acc = SseTurnAccumulator::new("gemini", 0);
    assert!(gem_acc
        .feed_json(r#"{"candidates":[{"content":{"parts":[{"text":"hidden thinking","thought":true},{"functionCall":{"name":"get_vault_graph","args":{"max_nodes":10}},"thoughtSignature":"sig-xyz"}]}}]}"#)
        .is_none());
    let gem_turn = gem_acc.finish();
    assert_eq!(gem_turn.tool_calls.len(), 1);
    assert_eq!(gem_turn.tool_calls[0].name, "get_vault_graph");
    assert_eq!(
        gem_turn.tool_calls[0].thought_signature.as_deref(),
        Some("sig-xyz")
    );
    assert!(gem_turn.text.is_empty());

    let mut gem_conv = ProviderConversation::new(
        &AiPrefs {
            provider: "gemini".into(),
            api_key: "AIza".into(),
            model: "gemini-3.5-flash-lite".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    gem_conv.append_tool_round(
        &gem_turn,
        &[ExecutedToolResult {
            id: gem_turn.tool_calls[0].id.clone(),
            name: "get_vault_graph".into(),
            content: "<tool_result>{}</tool_result>".into(),
            is_error: false,
            duration_ms: 12,
            gemini_has_id: false,
        }],
    );
    let contents = gem_conv.body["contents"].as_array().unwrap();
    assert_eq!(contents[1]["role"], "model");
    assert_eq!(contents[1]["parts"][1]["thoughtSignature"], "sig-xyz");
    assert_eq!(contents[2]["role"], "user");
    assert_eq!(
        contents[2]["parts"][0]["functionResponse"]["name"],
        "get_vault_graph"
    );
}

#[test]
fn agent_loop_falls_back_on_http_400_tool_unsupported_and_caps_rounds() {
    let prefs = AiPrefs {
        provider: "ollama".into(),
        model: "tinyllama".into(),
        ..AiPrefs::default()
    };

    // Fallback test: round 0 returns HTTP 400 "does not support tools" -> retries without tools
    let mut conv = ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    assert!(conv.body.get("tools").is_some());
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut seen_requests = Vec::new();
    let mut events = Vec::new();

    tauri::async_runtime::block_on(run_tool_agent_loop(
        "r-fb",
        &mut conv,
        true,
        &cancelled,
        |_round, req| {
            let body: Value = serde_json::from_str(&req.body_json).unwrap();
            let has_tools = body.get("tools").is_some();
            seen_requests.push(has_tools);
            async move {
                if has_tools {
                    Err(RoundHttpError::HttpStatus {
                        status: 400,
                        raw_body: r#"{"error":"registry.ollama.ai/library/tinyllama does not support tools"}"#.into(),
                        display_message: "tinyllama does not support tools".into(),
                    })
                } else {
                    Ok(SseTurnOutput {
                        text: "Plain fallback answer".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |_name, _args| async move { (Ok("unused".into()), 1) },
        |ev| events.push(ev),
    ));

    assert_eq!(seen_requests, vec![true, false]);
    assert_eq!(events.last().unwrap().kind, "done");
    assert_eq!(
        events.last().unwrap().finish_reason.as_deref(),
        Some("stop")
    );

    // MAX_TOOL_ROUNDS synthesis test: after MAX_TOOL_ROUNDS (10) tool rounds, performs one final
    // wrap-up turn with tools disabled so the model synthesizes what it gathered.
    let mut conv_cap = ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    let mut exec_count = 0usize;
    let mut cap_events = Vec::new();
    let mut round_has_tools = Vec::new();

    tauri::async_runtime::block_on(run_tool_agent_loop(
        "r-cap",
        &mut conv_cap,
        true,
        &cancelled,
        |round, req| {
            let body: Value = serde_json::from_str(&req.body_json).unwrap();
            let has_tools = body.get("tools").is_some();
            round_has_tools.push((round, has_tools));
            async move {
                if round < MAX_TOOL_ROUNDS {
                    Ok(SseTurnOutput {
                        text: String::new(),
                        finish_reason: Some("tool_calls".into()),
                        tool_calls: vec![PendingToolCall {
                            id: format!("c-{round}"),
                            name: "list_notes".into(),
                            args: json!({}),
                            args_parse_error: None,
                            thought_signature: None,
                            gemini_has_id: false,
                        }],
                        gemini_model_parts: Vec::new(),
                    })
                } else {
                    Ok(SseTurnOutput {
                        text: "Synthesized final answer".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |_name, _args| {
            exec_count += 1;
            async move { (Ok("<tool_result>ok</tool_result>".into()), 2) }
        },
        |ev| cap_events.push(ev),
    ));

    assert_eq!(MAX_TOOL_ROUNDS, 10);
    assert_eq!(exec_count, MAX_TOOL_ROUNDS);
    assert_eq!(round_has_tools.len(), MAX_TOOL_ROUNDS + 1);
    assert!(round_has_tools[..MAX_TOOL_ROUNDS]
        .iter()
        .all(|(_, has_tools)| *has_tools));
    assert_eq!(round_has_tools[MAX_TOOL_ROUNDS], (MAX_TOOL_ROUNDS, false));
    assert_eq!(cap_events.last().unwrap().kind, "done");
    assert_eq!(
        cap_events.last().unwrap().finish_reason.as_deref(),
        Some("stop")
    );

    // Verify disable_tools_for_final_synthesis across all provider schemas
    let mut gem_syn = ProviderConversation::new(
        &AiPrefs {
            provider: "gemini".into(),
            api_key: "AIza".into(),
            model: "gemini-3.5-flash-lite".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    gem_syn.disable_tools_for_final_synthesis();
    assert_eq!(
        gem_syn.body["toolConfig"]["functionCallingConfig"]["mode"],
        "NONE"
    );
    assert!(gem_syn.body.get("tools").is_some());

    let mut ant_syn = ProviderConversation::new(
        &AiPrefs {
            provider: "anthropic".into(),
            api_key: "sk-ant".into(),
            model: "claude-sonnet-4-5".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    ant_syn.disable_tools_for_final_synthesis();
    assert_eq!(ant_syn.body["tool_choice"]["type"], "none");
    assert!(ant_syn.body.get("tools").is_some());

    let mut oa_syn = ProviderConversation::new(
        &AiPrefs {
            provider: "openai".into(),
            api_key: "sk-oa".into(),
            model: "gpt-4o-mini".into(),
            ..AiPrefs::default()
        },
        &sample_req(true),
        true,
        false,
    )
    .unwrap();
    oa_syn.disable_tools_for_final_synthesis();
    assert_eq!(oa_syn.body["tool_choice"], "none");
    assert!(oa_syn.body.get("tools").is_some());

    // Cancellation test: setting cancelled before/during tool execution stops immediately
    let mut conv_cancel =
        ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_for_round = Arc::clone(&cancel_flag);
    let mut cancel_execs = 0usize;
    let mut cancel_events = Vec::new();

    tauri::async_runtime::block_on(run_tool_agent_loop(
        "r-cancel",
        &mut conv_cancel,
        true,
        &cancel_flag,
        move |_round, _req| {
            let f = Arc::clone(&cancel_for_round);
            async move {
                f.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(SseTurnOutput {
                    text: String::new(),
                    finish_reason: Some("tool_calls".into()),
                    tool_calls: vec![PendingToolCall {
                        id: "c-cancel".into(),
                        name: "list_notes".into(),
                        args: json!({}),
                        args_parse_error: None,
                        thought_signature: None,
                        gemini_has_id: false,
                    }],
                    gemini_model_parts: Vec::new(),
                })
            }
        },
        |_name, _args| {
            cancel_execs += 1;
            async move { (Ok("unused".into()), 1) }
        },
        |ev| cancel_events.push(ev),
    ));

    assert_eq!(cancel_execs, 0);
    assert!(cancel_events.is_empty());
}

#[test]
fn tool_output_preview_unwraps_envelope_truncates_utf8_and_streams_in_loop() {
    assert_eq!(build_tool_output_preview("   "), None);

    let short = "<tool_result name=\"list_notes\">\n{\"total\":2}\n</tool_result>";
    assert_eq!(
        build_tool_output_preview(short).as_deref(),
        Some("{\"total\":2}")
    );

    // Multi-byte UTF-8 content exceeding MAX_TOOL_PREVIEW_CHARS truncates cleanly on char boundary.
    let long_inner = "\u{65E5}".repeat(MAX_TOOL_PREVIEW_CHARS + 50);
    let wrapped = format!("<tool_result name=\"read_note\">\n{long_inner}\n</tool_result>");
    let preview = build_tool_output_preview(&wrapped).unwrap();
    let expected_prefix = "\u{65E5}".repeat(MAX_TOOL_PREVIEW_CHARS);
    assert_eq!(preview, format!("{expected_prefix}\n...[truncated]"));
    assert_eq!(
        preview
            .strip_suffix("\n...[truncated]")
            .unwrap()
            .chars()
            .count(),
        MAX_TOOL_PREVIEW_CHARS
    );

    // Verify run_tool_agent_loop attaches unwrapped output_preview to tool_result events.
    let prefs = AiPrefs {
        provider: "openai".into(),
        api_key: "sk-1".into(),
        model: "gpt-4o-mini".into(),
        ..AiPrefs::default()
    };
    let mut conv = ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut events = Vec::new();
    let mut turn_idx = 0usize;

    tauri::async_runtime::block_on(run_tool_agent_loop(
        "r-prev",
        &mut conv,
        true,
        &cancelled,
        move |_round, _req| {
            let cur = turn_idx;
            turn_idx += 1;
            async move {
                if cur == 0 {
                    Ok(SseTurnOutput {
                        text: String::new(),
                        finish_reason: Some("tool_calls".into()),
                        tool_calls: vec![PendingToolCall {
                            id: "call_p".into(),
                            name: "list_notes".into(),
                            args: json!({}),
                            args_parse_error: None,
                            thought_signature: None,
                            gemini_has_id: false,
                        }],
                        gemini_model_parts: Vec::new(),
                    })
                } else {
                    Ok(SseTurnOutput {
                        text: "Done".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |_name, _args| async move {
            (
                Ok(
                    "<tool_result name=\"list_notes\">\n{\"notes\":[\"a.md\"]}\n</tool_result>"
                        .into(),
                ),
                7,
            )
        },
        |ev| events.push(ev),
    ));

    let res_ev = events.iter().find(|e| e.kind == "tool_result").unwrap();
    assert_eq!(
        res_ev.output_preview.as_deref(),
        Some("{\"notes\":[\"a.md\"]}")
    );
}

#[test]
fn gemini_function_call_parts_stay_lockstep_with_accepted_calls() {
    let mut acc = SseTurnAccumulator::new("gemini", 0);
    let mut parts = Vec::new();
    parts.push(json!({ "text": "thinking", "thought": true }));
    for i in 0..13 {
        parts.push(json!({
            "functionCall": { "name": format!("read_note_{i}"), "args": {} }
        }));
    }
    parts.push(json!({ "functionCall": { "name": "", "args": {} } }));
    let payload = json!({
        "candidates": [{ "content": { "parts": parts } }]
    });
    acc.feed_json(&payload.to_string());
    let turn = acc.finish();
    assert_eq!(turn.tool_calls.len(), 12);
    let function_parts = turn
        .gemini_model_parts
        .iter()
        .filter(|part| part.get("functionCall").is_some())
        .count();
    assert_eq!(function_parts, 12);
    assert_eq!(function_parts, turn.tool_calls.len());
    assert!(turn
        .gemini_model_parts
        .iter()
        .any(|part| part.get("thought").and_then(Value::as_bool) == Some(true)));
    assert!(turn.tool_calls.iter().all(|call| !call.name.is_empty()));
}

#[test]
fn openai_tool_name_deltas_cover_repeat_cumulative_and_fragment() {
    fn name_after(chunks: &[&str]) -> String {
        let mut acc = SseTurnAccumulator::new("openai", 0);
        for chunk in chunks {
            let payload = json!({
                "choices": [{
                    "delta": {
                        "tool_calls": [{
                            "index": 0,
                            "function": { "name": chunk }
                        }]
                    }
                }]
            });
            acc.feed_json(&payload.to_string());
        }
        acc.finish().tool_calls[0].name.clone()
    }

    assert_eq!(name_after(&["read_note", "read_note"]), "read_note");
    assert_eq!(name_after(&["read", "read_note"]), "read_note");
    assert_eq!(name_after(&["read", "_note"]), "read_note");
}

#[test]
fn finish_reason_normalization_maps_length_and_stop_aliases() {
    assert_eq!(
        normalize_finish_reason(Some("MAX_TOKENS".into())).as_deref(),
        Some("length")
    );
    assert_eq!(
        normalize_finish_reason(Some("max_tokens".into())).as_deref(),
        Some("length")
    );
    assert_eq!(
        normalize_finish_reason(Some("STOP".into())).as_deref(),
        Some("stop")
    );
    assert_eq!(
        normalize_finish_reason(Some("stream_interrupted".into())).as_deref(),
        Some("stream_interrupted")
    );
    assert_eq!(
        normalize_finish_reason(Some("content_filter".into())).as_deref(),
        Some("content_filter")
    );

    let prefs = AiPrefs {
        provider: "openai".into(),
        api_key: "sk-test".into(),
        model: "gpt-4o-mini".into(),
        ..AiPrefs::default()
    };
    let mut conv = ProviderConversation::new(&prefs, &sample_req(false), false, false).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut events = Vec::new();
    tauri::async_runtime::block_on(run_tool_agent_loop(
        "r-norm",
        &mut conv,
        false,
        &cancelled,
        |_round, _req| async {
            Ok(SseTurnOutput {
                text: "partial".into(),
                finish_reason: Some("MAX_TOKENS".into()),
                tool_calls: Vec::new(),
                gemini_model_parts: Vec::new(),
            })
        },
        |_name, _args| async { (Ok("{}".into()), 0) },
        |ev| events.push(ev),
    ));
    assert_eq!(
        events.last().unwrap().finish_reason.as_deref(),
        Some("length")
    );
}

#[test]
fn evidence_guard_tool_status_and_evidence_paths_work() {
    assert_eq!(
        classify_tool_result(
            "find_graph_paths",
            false,
            r#"<tool_result name="find_graph_paths">{"status":"no_path_within_max_hops","paths":[]}</tool_result>"#
        ),
        ("empty", true)
    );
    assert_eq!(
        classify_tool_result(
            "search_vault",
            false,
            r#"<tool_result name="search_vault">{"hits":[{"rel_path":"a.md","status":"partial_matches_only"}]}</tool_result>"#
        ),
        ("partial", false)
    );
    assert_eq!(
        classify_tool_result(
            "list_notes",
            false,
            r#"<tool_result name="list_notes">{"notes":["a.md"],"total":12,"next_cursor":"1"}</tool_result>"#
        ),
        ("partial", false)
    );
    assert_eq!(
        classify_tool_result("read_note", true, "boom"),
        ("error", false)
    );

    let prefs = AiPrefs {
        provider: "openai".into(),
        api_key: "sk-test".into(),
        model: "gpt-4o-mini".into(),
        ..AiPrefs::default()
    };

    // Zero tool calls still seeds evidence_paths from context_paths.
    let mut conv_zero = ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut zero_events = Vec::new();
    tauri::async_runtime::block_on(run_tool_agent_loop_with_context(
        "r-zero",
        &mut conv_zero,
        true,
        &["notes/open.md".to_string()],
        &cancelled,
        |_round, _req| async {
            Ok(SseTurnOutput {
                text: "Answered from open note".into(),
                finish_reason: Some("stop".into()),
                tool_calls: Vec::new(),
                gemini_model_parts: Vec::new(),
            })
        },
        |_name, _args| async { (Ok("{}".into()), 0) },
        |ev| zero_events.push(ev),
    ));
    assert_eq!(
        zero_events.last().unwrap().evidence_paths.as_deref(),
        Some(&["notes/open.md".to_string()][..])
    );

    // Empty search attaches [EVIDENCE GUARD], while found rel_paths join evidence_paths.
    let mut conv = ProviderConversation::new(&prefs, &sample_req(true), true, false).unwrap();
    let mut events = Vec::new();
    tauri::async_runtime::block_on(run_tool_agent_loop_with_context(
        "r-ev",
        &mut conv,
        true,
        &["notes/open.md".to_string()],
        &cancelled,
        |round, req| {
            let body = req.body_json;
            async move {
                if round == 0 {
                    Ok(SseTurnOutput {
                        text: String::new(),
                        finish_reason: Some("tool_calls".into()),
                        tool_calls: vec![
                            PendingToolCall {
                                id: "c-empty".into(),
                                name: "find_graph_paths".into(),
                                args: json!({"source":"a.md","target":"b.md"}),
                                args_parse_error: None,
                                gemini_has_id: false,
                                thought_signature: None,
                            },
                            PendingToolCall {
                                id: "c-hit".into(),
                                name: "read_note".into(),
                                args: json!({"rel_path":"found/Target.md"}),
                                args_parse_error: None,
                                gemini_has_id: false,
                                thought_signature: None,
                            },
                        ],
                        gemini_model_parts: Vec::new(),
                    })
                } else {
                    assert!(body.contains("[EVIDENCE GUARD]"));
                    Ok(SseTurnOutput {
                        text: "Done".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |name, _args| async move {
            if name == "find_graph_paths" {
                (
                    Ok(r#"<tool_result name="find_graph_paths">{"status":"no_path_within_max_hops","paths":[]}</tool_result>"#.to_string()),
                    4,
                )
            } else {
                (
                    Ok(r#"<tool_result name="read_note">{"rel_path":"found/Target.md","content":"hello"}</tool_result>"#.to_string()),
                    3,
                )
            }
        },
        |ev| events.push(ev),
    ));

    let empty_ev = events
        .iter()
        .find(|e| e.kind == "tool_result" && e.tool_call_id.as_deref() == Some("c-empty"))
        .unwrap();
    assert_eq!(empty_ev.tool_status.as_deref(), Some("empty"));

    let hit_ev = events
        .iter()
        .find(|e| e.kind == "tool_result" && e.tool_call_id.as_deref() == Some("c-hit"))
        .unwrap();
    assert_eq!(hit_ev.tool_status.as_deref(), Some("ok"));

    let done_paths = events.last().unwrap().evidence_paths.as_ref().unwrap();
    assert!(done_paths.contains(&"notes/open.md".to_string()));
    assert!(done_paths.contains(&"found/Target.md".to_string()));

    let mut path_evidence = Vec::new();
    let mut path_seen = HashSet::new();
    collect_evidence_paths_from_payload(
        r#"<tool_result name="find_graph_paths">{"status":"connected","node_meta":{"A/Alan Turing.md":{"title":"Alan Turing","pagerank":0.1},"P/Prison.md":{"title":"Prison","pagerank":0.2}},"paths":[{"rank":1,"hops":1,"total_weight":1,"nodes":["A/Alan Turing.md","P/Prison.md"],"steps":[{"from":"A/Alan Turing.md","to":"P/Prison.md","direction":"outgoing","edge_weight":1}]}]}</tool_result>"#,
        &mut path_evidence,
        &mut path_seen,
    );
    assert!(path_evidence.contains(&"A/Alan Turing.md".to_string()));
    assert!(path_evidence.contains(&"P/Prison.md".to_string()));
}

#[test]
fn ai_get_vault_graph_tool_exposes_exact_breakdown_counts() {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "skillweaver_ai_graph_counts_{}_{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let canon = std::fs::canonicalize(&root).unwrap();

    crate::vault::create_note(&canon, "Source").unwrap();
    crate::vault::create_note(&canon, "Target").unwrap();
    crate::vault::write_note(
        &canon,
        "Source.md",
        "# Source\nMentions [[Target]], [[Target|alias]], and [[Target#Section]].\n",
    )
    .unwrap();
    crate::vault::write_note(&canon, "Target.md", "# Target\nBody.\n").unwrap();

    let res = crate::mcp::execute_read_only_tool(&canon, "get_vault_graph", &json!({})).unwrap();
    let inner = res
        .strip_prefix("<tool_result name=\"get_vault_graph\">\n")
        .and_then(|s| s.strip_suffix("\n</tool_result>"))
        .unwrap();
    let parsed: Value = serde_json::from_str(inner).unwrap();
    assert_eq!(parsed["note_count"], 2);
    assert_eq!(parsed["ghost_node_count"], 0);
    assert_eq!(parsed["omitted_ghost_count"], 0);
    assert_eq!(parsed["resolved_edge_count"], 1);
    assert_eq!(parsed["raw_wikilink_count"], 3);
    assert_eq!(parsed["total_nodes"], 2);
    assert_eq!(parsed["total_edges"], 1);

    let _ = std::fs::remove_dir_all(&canon);
}

#[test]
fn web_tools_unwrap_classify_guard_and_cancel_work() {
    assert_eq!(
        build_tool_output_preview(r#"<web_result name="web_search">{"results":[]}</web_result>"#)
            .as_deref(),
        Some(r#"{"results":[]}"#)
    );
    assert_eq!(
        classify_tool_result(
            "web_search",
            false,
            r#"<web_result name="web_search">{"provider":"duckduckgo","query":"x","result_count":0,"results":[]}</web_result>"#
        ),
        ("empty", true)
    );
    assert_eq!(
        classify_tool_result(
            "fetch_url",
            false,
            r#"<web_result name="fetch_url">{"url":"https://example.com","truncated":true,"content":"abc"}</web_result>"#
        ),
        ("partial", false)
    );
    assert_eq!(
        summarize_tool_args("web_search", &json!({"query": "tauri v2 csp"})),
        "tauri v2 csp"
    );
    assert_eq!(
        summarize_tool_args(
            "fetch_url",
            &json!({"url": "https://example.com/docs/guide"})
        ),
        "example.com/docs/guide"
    );

    // Empty web_search attaches [WEB EVIDENCE GUARD] and does not pollute vault evidence_paths
    let prefs = AiPrefs {
        provider: "openai".into(),
        api_key: "sk-test".into(),
        model: "gpt-4o-mini".into(),
        ..AiPrefs::default()
    };
    let web_req = AiChatRequest {
        enable_web_search: true,
        ..sample_req(false)
    };
    let mut conv = ProviderConversation::new(&prefs, &web_req, false, true).unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut events = Vec::new();

    tauri::async_runtime::block_on(run_tool_agent_loop_with_context(
        "r-web-guard",
        &mut conv,
        true,
        &["notes/open.md".to_string()],
        &cancelled,
        |round, req| {
            let body = req.body_json;
            async move {
                if round == 0 {
                    Ok(SseTurnOutput {
                        text: String::new(),
                        finish_reason: Some("tool_calls".into()),
                        tool_calls: vec![
                            PendingToolCall {
                                id: "cw-1".into(),
                                name: "web_search".into(),
                                args: json!({"query":"obscure"}),
                                args_parse_error: None,
                                gemini_has_id: false,
                                thought_signature: None,
                            },
                            PendingToolCall {
                                id: "cw-2".into(),
                                name: "fetch_url".into(),
                                args: json!({"url":"https://example.com/article"}),
                                args_parse_error: None,
                                gemini_has_id: false,
                                thought_signature: None,
                            },
                        ],
                        gemini_model_parts: Vec::new(),
                    })
                } else {
                    assert!(body.contains("[WEB EVIDENCE GUARD]"));
                    Ok(SseTurnOutput {
                        text: "Done".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |name, _args| async move {
            if name == "web_search" {
                (
                    Ok(r#"<web_result name="web_search">{"provider":"duckduckgo","query":"obscure","result_count":0,"results":[]}</web_result>"#.to_string()),
                    5,
                )
            } else {
                (
                    Ok(r#"<web_result name="fetch_url">{"url":"https://example.com/article","truncated":false,"content":"Example text"}</web_result>"#.to_string()),
                    8,
                )
            }
        },
        |ev| events.push(ev),
    ));

    let done_ev = events.last().unwrap();
    assert_eq!(done_ev.kind, "done");
    assert_eq!(
        done_ev.evidence_paths.as_deref(),
        Some(&["notes/open.md".to_string()][..])
    );

    // Mid-execution cancellation of web tool exits cleanly without stale done/error
    let mut conv_cancel = ProviderConversation::new(&prefs, &web_req, false, true).unwrap();
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_exec = Arc::clone(&cancel_flag);
    let mut cancel_events = Vec::new();
    tauri::async_runtime::block_on(run_tool_agent_loop_with_context(
        "r-web-cancel",
        &mut conv_cancel,
        true,
        &[],
        &cancel_flag,
        |round, _req| async move {
            assert_eq!(round, 0);
            Ok(SseTurnOutput {
                text: String::new(),
                finish_reason: Some("tool_calls".into()),
                tool_calls: vec![PendingToolCall {
                    id: "cw-cancel".into(),
                    name: "web_search".into(),
                    args: json!({"query":"rust"}),
                    args_parse_error: None,
                    gemini_has_id: false,
                    thought_signature: None,
                }],
                gemini_model_parts: Vec::new(),
            })
        },
        |_name, _args| {
            let f = Arc::clone(&cancel_exec);
            async move {
                f.store(true, std::sync::atomic::Ordering::SeqCst);
                (Err("Cancelled".to_string()), 1)
            }
        },
        |ev| cancel_events.push(ev),
    ));
    assert!(!cancel_events
        .iter()
        .any(|e| e.kind == "done" || e.kind == "error"));

    // HTTP 400 fallback removes tools cleanly even when only web_search is enabled
    let ollama_prefs = AiPrefs {
        provider: "ollama".into(),
        model: "tinyllama".into(),
        ..AiPrefs::default()
    };
    let mut conv_fb = ProviderConversation::new(&ollama_prefs, &web_req, false, true).unwrap();
    let mut seen_has_tools = Vec::new();
    let mut fb_events = Vec::new();
    let no_cancel = Arc::new(AtomicBool::new(false));
    tauri::async_runtime::block_on(run_tool_agent_loop_with_context(
        "r-web-fb",
        &mut conv_fb,
        true,
        &[],
        &no_cancel,
        |_round, req| {
            let body: Value = serde_json::from_str(&req.body_json).unwrap();
            let has_tools = body.get("tools").is_some();
            seen_has_tools.push(has_tools);
            async move {
                if has_tools {
                    Err(RoundHttpError::HttpStatus {
                        status: 400,
                        raw_body: r#"{"error":"model does not support tools"}"#.into(),
                        display_message: "does not support tools".into(),
                    })
                } else {
                    Ok(SseTurnOutput {
                        text: "Fallback ok".into(),
                        finish_reason: Some("stop".into()),
                        tool_calls: Vec::new(),
                        gemini_model_parts: Vec::new(),
                    })
                }
            }
        },
        |_n, _a| async { (Ok("unused".into()), 0) },
        |ev| fb_events.push(ev),
    ));
    assert_eq!(seen_has_tools, vec![true, false]);
    assert_eq!(fb_events.last().unwrap().kind, "done");
}

#[test]
fn f27_read_open_note_paginates_600_blocks_and_propose_edits_validates_original_text() {
    use super::super::open_note_tools::{
        execute_read_open_note, validate_propose_edits, OpenNoteBlock, OpenNoteSnapshot,
    };

    let mut blocks = Vec::new();
    for i in 1..=600 {
        blocks.push(OpenNoteBlock {
            id: format!("b-{i}"),
            block_id: None,
            block_type: "paragraph".into(),
            content: Some(format!("Line number {i}")),
            raw: None,
            level: None,
            checked: None,
            language: None,
            rows: None,
            alignments: None,
            src: None,
            alt: None,
        });
    }
    let snap = OpenNoteSnapshot {
        rel_path: "Long.md".into(),
        blocks,
    };

    // Pagination reads all 600 blocks without silent truncation.
    let p1: Value =
        serde_json::from_str(&execute_read_open_note(&snap, &json!({})).unwrap()).unwrap();
    assert_eq!(p1["total_blocks"], 600);
    assert_eq!(p1["shown_from"], 1);
    assert_eq!(p1["shown_to"], 250);
    assert_eq!(p1["has_more"], true);
    assert_eq!(p1["next_start_block"], 251);

    let p3: Value = serde_json::from_str(
        &execute_read_open_note(&snap, &json!({ "start_block": 501 })).unwrap(),
    )
    .unwrap();
    assert_eq!(p3["shown_from"], 501);
    assert_eq!(p3["shown_to"], 600);
    assert_eq!(p3["has_more"], false);
    assert!(p3["content"].as_str().unwrap().contains("[b-600]"));

    // Valid replace with shifted id relocates via unique original_text.
    let shifted_json = validate_propose_edits(
        &snap,
        &json!({
            "edits": [{
                "op": "replace",
                "block_id": "[b-49]",
                "original_text": "Line number 50",
                "block": { "type": "paragraph", "content": "Updated 50" }
            }]
        }),
    )
    .unwrap();
    let shifted: Value = serde_json::from_str(&shifted_json).unwrap();
    assert_eq!(shifted[0]["block_id"], "b-50");

    // Wrong original_text refuses instead of overwriting the wrong line.
    let err = validate_propose_edits(
        &snap,
        &json!({
            "edits": [{
                "op": "replace",
                "block_id": "b-50",
                "original_text": "Text not in note",
                "block": { "type": "paragraph", "content": "X" }
            }]
        }),
    )
    .unwrap_err();
    assert!(err.contains("refused"));

    // Unknown op is rejected explicitly.
    let unk = validate_propose_edits(
        &snap,
        &json!({ "edits": [{ "op": "teleport", "block_id": "b-1" }] }),
    )
    .unwrap_err();
    assert!(unk.contains("Unsupported edit op"));
}
