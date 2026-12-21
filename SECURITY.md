# Security Policy & Architecture

Skillweaver is a local-first desktop application that handles sensitive artifacts: your personal Markdown notes, local BYOK AI API keys, and optional external AI agent access via `--mcp`. This document explains the concrete security boundaries implemented in `core-engine/` and how release binaries can be verified.

---

## 1. BYOK API Key Storage (Windows DPAPI)

- **At-rest encryption**: API keys for all LLM provider profiles and any configured opt-in Web Search backend (`web_search_api_key` for Tavily, Brave Search, or Exa) are stored in `%USERPROFILE%\.skillweaver\ai.prefs` and encrypted individually at rest using Win32 Data Protection API (`CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN`, implemented in [`core-engine/src/ai/prefs.rs`](core-engine/src/ai/prefs.rs)). Legacy plaintext keys are automatically migrated to `dpapi:` entries on load.
- **Memory & log hygiene**: `Debug` implementations on `AiPrefs`, `AiProviderProfile`, and `AiListModelsRequest` mask non-empty API keys and `web_search_api_key` as `[REDACTED]`, error strings returned from HTTP/SSE clients scrub active API keys and URL credentials/query parameters (`sanitize_error_text` in [`core-engine/src/ai/http.rs`](core-engine/src/ai/http.rs)), and preferences are written via atomic temp-file swap (`write_atomic` in [`core-engine/src/fs_util.rs`](core-engine/src/fs_util.rs)).
- **Threat-model boundary**:
  - Windows DPAPI protects stored keys against offline disk inspection and other local OS user accounts on the same machine.
  - Like standard desktop apps (browsers, editors, credential stores), DPAPI does **not** protect secrets against malicious code already running under your own active Windows user session.
  - Chat transcripts (prompts and AI replies) are stored locally as plaintext JSON under `%USERPROFILE%\.skillweaver\chats\` so session history persists across restarts.
  - Note: To support the Settings visibility ("Eye") toggle in the desktop UI, `get_ai_prefs` currently returns decrypted profile fields to the local Tauri WebView2 frontend ([`core-engine/src/commands/ai.rs`](core-engine/src/commands/ai.rs)).

---

## 2. AI Network Transport (Native Rust `reqwest` + Windows Schannel)

- **In-process HTTPS, SSE & Vault Tools**: All AI chat streaming, live model-list requests, and bounded multi-round Vault Tools loops run in-process through `reqwest` (`default-features = false`, `native-tls`, `system-proxy`) in [`core-engine/src/ai/http.rs`](core-engine/src/ai/http.rs), [`models.rs`](core-engine/src/ai/models.rs), [`stream.rs`](core-engine/src/ai/stream.rs), and [`tools.rs`](core-engine/src/ai/tools.rs).
- **Read-only in-process Vault Tools boundary**: When `Vault Tools` is enabled in the AI sidebar, [`execute_read_only_tool`](core-engine/src/mcp/tools.rs) enforces `allow_writes = false` with an explicit 8-tool read-only allowlist (`list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `find_graph_paths`, `get_vault_graph`), caps outputs to `32,768` UTF-8 bytes, and wraps results in escaped `<tool_result name="...">...</tool_result>` delimiters.
- **Opt-in AI Web Search & SSRF-hardened `fetch_url` boundary**: Web access (`web_search` and `fetch_url` in [`core-engine/src/ai/web_search.rs`](core-engine/src/ai/web_search.rs)) is strictly **off by default** (`enable_web_search = false`) and restricted to the in-app AI sidebar (never exposed via `--mcp`). When the user explicitly enables the `Web` composer chip, `fetch_url`:
  - Allows only `http://` and `https://` URLs with no embedded credentials (`user:pass@`).
  - Disables HTTP proxy routing (`.no_proxy()`) so requests connect directly to the validated public destination IP instead of delegating DNS/routing to a local or system proxy.
  - Rejects `localhost`, `*.localhost`, `*.local`, `*.internal`, loopback (`127.0.0.0/8`, `::1`), private RFC1918/ULA ranges (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`), CGNAT (`100.64/10`), cloud metadata/link-local (`169.254/16`, `fe80::/10`), multicast, and mapped/embedded IPv4-in-IPv6 forms (`::ffff:*`, `64:ff9b::/96`, `2002::/16`) before connecting, after bounded DNS resolution checks, and pins resolved public `SocketAddr` entries on `reqwest`.
  - Disables automatic HTTP redirects and manually validates up to `3` redirect hops against the same SSRF rules.
  - Enforces a single shared `12 s` deadline across DNS resolution, redirect hops, and body streaming, plus an `8 s` per-hop connect cap, `256 KiB` download cap, `12 KiB` cleaned-text cap, content-type allowlisting (HTML, plain text, Markdown, JSON, XML), query-string redaction on HTTP error messages, and `<web_result name="...">...</web_result>` delimiter escaping against prompt injection.
- **OS TLS & proxy support**: On Windows, `native-tls` delegates TLS verification and certificate trust directly to Windows **Schannel**, while `system-proxy` respects system/environment HTTP(S) proxy settings.
- **No external HTTP subprocesses or temp files**: Skillweaver does **not** shell out to external HTTP tools, pass API keys on process command lines, or stage prompt payloads in `%TEMP%`. HTTP headers are strictly validated via `reqwest::header::HeaderName` / `HeaderValue` (rejecting CR/LF injection).

---

## 3. MCP Server Sandbox (Read-Only Default & `--allow-writes`)

Running `skillweaver.exe --mcp "<vault-folder>"` starts a zero-dependency stdio JSON-RPC 2.0 server ([`core-engine/src/mcp/`](core-engine/src/mcp/mod.rs)) in **read-only mode by default**. Every path passed to MCP tools passes through `normalize_rel_path` and `validate_mcp_rel_path`:

- **Read-only by default (`--allow-writes` opt-in)**: By default, `skillweaver --mcp` omits `create_note` and `append_to_note` from `tools/list` and rejects write calls server-side. Pass `--allow-writes` (e.g., `skillweaver.exe --mcp --allow-writes "C:\path\to\vault"`) only when you want an external agent to create or append notes. (`--read-only` remains accepted as a backward-compatible override.)
- **Traversal, device-name & symlink/junction rejection**: Rejects `..`, drive letters, UNC paths, null bytes, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`), trailing dots/spaces, dangling symlinks, and symbolic links or NTFS directory junctions (both escaping the vault root and intra-vault links into protected folders), and verifies opened file handles via `GetFinalPathNameByHandleW` on Windows.
- **Protected directory & dotfile exclusion**: Blocks all dot-prefixed files and folders (`.git`, `.env`, `.skillweaver`, `.hidden.md`) as well as `node_modules` and `target` across all MCP tools including `read_note`, `resolve_block`, `create_note`, and `append_to_note`.
- **Markdown-only scope & bounded RPC**: Restricts MCP reads and writes strictly to `.md` files (note titles resolve only to indexed Markdown notes) and caps incoming JSON-RPC request lines to 2 MiB (`MAX_JSONRPC_LINE_BYTES`).
- **Atomic create, optimistic concurrency & no delete**: `create_note` uses OS-level `create_new(true)` (`CREATE_NEW`) to prevent concurrent overwrite races, `append_to_note` accepts an FNV-1a `expected_hash` from `read_note` to detect concurrent edits on disk, and the MCP server exposes **no delete, rename, or full-file overwrite tools**.
- **WebView CSP, remote image consent & HTML escaping**: The desktop WebView2 shell enforces `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:` (blocking inline scripts, `'unsafe-eval'`, and automatic remote HTTPS image requests in [`core-engine/tauri.conf.json`](core-engine/tauri.conf.json)). Vendored KaTeX and Mermaid require `style-src 'self' 'unsafe-inline'`; all 6 first-party inline `style` attributes were removed in v1.6.4. Remote Markdown images are blocked by default behind a per-row `(docGen, block.id, block.src)` one-time **Load once** prompt backed by native SSRF-hardened `fetch_remote_image` (`core-engine/src/vault/remote_image.rs`: HTTPS-only, no credentials/redirects/referrers/cookies, `10 s` / `10 MiB` caps, DNS and `remote_addr()` IP validation, raster magic-byte/dimension checks rejecting SVG/HTML/XML), served via temporary `blob:` URLs revoked on disposal or reopen. Mermaid SVG output strips external `http:`/`https:`/`//`/`@import`/`url(...)` references.
- **Windows save durability & conflict verification**: Durable file writes flush staged bytes with `FILE_FLAG_WRITE_THROUGH` (falling back with a warning on unsupported filesystems) and publish via `MoveFileExW` (`MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH` for overwrites, `MOVEFILE_WRITE_THROUGH` for exclusive creates). Checked writes re-verify the destination hash before attempt 0 and after every transient retry backoff so competing edits or deletions during Windows lock retries return a conflict instead of being overwritten (a narrow OS-level TOCTOU window remains for writers outside Skillweaver's vault lock between the final check and `MoveFileExW`). Subprocess crash tests verify process-termination safety only; sudden power-loss survival requires separate abrupt-shutdown filesystem testing.
- **Prompt-injection boundary**: Untrusted third-party Markdown served via `--mcp` is returned verbatim to the connected client agent; default read-only mode prevents untrusted vault content from driving file writes unless you explicitly opt in with `--allow-writes`. Built-in Skillweaver AI wraps context data cleanly and requires explicit user clicks before applying `skillweaver-edits` or `skillweaver-skill` proposals.

> **Recommendation**: Keep `--mcp` in default read-only mode when inspecting third-party vaults, and keep your vault tracked in Git before passing `--allow-writes`.

---

## 4. Opt-In Local Version History & Fail-Closed Recovery

Skillweaver's per-vault local version history ([`core-engine/src/vault/history.rs`](core-engine/src/vault/history.rs)) is designed around explicit privacy and crash safety:

- **Opt-in by default & Git isolation**: Both capture (`enabled: false`) and Git sharing (`git_share: false`) default to disabled on new and existing vaults so deleted or sensitive note contents are never retained or committed implicitly. When `git_share` is disabled, Skillweaver maintains a managed `.gitignore` block excluding `.skillweaver/history/` while leaving unrelated custom ignore rules untouched.
- **Fail-closed configuration & preserved snapshots**: Corrupt history configurations or pending transaction records surface explicit warnings and halt capture instead of silently disabling safeguards or overwriting history. Turning capture off preserves existing snapshots until the user explicitly purges a note or vault history.
- **Mandatory rollback checkpoints**: Multi-operation, multi-block, whole-note AI edits and version restores over existing note contents require durable rollback checkpoints preserved across save queues and conflict retries. Compaction and rollback track only owned `.swtmp-*` temporary files in `prune-txn.json`, propagating file lock errors cleanly without modifying unrelated temp files.

---

## 5. Release Build Verification

Portable Windows x64 and ARM64 executables (`skillweaver-windows-x64.exe` and `skillweaver-windows-arm64.exe`) attached to [GitHub Releases](https://github.com/KrXhian/skillweaver/releases) are compiled directly on GitHub Actions runners with `cargo build --release --locked` ([`.github/workflows/release.yml`](.github/workflows/release.yml)), continuously audited with `cargo audit` ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), never manually uploaded, and include:

1. **SHA-256 checksums** (`SHA256SUMS.txt`) generated during the CI build jobs.
2. **GitHub Build Provenance Attestations** (`actions/attest-build-provenance`), verifiable locally with the GitHub CLI:
   ```powershell
   gh attestation verify skillweaver-windows-x64.exe -R KrXhian/skillweaver
   gh attestation verify skillweaver-windows-arm64.exe -R KrXhian/skillweaver
   ```

You can also inspect and compile the full source yourself via `cargo build --release --manifest-path core-engine/Cargo.toml`.

---

## 6. Reporting a Vulnerability

If you discover a security issue in Skillweaver, please avoid disclosing exploit details in a public issue before a fix is available. Report it privately via **GitHub Security Advisories** (`Security` -> `Report a vulnerability` on [`KrXhian/skillweaver`](https://github.com/KrXhian/skillweaver/security/advisories)) or contact `@KrXhian` through GitHub.
