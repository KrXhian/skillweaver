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

//! Core engine library for the Skillweaver desktop application and MCP server.

pub mod ai;
pub mod base64;
#[cfg_attr(test, allow(dead_code))]
mod commands;
pub mod error;
pub mod folder;
pub mod fs_util;
pub mod markdown;
pub mod mcp;
pub mod prefs;
pub mod terminal;
pub mod vault;
pub mod watcher;

#[cfg(not(test))]
use commands::AppState;
#[cfg(not(test))]
use std::sync::atomic::Ordering;
#[cfg(not(test))]
use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(not(test))]
    {
        tauri::Builder::default()
            .setup(|app| {
                let saved = prefs::load_prefs();
                if let Some(win) = app.get_webview_window("main") {
                    let bg = if saved.theme.eq_ignore_ascii_case("light") {
                        tauri::window::Color(255, 255, 255, 255)
                    } else {
                        tauri::window::Color(25, 25, 25, 255)
                    };
                    let _ = win.set_background_color(Some(bg));
                    if saved.zoom_percent != prefs::ZOOM_DEFAULT_PERCENT {
                        let _ = win.set_zoom((saved.zoom_percent as f64) / 100.0);
                    }
                }

                let prewarm_handle = std::thread::spawn(commands::prepare_startup_data);
                if let Ok(mut guard) = app.state::<AppState>().prewarm_handle.lock() {
                    *guard = Some(prewarm_handle);
                }
                Ok(())
            })
            .manage(AppState::default())
            .manage(terminal::TerminalState::default())
            .manage(ai::AiState::default())
            .manage(watcher::VaultWatcherState::default())
            .invoke_handler(tauri::generate_handler![
                commands::vault::get_startup_state,
                commands::vault::confirm_window_close,
                commands::vault::pick_folder_path,
                commands::vault::open_folder,
                commands::vault::refresh_vault,
                commands::notes::open_note,
                commands::notes::check_note_on_disk,
                commands::notes::save_note_blocks,
                commands::notes::save_note_raw,
                commands::notes::parse_raw_markdown,
                commands::notes::serialize_blocks_to_md,
                commands::notes::create_note,
                commands::notes::create_folder,
                commands::notes::rename_entry,
                commands::notes::delete_entry,
                commands::vault::resolve_link,
                commands::vault::save_ui_prefs,
                commands::vault::set_window_zoom,
                commands::assets::save_pasted_image,
                commands::assets::trash_unused_asset,
                commands::assets::restore_trashed_asset,
                commands::assets::read_image_data_url,
                commands::terminal::terminal_start,
                commands::terminal::terminal_run,
                commands::terminal::terminal_interrupt,
                commands::terminal::terminal_set_cwd,
                commands::terminal::terminal_complete_path,
                commands::ai::get_ai_prefs,
                commands::ai::save_ai_prefs,
                commands::ai::ai_chat_stream,
                commands::ai::ai_cancel_stream,
                commands::ai::ai_list_models,
                commands::ai::get_cached_models,
                commands::ai::test_web_search,
                commands::ai::ai_list_chats,
                commands::ai::ai_load_chat,
                commands::ai::ai_save_chat,
                commands::ai::ai_update_chat_meta,
                commands::ai::ai_delete_chat,
                commands::ai::ai_list_skills,
                commands::ai::ai_save_skill,
                commands::ai::ai_delete_skill,
                commands::vault::search_vault,
                commands::vault::resolve_block_reference,
                commands::vault::get_vault_graph,
                commands::vault::get_vault_graph_binary,
                commands::vault::get_graph_layout_binary,
                commands::vault::open_external_url,
                commands::vault::get_git_branch,
                commands::vault::get_backlinks,
                commands::vault::list_dir_children,
                commands::vault::search_pages_quick,
                commands::folders::get_folder_overview,
                commands::folders::save_folder_properties,
                commands::folders::save_folder_template,
                commands::folders::delete_folder_template,
                commands::folders::create_note_from_template,
            ])
            .on_window_event(|window, event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let state = window.app_handle().state::<AppState>();
                    if state.close_guard_ready.load(Ordering::SeqCst)
                        && !state.allow_close.load(Ordering::SeqCst)
                    {
                        api.prevent_close();
                        let _ = window.app_handle().emit("app:close-requested", ());
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    commands::purge_active_vault_trash(window.app_handle());
                }
                #[cfg(windows)]
                tauri::WindowEvent::Focused(focused) => {
                    let is_focused = *focused;
                    if let Some(wv_win) = window.app_handle().get_webview_window(window.label()) {
                        let _ = wv_win.with_webview(move |wv| {
                            use webview2_com::Microsoft::Web::WebView2::Win32::{
                                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                            };
                            use windows_core::Interface;
                            // SAFETY: `wv.controller()` returns a valid `ICoreWebView2Controller` owned by WebView2
                            // on the UI thread inside `with_webview`. Querying `ICoreWebView2_19` via COM `cast`
                            // gracefully returns `Err` on older WebView2 runtimes and sets the memory target level.
                            unsafe {
                                if let Ok(core) = wv.controller().CoreWebView2() {
                                    if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
                                        let level = if is_focused {
                                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                                        } else {
                                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                                        };
                                        let _ = core19.SetMemoryUsageTargetLevel(level);
                                    }
                                }
                            }
                        });
                    }
                }
                _ => {}
            })
            .build(tauri::generate_context!())
            .expect("error while running Skillweaver")
            .run(|app_handle, event| {
                if matches!(event, tauri::RunEvent::Exit) {
                    commands::purge_active_vault_trash(app_handle);
                }
            });
    }
}
