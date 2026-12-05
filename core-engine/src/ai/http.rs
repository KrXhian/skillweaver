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

//! Shared native HTTP client helpers and provider error extraction.

use reqwest::header::{HeaderName, HeaderValue};
use reqwest::{Client, RequestBuilder};
use serde_json::Value;
use std::time::Duration;

/// Builds a configured `reqwest::Client` using OS-native TLS and system proxy settings.
/// `total_timeout` is a whole-request deadline for non-streaming metadata calls.
pub(crate) fn build_http_client(
    connect_timeout: Duration,
    total_timeout: Duration,
) -> Result<Client, String> {
    Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(total_timeout)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

/// Streaming chat client: bounded connect and idle read, with no total request deadline.
/// A total timeout would kill long reasoning traces and local models mid-stream.
pub(crate) fn build_streaming_http_client(
    connect_timeout: Duration,
    read_timeout: Duration,
) -> Result<Client, String> {
    Client::builder()
        .connect_timeout(connect_timeout)
        .read_timeout(read_timeout)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))
}

/// Validates and attaches HTTP headers to a `RequestBuilder`, rejecting invalid or injected lines.
pub(crate) fn apply_headers(
    mut builder: RequestBuilder,
    headers: &[(String, String)],
) -> Result<RequestBuilder, String> {
    for (name, value) in headers {
        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|e| format!("Invalid HTTP header name '{name}': {e}"))?;
        let header_value = HeaderValue::from_str(value)
            .map_err(|e| format!("Invalid HTTP header value for '{name}': {e}"))?;
        builder = builder.header(header_name, header_value);
    }
    Ok(builder)
}

/// Extracts a readable error message from a provider JSON error body.
#[must_use]
pub fn extract_http_error_message(body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if let Some(msg) = val
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
        {
            return msg.to_string();
        }
        if let Some(msg) = val.get("message").and_then(Value::as_str) {
            return msg.to_string();
        }
    }
    if trimmed.is_empty() {
        "Request failed with no response body".to_string()
    } else {
        trimmed.chars().take(320).collect()
    }
}

fn redact_single_url(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let scheme_prefix = &url[..scheme_end + 3];
    let rest = &url[scheme_end + 3..];

    let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..auth_end];
    let after_auth = &rest[auth_end..];

    let mut out = String::with_capacity(url.len() + 16);
    out.push_str(scheme_prefix);
    if let Some(at_idx) = authority.rfind('@') {
        out.push_str("[REDACTED]@");
        out.push_str(&authority[at_idx + 1..]);
    } else {
        out.push_str(authority);
    }

    if let Some(q_idx) = after_auth.find('?') {
        out.push_str(&after_auth[..q_idx]);
        out.push_str("?[REDACTED]");
        if let Some(hash_idx) = after_auth[q_idx..].find('#') {
            out.push_str(&after_auth[q_idx + hash_idx..]);
        }
    } else {
        out.push_str(after_auth);
    }
    out
}

/// Scrubs any active API key and URL credentials or query strings from error messages.
#[must_use]
pub fn sanitize_error_text(raw: &str, api_key: &str) -> String {
    let mut scrubbed = raw.to_string();
    let trimmed_key = api_key.trim();
    if trimmed_key.len() >= 4 {
        scrubbed = scrubbed.replace(trimmed_key, "[REDACTED]");
    }

    let mut out = String::with_capacity(scrubbed.len());
    let mut cursor = 0usize;
    while cursor < scrubbed.len() {
        let rest = &scrubbed[cursor..];
        let next_http = rest.find("http://");
        let next_https = rest.find("https://");
        let rel_pos = match (next_http, next_https) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        let Some(pos) = rel_pos else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..pos]);

        let url_start = cursor + pos;
        let url_tail = &scrubbed[url_start..];
        let raw_end = url_tail
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '\'' | '"' | '`' | '(' | ')' | '[' | ']' | '<' | '>' | ','
                    )
            })
            .unwrap_or(url_tail.len());
        let mut url_slice = &url_tail[..raw_end];
        while let Some(last) = url_slice.chars().last() {
            if matches!(last, '.' | ';' | ':') {
                url_slice = &url_slice[..url_slice.len() - last.len_utf8()];
            } else {
                break;
            }
        }
        out.push_str(&redact_single_url(url_slice));
        cursor = url_start + url_slice.len();
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_headers_accepts_provider_headers_and_rejects_crlf_injection() {
        let client = build_http_client(Duration::from_secs(5), Duration::from_secs(10)).unwrap();
        let valid_headers = vec![
            (
                "Authorization".to_string(),
                "Bearer sk-test-123".to_string(),
            ),
            ("x-api-key".to_string(), "sk-ant-1".to_string()),
            ("x-goog-api-key".to_string(), "AIzaTest".to_string()),
        ];
        let req = apply_headers(client.get("https://example.com/v1/models"), &valid_headers)
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            req.headers().get("authorization").unwrap(),
            "Bearer sk-test-123"
        );
        assert_eq!(req.headers().get("x-api-key").unwrap(), "sk-ant-1");
        assert_eq!(req.headers().get("x-goog-api-key").unwrap(), "AIzaTest");

        let injected_headers = vec![(
            "Authorization".to_string(),
            "Bearer abc\r\nX-Injected: evil".to_string(),
        )];
        assert!(apply_headers(
            client.get("https://example.com/v1/models"),
            &injected_headers
        )
        .is_err());
    }

    #[test]
    fn extract_http_error_message_reads_nested_and_top_level_json() {
        let nested = r#"{"error":{"message":"Quota exceeded"}}"#;
        assert_eq!(extract_http_error_message(nested), "Quota exceeded");

        let top = r#"{"message":"Unauthorized"}"#;
        assert_eq!(extract_http_error_message(top), "Unauthorized");

        assert_eq!(
            extract_http_error_message("   "),
            "Request failed with no response body"
        );
    }

    #[test]
    fn sanitize_error_text_redacts_api_keys_and_url_secrets() {
        let key = "sk-secret-abc123456";
        let echoed = format!("Invalid API key provided: {key}");
        let scrubbed_echo = sanitize_error_text(&echoed, key);
        assert!(!scrubbed_echo.contains(key));
        assert!(scrubbed_echo.contains("[REDACTED]"));

        let reqwest_err = "error sending request for url (https://alice:topsecret@custom.local/v1/chat?key=AIzaSecret&foo=1): connection refused";
        let scrubbed_url = sanitize_error_text(reqwest_err, key);
        assert!(!scrubbed_url.contains("alice"));
        assert!(!scrubbed_url.contains("topsecret"));
        assert!(!scrubbed_url.contains("AIzaSecret"));
        assert!(scrubbed_url.contains("https://[REDACTED]@custom.local/v1/chat?[REDACTED]"));

        let clean_url = "POST https://api.openai.com/v1/chat/completions failed";
        assert_eq!(sanitize_error_text(clean_url, key), clean_url);
    }
}
