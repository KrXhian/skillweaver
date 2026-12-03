# Security Policy & Architecture

Skillweaver is a local-first desktop application that handles sensitive artifacts: your personal Markdown notes, local BYOK AI API keys, and optional external AI agent access via `--mcp`. This document explains the concrete security boundaries implemented in `core-engine/` and how release binaries can be verified.

---

## 1. BYOK API Key Storage (Windows DPAPI)

- **At-rest encryption**: API keys for all provider profiles are stored in `%USERPROFILE%\.skillweaver\ai.prefs` and encrypted individually at rest using Win32 Data Protection API (`CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN`, implemented in [`core-engine/src/ai/prefs.rs`](core-engine/src/ai/prefs.rs)). Legacy plaintext keys are automatically migrated to `dpapi:` entries on load.
- **Memory & log hygiene**: `Debug` implementations on `AiPrefs`, `AiProviderProfile`, and `AiListModelsRequest` mask non-empty API keys as `[REDACTED]`, error strings returned from HTTP/SSE clients scrub active API keys and URL credentials/query parameters (`sanitize_error_text` in [`core-engine/src/ai/http.rs`](core-engine/src/ai/http.rs)), and preferences are written via atomic temp-file swap (`write_atomic` in [`core-engine/src/fs_util.rs`](core-engine/src/fs_util.rs)).
- **Threat-model boundary**:
  - Windows DPAPI protects stored keys against offline disk inspection and other local OS user accounts on the same machine.
  - Like standard desktop apps (browsers, editors, credential stores), DPAPI does **not** protect secrets against malicious code already running under your own active Windows user session.
  - Chat transcripts (prompts and AI replies) are stored locally as plaintext JSON under `%USERPROFILE%\.skillweaver\chats\` so session history persists across restarts.
  - Note: To support the Settings visibility ("Eye") toggle in the desktop UI, `get_ai_prefs` currently returns decrypted profile fields to the local Tauri WebView2 frontend ([`core-engine/src/commands/ai.rs`](core-engine/src/commands/ai.rs)).

---

## 2. AI Network Transport (Native Rust `reqwest` + Windows Schannel)

- **In-process HTTPS, SSE & Vault Tools**: All AI chat streaming, live model-list requests, and bounded multi-round Vault Tools loops run in-process through `reqwest` (`default-features = false`, `native-tls`, `system-proxy`) in [`core-engine/src/ai/http.rs`](core-engine/src/ai/http.rs), [`models.rs`](core-engine/src/ai/models.rs), [`stream.rs`](core-engine/src/ai/stream.rs), and [`tools.rs`](core-engine/src/ai/tools.rs).
- **Read-only in-process Vault Tools boundary**: When `Vault Tools` is enabled in the AI sidebar, [`execute_read_only_tool`](core-engine/src/mcp/tools.rs) enforces `allow_writes = false` with an explicit 7-tool read-only allowlist (`list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `get_vault_graph`), caps outputs to `32,768` UTF-8 bytes, and wraps results in escaped `<tool_result name="...">...</tool_result>` delimiters.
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
- **WebView CSP & HTML escaping**: The desktop WebView2 shell enforces `default-src 'self'; script-src 'self'` (blocking inline scripts and `'unsafe-eval'` in [`core-engine/tauri.conf.json`](core-engine/tauri.conf.json)) and escapes untrusted Markdown, terminal ANSI output, folder names, and AI messages before DOM insertion.
- **Prompt-injection boundary**: Untrusted third-party Markdown served via `--mcp` is returned verbatim to the connected client agent; default read-only mode prevents untrusted vault content from driving file writes unless you explicitly opt in with `--allow-writes`. Built-in Skillweaver AI wraps context data cleanly and requires explicit user clicks before applying `skillweaver-edits` or `skillweaver-skill` proposals.

> **Recommendation**: Keep `--mcp` in default read-only mode when inspecting third-party vaults, and keep your vault tracked in Git before passing `--allow-writes`.

---

## 4. Release Build Verification

Portable Windows x64 and ARM64 executables (`skillweaver-windows-x64.exe` and `skillweaver-windows-arm64.exe`) attached to [GitHub Releases](https://github.com/KrXhian/skillweaver/releases) are compiled directly on GitHub Actions runners with `cargo build --release --locked` ([`.github/workflows/release.yml`](.github/workflows/release.yml)), continuously audited with `cargo audit` ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), never manually uploaded, and include:

1. **SHA-256 checksums** (`SHA256SUMS.txt`) generated during the CI build jobs.
2. **GitHub Build Provenance Attestations** (`actions/attest-build-provenance`), verifiable locally with the GitHub CLI:
   ```powershell
   gh attestation verify skillweaver-windows-x64.exe -R KrXhian/skillweaver
   gh attestation verify skillweaver-windows-arm64.exe -R KrXhian/skillweaver
   ```

You can also inspect and compile the full source yourself via `cargo build --release --manifest-path core-engine/Cargo.toml`.

---

## 5. Reporting a Vulnerability

If you discover a security issue in Skillweaver, please avoid disclosing exploit details in a public issue before a fix is available. Report it privately via **GitHub Security Advisories** (`Security` -> `Report a vulnerability` on [`KrXhian/skillweaver`](https://github.com/KrXhian/skillweaver/security/advisories)) or contact `@KrXhian` through GitHub.
