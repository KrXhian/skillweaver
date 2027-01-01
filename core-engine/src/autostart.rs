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

//! Windows login autostart management (`HKCU\...\Run` with `--tray`).

#[cfg(windows)]
const RUN_KEY_PATH: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_VALUE_NAME: &str = "Skillweaver";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Formats the quoted executable command line used for `--tray` login autostart.
pub fn format_autostart_command(exe_path: &str) -> String {
    format!("\"{}\" --tray", exe_path.trim().trim_matches('"'))
}

/// Reads the raw Windows Run command string for Skillweaver, if present.
pub fn read_launch_at_login_command() -> Option<String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let out = Command::new("reg.exe")
            .args(["query", RUN_KEY_PATH, "/v", RUN_VALUE_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix(RUN_VALUE_NAME) {
                let rest = rest.trim_start();
                if let Some(after_type) = rest.strip_prefix("REG_SZ") {
                    let val = after_type.trim();
                    if !val.is_empty() {
                        return Some(val.to_string());
                    }
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Returns true only when running as an installed build and an existing login entry
/// points to a different executable path.
pub fn should_repoint_autostart(
    is_installed: bool,
    existing_cmd: Option<&str>,
    current_exe: &str,
) -> bool {
    if !is_installed {
        return false;
    }
    let Some(existing) = existing_cmd.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let desired = format_autostart_command(current_exe);
    #[cfg(windows)]
    {
        !existing.eq_ignore_ascii_case(&desired)
    }
    #[cfg(not(windows))]
    {
        existing != desired
    }
}

/// When opening the installed app, repoints an already-enabled "Start at login" entry
/// (for example one created by the portable exe) to the installed executable.
pub fn sync_installed_autostart_if_enabled(is_installed: bool) {
    if !is_installed {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let exe_str = exe.to_string_lossy();
    let existing = read_launch_at_login_command();
    if should_repoint_autostart(is_installed, existing.as_deref(), &exe_str) {
        let _ = set_launch_at_login(true);
    }
}

/// Returns whether Skillweaver is currently registered to start minimized to tray at login.
pub fn is_launch_at_login_enabled() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        Command::new("reg.exe")
            .args(["query", RUN_KEY_PATH, "/v", RUN_VALUE_NAME])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .is_ok_and(|out| out.status.success())
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Enables or disables starting Skillweaver minimized to tray at Windows login.
pub fn set_launch_at_login(enabled: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        if enabled {
            let exe = std::env::current_exe()
                .map_err(|e| format!("Failed to resolve executable path: {e}"))?;
            let exe_str = exe.to_string_lossy();
            let cmd_value = format_autostart_command(&exe_str);
            let out = Command::new("reg.exe")
                .args([
                    "add",
                    RUN_KEY_PATH,
                    "/v",
                    RUN_VALUE_NAME,
                    "/t",
                    "REG_SZ",
                    "/d",
                    &cmd_value,
                    "/f",
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("Failed to update Windows startup entry: {e}"))?;
            if !out.status.success() {
                let err = String::from_utf8_lossy(&out.stderr);
                return Err(format!("Failed to enable launch at login: {}", err.trim()));
            }
            Ok(true)
        } else {
            let out = Command::new("reg.exe")
                .args(["delete", RUN_KEY_PATH, "/v", RUN_VALUE_NAME, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                .map_err(|e| format!("Failed to remove Windows startup entry: {e}"))?;
            if !out.status.success() {
                // Missing value already means autostart is disabled.
                if is_launch_at_login_enabled() {
                    let err = String::from_utf8_lossy(&out.stderr);
                    return Err(format!("Failed to disable launch at login: {}", err.trim()));
                }
            }
            Ok(false)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_quoted_tray_command() {
        assert_eq!(
            format_autostart_command(r"C:\Program Files\Skillweaver\skillweaver.exe"),
            r#""C:\Program Files\Skillweaver\skillweaver.exe" --tray"#
        );
        assert_eq!(
            format_autostart_command(r#"  "C:\bin\skillweaver.exe"  "#),
            r#""C:\bin\skillweaver.exe" --tray"#
        );
    }

    #[test]
    fn repoints_autostart_only_when_installed_and_enabled_elsewhere() {
        let installed = r"C:\Users\Me\AppData\Local\Skillweaver\skillweaver.exe";
        let portable_cmd = r#""C:\Downloads\skillweaver.exe" --tray"#;
        let installed_cmd = format_autostart_command(installed);

        assert!(!should_repoint_autostart(
            false,
            Some(portable_cmd),
            installed
        ));
        assert!(!should_repoint_autostart(true, None, installed));
        assert!(!should_repoint_autostart(true, Some("  "), installed));
        assert!(should_repoint_autostart(
            true,
            Some(portable_cmd),
            installed
        ));
        assert!(!should_repoint_autostart(
            true,
            Some(&installed_cmd),
            installed
        ));
    }
}
