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
}
