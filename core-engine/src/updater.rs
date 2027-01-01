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

//! Update checker and installer coordination.
//!
//! Portable builds only check `latest.json` and return the download page URL.
//! Installed NSIS builds use `tauri-plugin-updater` for signed download,
//! verification, and passive installation.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

#[cfg(not(test))]
use tauri::{AppHandle, Emitter};
#[cfg(not(test))]
use tauri_plugin_updater::{Update, UpdaterExt};

pub const PRODUCTION_UPDATE_ENDPOINT: &str = "https://skillweaver.ai/updates/latest.json";
pub const DOWNLOAD_PAGE_URL: &str = "https://skillweaver.ai/download/";
pub const RELEASES_PAGE_BASE: &str = "https://github.com/KrXhian/skillweaver/releases/tag/v";

const USER_AGENT: &str = concat!("Skillweaver/", env!("CARGO_PKG_VERSION"));
const PENDING_UPDATE_MARKER_FILE: &str = "updated-to-version.txt";
const MCP_LOCK_PREFIX: &str = "mcp-active-";
const MCP_LOCK_SUFFIX: &str = ".lock";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const READ_TIMEOUT: Duration = Duration::from_secs(45);

/// Result returned to Settings > About when checking for updates.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub is_installed: bool,
    pub has_active_mcp: bool,
    pub release_url: String,
    pub download_url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub checksums_url: Option<String>,
    pub published_at: Option<String>,
}

/// Environment snapshot queried once when the UI initializes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateEnvironment {
    pub current_version: String,
    pub is_installed: bool,
    pub has_active_mcp: bool,
    pub just_updated_to: Option<String>,
}

/// Parsed platform entry from `latest.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatestPlatformEntry {
    pub url: String,
    pub signature: String,
}

/// Parsed `latest.json` update manifest.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatestManifest {
    pub version: String,
    pub pub_date: String,
    pub platform: LatestPlatformEntry,
}

#[derive(Debug, Deserialize)]
struct RawLatestManifest {
    version: String,
    pub_date: String,
    #[serde(default)]
    platforms: HashMap<String, RawLatestPlatform>,
}

#[derive(Debug, Deserialize)]
struct RawLatestPlatform {
    url: String,
    signature: String,
}

#[cfg(not(test))]
#[derive(Debug, Clone, Serialize)]
struct DownloadProgressPayload {
    downloaded: u64,
    total: Option<u64>,
    percent: Option<u8>,
}

#[cfg(not(test))]
pub struct PendingUpdate {
    pub update: Update,
    pub bytes: Option<Vec<u8>>,
}

/// Holds the most recently checked and downloaded update package for this session.
#[derive(Default)]
pub struct UpdaterState {
    #[cfg(not(test))]
    pub pending: Mutex<Option<PendingUpdate>>,
    #[cfg(test)]
    pub _phantom: Mutex<()>,
}

/// Returns the target key used in `latest.json` for this CPU architecture.
pub fn target_arch_key() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "windows-aarch64"
    } else {
        "windows-x86_64"
    }
}

/// Returns `%USERPROFILE%\.skillweaver` (or `$HOME/.skillweaver`).
pub fn skillweaver_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".skillweaver"))
}

/// Returns whether this process is running from a Tauri-installed bundle.
///
/// Release builds without `test-updater` ignore all environment overrides.
pub fn is_installed_build() -> bool {
    #[cfg(any(debug_assertions, feature = "test-updater"))]
    {
        if let Ok(raw) = std::env::var("SKILLWEAVER_TEST_IS_INSTALLED") {
            let trimmed = raw.trim().to_ascii_lowercase();
            if matches!(trimmed.as_str(), "1" | "true" | "yes") {
                return true;
            }
            if matches!(trimmed.as_str(), "0" | "false" | "no") {
                return false;
            }
        }
    }
    tauri::utils::platform::bundle_type().is_some()
}

/// Returns the update manifest URL for this build.
///
/// Release builds without `test-updater` always return `PRODUCTION_UPDATE_ENDPOINT`.
pub fn resolve_update_endpoint() -> String {
    #[cfg(any(debug_assertions, feature = "test-updater"))]
    {
        if let Ok(raw) = std::env::var("SKILLWEAVER_TEST_UPDATE_ENDPOINT") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    PRODUCTION_UPDATE_ENDPOINT.to_string()
}

/// Returns an optional test public key override for debug or `test-updater` builds only.
pub fn resolve_test_pubkey() -> Option<String> {
    #[cfg(any(debug_assertions, feature = "test-updater"))]
    {
        if let Ok(raw) = std::env::var("SKILLWEAVER_TEST_UPDATE_PUBKEY") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn normalized_exe_key(exe_path: &Path) -> String {
    let canonical = fs::canonicalize(exe_path).unwrap_or_else(|_| exe_path.to_path_buf());
    let mut s = canonical.to_string_lossy().to_string();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped.to_string();
    }
    #[cfg(windows)]
    {
        s.make_ascii_lowercase();
    }
    s
}

fn exe_lock_hash16(exe_path: &Path) -> String {
    let norm = normalized_exe_key(exe_path);
    sha256_hex(norm.as_bytes())[..16].to_string()
}

fn current_exe_path() -> Option<PathBuf> {
    std::env::current_exe().ok()
}

/// Exclusive lock guard written by `--mcp` processes so the desktop updater can
/// warn before Tauri force-closes active AI tool sessions sharing the same binary.
pub struct McpSessionLockGuard {
    path: PathBuf,
    file: Option<File>,
}

impl McpSessionLockGuard {
    /// Acquires a per-PID lock file under `%USERPROFILE%\.skillweaver`.
    pub fn acquire() -> Option<Self> {
        let dir = skillweaver_dir()?;
        let exe = current_exe_path()?;
        Self::acquire_in(&dir, &exe)
    }

    /// Acquires a per-PID lock file under `dir` for `exe_path`.
    pub fn acquire_in(dir: &Path, exe_path: &Path) -> Option<Self> {
        fs::create_dir_all(dir).ok()?;
        let pid = std::process::id();
        let hash16 = exe_lock_hash16(exe_path);
        let path = dir.join(format!("{MCP_LOCK_PREFIX}{pid}-{hash16}{MCP_LOCK_SUFFIX}"));
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .ok()?;
        if file.try_lock().is_err() {
            return None;
        }
        let norm = normalized_exe_key(exe_path);
        let _ = writeln!(file, "{norm}");
        let _ = file.flush();
        Some(Self {
            path,
            file: Some(file),
        })
    }
}

impl Drop for McpSessionLockGuard {
    fn drop(&mut self) {
        // Release the handle before removing the file so Windows permits deletion.
        let _ = self.file.take();
        let _ = fs::remove_file(&self.path);
    }
}

/// Returns true if another live `--mcp` process holds a lock for the current executable.
pub fn has_active_mcp_sessions_for_current_exe() -> bool {
    let (Some(dir), Some(exe)) = (skillweaver_dir(), current_exe_path()) else {
        return false;
    };
    has_active_mcp_sessions_in(&dir, &exe)
}

/// Returns true if any lock file in `dir` for `exe_path` is held by a live process.
pub fn has_active_mcp_sessions_in(dir: &Path, exe_path: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    let hash_suffix = format!("-{}{MCP_LOCK_SUFFIX}", exe_lock_hash16(exe_path));
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with(MCP_LOCK_PREFIX) || !name.ends_with(&hash_suffix) {
            continue;
        }
        let path = entry.path();
        match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(file) => match file.try_lock() {
                Ok(()) => {
                    // Stale lock left behind by a terminated process; clean it up.
                    drop(file);
                    let _ = fs::remove_file(&path);
                }
                Err(TryLockError::WouldBlock) => return true,
                Err(TryLockError::Error(_)) => return true,
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                let raw = err.raw_os_error();
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || matches!(raw, Some(32) | Some(33))
                {
                    return true;
                }
            }
        }
    }
    false
}

/// Writes the target version marker right before launching the installer so the next
/// start opens visibly (even if `--tray` was passed) and shows the one-time toast.
pub fn write_pending_update_marker(version: &str) -> Result<(), String> {
    let dir = skillweaver_dir()
        .ok_or_else(|| "Could not determine user home directory for update marker".to_string())?;
    write_pending_update_marker_in(&dir, version)
}

pub fn write_pending_update_marker_in(dir: &Path, version: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create app directory: {e}"))?;
    let clean = version.trim().trim_start_matches(['v', 'V']);
    let path = dir.join(PENDING_UPDATE_MARKER_FILE);
    fs::write(&path, clean).map_err(|e| format!("Failed to write update marker: {e}"))
}

pub fn clear_pending_update_marker() {
    if let Some(dir) = skillweaver_dir() {
        clear_pending_update_marker_in(&dir);
    }
}

pub fn clear_pending_update_marker_in(dir: &Path) {
    let _ = fs::remove_file(dir.join(PENDING_UPDATE_MARKER_FILE));
}

/// Reads and deletes the pending update marker once. Returns `Some(current_version)`
/// only when the marker matches the version that actually started.
pub fn consume_just_updated_version() -> Option<String> {
    let dir = skillweaver_dir()?;
    consume_just_updated_version_in(&dir, env!("CARGO_PKG_VERSION"))
}

pub fn consume_just_updated_version_in(dir: &Path, current_version: &str) -> Option<String> {
    let path = dir.join(PENDING_UPDATE_MARKER_FILE);
    let raw = fs::read_to_string(&path).ok()?;
    let _ = fs::remove_file(&path);
    let marker = raw.trim().trim_start_matches(['v', 'V']);
    let cur = current_version.trim().trim_start_matches(['v', 'V']);
    if !marker.is_empty() && marker == cur {
        Some(cur.to_string())
    } else {
        None
    }
}

/// Resolves whether startup should hide into the system tray after checking any
/// pending post-update marker (updates must always open visibly).
pub fn resolve_effective_start_in_tray(start_in_tray: bool, just_updated_to: Option<&str>) -> bool {
    start_in_tray && just_updated_to.is_none()
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let maj = parts.next()?.parse().ok()?;
    let min = parts.next()?.parse().ok()?;
    let pat = parts.next().unwrap_or("0").parse().ok()?;
    Some((maj, min, pat))
}

/// Returns true when `latest` is strictly newer than `current` (semver `major.minor.patch`).
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(c), Some(l)) => l > c,
        _ => false,
    }
}

/// Parses and validates a `latest.json` manifest for `arch_key`.
pub fn parse_latest_json(raw: &str, arch_key: &str) -> Result<LatestManifest, String> {
    let parsed: RawLatestManifest =
        serde_json::from_str(raw).map_err(|e| format!("Invalid update manifest: {e}"))?;
    let version = parsed.version.trim().trim_start_matches(['v', 'V']);
    if parse_semver(version).is_none() {
        return Err(format!("Invalid version in update manifest: \"{version}\""));
    }
    let pub_date = parsed.pub_date.trim();
    if pub_date.is_empty() {
        return Err("Update manifest is missing pub_date".to_string());
    }
    let entry = parsed
        .platforms
        .get(arch_key)
        .ok_or_else(|| format!("Update manifest is missing platform \"{arch_key}\""))?;
    let url = entry.url.trim();
    let allow_http = cfg!(any(debug_assertions, feature = "test-updater"))
        && (url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost"));
    if !url.starts_with("https://") && !allow_http {
        return Err(format!("Invalid update download URL for \"{arch_key}\""));
    }
    let signature = entry.signature.trim();
    if signature.is_empty() {
        return Err(format!(
            "Update manifest is missing signature for \"{arch_key}\""
        ));
    }
    Ok(LatestManifest {
        version: version.to_string(),
        pub_date: pub_date.to_string(),
        platform: LatestPlatformEntry {
            url: url.to_string(),
            signature: signature.to_string(),
        },
    })
}

/// Extracts the expected lowercase 64-char SHA-256 hex digest for `asset_name` from `SHA256SUMS.txt`.
pub fn extract_expected_sha256(sums_text: &str, asset_name: &str) -> Option<String> {
    let target = asset_name.trim().to_ascii_lowercase();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let file = parts.next()?;
        let clean_file = file
            .trim_start_matches(['*', '.', '/', '\\'])
            .to_ascii_lowercase();
        let matches = clean_file == target
            || clean_file.ends_with(&format!("/{target}"))
            || clean_file.ends_with(&format!("\\{target}"));
        if matches && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Pure-Rust FIPS 180-4 SHA-256 returning lowercase 64-character hex.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a_2f98,
        0x7137_4491,
        0xb5c0_fbcf,
        0xe9b5_dba5,
        0x3956_c25b,
        0x59f1_11f1,
        0x923f_82a4,
        0xab1c_5ed5,
        0xd807_aa98,
        0x1283_5b01,
        0x2431_85be,
        0x550c_7dc3,
        0x72be_5d74,
        0x80de_b1fe,
        0x9bdc_06a7,
        0xc19b_f174,
        0xe49b_69c1,
        0xefbe_4786,
        0x0fc1_9dc6,
        0x240c_a1cc,
        0x2de9_2c6f,
        0x4a74_84aa,
        0x5cb0_a9dc,
        0x76f9_88da,
        0x983e_5152,
        0xa831_c66d,
        0xb003_27c8,
        0xbf59_7fc7,
        0xc6e0_0bf3,
        0xd5a7_9147,
        0x06ca_6351,
        0x1429_2967,
        0x27b7_0a85,
        0x2e1b_2138,
        0x4d2c_6dfc,
        0x5338_0d13,
        0x650a_7354,
        0x766a_0abb,
        0x81c2_c92e,
        0x9272_2c85,
        0xa2bf_e8a1,
        0xa81a_664b,
        0xc24b_8b70,
        0xc76c_51a3,
        0xd192_e819,
        0xd699_0624,
        0xf40e_3585,
        0x106a_a070,
        0x19a4_c116,
        0x1e37_6c08,
        0x2748_774c,
        0x34b0_bcb5,
        0x391c_0cb3,
        0x4ed8_aa4a,
        0x5b9c_ca4f,
        0x682e_6ff3,
        0x748f_82ee,
        0x78a5_636f,
        0x84c8_7814,
        0x8cc7_0208,
        0x90be_fffa,
        0xa450_6ceb,
        0xbef9_a3f7,
        0xc671_78f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.as_chunks::<64>().0 {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

/// Verifies `bytes` against `expected_sha256` (case-insensitive) and returns an error on mismatch.
pub fn verify_sha256(bytes: &[u8], expected_sha256: &str) -> Result<(), String> {
    let actual = sha256_hex(bytes);
    if actual.eq_ignore_ascii_case(expected_sha256.trim()) {
        Ok(())
    } else {
        Err(format!(
            "Update SHA-256 verification failed (expected {expected_sha256}, got {actual})"
        ))
    }
}

fn configure_http_timeouts(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .user_agent(USER_AGENT)
}

fn build_portable_client() -> Result<reqwest::Client, String> {
    configure_http_timeouts(reqwest::Client::builder())
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

fn build_check_result(
    current: String,
    latest: String,
    is_installed: bool,
    published_at: Option<String>,
    asset_url: Option<String>,
) -> UpdateCheckResult {
    let update_available = is_newer_version(&current, &latest);
    let release_url = format!("{RELEASES_PAGE_BASE}{latest}");
    UpdateCheckResult {
        current_version: current,
        latest_version: latest,
        update_available,
        is_installed,
        has_active_mcp: has_active_mcp_sessions_for_current_exe(),
        release_url,
        download_url: DOWNLOAD_PAGE_URL.to_string(),
        asset_name: None,
        asset_url,
        checksums_url: None,
        published_at,
    }
}

/// Checks `latest.json` without using the Tauri updater plugin (used for portable builds).
pub async fn check_portable_manifest_at(endpoint: &str) -> Result<UpdateCheckResult, String> {
    let client = build_portable_client()?;
    let resp = client
        .get(endpoint)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("Could not reach update server: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Update check returned HTTP {}",
            resp.status().as_u16()
        ));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read update manifest: {e}"))?;
    let manifest = parse_latest_json(&body, target_arch_key())?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    Ok(build_check_result(
        current,
        manifest.version,
        false,
        Some(manifest.pub_date),
        Some(manifest.platform.url),
    ))
}

#[cfg(not(test))]
fn build_tauri_updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoint_str = resolve_update_endpoint();
    let endpoint = reqwest::Url::parse(&endpoint_str)
        .map_err(|e| format!("Invalid update endpoint URL: {e}"))?;
    let mut builder = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("Could not configure update endpoint: {e}"))?
        .configure_client(configure_http_timeouts)
        .version_comparator(|current, remote| remote.version > current);
    if let Some(pubkey) = resolve_test_pubkey() {
        builder = builder.pubkey(pubkey);
    }
    builder
        .build()
        .map_err(|e| format!("Could not initialize updater: {e}"))
}

/// Checks for updates using `latest.json`. Portable builds only report availability;
/// installed builds store the pending `Update` handle for download and verification.
#[cfg(not(test))]
pub async fn check_for_updates(
    app: &AppHandle,
    state: &UpdaterState,
) -> Result<UpdateCheckResult, String> {
    let installed = is_installed_build();
    let endpoint = resolve_update_endpoint();
    if !installed {
        return check_portable_manifest_at(&endpoint).await;
    }

    let current = env!("CARGO_PKG_VERSION").to_string();
    let updater = build_tauri_updater(app)?;
    let maybe_update = updater
        .check()
        .await
        .map_err(|e| format!("Could not check for updates: {e}"))?;

    if let Some(update) = maybe_update {
        let latest = update
            .version
            .trim()
            .trim_start_matches(['v', 'V'])
            .to_string();
        let published_at = update.date.map(|d| d.to_string());
        let asset_url = Some(update.download_url.to_string());
        if let Ok(mut guard) = state.pending.lock() {
            *guard = Some(PendingUpdate {
                update,
                bytes: None,
            });
        }
        return Ok(build_check_result(
            current,
            latest,
            true,
            published_at,
            asset_url,
        ));
    }

    if let Ok(mut guard) = state.pending.lock() {
        *guard = None;
    }
    Ok(build_check_result(
        current.clone(),
        current,
        true,
        None,
        None,
    ))
}

/// Downloads and verifies the pending update package, emitting progress events.
#[cfg(not(test))]
pub async fn download_update(app: &AppHandle, state: &UpdaterState) -> Result<(), String> {
    if !is_installed_build() {
        return Err("Portable builds cannot install updates automatically.".to_string());
    }

    let update = {
        let guard = state
            .pending
            .lock()
            .map_err(|_| "Updater state lock poisoned".to_string())?;
        guard.as_ref().map(|p| p.update.clone())
    };

    let update = match update {
        Some(u) => u,
        None => {
            let updater = build_tauri_updater(app)?;
            updater
                .check()
                .await
                .map_err(|e| format!("Could not check for updates: {e}"))?
                .ok_or_else(|| "No newer update is currently available.".to_string())?
        }
    };

    let app_handle = app.clone();
    let mut downloaded: u64 = 0;
    let mut last_percent: Option<u8> = None;

    let bytes = update
        .download(
            move |chunk_len, content_len| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let percent = content_len.and_then(|total| {
                    downloaded
                        .saturating_mul(100)
                        .checked_div(total)
                        .map(|p| p.min(100) as u8)
                });
                let should_emit = match (percent, last_percent) {
                    (Some(p), Some(prev)) => p != prev,
                    (Some(_), None) => true,
                    (None, _) => true,
                };
                if should_emit {
                    last_percent = percent;
                    let _ = app_handle.emit(
                        "updater:download-progress",
                        DownloadProgressPayload {
                            downloaded,
                            total: content_len,
                            percent,
                        },
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|e| format!("Update download or signature check failed: {e}"))?;

    let total_bytes = bytes.len() as u64;
    let _ = app.emit(
        "updater:download-progress",
        DownloadProgressPayload {
            downloaded: total_bytes,
            total: Some(total_bytes),
            percent: Some(100),
        },
    );

    if let Ok(mut guard) = state.pending.lock() {
        *guard = Some(PendingUpdate {
            update,
            bytes: Some(bytes),
        });
    }
    Ok(())
}

/// Writes the post-update marker and launches the verified passive installer.
///
/// On Windows, `update.install` verifies the signature again, launches the NSIS
/// installer, and exits the app.
#[cfg(not(test))]
pub fn install_downloaded_update(state: &UpdaterState) -> Result<(), String> {
    if !is_installed_build() {
        return Err("Portable builds cannot install updates automatically.".to_string());
    }
    let (update, bytes) = {
        let mut guard = state
            .pending
            .lock()
            .map_err(|_| "Updater state lock poisoned".to_string())?;
        let pending = guard
            .take()
            .ok_or_else(|| "No downloaded update is ready to install.".to_string())?;
        let Some(bytes) = pending.bytes else {
            *guard = Some(pending);
            return Err("Update has not finished downloading yet.".to_string());
        };
        (pending.update, bytes)
    };

    write_pending_update_marker(&update.version)?;
    if let Err(err) = update.install(&bytes) {
        clear_pending_update_marker();
        return Err(format!("Could not install update: {err}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("sw-updater-{label}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sha256_matches_fips_test_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn verify_sha256_rejects_tampered_bytes() {
        let valid = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verify_sha256(b"abc", valid).is_ok());
        assert!(verify_sha256(b"abd", valid).is_err());
    }

    #[test]
    fn update_check_result_keeps_release_url() {
        let res = UpdateCheckResult {
            current_version: "1.7.1".into(),
            latest_version: "1.7.2".into(),
            update_available: is_newer_version("1.7.1", "1.7.2"),
            is_installed: true,
            has_active_mcp: false,
            release_url: "https://github.com/KrXhian/skillweaver/releases/tag/v1.7.2".into(),
            download_url: DOWNLOAD_PAGE_URL.into(),
            asset_name: None,
            asset_url: None,
            checksums_url: None,
            published_at: None,
        };
        let json = serde_json::to_string(&res).unwrap();
        let back: UpdateCheckResult = serde_json::from_str(&json).unwrap();
        assert!(back.update_available);
        assert!(back.release_url.ends_with("/tag/v1.7.2"));
    }

    #[test]
    fn semver_comparison_rejects_same_and_older() {
        assert!(is_newer_version("1.6.5", "1.7.0"));
        assert!(is_newer_version("1.7.1", "1.7.2"));
        assert!(is_newer_version("1.7.1", "v1.7.2"));
        assert!(!is_newer_version("1.7.1", "1.7.1"));
        assert!(!is_newer_version("1.7.1", "v1.7.1"));
        assert!(!is_newer_version("1.7.1", "1.7.0"));
        assert!(!is_newer_version("1.7.1", "v1.7.0"));
    }

    #[test]
    fn parse_latest_json_validates_platform_url_and_signature() {
        let valid = r#"{
            "version": "1.7.2",
            "pub_date": "2026-12-31T12:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://github.com/KrXhian/skillweaver/releases/download/v1.7.2/Skillweaver_1.7.2_x64-setup.exe",
                    "signature": "dW50cnVzdGVkIGNvbW1lbnQ="
                },
                "windows-aarch64": {
                    "url": "https://github.com/KrXhian/skillweaver/releases/download/v1.7.2/Skillweaver_1.7.2_arm64-setup.exe",
                    "signature": "dW50cnVzdGVkIGNvbW1lbnQ="
                }
            }
        }"#;
        let parsed = parse_latest_json(valid, "windows-x86_64").unwrap();
        assert_eq!(parsed.version, "1.7.2");
        assert!(parsed
            .platform
            .url
            .ends_with("Skillweaver_1.7.2_x64-setup.exe"));

        let missing_arch = r#"{
            "version": "1.7.2",
            "pub_date": "2026-12-31T12:00:00Z",
            "platforms": {}
        }"#;
        assert!(parse_latest_json(missing_arch, "windows-x86_64").is_err());

        let missing_sig = r#"{
            "version": "1.7.2",
            "pub_date": "2026-12-31T12:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": "https://github.com/KrXhian/skillweaver/releases/download/v1.7.2/x.exe",
                    "signature": "   "
                }
            }
        }"#;
        assert!(parse_latest_json(missing_sig, "windows-x86_64").is_err());

        let bad_url = r#"{
            "version": "1.7.2",
            "pub_date": "2026-12-31T12:00:00Z",
            "platforms": {
                "windows-x86_64": {
                    "url": "ftp://example.com/x.exe",
                    "signature": "abc"
                }
            }
        }"#;
        assert!(parse_latest_json(bad_url, "windows-x86_64").is_err());
    }

    #[test]
    fn mcp_lock_guard_tracks_active_and_cleans_up_on_drop() {
        let dir = temp_dir("mcp-lock");
        let exe_a = dir.join("skillweaver-a.exe");
        let exe_b = dir.join("skillweaver-b.exe");
        fs::write(&exe_a, b"a").unwrap();
        fs::write(&exe_b, b"b").unwrap();

        assert!(!has_active_mcp_sessions_in(&dir, &exe_a));
        {
            let _guard = McpSessionLockGuard::acquire_in(&dir, &exe_a).unwrap();
            assert!(has_active_mcp_sessions_in(&dir, &exe_a));
            assert!(!has_active_mcp_sessions_in(&dir, &exe_b));
        }
        assert!(!has_active_mcp_sessions_in(&dir, &exe_a));

        // Simulate a stale unlocked file left behind by a crashed process.
        let stale = dir.join(format!(
            "mcp-active-999999-{}.lock",
            exe_lock_hash16(&exe_a)
        ));
        fs::write(&stale, b"stale").unwrap();
        assert!(!has_active_mcp_sessions_in(&dir, &exe_a));
        assert!(!stale.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn update_marker_shows_once_and_overrides_tray_flag() {
        let dir = temp_dir("marker");
        write_pending_update_marker_in(&dir, "v1.7.1").unwrap();
        let consumed = consume_just_updated_version_in(&dir, "1.7.1");
        assert_eq!(consumed.as_deref(), Some("1.7.1"));
        assert!(!resolve_effective_start_in_tray(true, consumed.as_deref()));
        assert!(resolve_effective_start_in_tray(true, None));
        assert_eq!(consume_just_updated_version_in(&dir, "1.7.1"), None);

        // Mismatched version clears the marker without firing the toast.
        write_pending_update_marker_in(&dir, "1.7.2").unwrap();
        assert_eq!(consume_just_updated_version_in(&dir, "1.7.1"), None);
        assert!(!dir.join(PENDING_UPDATE_MARKER_FILE).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn portable_manifest_check_reads_loopback_http_and_rejects_older() {
        let body = format!(
            r#"{{
                "version": "1.7.0",
                "pub_date": "2026-12-30T00:00:00Z",
                "platforms": {{
                    "{arch}": {{
                        "url": "https://github.com/KrXhian/skillweaver/releases/download/v1.7.0/Skillweaver_1.7.0_x64-setup.exe",
                        "signature": "sig"
                    }}
                }}
            }}"#,
            arch = target_arch_key()
        );
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
        });
        let url = format!("http://{addr}/latest.json");
        let res = tauri::async_runtime::block_on(check_portable_manifest_at(&url)).unwrap();
        handle.join().unwrap();
        assert!(!res.is_installed);
        assert_eq!(res.latest_version, "1.7.0");
        assert!(!res.update_available);
        assert_eq!(res.download_url, DOWNLOAD_PAGE_URL);
    }

    #[test]
    fn parses_sha256sums_file() {
        let sample = "\
# Release checksums
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  skillweaver-windows-arm64.exe
BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD *skillweaver-windows-x64.exe
";
        assert_eq!(
            extract_expected_sha256(sample, "skillweaver-windows-x64.exe"),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".to_string())
        );
        assert_eq!(extract_expected_sha256(sample, "missing.exe"), None);
    }
}
