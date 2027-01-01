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
pub mod autostart;
pub mod base64;
#[cfg_attr(test, allow(dead_code))]
mod commands;
pub mod error;
pub mod folder;
pub mod fs_util;
pub mod markdown;
pub mod mcp;
pub mod prefs;
pub mod recovery;
pub mod single_instance;
pub mod terminal;
pub mod updater;
pub mod vault;
pub mod watcher;

#[cfg(not(test))]
use commands::AppState;
#[cfg(not(test))]
use std::sync::atomic::Ordering;
#[cfg(not(test))]
use tauri::{Emitter, Manager};

#[cfg(any(windows, test))]
mod memory_hint {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    pub(crate) const UNFOCUSED_LOW_DELAY: Duration = Duration::from_secs(30);
    pub(crate) const MINIMIZED_LOW_DELAY: Duration = Duration::from_secs(5);

    #[derive(Clone, Copy)]
    struct PendingLow {
        token: u64,
        deadline: Instant,
    }

    struct HintInner {
        focused: bool,
        minimized: bool,
        applied_low: bool,
        pending: Option<PendingLow>,
        shutdown: bool,
    }

    type ApplyHintFn = Arc<dyn Fn(bool) + Send + Sync>;

    struct HintShared {
        token_gen: AtomicU64,
        inner: Mutex<HintInner>,
        cvar: Condvar,
        apply_low: ApplyHintFn,
    }

    /// Coordinates delayed WebView2 memory-target transitions so brief Alt-Tab
    /// switches do not cause unnecessary page-cache trimming or resume stutter.
    pub(crate) struct MemoryHintController {
        shared: Arc<HintShared>,
        unfocused_delay: Duration,
        minimized_delay: Duration,
        worker: Mutex<Option<JoinHandle<()>>>,
    }

    impl MemoryHintController {
        pub(crate) fn new(apply_low: ApplyHintFn) -> Self {
            Self::new_with_delays(apply_low, UNFOCUSED_LOW_DELAY, MINIMIZED_LOW_DELAY)
        }

        pub(crate) fn new_with_delays(
            apply_low: ApplyHintFn,
            unfocused_delay: Duration,
            minimized_delay: Duration,
        ) -> Self {
            let shared = Arc::new(HintShared {
                token_gen: AtomicU64::new(0),
                inner: Mutex::new(HintInner {
                    focused: true,
                    minimized: false,
                    applied_low: false,
                    pending: None,
                    shutdown: false,
                }),
                cvar: Condvar::new(),
                apply_low,
            });
            Self {
                shared,
                unfocused_delay,
                minimized_delay,
                worker: Mutex::new(None),
            }
        }

        fn ensure_worker(&self) {
            let Ok(mut guard) = self.worker.lock() else {
                return;
            };
            if guard.is_some() {
                return;
            }
            let shared = Arc::clone(&self.shared);
            let handle = std::thread::Builder::new()
                .name("sw-memory-hint".to_string())
                .spawn(move || Self::worker_loop(shared))
                .ok();
            *guard = handle;
        }

        fn worker_loop(shared: Arc<HintShared>) {
            loop {
                let pending_token: u64;
                {
                    let Ok(mut guard) = shared.inner.lock() else {
                        return;
                    };
                    loop {
                        if guard.shutdown {
                            return;
                        }
                        if guard.focused {
                            guard.pending = None;
                            let Ok(next) = shared.cvar.wait(guard) else {
                                return;
                            };
                            guard = next;
                            continue;
                        }
                        let Some(pending) = guard.pending else {
                            let Ok(next) = shared.cvar.wait(guard) else {
                                return;
                            };
                            guard = next;
                            continue;
                        };
                        let now = Instant::now();
                        if now >= pending.deadline {
                            guard.pending = None;
                            pending_token = pending.token;
                            if shared.token_gen.load(Ordering::SeqCst) == pending_token {
                                guard.applied_low = true;
                            }
                            break;
                        }
                        let wait_for = pending.deadline.saturating_duration_since(now);
                        let Ok((next, _)) = shared.cvar.wait_timeout(guard, wait_for) else {
                            return;
                        };
                        guard = next;
                    }
                }

                // Re-check atomic generation token outside the mutex so a concurrent
                // Focused(true) transition cancels stale LOW writes deterministically.
                if shared.token_gen.load(Ordering::SeqCst) == pending_token {
                    (shared.apply_low)(true);
                }
            }
        }

        pub(crate) fn select_delay(&self, minimized: bool) -> Duration {
            if minimized {
                self.minimized_delay
            } else {
                self.unfocused_delay
            }
        }

        pub(crate) fn on_focus_changed(&self, focused: bool, minimized: bool) {
            if focused {
                self.shared.token_gen.fetch_add(1, Ordering::SeqCst);
                if let Ok(mut guard) = self.shared.inner.lock() {
                    guard.focused = true;
                    guard.minimized = minimized;
                    guard.applied_low = false;
                    guard.pending = None;
                    self.shared.cvar.notify_all();
                }
                (self.shared.apply_low)(false);
                return;
            }

            let delay = self.select_delay(minimized);
            let deadline = Instant::now() + delay;
            self.ensure_worker();
            if let Ok(mut guard) = self.shared.inner.lock() {
                let token = self.shared.token_gen.fetch_add(1, Ordering::SeqCst) + 1;
                guard.focused = false;
                guard.minimized = minimized;
                guard.applied_low = false;
                guard.pending = Some(PendingLow { token, deadline });
                self.shared.cvar.notify_all();
            }
        }

        pub(crate) fn on_minimized_changed(&self, minimized: bool) {
            let short_deadline = Instant::now() + self.minimized_delay;
            let mut needs_worker = false;
            if let Ok(mut guard) = self.shared.inner.lock() {
                guard.minimized = minimized;
                if !guard.focused && minimized && !guard.applied_low {
                    let deadline = match guard.pending {
                        Some(p) if p.deadline <= short_deadline => p.deadline,
                        _ => short_deadline,
                    };
                    let token = self.shared.token_gen.fetch_add(1, Ordering::SeqCst) + 1;
                    guard.pending = Some(PendingLow { token, deadline });
                    needs_worker = true;
                    self.shared.cvar.notify_all();
                }
            }
            if needs_worker {
                self.ensure_worker();
            }
        }

        #[cfg_attr(test, allow(dead_code))]
        pub(crate) fn force_low_now(&self) {
            self.shared.token_gen.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.shared.inner.lock() {
                guard.focused = false;
                guard.minimized = true;
                guard.applied_low = true;
                guard.pending = None;
                self.shared.cvar.notify_all();
            }
            (self.shared.apply_low)(true);
        }
    }

    impl Drop for MemoryHintController {
        fn drop(&mut self) {
            self.shared.token_gen.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = self.shared.inner.lock() {
                guard.shutdown = true;
                guard.pending = None;
                self.shared.cvar.notify_all();
            }
            if let Ok(mut worker) = self.worker.lock() {
                if let Some(handle) = worker.take() {
                    let _ = handle.join();
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::mpsc;

        #[test]
        fn selects_expected_delays_for_unfocused_and_minimized() {
            let ctrl = MemoryHintController::new(Arc::new(|_| {}));
            assert_eq!(ctrl.select_delay(false), Duration::from_secs(30));
            assert_eq!(ctrl.select_delay(true), Duration::from_secs(5));
        }

        #[test]
        fn quick_focus_restore_cancels_pending_low_and_emits_normal() {
            let (tx, rx) = mpsc::channel();
            let ctrl = MemoryHintController::new_with_delays(
                Arc::new(move |low| {
                    let _ = tx.send(low);
                }),
                Duration::from_millis(60),
                Duration::from_millis(15),
            );

            ctrl.on_focus_changed(false, false);
            std::thread::sleep(Duration::from_millis(15));
            ctrl.on_focus_changed(true, false);

            // Immediately receives Normal (false), and wait past original 60ms deadline
            // to prove cancelled LOW never fires.
            assert!(!rx.recv_timeout(Duration::from_millis(50)).unwrap());
            assert!(rx.recv_timeout(Duration::from_millis(100)).is_err());
        }

        #[test]
        fn minimizing_while_unfocused_tightens_delay_to_minimized_window() {
            let (tx, rx) = mpsc::channel();
            let ctrl = MemoryHintController::new_with_delays(
                Arc::new(move |low| {
                    let _ = tx.send(low);
                }),
                Duration::from_secs(5),
                Duration::from_millis(25),
            );

            ctrl.on_focus_changed(false, false);
            ctrl.on_minimized_changed(true);
            assert!(rx.recv_timeout(Duration::from_millis(250)).unwrap());
        }

        #[test]
        fn stale_token_never_applies_low_hint() {
            let (tx, rx) = mpsc::channel();
            let shared = Arc::new(HintShared {
                token_gen: AtomicU64::new(2),
                inner: Mutex::new(HintInner {
                    focused: false,
                    minimized: false,
                    applied_low: false,
                    pending: Some(PendingLow {
                        token: 1, // Already superseded by token 2
                        deadline: Instant::now(),
                    }),
                    shutdown: false,
                }),
                cvar: Condvar::new(),
                apply_low: Arc::new(move |low| {
                    let _ = tx.send(low);
                }),
            });

            let s2 = Arc::clone(&shared);
            let handle = std::thread::spawn(move || MemoryHintController::worker_loop(s2));
            assert!(rx.recv_timeout(Duration::from_millis(60)).is_err());
            if let Ok(mut guard) = shared.inner.lock() {
                guard.shutdown = true;
                shared.cvar.notify_all();
            }
            let _ = handle.join();
        }
    }
}

#[cfg(all(windows, not(test)))]
pub(crate) fn set_webview_visible(app: &tauri::AppHandle, visible: bool) {
    if let Some(wv_win) = app.get_webview_window("main") {
        let _ = wv_win.with_webview(move |wv| {
            // SAFETY: `wv.controller()` returns a valid `ICoreWebView2Controller` on the UI thread.
            unsafe {
                let _ = wv.controller().SetIsVisible(visible);
            }
        });
    }
}

#[cfg(all(windows, not(test)))]
pub(crate) fn force_memory_hint_low(app: &tauri::AppHandle) {
    let (ctrl, _) = &*app.state::<(
        memory_hint::MemoryHintController,
        std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
    )>();
    ctrl.force_low_now();
}

#[cfg(not(test))]
fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
        .max(1)
}

#[cfg(any(windows, test))]
fn compute_minimize_visibility_transition(
    currently_hidden_for_min: bool,
    minimized: bool,
    window_visible: bool,
) -> (bool, Option<bool>) {
    if minimized {
        if !currently_hidden_for_min {
            (true, Some(false))
        } else {
            (true, None)
        }
    } else if currently_hidden_for_min {
        if window_visible {
            (false, Some(true))
        } else {
            (false, None)
        }
    } else {
        (false, None)
    }
}

#[cfg(not(test))]
fn restore_main_window(app: &tauri::AppHandle) {
    #[cfg(windows)]
    {
        app.state::<AppState>()
            .minimized_hidden
            .store(false, Ordering::SeqCst);
        set_webview_visible(app, true);
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
    #[cfg(windows)]
    {
        let (ctrl, _) = &*app.state::<(
            memory_hint::MemoryHintController,
            std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
        )>();
        ctrl.on_focus_changed(true, false);
    }
}

#[cfg(not(test))]
fn request_app_quit(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    state.quitting.store(true, Ordering::SeqCst);
    if state.close_guard_ready.load(Ordering::SeqCst) && !state.allow_close.load(Ordering::SeqCst) {
        restore_main_window(app);
        let _ = app.emit("app:close-requested", ());
    } else {
        app.exit(0);
    }
}

#[cfg(any(windows, test))]
pub(crate) const BASE_BROWSER_ARGS: &str = "--disable-background-networking --disable-component-update --disable-extensions --disable-sync --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,MediaRouter";

#[cfg(any(windows, test))]
pub(crate) fn build_browser_args(use_low_power: bool) -> String {
    if use_low_power {
        format!("{BASE_BROWSER_ARGS} --force_low_power_gpu")
    } else {
        BASE_BROWSER_ARGS.to_string()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    run_with_options(false);
}

pub fn run_with_options(start_in_tray: bool) {
    #[cfg(not(test))]
    {
        let instance_guard = match single_instance::acquire_or_wake_existing() {
            single_instance::AcquireOutcome::Primary(guard) => guard,
            single_instance::AcquireOutcome::SecondarySignaled => return,
        };

        let just_updated = updater::consume_just_updated_version();
        let effective_start_in_tray =
            updater::resolve_effective_start_in_tray(start_in_tray, just_updated.as_deref());
        let app_state = AppState {
            just_updated_to: std::sync::Mutex::new(just_updated),
            ..AppState::default()
        };

        let builder = tauri::Builder::default()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .setup(move |app| {
                autostart::sync_installed_autostart_if_enabled(updater::is_installed_build());
                let mut saved = prefs::load_prefs_and_migrate();
                let (effective_graphics, _fell_back) =
                    match (prefs::prefs_path(), prefs::gpu_boot_pending_path()) {
                        (Some(p_path), Some(pending_path)) => {
                            prefs::resolve_startup_graphics_mode_at(
                                &p_path,
                                &pending_path,
                                &mut saved,
                            )
                        }
                        _ => (prefs::GRAPHICS_MODE_AUTO, false),
                    };

                let prewarm_prefs = saved.clone();
                let prewarm_handle = std::thread::spawn(move || {
                    commands::prepare_startup_data_with_prefs(prewarm_prefs)
                });
                if let Ok(mut guard) = app.state::<AppState>().prewarm_handle.lock() {
                    *guard = Some(prewarm_handle);
                }

                let bg = match prefs::normalize_theme(&saved.theme) {
                    "afternoon" => tauri::window::Color(242, 201, 162, 255),
                    "night" => tauri::window::Color(17, 27, 43, 255),
                    _ => tauri::window::Color(132, 208, 212, 255),
                };

                let build_main_window = |use_low_power: bool| {
                    #[cfg_attr(not(windows), allow(unused_mut))]
                    let mut win_builder = tauri::WebviewWindowBuilder::new(
                        app,
                        "main",
                        tauri::WebviewUrl::App("index.html".into()),
                    )
                    .title("Skillweaver")
                    .inner_size(1180.0, 780.0)
                    .min_inner_size(720.0, 480.0)
                    .resizable(true)
                    .center()
                    .decorations(false)
                    .shadow(true)
                    .disable_drag_drop_handler()
                    .visible(!effective_start_in_tray)
                    .background_color(bg);

                    #[cfg(windows)]
                    {
                        let args = build_browser_args(use_low_power);
                        win_builder = win_builder.additional_browser_args(&args);
                    }
                    #[cfg(not(windows))]
                    {
                        let _ = use_low_power;
                    }
                    win_builder.build()
                };

                let use_low_power = effective_graphics == prefs::GRAPHICS_MODE_LOW_POWER;
                let win = match build_main_window(use_low_power) {
                    Ok(w) => w,
                    Err(_err) if use_low_power => {
                        saved.graphics_mode = prefs::GRAPHICS_MODE_AUTO.to_string();
                        let _ = prefs::save_prefs(&saved);
                        prefs::mark_graphics_boot_ok();
                        build_main_window(false)?
                    }
                    Err(err) => return Err(err.into()),
                };
                let _ = win.set_zoom(prefs::ZOOM_BASE_SCALE);
                #[cfg(windows)]
                {
                    let (_, slot) = &*app.state::<(
                        memory_hint::MemoryHintController,
                        std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
                    )>();
                    let _ = slot.set(app.handle().clone());
                }

                // Build Windows system tray icon for pre-warmed instant reopen.
                {
                    use tauri::menu::{Menu, MenuItem};
                    use tauri::tray::{
                        MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent,
                    };
                    let open_item = MenuItem::with_id(
                        app,
                        "tray-open",
                        "Open Skillweaver",
                        true,
                        None::<&str>,
                    )?;
                    let quit_item = MenuItem::with_id(
                        app,
                        "tray-quit",
                        "Quit Skillweaver",
                        true,
                        None::<&str>,
                    )?;
                    let menu = Menu::with_items(app, &[&open_item, &quit_item])?;
                    let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                        .menu(&menu)
                        .tooltip("Skillweaver")
                        .show_menu_on_left_click(false)
                        .on_menu_event(|app_handle, event| match event.id().as_ref() {
                            "tray-open" => restore_main_window(app_handle),
                            "tray-quit" => request_app_quit(app_handle),
                            _ => {}
                        })
                        .on_tray_icon_event(|tray, event| {
                            if let TrayIconEvent::Click {
                                button: MouseButton::Left,
                                button_state: MouseButtonState::Up,
                                ..
                            } = event
                            {
                                restore_main_window(tray.app_handle());
                            }
                        });
                    if let Some(icon) = app.default_window_icon() {
                        tray_builder = tray_builder.icon(icon.clone());
                    }
                    let _ = tray_builder.build(app);
                }

                let wake_handle = app.handle().clone();
                instance_guard.start_wake_listener(move || {
                    restore_main_window(&wake_handle);
                });
                // Keep the guard alive for the lifetime of the app process.
                let _ = app.manage(std::sync::Mutex::new(Some(instance_guard)));

                if effective_start_in_tray {
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.hide();
                    }
                    #[cfg(windows)]
                    {
                        set_webview_visible(app.handle(), false);
                        let (ctrl, _) = &*app.state::<(
                            memory_hint::MemoryHintController,
                            std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
                        )>();
                        ctrl.force_low_now();
                    }
                }
                Ok(())
            })
            .manage(app_state)
            .manage(updater::UpdaterState::default())
            .manage(terminal::TerminalState::default())
            .manage(ai::AiState::default());

        #[cfg(windows)]
        let builder = {
            let handle_slot: std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>> =
                std::sync::Arc::new(std::sync::OnceLock::new());
            let apply_slot = std::sync::Arc::clone(&handle_slot);
            let hint_ctrl =
                memory_hint::MemoryHintController::new(std::sync::Arc::new(move |low| {
                    let Some(app_handle) = apply_slot.get() else {
                        return;
                    };
                    if let Some(wv_win) = app_handle.get_webview_window("main") {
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
                                        let level = if low {
                                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                                        } else {
                                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                                        };
                                        let _ = core19.SetMemoryUsageTargetLevel(level);
                                    }
                                }
                            }
                        });
                    }
                }));
            builder.manage((hint_ctrl, handle_slot))
        };

        builder
            .manage(watcher::VaultWatcherState::default())
            .invoke_handler(tauri::generate_handler![
                commands::vault::get_startup_state,
                commands::vault::confirm_window_close,
                commands::vault::confirm_hide_to_tray,
                commands::vault::cancel_window_close,
                commands::vault::ack_window_close_request,
                commands::vault::pick_folder_path,
                commands::vault::open_folder,
                commands::vault::create_default_notes_folder,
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
                commands::notes::list_trashed_entries,
                commands::notes::read_trashed_entry_preview,
                commands::notes::restore_trashed_entry,
                commands::notes::delete_trashed_entry_forever,
                commands::notes::count_folder_notes,
                commands::notes::save_recovery_snapshot,
                commands::notes::list_recovery_snapshots,
                commands::notes::recover_recovery_snapshot_as_new_note,
                commands::notes::save_recovery_draft,
                commands::notes::clear_recovery_draft,
                commands::notes::list_recovery_drafts,
                commands::vault::resolve_link,
                commands::vault::save_ui_prefs,
                commands::vault::set_window_zoom,
                commands::vault::notify_graph_closed,
                commands::assets::save_pasted_image,
                commands::assets::trash_unused_asset,
                commands::assets::restore_trashed_asset,
                commands::assets::read_image_data_url,
                commands::assets::fetch_remote_image,
                commands::terminal::terminal_start,
                commands::terminal::terminal_run,
                commands::terminal::terminal_interrupt,
                commands::terminal::terminal_set_cwd,
                commands::terminal::terminal_complete_path,
                commands::ai::get_ai_prefs,
                commands::ai::save_ai_prefs,
                commands::ai::ai_chat_stream,
                commands::ai::ai_cancel_stream,
                commands::ai::ai_resolve_tool_approval,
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
                commands::vault::get_note_local_graph,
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
                commands::history::history_get_settings,
                commands::history::history_update_settings,
                commands::history::history_preview_retention_limit,
                commands::history::history_set_retention_limit,
                commands::history::history_list_note_versions,
                commands::history::history_list_deleted_notes,
                commands::history::history_list_versions_by_id,
                commands::history::history_read_version,
                commands::history::history_restore_version,
                commands::history::history_record_external_reload,
                commands::history::history_purge_note,
                commands::history::history_purge_vault,
                commands::updater::get_launch_at_login,
                commands::updater::set_launch_at_login,
                commands::updater::get_update_environment,
                commands::updater::check_for_updates,
                commands::updater::updater_download_update,
                commands::updater::updater_has_active_mcp,
                commands::updater::updater_install_downloaded_update,
            ])
            .on_window_event(|window, event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    let state = window.app_handle().state::<AppState>();
                    if state.allow_close.load(Ordering::SeqCst) {
                        return;
                    }
                    let is_quitting = state.quitting.load(Ordering::SeqCst);
                    let wants_tray = !is_quitting && prefs::load_prefs().close_to_tray;
                    if !state.close_guard_ready.load(Ordering::SeqCst) {
                        if wants_tray {
                            api.prevent_close();
                            let _ = window.hide();
                            #[cfg(windows)]
                            {
                                set_webview_visible(window.app_handle(), false);
                                force_memory_hint_low(window.app_handle());
                            }
                        }
                        return;
                    }
                    // Frozen-UI escape hatch: if a previous close/hide request was never
                    // acknowledged within 4 seconds, let the user hide or exit anyway.
                    let now_ms = unix_now_ms();
                    let pending_ms = state.pending_close_request_ms.load(Ordering::SeqCst);
                    if pending_ms > 0 && now_ms.saturating_sub(pending_ms) >= 4000 {
                        state.pending_close_request_ms.store(0, Ordering::SeqCst);
                        if wants_tray {
                            api.prevent_close();
                            let _ = window.hide();
                            #[cfg(windows)]
                            {
                                set_webview_visible(window.app_handle(), false);
                                force_memory_hint_low(window.app_handle());
                            }
                        } else {
                            state.allow_close.store(true, Ordering::SeqCst);
                        }
                        return;
                    }
                    api.prevent_close();
                    let _ = state.pending_close_request_ms.compare_exchange(
                        0,
                        now_ms,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                    if wants_tray {
                        let _ = window.app_handle().emit("app:hide-to-tray", ());
                    } else {
                        let _ = window.app_handle().emit("app:close-requested", ());
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    commands::purge_active_vault_trash(window.app_handle());
                }
                #[cfg(windows)]
                tauri::WindowEvent::Focused(focused) => {
                    let minimized = window.is_minimized().unwrap_or(false);
                    let visible = window.is_visible().unwrap_or(true);
                    let app_handle = window.app_handle();
                    if *focused && !minimized {
                        let state = app_handle.state::<AppState>();
                        let was_min_hidden = state.minimized_hidden.load(Ordering::SeqCst);
                        let (next_hidden, set_vis) =
                            compute_minimize_visibility_transition(was_min_hidden, false, visible);
                        state.minimized_hidden.store(next_hidden, Ordering::SeqCst);
                        if let Some(vis) = set_vis {
                            set_webview_visible(app_handle, vis);
                        }
                    }
                    let (ctrl, _) = &*app_handle.state::<(
                        memory_hint::MemoryHintController,
                        std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
                    )>();
                    ctrl.on_focus_changed(*focused, minimized);
                }
                #[cfg(windows)]
                tauri::WindowEvent::Resized(_) => {
                    let minimized = window.is_minimized().unwrap_or(false);
                    let visible = window.is_visible().unwrap_or(true);
                    let app_handle = window.app_handle();
                    let state = app_handle.state::<AppState>();
                    let was_min_hidden = state.minimized_hidden.load(Ordering::SeqCst);
                    let (next_hidden, set_vis) =
                        compute_minimize_visibility_transition(was_min_hidden, minimized, visible);
                    if next_hidden != was_min_hidden {
                        state.minimized_hidden.store(next_hidden, Ordering::SeqCst);
                    }
                    if let Some(vis) = set_vis {
                        set_webview_visible(app_handle, vis);
                    }
                    let (ctrl, _) = &*app_handle.state::<(
                        memory_hint::MemoryHintController,
                        std::sync::Arc<std::sync::OnceLock<tauri::AppHandle>>,
                    )>();
                    ctrl.on_minimized_changed(minimized);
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
    #[cfg(test)]
    {
        let _ = start_in_tray;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimize_visibility_transitions_preserve_tray_hidden_state() {
        // Active visible window -> minimize hides WebView once.
        assert_eq!(
            compute_minimize_visibility_transition(false, true, true),
            (true, Some(false))
        );
        // Repeated Resized while already minimized does not spam SetIsVisible.
        assert_eq!(
            compute_minimize_visibility_transition(true, true, true),
            (true, None)
        );
        // Unminimize while window is visible restores WebView.
        assert_eq!(
            compute_minimize_visibility_transition(true, false, true),
            (false, Some(true))
        );
        // Unminimize/event while hidden to tray must never reveal WebView.
        assert_eq!(
            compute_minimize_visibility_transition(true, false, false),
            (false, None)
        );
        assert_eq!(
            compute_minimize_visibility_transition(false, false, false),
            (false, None)
        );
    }

    #[test]
    fn browser_args_keep_single_disable_features_list_and_mode_flag() {
        for use_low_power in [false, true] {
            let args = build_browser_args(use_low_power);
            let tokens: Vec<&str> = args.split_whitespace().collect();
            let disable_flags: Vec<&&str> = tokens
                .iter()
                .filter(|t| t.starts_with("--disable-features="))
                .collect();
            assert_eq!(
                disable_flags.len(),
                1,
                "expected exactly one --disable-features flag"
            );

            let disabled_list: Vec<&str> = disable_flags[0]
                .strip_prefix("--disable-features=")
                .unwrap()
                .split(',')
                .collect();
            for feature in [
                "msWebOOUI",
                "msPdfOOUI",
                "msSmartScreenProtection",
                "Translate",
                "OptimizationHints",
                "MediaRouter",
            ] {
                assert!(
                    disabled_list.contains(&feature),
                    "missing disabled feature {feature} in {args}"
                );
            }
            for base_flag in [
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-extensions",
                "--disable-sync",
            ] {
                assert!(tokens.contains(&base_flag), "missing base flag {base_flag}");
            }
            assert_eq!(
                tokens.contains(&"--force_low_power_gpu"),
                use_low_power,
                "low power flag mismatch for use_low_power={use_low_power}"
            );
        }
    }
}
