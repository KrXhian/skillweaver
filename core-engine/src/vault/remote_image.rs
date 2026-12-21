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

//! SSRF-hardened, explicit-consent native HTTPS loader for remote raster images.

use crate::ai::web_search::is_ssrf_blocked_ip;
use serde::Serialize;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_REMOTE_IMAGE_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_REMOTE_IMAGE_DIM: u32 = 8192;
pub const MAX_REMOTE_IMAGE_PIXELS: u64 = 32_000_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RemoteImagePayload {
    pub mime: String,
    pub bytes_base64: String,
    pub width: u32,
    pub height: u32,
    pub byte_len: usize,
}

fn validate_https_image_url_syntax(raw_url: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("Missing remote image URL".to_string());
    }
    let parsed =
        reqwest::Url::parse(trimmed).map_err(|_| "Invalid remote image URL format".to_string())?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "https" {
        return Err(format!(
            "Blocked remote image scheme '{scheme}': only https:// is permitted"
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Blocked remote image URL with embedded credentials".to_string());
    }
    let Some(host_str) = parsed.host_str() else {
        return Err("Remote image URL is missing a host".to_string());
    };
    let host_lower = host_str
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
        || host_lower.ends_with(".internal")
    {
        return Err(format!(
            "Access denied: local or internal host '{host_lower}' is blocked"
        ));
    }
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        if is_ssrf_blocked_ip(ip) {
            return Err(format!(
                "Access denied: private, loopback, or metadata IP '{ip}' is blocked"
            ));
        }
    }
    Ok(parsed)
}

async fn resolve_public_https_addrs(
    parsed: &reqwest::Url,
    deadline: Instant,
) -> Result<(String, Vec<SocketAddr>), String> {
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "Remote image URL is missing a valid port".to_string())?;
    let host_str = parsed
        .host_str()
        .ok_or_else(|| "Remote image URL is missing a host".to_string())?;
    let host_unbracketed = host_str
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();

    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_ssrf_blocked_ip(ip) {
            return Err(format!(
                "Access denied: private, loopback, or metadata IP '{ip}' is blocked"
            ));
        }
        return Ok((host_unbracketed, vec![SocketAddr::new(ip, port)]));
    }

    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "Remote image request timed out".to_string())?;
    let dns_budget = remaining.min(CONNECT_TIMEOUT);
    let host_owned = host_unbracketed.clone();
    let host_for_err = host_unbracketed.clone();

    let resolved: Vec<SocketAddr> = tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let res = (host_owned.as_str(), port)
                .to_socket_addrs()
                .map(|iter| iter.collect::<Vec<SocketAddr>>())
                .map_err(|e| format!("DNS resolution failed for '{host_owned}': {e}"));
            let _ = tx.send(res);
        });
        match rx.recv_timeout(dns_budget) {
            Ok(res) => res,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                Err(format!("DNS resolution timed out for '{host_for_err}'"))
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                Err(format!("DNS resolution aborted for '{host_for_err}'"))
            }
        }
    })
    .await
    .map_err(|e| format!("DNS resolution task failed for '{host_unbracketed}': {e}"))??;

    if resolved.is_empty() {
        return Err(format!(
            "DNS resolution returned no addresses for '{host_unbracketed}'"
        ));
    }
    for addr in &resolved {
        if is_ssrf_blocked_ip(addr.ip()) {
            return Err(format!(
                "Access denied: '{host_unbracketed}' resolved to blocked address {}",
                addr.ip()
            ));
        }
    }

    Ok((host_unbracketed, resolved))
}

fn check_dimensions(width: u32, height: u32) -> Result<(u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("Remote image has zero width or height".to_string());
    }
    if width > MAX_REMOTE_IMAGE_DIM || height > MAX_REMOTE_IMAGE_DIM {
        return Err(format!(
            "Remote image dimensions ({width}x{height}) exceed maximum {MAX_REMOTE_IMAGE_DIM}px"
        ));
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > MAX_REMOTE_IMAGE_PIXELS {
        return Err(format!(
            "Remote image pixel count ({pixels}) exceeds maximum {MAX_REMOTE_IMAGE_PIXELS}"
        ));
    }
    Ok((width, height))
}

fn parse_jpeg_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.len() < 4 || bytes[0] != 0xff || bytes[1] != 0xd8 {
        return Err("Invalid JPEG header".to_string());
    }
    let mut i = 2usize;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i] == 0xff {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let marker = bytes[i];
        i += 1;
        if marker == 0x00 || marker == 0x01 || (0xd0..=0xd8).contains(&marker) {
            continue;
        }
        if marker == 0xd9 || marker == 0xda {
            break;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            return Err("Malformed JPEG segment length".to_string());
        }
        let is_sof = matches!(
            marker,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        );
        if is_sof {
            if seg_len < 7 {
                return Err("Truncated JPEG SOF segment".to_string());
            }
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return check_dimensions(w, h);
        }
        i += seg_len;
    }
    Err("JPEG frame dimensions not found".to_string())
}

fn parse_webp_dimensions(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("Invalid WebP header".to_string());
    }
    let chunk = &bytes[12..16];
    match chunk {
        b"VP8 " => {
            if bytes[23] != 0x9d || bytes[24] != 0x01 || bytes[25] != 0x2a {
                return Err("Invalid WebP VP8 keyframe signature".to_string());
            }
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u32;
            check_dimensions(w, h)
        }
        b"VP8L" => {
            if bytes[20] != 0x2f {
                return Err("Invalid WebP VP8L signature".to_string());
            }
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3fff) + 1;
            let h = ((bits >> 14) & 0x3fff) + 1;
            check_dimensions(w, h)
        }
        b"VP8X" => {
            let w = 1
                + (u32::from(bytes[24])
                    | (u32::from(bytes[25]) << 8)
                    | (u32::from(bytes[26]) << 16));
            let h = 1
                + (u32::from(bytes[27])
                    | (u32::from(bytes[28]) << 8)
                    | (u32::from(bytes[29]) << 16));
            check_dimensions(w, h)
        }
        _ => Err("Unsupported WebP chunk format".to_string()),
    }
}

/// Validates inert raster image magic bytes (PNG, JPEG, GIF, WebP, BMP) and bounded dimensions.
/// Rejects SVG, HTML, XML, and malformed payloads.
pub fn validate_raster_image(bytes: &[u8]) -> Result<(&'static str, u32, u32), String> {
    if bytes.is_empty() {
        return Err("Remote image response is empty".to_string());
    }
    if bytes.len() > MAX_REMOTE_IMAGE_BYTES {
        return Err(format!(
            "Remote image exceeds {} MiB limit",
            MAX_REMOTE_IMAGE_BYTES / (1024 * 1024)
        ));
    }

    // PNG
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        let (w, h) = check_dimensions(w, h)?;
        return Ok(("image/png", w, h));
    }

    // GIF
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        let (w, h) = check_dimensions(w, h)?;
        return Ok(("image/gif", w, h));
    }

    // JPEG
    if bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        let (w, h) = parse_jpeg_dimensions(bytes)?;
        return Ok(("image/jpeg", w, h));
    }

    // WebP
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let (w, h) = parse_webp_dimensions(bytes)?;
        return Ok(("image/webp", w, h));
    }

    // BMP
    if bytes.len() >= 26 && &bytes[0..2] == b"BM" {
        let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
        let (w, h) = if dib_size == 12 {
            (
                u16::from_le_bytes([bytes[18], bytes[19]]) as u32,
                u16::from_le_bytes([bytes[20], bytes[21]]) as u32,
            )
        } else if dib_size >= 40 {
            let raw_w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]);
            let raw_h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]);
            if raw_w <= 0 || raw_h == 0 {
                return Err("Invalid BMP dimensions".to_string());
            }
            (raw_w as u32, raw_h.unsigned_abs())
        } else {
            return Err("Unsupported BMP header".to_string());
        };
        let (w, h) = check_dimensions(w, h)?;
        return Ok(("image/bmp", w, h));
    }

    Err("Unsupported or non-raster remote image format (only PNG, JPEG, GIF, WebP, BMP are allowed)".to_string())
}

async fn read_validated_response_bytes(
    mut resp: reqwest::Response,
    deadline: Instant,
) -> Result<RemoteImagePayload, String> {
    if resp.status().is_redirection() {
        return Err(format!(
            "Blocked redirect ({}) for remote image request",
            resp.status().as_u16()
        ));
    }
    if !resp.status().is_success() {
        return Err(format!(
            "Remote image request failed with HTTP {}",
            resp.status().as_u16()
        ));
    }
    if let Some(remote_addr) = resp.remote_addr() {
        if is_ssrf_blocked_ip(remote_addr.ip()) {
            return Err(format!(
                "Access denied: connected remote address {} is blocked",
                remote_addr.ip()
            ));
        }
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_REMOTE_IMAGE_BYTES as u64 {
            return Err(format!(
                "Remote image exceeds {} MiB limit",
                MAX_REMOTE_IMAGE_BYTES / (1024 * 1024)
            ));
        }
    }

    let mut buf = Vec::new();
    while let Some(chunk) = {
        if Instant::now() >= deadline {
            return Err("Remote image request timed out".to_string());
        }
        resp.chunk()
            .await
            .map_err(|e| format!("Failed reading remote image body: {e}"))?
    } {
        if buf.len().saturating_add(chunk.len()) > MAX_REMOTE_IMAGE_BYTES {
            return Err(format!(
                "Remote image exceeds {} MiB limit",
                MAX_REMOTE_IMAGE_BYTES / (1024 * 1024)
            ));
        }
        buf.extend_from_slice(&chunk);
    }

    let (mime, width, height) = validate_raster_image(&buf)?;
    let byte_len = buf.len();
    let bytes_base64 = crate::base64::encode(&buf);
    Ok(RemoteImagePayload {
        mime: mime.to_string(),
        bytes_base64,
        width,
        height,
        byte_len,
    })
}

fn build_remote_image_client(
    host_domain: &str,
    addrs: &[SocketAddr],
    remaining: Duration,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(remaining.min(CONNECT_TIMEOUT))
        .timeout(remaining)
        .redirect(reqwest::redirect::Policy::none());
    if host_domain.parse::<IpAddr>().is_err() {
        builder = builder.resolve_to_addrs(host_domain, addrs);
    }
    builder
        .build()
        .map_err(|e| format!("Failed to initialize remote image client: {e}"))
}

/// Fetches a single user-approved `https://` raster image without redirects, proxy routing,
/// cookies, credentials, or referer headers, validating DNS, peer IP, byte cap, magic bytes,
/// and decoded dimensions.
pub async fn fetch_remote_image(url_raw: &str) -> Result<RemoteImagePayload, String> {
    let parsed = validate_https_image_url_syntax(url_raw)?;
    let deadline = Instant::now() + TOTAL_TIMEOUT;
    let (host_domain, addrs) = resolve_public_https_addrs(&parsed, deadline).await?;
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| "Remote image request timed out".to_string())?;
    let client = build_remote_image_client(&host_domain, &addrs, remaining)?;

    let resp = client
        .get(parsed)
        .header(
            reqwest::header::ACCEPT,
            "image/png,image/jpeg,image/gif,image/webp,image/bmp",
        )
        .send()
        .await
        .map_err(|e| format!("Remote image download failed: {e}"))?;

    read_validated_response_bytes(resp, deadline).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn sample_png(w: u32, h: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&w.to_be_bytes());
        out.extend_from_slice(&h.to_be_bytes());
        out.extend_from_slice(&[8, 2, 0, 0, 0]);
        out
    }

    #[test]
    fn validates_syntax_blocks_http_credentials_and_local_targets() {
        assert!(validate_https_image_url_syntax("http://example.com/a.png").is_err());
        assert!(validate_https_image_url_syntax("file:///C:/test.png").is_err());
        assert!(validate_https_image_url_syntax("https://user:pass@example.com/a.png").is_err());
        assert!(validate_https_image_url_syntax("https://localhost/a.png").is_err());
        assert!(validate_https_image_url_syntax("https://127.0.0.1/a.png").is_err());
        assert!(validate_https_image_url_syntax("https://169.254.169.254/latest").is_err());
        assert!(validate_https_image_url_syntax("https://[::ffff:127.0.0.1]/a.png").is_err());
        assert!(validate_https_image_url_syntax("https://192.168.1.5/a.png").is_err());
        assert!(validate_https_image_url_syntax("https://example.com/a.png").is_ok());
    }

    #[test]
    fn validates_raster_formats_and_rejects_svg_html_and_oversized_dims() {
        // PNG
        assert_eq!(
            validate_raster_image(&sample_png(320, 240)).unwrap(),
            ("image/png", 320, 240)
        );
        // Oversized dimensions
        assert!(validate_raster_image(&sample_png(9000, 100)).is_err());
        assert!(validate_raster_image(&sample_png(8000, 8000)).is_err());
        assert!(validate_raster_image(&sample_png(0, 10)).is_err());

        // GIF
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&120u16.to_le_bytes());
        gif.extend_from_slice(&80u16.to_le_bytes());
        assert_eq!(validate_raster_image(&gif).unwrap(), ("image/gif", 120, 80));

        // JPEG SOF0
        let jpeg = vec![
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00,
            0x64, 0x00, 0xc8, 0x03, 0x01, 0x11, 0x00, 0xff, 0xd9,
        ];
        assert_eq!(
            validate_raster_image(&jpeg).unwrap(),
            ("image/jpeg", 200, 100)
        );

        // WebP VP8L (64x32 -> w-1=63, h-1=31)
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&20u32.to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        webp.extend_from_slice(b"VP8L");
        webp.extend_from_slice(&8u32.to_le_bytes());
        webp.push(0x2f);
        let packed: u32 = 63 | (31 << 14);
        webp.extend_from_slice(&packed.to_le_bytes());
        webp.resize(30, 0);
        assert_eq!(
            validate_raster_image(&webp).unwrap(),
            ("image/webp", 64, 32)
        );

        // BMP
        let mut bmp = vec![0u8; 26];
        bmp[0..2].copy_from_slice(b"BM");
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&16i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&(-12i32).to_le_bytes());
        assert_eq!(validate_raster_image(&bmp).unwrap(), ("image/bmp", 16, 12));

        // SVG & HTML rejected even with misleading bytes
        assert!(validate_raster_image(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>").is_err());
        assert!(validate_raster_image(b"<html><body>nope</body></html>").is_err());
        assert!(validate_raster_image(b"").is_err());
    }

    #[test]
    fn http_response_validator_rejects_redirects_and_loopback_peer_and_omits_referer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut sock, _) = listener.accept().unwrap();
                let mut req_buf = [0u8; 2048];
                let n = sock.read(&mut req_buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&req_buf[..n]).to_ascii_lowercase();
                assert!(!req_str.contains("referer:"), "unexpected referer header");
                assert!(!req_str.contains("cookie:"), "unexpected cookie header");
                assert!(
                    !req_str.contains("authorization:"),
                    "unexpected auth header"
                );
                if idx == 0 {
                    let _ = sock.write_all(
                        b"HTTP/1.1 302 Found\r\nLocation: https://evil.example/x.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                } else {
                    let png = sample_png(4, 4);
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        png.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes());
                    let _ = sock.write_all(&png);
                }
            }
        });

        let rt = tauri::async_runtime::handle();
        rt.block_on(async {
            let client =
                build_remote_image_client("127.0.0.1", &[addr], Duration::from_secs(5)).unwrap();
            let resp_redir = client
                .get(format!("http://{addr}/redir.png"))
                .send()
                .await
                .unwrap();
            let err_redir =
                read_validated_response_bytes(resp_redir, Instant::now() + TOTAL_TIMEOUT)
                    .await
                    .unwrap_err();
            assert!(err_redir.contains("Blocked redirect"));

            let resp_local = client
                .get(format!("http://{addr}/ok.png"))
                .send()
                .await
                .unwrap();
            let err_local =
                read_validated_response_bytes(resp_local, Instant::now() + TOTAL_TIMEOUT)
                    .await
                    .unwrap_err();
            assert!(err_local.contains("connected remote address"));
        });
        srv.join().unwrap();
    }
}
