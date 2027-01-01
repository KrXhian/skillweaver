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
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const ZOOM_MIN_PERCENT: u32 = 50;
pub const ZOOM_MAX_PERCENT: u32 = 200;
pub const ZOOM_DEFAULT_PERCENT: u32 = 100;
pub const ZOOM_BASE_SCALE: f64 = 0.90;
pub const ZOOM_SCHEMA_VERSION: u32 = 1;
pub const GRAPHICS_MODE_AUTO: &str = "auto";
pub const GRAPHICS_MODE_LOW_POWER: &str = "low_power";
pub const MAX_WORKSPACES: usize = 20;

/// Normalizes persisted or requested graphics mode into `auto` or `low_power`.
pub fn normalize_graphics_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "low_power" | "save_power" | "low-power" | "save-power" => GRAPHICS_MODE_LOW_POWER,
        _ => GRAPHICS_MODE_AUTO,
    }
}

fn default_graphics_mode() -> String {
    GRAPHICS_MODE_AUTO.to_string()
}

/// Normalizes persisted or requested editor width mode into `default` or `wide`.
pub fn normalize_editor_width_mode(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "wide" => "wide",
        _ => "default",
    }
}

/// Normalizes persisted or legacy theme names into the 3 Time-of-Day Pond themes.
pub fn normalize_theme(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "morning" | "light" => "morning",
        "afternoon" => "afternoon",
        "night" | "dark" => "night",
        _ => "morning",
    }
}

/// Clamps a persisted or requested zoom percentage into the supported range.
pub fn sanitize_zoom_percent(percent: u32) -> u32 {
    if percent == 0 {
        ZOOM_DEFAULT_PERCENT
    } else {
        percent.clamp(ZOOM_MIN_PERCENT, ZOOM_MAX_PERCENT)
    }
}

/// Converts a logical user-facing zoom percentage (e.g. 100) into the WebView zoom factor
/// where logical 100% renders at the rebased 0.90 baseline scale.
pub fn effective_zoom_factor(logical_percent: u32) -> f64 {
    ZOOM_BASE_SCALE * (sanitize_zoom_percent(logical_percent) as f64) / 100.0
}

/// Migrates a pre-v1.6.4 zoom percentage once so legacy 90% becomes logical 100%
/// while other valid legacy values preserve apparent size as closely as possible.
pub fn migrate_legacy_zoom_percent(raw_percent: Option<u32>) -> u32 {
    match raw_percent {
        None | Some(0) | Some(90) | Some(100) => ZOOM_DEFAULT_PERCENT,
        Some(p) => {
            let clamped = sanitize_zoom_percent(p);
            let approx = ((clamped as f64) / ZOOM_BASE_SCALE / 10.0).round() as u32 * 10;
            approx.clamp(ZOOM_MIN_PERCENT, ZOOM_MAX_PERCENT)
        }
    }
}

fn default_true() -> bool {
    true
}

/// Persisted UI preferences stored at `%USERPROFILE%\.skillweaver\ui.prefs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct UiPrefs {
    pub last_folder: Option<String>,
    pub last_file: Option<String>,
    pub theme: String,
    pub sidebar_width: u32,
    pub sidebar_collapsed: bool,
    pub terminal_height: u32,
    pub ai_panel_width: u32,
    pub ai_panel_open: bool,
    pub zoom_percent: u32,
    pub zoom_schema_version: u32,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub launch_at_login: bool,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub last_update_check_ms: u64,
    #[serde(default = "default_graphics_mode")]
    pub graphics_mode: String,
    #[serde(default)]
    pub show_token_count: bool,
    #[serde(default)]
    pub show_code_math_toolbar: bool,
    #[serde(default)]
    pub ai_enable_vault_tools: Option<bool>,
    #[serde(default)]
    pub ai_enable_web_search: Option<bool>,
    #[serde(default)]
    pub format_bar_visible: Option<bool>,
    #[serde(default)]
    pub editor_width_mode: Option<String>,
    #[serde(default)]
    pub reduce_animations: Option<bool>,
    #[serde(default)]
    pub read_mode: bool,
    #[serde(default)]
    pub workspaces: Vec<String>,
    #[serde(default)]
    pub last_files_by_workspace: HashMap<String, String>,
    pub collapsed_headings: HashMap<String, Vec<usize>>,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            last_folder: None,
            last_file: None,
            theme: "morning".to_string(),
            sidebar_width: 240,
            sidebar_collapsed: false,
            terminal_height: 240,
            ai_panel_width: 340,
            ai_panel_open: false,
            zoom_percent: ZOOM_DEFAULT_PERCENT,
            zoom_schema_version: ZOOM_SCHEMA_VERSION,
            close_to_tray: true,
            launch_at_login: false,
            auto_check_updates: true,
            last_update_check_ms: 0,
            graphics_mode: default_graphics_mode(),
            show_token_count: false,
            show_code_math_toolbar: false,
            ai_enable_vault_tools: None,
            ai_enable_web_search: None,
            format_bar_visible: None,
            editor_width_mode: None,
            reduce_animations: None,
            read_mode: false,
            workspaces: Vec::new(),
            last_files_by_workspace: HashMap::new(),
            collapsed_headings: HashMap::new(),
        }
    }
}

/// Returns a canonical deduplication key for a workspace folder path.
pub fn workspace_key(raw: &str) -> String {
    let cleaned = clean_folder_path(raw);
    if cleaned.is_empty() {
        return String::new();
    }
    #[cfg(windows)]
    {
        let mut s = cleaned.replace('/', "\\");
        let is_drive_root = s.len() == 3
            && s.as_bytes()[0].is_ascii_alphabetic()
            && s.as_bytes()[1] == b':'
            && s.as_bytes()[2] == b'\\';
        if !is_drive_root {
            while s.len() > 3 && s.ends_with('\\') {
                s.pop();
            }
            if s.len() == 2 && s.as_bytes()[0].is_ascii_alphabetic() && s.as_bytes()[1] == b':' {
                s.push('\\');
            }
        }
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        let mut s = cleaned;
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

/// Cleans, deduplicates, optionally seeds with `active_folder`, and caps saved workspaces.
pub fn sanitize_workspaces(list: Vec<String>, active_folder: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut keys: Vec<String> = Vec::new();

    for raw in list {
        let cleaned = clean_folder_path(&raw);
        let key = workspace_key(&cleaned);
        if key.is_empty() || keys.contains(&key) {
            continue;
        }
        keys.push(key);
        out.push(cleaned);
    }

    if let Some(active_raw) = active_folder {
        let active = clean_folder_path(active_raw);
        let active_key = workspace_key(&active);
        if !active_key.is_empty() {
            if let Some(pos) = keys.iter().position(|k| k == &active_key) {
                out[pos] = active;
            } else {
                keys.insert(0, active_key);
                out.insert(0, active);
            }
        }
    }

    if out.len() > MAX_WORKSPACES {
        out.truncate(MAX_WORKSPACES);
    }
    out
}

/// Updates an existing workspace display path in place or prepends a newly opened workspace.
pub fn touch_workspace(prefs: &mut UiPrefs, folder: &str) {
    let cleaned = clean_folder_path(folder);
    let key = workspace_key(&cleaned);
    if key.is_empty() {
        return;
    }
    prefs.workspaces = sanitize_workspaces(std::mem::take(&mut prefs.workspaces), Some(&cleaned));
}

/// Normalizes keys and drops empty entries in `last_files_by_workspace`.
pub fn sanitize_last_files_by_workspace(map: HashMap<String, String>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for (k, v) in map {
        let nk = workspace_key(&k);
        let nv = v.trim().to_string();
        if !nk.is_empty() && !nv.is_empty() {
            out.insert(nk, nv);
        }
    }
    out
}

/// Strips Windows `\\?\` / `\\?\UNC\` extended-length path prefixes for clean storage.
pub fn clean_folder_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(unc) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = trimmed.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Returns `%USERPROFILE%\.skillweaver\ui.prefs` (or `$HOME/.skillweaver/ui.prefs`).
pub fn prefs_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".skillweaver").join("ui.prefs"))
}

/// Returns `%USERPROFILE%\.skillweaver\gpu_boot_pending` used to auto-recover
/// from a failed WebView2 startup under `--force_low_power_gpu`.
pub fn gpu_boot_pending_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".skillweaver").join("gpu_boot_pending"))
}

/// Resolves the graphics mode to use for this launch. If a previous launch with
/// `low_power` never cleared `pending_path`, automatically falls back to `auto`
/// and persists that fallback so the user is never locked out of their notes.
pub fn resolve_startup_graphics_mode_at(
    prefs_path: &Path,
    pending_path: &Path,
    prefs: &mut UiPrefs,
) -> (&'static str, bool) {
    let requested = normalize_graphics_mode(&prefs.graphics_mode);
    prefs.graphics_mode = requested.to_string();
    if requested == GRAPHICS_MODE_LOW_POWER {
        if pending_path.exists() {
            prefs.graphics_mode = GRAPHICS_MODE_AUTO.to_string();
            let _ = save_prefs_to(prefs_path, prefs);
            let _ = fs::remove_file(pending_path);
            return (GRAPHICS_MODE_AUTO, true);
        }
        if let Some(parent) = pending_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let _ = fs::write(pending_path, b"1");
        return (GRAPHICS_MODE_LOW_POWER, false);
    }
    let _ = fs::remove_file(pending_path);
    (GRAPHICS_MODE_AUTO, false)
}

/// Clears the pending GPU boot marker once the UI successfully starts up.
pub fn mark_graphics_boot_ok_at(pending_path: &Path) {
    if pending_path.exists() {
        let _ = fs::remove_file(pending_path);
    }
}

/// Clears the default pending GPU boot marker.
pub fn mark_graphics_boot_ok() {
    if let Some(path) = gpu_boot_pending_path() {
        mark_graphics_boot_ok_at(&path);
    }
}

/// Loads preferences from a specific path and reports whether a one-time legacy zoom
/// schema migration was applied.
pub fn load_prefs_from_with_migration(path: &Path) -> (UiPrefs, bool) {
    let Ok(raw) = fs::read_to_string(path) else {
        return (UiPrefs::default(), false);
    };

    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
        if let Some(obj) = val.as_object() {
            let has_marker = obj
                .get("zoom_schema_version")
                .and_then(|v| v.as_u64())
                .is_some_and(|v| v >= u64::from(ZOOM_SCHEMA_VERSION));
            let raw_zoom = obj
                .get("zoom_percent")
                .and_then(|v| v.as_u64())
                .and_then(|n| u32::try_from(n).ok());

            let has_token_key = obj.contains_key("show_token_count");
            let has_toolbar_key = obj.contains_key("show_code_math_toolbar");
            let had_existing_folder = obj
                .get("last_folder")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty());

            if let Ok(mut prefs) = serde_json::from_value::<UiPrefs>(val) {
                if had_existing_folder && !has_token_key {
                    prefs.show_token_count = true;
                }
                if had_existing_folder && !has_toolbar_key {
                    prefs.show_code_math_toolbar = true;
                }
                prefs.theme = normalize_theme(&prefs.theme).to_string();
                prefs.graphics_mode = normalize_graphics_mode(&prefs.graphics_mode).to_string();
                prefs.editor_width_mode = prefs
                    .editor_width_mode
                    .as_deref()
                    .map(|raw| normalize_editor_width_mode(raw).to_string());
                prefs.sidebar_width = prefs.sidebar_width.clamp(160, 480);
                prefs.terminal_height = prefs.terminal_height.clamp(120, 600);
                prefs.ai_panel_width = prefs.ai_panel_width.clamp(260, 560);
                prefs.last_folder = prefs
                    .last_folder
                    .map(|f| clean_folder_path(&f))
                    .filter(|f| !f.is_empty());
                prefs.workspaces = sanitize_workspaces(
                    std::mem::take(&mut prefs.workspaces),
                    prefs.last_folder.as_deref(),
                );
                prefs.last_files_by_workspace = sanitize_last_files_by_workspace(std::mem::take(
                    &mut prefs.last_files_by_workspace,
                ));

                let migrated = !has_marker;
                if migrated {
                    prefs.zoom_percent = migrate_legacy_zoom_percent(raw_zoom);
                    prefs.zoom_schema_version = ZOOM_SCHEMA_VERSION;
                } else {
                    prefs.zoom_percent = sanitize_zoom_percent(prefs.zoom_percent);
                    prefs.zoom_schema_version = ZOOM_SCHEMA_VERSION;
                }
                return (prefs, migrated);
            }
        }
    }

    // Legacy fallback: inspect non-empty lines for `folder=...` or an existing folder path.
    let mut prefs = UiPrefs::default();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let candidate = trimmed
            .strip_prefix("folder=")
            .or_else(|| trimmed.strip_prefix("last_folder="))
            .unwrap_or(trimmed)
            .trim_matches('"');
        let cleaned = clean_folder_path(candidate);
        if !cleaned.is_empty() && Path::new(&cleaned).is_dir() {
            prefs.last_folder = Some(cleaned);
            break;
        }
    }
    (prefs, false)
}

/// Loads preferences from a specific path, gracefully handling legacy plain-text or corrupt files.
pub fn load_prefs_from(path: &Path) -> UiPrefs {
    load_prefs_from_with_migration(path).0
}

/// Loads preferences from a specific path and persists any one-time zoom schema migration.
pub fn load_prefs_and_migrate_from(path: &Path) -> UiPrefs {
    let (prefs, migrated) = load_prefs_from_with_migration(path);
    if migrated {
        let _ = save_prefs_to(path, &prefs);
    }
    prefs
}

/// Loads preferences from the default user prefs path.
pub fn load_prefs() -> UiPrefs {
    match prefs_path() {
        Some(path) => load_prefs_from(&path),
        None => UiPrefs::default(),
    }
}

/// Loads preferences from the default user prefs path and persists one-time migrations.
pub fn load_prefs_and_migrate() -> UiPrefs {
    match prefs_path() {
        Some(path) => load_prefs_and_migrate_from(&path),
        None => UiPrefs::default(),
    }
}

/// Saves preferences as pretty JSON atomically to the given path, creating parent directories if needed.
pub fn save_prefs_to(path: &Path, prefs: &UiPrefs) -> Result<(), String> {
    let json = serde_json::to_string_pretty(prefs)
        .map_err(|e| format!("Failed to serialize prefs: {e}"))?;
    crate::fs_util::write_atomic(path, json.as_bytes())
        .map_err(|e| format!("Failed to write prefs {}: {e}", path.display()))
}

/// Saves preferences to the default user prefs path.
pub fn save_prefs(prefs: &UiPrefs) -> Result<(), String> {
    let path = prefs_path().ok_or_else(|| "Could not determine user home directory".to_string())?;
    save_prefs_to(&path, prefs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("skillweaver_prefs_{name}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn round_trip_save_and_load() {
        let dir = temp_dir("rt");
        let path = dir.join(".skillweaver").join("ui.prefs");

        let mut collapsed = HashMap::new();
        collapsed.insert("C:/vault::hero.md".to_string(), vec![0, 3]);
        let prefs = UiPrefs {
            last_folder: Some("C:/vault".to_string()),
            last_file: Some("hero.md".to_string()),
            theme: "afternoon".to_string(),
            sidebar_width: 280,
            sidebar_collapsed: true,
            terminal_height: 300,
            ai_panel_width: 360,
            ai_panel_open: true,
            zoom_percent: 120,
            zoom_schema_version: ZOOM_SCHEMA_VERSION,
            close_to_tray: true,
            launch_at_login: false,
            auto_check_updates: true,
            last_update_check_ms: 0,
            graphics_mode: GRAPHICS_MODE_LOW_POWER.to_string(),
            show_token_count: true,
            show_code_math_toolbar: true,
            ai_enable_vault_tools: None,
            ai_enable_web_search: None,
            format_bar_visible: Some(false),
            editor_width_mode: Some("wide".to_string()),
            reduce_animations: Some(true),
            read_mode: true,
            workspaces: vec!["C:/vault".to_string(), "C:/other".to_string()],
            last_files_by_workspace: HashMap::from([(
                workspace_key("C:/vault"),
                "hero.md".to_string(),
            )]),
            collapsed_headings: collapsed,
        };

        save_prefs_to(&path, &prefs).unwrap();
        let loaded = load_prefs_from(&path);
        assert_eq!(loaded, prefs);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_plain_text_folder_fallback() {
        let dir = temp_dir("legacy");
        let vault_dir = dir.join("my_vault");
        fs::create_dir_all(&vault_dir).unwrap();
        let prefs_file = dir.join("ui.prefs");
        fs::write(&prefs_file, format!("folder={}\n", vault_dir.display())).unwrap();

        let loaded = load_prefs_from(&prefs_file);
        assert_eq!(
            loaded.last_folder.as_deref(),
            Some(vault_dir.to_string_lossy().as_ref())
        );
        assert!(loaded.auto_check_updates);
        assert_eq!(loaded.last_update_check_ms, 0);
        assert_eq!(loaded.theme, "morning");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_prefs_returns_defaults() {
        let dir = temp_dir("corrupt");
        let prefs_file = dir.join("ui.prefs");
        fs::write(&prefs_file, "{not valid json!!!").unwrap();

        let loaded = load_prefs_from(&prefs_file);
        assert_eq!(loaded, UiPrefs::default());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clean_folder_path_strips_extended_windows_prefix() {
        assert_eq!(
            clean_folder_path(r"\\?\C:\Users\alice\notes"),
            r"C:\Users\alice\notes"
        );
        assert_eq!(
            clean_folder_path(r"\\?\UNC\server\share\notes"),
            r"\\server\share\notes"
        );

        let dir = temp_dir("extended");
        let prefs_file = dir.join("ui.prefs");
        fs::write(
            &prefs_file,
            r#"{"last_folder":"\\\\?\\C:\\Users\\alice\\notes","theme":"light"}"#,
        )
        .unwrap();

        let loaded = load_prefs_from(&prefs_file);
        assert_eq!(loaded.last_folder.as_deref(), Some(r"C:\Users\alice\notes"));
        assert_eq!(loaded.theme, "morning");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zoom_percent_defaults_and_clamps() {
        let dir = temp_dir("zoom");
        let prefs_file = dir.join("ui.prefs");

        // Missing zoom_percent field in older ui.prefs should default to 100.
        fs::write(&prefs_file, r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(
            load_prefs_from(&prefs_file).zoom_percent,
            ZOOM_DEFAULT_PERCENT
        );

        // Zero resets to 100.
        fs::write(&prefs_file, r#"{"zoom_percent":0}"#).unwrap();
        assert_eq!(
            load_prefs_from(&prefs_file).zoom_percent,
            ZOOM_DEFAULT_PERCENT
        );

        // Low/high out-of-range values clamp to [50, 200] under current schema.
        fs::write(
            &prefs_file,
            r#"{"zoom_percent":25,"zoom_schema_version":1}"#,
        )
        .unwrap();
        assert_eq!(load_prefs_from(&prefs_file).zoom_percent, ZOOM_MIN_PERCENT);

        fs::write(
            &prefs_file,
            r#"{"zoom_percent":400,"zoom_schema_version":1}"#,
        )
        .unwrap();
        assert_eq!(load_prefs_from(&prefs_file).zoom_percent, ZOOM_MAX_PERCENT);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn zoom_migration_rebases_legacy_values_once_and_preserves_settings() {
        let dir = temp_dir("zoom_mig");

        // Fresh missing file -> defaults without migration flag
        let missing = dir.join("missing.prefs");
        let (fresh, fresh_mig) = load_prefs_from_with_migration(&missing);
        assert_eq!(fresh.zoom_percent, 100);
        assert_eq!(fresh.zoom_schema_version, ZOOM_SCHEMA_VERSION);
        assert!(!fresh_mig);

        // Matrix of legacy prefs without zoom_schema_version
        let cases = [
            (r#"{"theme":"light","sidebar_width":300}"#, 100u32),
            (r#"{"theme":"light","zoom_percent":0}"#, 100),
            (r#"{"theme":"light","zoom_percent":90}"#, 100),
            (r#"{"theme":"light","zoom_percent":100}"#, 100),
            (r#"{"theme":"light","zoom_percent":120}"#, 130),
            (r#"{"theme":"light","zoom_percent":200}"#, 200),
        ];
        for (idx, (json, expected)) in cases.iter().enumerate() {
            let p = dir.join(format!("case_{idx}.prefs"));
            fs::write(&p, json).unwrap();
            let loaded = load_prefs_and_migrate_from(&p);
            assert_eq!(loaded.zoom_percent, *expected, "case {idx}");
            assert_eq!(loaded.theme, "morning");
            assert_eq!(loaded.zoom_schema_version, ZOOM_SCHEMA_VERSION);

            // Second and third loads must NOT migrate again
            let (again1, mig1) = load_prefs_from_with_migration(&p);
            let (again2, mig2) = load_prefs_from_with_migration(&p);
            assert!(!mig1);
            assert!(!mig2);
            assert_eq!(again1.zoom_percent, *expected);
            assert_eq!(again2.zoom_percent, *expected);
        }

        // Unrelated settings preserved and newly saved 90 stays 90
        let custom = dir.join("custom_90.prefs");
        fs::write(
            &custom,
            r#"{"last_folder":"C:/v","last_file":"n.md","theme":"light","sidebar_width":310,"sidebar_collapsed":true,"terminal_height":260,"ai_panel_width":400,"ai_panel_open":true,"zoom_percent":90}"#,
        )
        .unwrap();
        let migrated_custom = load_prefs_and_migrate_from(&custom);
        assert_eq!(migrated_custom.zoom_percent, 100);
        assert_eq!(migrated_custom.sidebar_width, 310);
        assert!(migrated_custom.sidebar_collapsed);
        assert!(migrated_custom.ai_panel_open);

        let mut user_90 = migrated_custom;
        user_90.zoom_percent = 90;
        save_prefs_to(&custom, &user_90).unwrap();
        let (reloaded_90, mig_90) = load_prefs_from_with_migration(&custom);
        assert!(!mig_90);
        assert_eq!(reloaded_90.zoom_percent, 90);

        // Effective zoom conversion matches 0.90 base scale
        assert!((effective_zoom_factor(100) - 0.90).abs() < 1e-9);
        assert!((effective_zoom_factor(90) - 0.81).abs() < 1e-9);
        assert!((effective_zoom_factor(200) - 1.80).abs() < 1e-9);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ai_panel_open_defaults_false_when_missing() {
        let dir = temp_dir("ai_panel_open");
        let prefs_file = dir.join("ui.prefs");

        fs::write(&prefs_file, r#"{"theme":"dark"}"#).unwrap();
        assert!(!load_prefs_from(&prefs_file).ai_panel_open);

        fs::write(&prefs_file, r#"{"theme":"dark","ai_panel_open":true}"#).unwrap();
        assert!(load_prefs_from(&prefs_file).ai_panel_open);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn theme_normalizes_legacy_and_persists_time_of_day() {
        assert_eq!(normalize_theme("morning"), "morning");
        assert_eq!(normalize_theme("light"), "morning");
        assert_eq!(normalize_theme("LIGHT"), "morning");
        assert_eq!(normalize_theme("afternoon"), "afternoon");
        assert_eq!(normalize_theme("Afternoon"), "afternoon");
        assert_eq!(normalize_theme("night"), "night");
        assert_eq!(normalize_theme("dark"), "night");
        assert_eq!(normalize_theme("unknown"), "morning");
        assert_eq!(UiPrefs::default().theme, "morning");

        let dir = temp_dir("theme_tod");
        let p = dir.join("ui.prefs");

        fs::write(&p, r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(load_prefs_from(&p).theme, "night");

        fs::write(&p, r#"{"theme":"light"}"#).unwrap();
        assert_eq!(load_prefs_from(&p).theme, "morning");

        fs::write(&p, r#"{"theme":"afternoon"}"#).unwrap();
        assert_eq!(load_prefs_from(&p).theme, "afternoon");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn f28_graphics_mode_persists_and_auto_falls_back_on_failed_start() {
        assert_eq!(UiPrefs::default().graphics_mode, GRAPHICS_MODE_AUTO);
        assert_eq!(
            normalize_graphics_mode("save_power"),
            GRAPHICS_MODE_LOW_POWER
        );
        assert_eq!(
            normalize_graphics_mode("low_power"),
            GRAPHICS_MODE_LOW_POWER
        );
        assert_eq!(
            normalize_graphics_mode("something_else"),
            GRAPHICS_MODE_AUTO
        );

        let dir = temp_dir("f28_graphics");
        let prefs_file = dir.join(".skillweaver").join("ui.prefs");
        let pending_file = dir.join(".skillweaver").join("gpu_boot_pending");

        // Save low_power preference and verify normal successful boot keeps it.
        let mut p = UiPrefs {
            graphics_mode: GRAPHICS_MODE_LOW_POWER.to_string(),
            ..UiPrefs::default()
        };
        save_prefs_to(&prefs_file, &p).unwrap();

        let (mode1, fell_back1) =
            resolve_startup_graphics_mode_at(&prefs_file, &pending_file, &mut p);
        assert_eq!(mode1, GRAPHICS_MODE_LOW_POWER);
        assert!(!fell_back1);
        assert!(pending_file.exists());

        mark_graphics_boot_ok_at(&pending_file);
        assert!(!pending_file.exists());
        assert_eq!(
            load_prefs_from(&prefs_file).graphics_mode,
            GRAPHICS_MODE_LOW_POWER
        );

        // Next start sets marker again; simulate a crash before mark_graphics_boot_ok_at.
        let (mode2, fell_back2) =
            resolve_startup_graphics_mode_at(&prefs_file, &pending_file, &mut p);
        assert_eq!(mode2, GRAPHICS_MODE_LOW_POWER);
        assert!(!fell_back2);
        assert!(pending_file.exists());

        // Subsequent start detects stale marker and automatically reverts to auto.
        let mut reloaded = load_prefs_from(&prefs_file);
        let (mode3, fell_back3) =
            resolve_startup_graphics_mode_at(&prefs_file, &pending_file, &mut reloaded);
        assert_eq!(mode3, GRAPHICS_MODE_AUTO);
        assert!(fell_back3);
        assert!(!pending_file.exists());
        assert_eq!(reloaded.graphics_mode, GRAPHICS_MODE_AUTO);
        assert_eq!(
            load_prefs_from(&prefs_file).graphics_mode,
            GRAPHICS_MODE_AUTO
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn f15_new_profile_defaults_off_and_existing_profile_preserves_on() {
        let fresh = UiPrefs::default();
        assert!(!fresh.show_token_count);
        assert!(!fresh.show_code_math_toolbar);

        let dir = temp_dir("f15_defaults");
        let existing_file = dir.join("existing.prefs");
        fs::write(
            &existing_file,
            r#"{"last_folder":"C:\\Notes","theme":"morning"}"#,
        )
        .unwrap();
        let existing = load_prefs_from(&existing_file);
        assert!(existing.show_token_count);
        assert!(existing.show_code_math_toolbar);

        let explicit_off = dir.join("explicit_off.prefs");
        fs::write(
            &explicit_off,
            r#"{"last_folder":"C:\\Notes","show_token_count":false,"show_code_math_toolbar":false}"#,
        )
        .unwrap();
        let reloaded = load_prefs_from(&explicit_off);
        assert!(!reloaded.show_token_count);
        assert!(!reloaded.show_code_math_toolbar);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn f2_ai_tool_permissions_round_trip_and_legacy_none() {
        let dir = temp_dir("f2_ai_perms");
        let legacy_file = dir.join("legacy.prefs");
        fs::write(
            &legacy_file,
            r#"{"last_folder":"C:\\Notes","theme":"morning"}"#,
        )
        .unwrap();
        let legacy = load_prefs_from(&legacy_file);
        assert_eq!(legacy.ai_enable_vault_tools, None);
        assert_eq!(legacy.ai_enable_web_search, None);

        let prefs_file = dir.join("ui.prefs");
        let prefs = UiPrefs {
            ai_enable_vault_tools: Some(false),
            ai_enable_web_search: Some(true),
            ..UiPrefs::default()
        };
        save_prefs_to(&prefs_file, &prefs).unwrap();
        let reloaded = load_prefs_from(&prefs_file);
        assert_eq!(reloaded.ai_enable_vault_tools, Some(false));
        assert_eq!(reloaded.ai_enable_web_search, Some(true));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_mode_defaults_false_for_legacy_and_round_trips() {
        assert!(!UiPrefs::default().read_mode);

        let dir = temp_dir("read_mode");
        let legacy_file = dir.join("legacy.prefs");
        fs::write(
            &legacy_file,
            r#"{"last_folder":"C:\\Notes","theme":"morning"}"#,
        )
        .unwrap();
        let legacy = load_prefs_from(&legacy_file);
        assert!(!legacy.read_mode);

        let prefs_file = dir.join("ui.prefs");
        let prefs = UiPrefs {
            read_mode: true,
            ..UiPrefs::default()
        };
        save_prefs_to(&prefs_file, &prefs).unwrap();
        let reloaded = load_prefs_from(&prefs_file);
        assert!(reloaded.read_mode);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn workspaces_sanitize_dedupe_cap_and_round_trip() {
        let dir = temp_dir("workspaces");
        let legacy_file = dir.join("legacy.prefs");
        fs::write(
            &legacy_file,
            r#"{"last_folder":"C:\\Notes\\Main","theme":"morning"}"#,
        )
        .unwrap();
        let legacy = load_prefs_from(&legacy_file);
        assert_eq!(legacy.workspaces, vec![r"C:\Notes\Main".to_string()]);

        // Case-insensitive and \\?\ prefix dedupe keeps original slot stable
        let mut prefs = UiPrefs {
            workspaces: vec![r"C:\Alpha".to_string(), r"C:\Beta".to_string()],
            ..UiPrefs::default()
        };
        touch_workspace(&mut prefs, r"\\?\c:\beta\");
        assert_eq!(
            prefs.workspaces,
            vec![r"C:\Alpha".to_string(), r"c:\beta\".to_string()]
        );
        // Wait: clean_folder_path preserves trailing slash only in display; dedupe key still matches.
        touch_workspace(&mut prefs, r"C:\Gamma");
        assert_eq!(prefs.workspaces[0], r"C:\Gamma");
        assert_eq!(prefs.workspaces.len(), 3);

        // Cap at MAX_WORKSPACES
        for i in 0..(MAX_WORKSPACES + 5) {
            touch_workspace(&mut prefs, &format!(r"C:\Vault_{i}"));
        }
        assert_eq!(prefs.workspaces.len(), MAX_WORKSPACES);

        // Round trip with last_files_by_workspace
        prefs
            .last_files_by_workspace
            .insert(r"C:\Vault_24".to_string(), "index.md".to_string());
        prefs.last_files_by_workspace =
            sanitize_last_files_by_workspace(prefs.last_files_by_workspace);
        let prefs_file = dir.join("ui.prefs");
        save_prefs_to(&prefs_file, &prefs).unwrap();
        let reloaded = load_prefs_from(&prefs_file);
        assert_eq!(reloaded.workspaces.len(), MAX_WORKSPACES);
        assert_eq!(
            reloaded
                .last_files_by_workspace
                .get(&workspace_key(r"c:\vault_24"))
                .map(String::as_str),
            Some("index.md")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn display_prefs_round_trip_legacy_none_and_normalize_width() {
        let dir = temp_dir("display_prefs");
        let legacy_file = dir.join("legacy.prefs");
        fs::write(
            &legacy_file,
            r#"{"last_folder":"C:\\Notes","theme":"morning"}"#,
        )
        .unwrap();
        let legacy = load_prefs_from(&legacy_file);
        assert_eq!(legacy.format_bar_visible, None);
        assert_eq!(legacy.editor_width_mode, None);
        assert_eq!(legacy.reduce_animations, None);

        let prefs_file = dir.join("ui.prefs");
        let prefs = UiPrefs {
            format_bar_visible: Some(false),
            editor_width_mode: Some("  WIDE ".to_string()),
            reduce_animations: Some(true),
            ..UiPrefs::default()
        };
        save_prefs_to(&prefs_file, &prefs).unwrap();
        let reloaded = load_prefs_from(&prefs_file);
        assert_eq!(reloaded.format_bar_visible, Some(false));
        assert_eq!(reloaded.editor_width_mode.as_deref(), Some("wide"));
        assert_eq!(reloaded.reduce_animations, Some(true));

        let invalid_file = dir.join("invalid.prefs");
        fs::write(&invalid_file, r#"{"editor_width_mode":"ultra-bogus"}"#).unwrap();
        let normalized = load_prefs_from(&invalid_file);
        assert_eq!(normalized.editor_width_mode.as_deref(), Some("default"));

        let _ = fs::remove_dir_all(&dir);
    }
}
