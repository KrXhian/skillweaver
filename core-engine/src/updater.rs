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

//! GitHub Releases update checker. It only reports a newer version and the release
//! page. Nothing here downloads or replaces the running executable.

use serde::{Deserialize, Serialize};
use std::time::Duration;

const RELEASES_LATEST_URL: &str =
    "https://api.github.com/repos/KrXhian/skillweaver/releases/latest";
const USER_AGENT: &str = concat!("Skillweaver/", env!("CARGO_PKG_VERSION"));
const EXPECTED_SUMS_ASSET: &str = "SHA256SUMS.txt";

/// Result returned to Settings > About when checking for updates.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub checksums_url: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GithubAsset>,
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

fn target_asset_name() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "skillweaver-windows-arm64.exe"
    } else {
        "skillweaver-windows-x64.exe"
    }
}

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

/// Queries GitHub Releases for the latest Skillweaver version.
pub async fn check_for_updates() -> Result<UpdateCheckResult, String> {
    let client = build_client()?;
    let resp = client
        .get(RELEASES_LATEST_URL)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub Releases: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Releases check returned HTTP {}",
            resp.status().as_u16()
        ));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("Failed to read release metadata: {e}"))?;
    let release: GithubRelease =
        serde_json::from_str(&body).map_err(|e| format!("Invalid release metadata: {e}"))?;

    let current = env!("CARGO_PKG_VERSION").to_string();
    let latest = release
        .tag_name
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_string();
    let want_asset = target_asset_name();
    let found_asset = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(want_asset));
    let found_sums = release
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(EXPECTED_SUMS_ASSET));

    Ok(UpdateCheckResult {
        update_available: is_newer_version(&current, &latest),
        current_version: current,
        latest_version: latest,
        release_url: release.html_url,
        asset_name: found_asset.map(|a| a.name.clone()),
        asset_url: found_asset.map(|a| a.browser_download_url.clone()),
        checksums_url: found_sums.map(|a| a.browser_download_url.clone()),
        published_at: release.published_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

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
            current_version: "1.7.0".into(),
            latest_version: "1.7.1".into(),
            update_available: is_newer_version("1.7.0", "1.7.1"),
            release_url: "https://github.com/KrXhian/skillweaver/releases/tag/v1.7.1".into(),
            asset_name: None,
            asset_url: None,
            checksums_url: None,
            published_at: None,
        };
        let json = serde_json::to_string(&res).unwrap();
        let back: UpdateCheckResult = serde_json::from_str(&json).unwrap();
        assert!(back.update_available);
        assert!(back.release_url.ends_with("/tag/v1.7.1"));
    }

    #[test]
    fn semver_comparison_handles_prefixes() {
        assert!(is_newer_version("1.6.5", "1.7.0"));
        assert!(is_newer_version("1.6.5", "v1.7.0"));
        assert!(is_newer_version("1.7.0", "1.7.1"));
        assert!(is_newer_version("1.7.0", "v1.7.1"));
        assert!(!is_newer_version("1.7.0", "1.7.0"));
        assert!(!is_newer_version("1.7.0", "v1.7.0"));
        assert!(!is_newer_version("1.7.0", "1.6.6"));
        assert!(!is_newer_version("1.7.0", "v1.6.6"));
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
