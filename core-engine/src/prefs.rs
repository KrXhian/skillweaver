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

/// Clamps a persisted or requested zoom percentage into the supported range.
pub fn sanitize_zoom_percent(percent: u32) -> u32 {
    if percent == 0 {
        ZOOM_DEFAULT_PERCENT
    } else {
        percent.clamp(ZOOM_MIN_PERCENT, ZOOM_MAX_PERCENT)
    }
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
    pub collapsed_headings: HashMap<String, Vec<usize>>,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self {
            last_folder: None,
            last_file: None,
            theme: "dark".to_string(),
            sidebar_width: 240,
            sidebar_collapsed: false,
            terminal_height: 240,
            ai_panel_width: 340,
            ai_panel_open: false,
            zoom_percent: ZOOM_DEFAULT_PERCENT,
            collapsed_headings: HashMap::new(),
        }
    }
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

/// Loads preferences from a specific path, gracefully handling legacy plain-text or corrupt files.
pub fn load_prefs_from(path: &Path) -> UiPrefs {
    let Ok(raw) = fs::read_to_string(path) else {
        return UiPrefs::default();
    };

    if let Ok(mut prefs) = serde_json::from_str::<UiPrefs>(&raw) {
        if prefs.theme != "light" && prefs.theme != "dark" {
            prefs.theme = "dark".to_string();
        }
        prefs.sidebar_width = prefs.sidebar_width.clamp(160, 480);
        prefs.terminal_height = prefs.terminal_height.clamp(120, 600);
        prefs.ai_panel_width = prefs.ai_panel_width.clamp(260, 560);
        prefs.zoom_percent = sanitize_zoom_percent(prefs.zoom_percent);
        prefs.last_folder = prefs
            .last_folder
            .map(|f| clean_folder_path(&f))
            .filter(|f| !f.is_empty());
        return prefs;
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
    prefs
}

/// Loads preferences from the default user prefs path.
pub fn load_prefs() -> UiPrefs {
    match prefs_path() {
        Some(path) => load_prefs_from(&path),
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
            theme: "light".to_string(),
            sidebar_width: 280,
            sidebar_collapsed: true,
            terminal_height: 300,
            ai_panel_width: 360,
            ai_panel_open: true,
            zoom_percent: 120,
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
        assert_eq!(loaded.theme, "dark");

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
        assert_eq!(loaded.theme, "light");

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

        // Low/high out-of-range values clamp to [50, 200].
        fs::write(&prefs_file, r#"{"zoom_percent":25}"#).unwrap();
        assert_eq!(load_prefs_from(&prefs_file).zoom_percent, ZOOM_MIN_PERCENT);

        fs::write(&prefs_file, r#"{"zoom_percent":400}"#).unwrap();
        assert_eq!(load_prefs_from(&prefs_file).zoom_percent, ZOOM_MAX_PERCENT);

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
}
