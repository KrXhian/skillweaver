# Changelog

All notable changes to **Skillweaver** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), focusing on shipped capabilities across the Rust + Tauri v2 core engine, Knowledge Graph, Block Editor, BYOK AI assistant, and stdio MCP server.

---

## [Unreleased]

---

## [1.0.1] - 2026-11-30

### Security
- **MCP `resolve_block` & Reparse-Point Hardening (`core-engine/src/mcp.rs`, `core-engine/src/vault.rs`)**:
  - Enforced `validate_mcp_rel_path` and canonical path verification across `resolve_block` (`current_rel`, `target_ref`, and resolved paths), eliminating dotfile/non-Markdown bypasses when using `#` anchor references.
  - Blocked intra-vault symlinks, NTFS directory junctions, and dangling reparse points across MCP tools and `resolve_vault_path`, removed the redundant double read in MCP `read_note`, verified opened file handles on Windows via `GetFinalPathNameByHandleW`, and switched `create_note` to atomic `create_new(true)`.
- **AI Error Redaction & Prompt-Injection Hardening (`core-engine/src/ai/http.rs`, `stream.rs`, `models.rs`, `ui/ai/context.js`)**:
  - Added `sanitize_error_text` to scrub active API keys, URL credentials, and query strings from upstream HTTP/SSE and `reqwest` errors before UI emission.
  - Added prompt-injection boundary rules to `STATIC_SYSTEM_PROMPT` and escaped `<context>` delimiters inside dynamic note payloads (`escapeContextDelimiters`).
- **Locked CI & Release Builds (`.github/workflows/release.yml`, `.github/workflows/ci.yml`, `SECURITY.md`)**:
  - Added `--locked` to Cargo build, check, clippy, and test steps and documented plaintext local chat storage and MCP symlink/prompt-injection boundaries in [`SECURITY.md`](SECURITY.md).

---

## [1.0.0] - 2026-11-30

### Added
- **Citation-Weighted PageRank (`core-engine/src/vault.rs`, `core-engine/src/mcp.rs`, `ui/graph.js`)**:
  - Computed global citation-weighted PageRank (`compute_weighted_pagerank`, damping `0.85`) across `build_vault_graph` and `search_vault`, exposing `pagerank` on graph nodes and search hits (plus bounded authority boosting in `search_vault`) and updating `get_vault_graph` / `search_vault` MCP schemas.
  - Scaled Knowledge Graph node sizes by PageRank hubs alongside visible degree, added `PR` percentages in the side footer and node inspector, prioritized AI cluster neighbors by citation weight and PageRank, and broke label collision ties in favor of global hubs.
- **One-Time Code Block Language Detection & Instant ```` ``` ```` Engulfing (`ui/editor.js`, `ui/inline.js`)**:
  - Typing ```` ``` ```` at the start of a paragraph immediately converts it into a code block and engulfs any trailing text on the line, while ```` ```lang ```` + Space opens an empty block with the selected language.
  - Added fast linear-time language detection (`detectCodeLanguage`) that runs at most once per new code block and never overrides manual dropdown choices or pre-existing saved code blocks.
- **Visible `assets/` Sidebar Folder & Undo-Safe Session Asset Trash (`core-engine/src/vault.rs`, `core-engine/src/commands.rs`, `core-engine/src/lib.rs`, `ui/sidebar.js`, `ui/index.html`, `ui/styles.css`, `ui/editor.js`, `ui/app.js`)**:
  - Exposed populated `assets/` folders and image files in the sidebar tree with image icons, click-to-preview modal (`#asset-preview-modal`), copy Markdown link, rename, and delete actions.
  - Deleting an unreferenced image block moves it into `.skillweaver/.trash/` so `Ctrl+Z` restores it seamlessly, while folder switches, startup recovery, and app exit purge `.skillweaver/.trash/`.
- **Dedicated `skillweaver.ai/download/` Page & Theme Slider (`docs/`)**:
  - Added [`docs/download/index.html`](docs/download/index.html) with Windows ARM64 detection, latest release tag display, and direct `x64` / `ARM64` / `SHA256SUMS.txt` links, updated [`docs/sitemap.xml`](docs/sitemap.xml), replaced the `Blue Hour` pill with a light/dark mode slider, and extracted shared [`docs/styles.css`](docs/styles.css) and [`docs/site.js`](docs/site.js).

### Fixed
- **Inline Backtick Pill & Trigger Prefix Leakage (`ui/inline.js`, `ui/editor.js`)**:
  - Prevented consecutive backticks from rendering empty `<code class="inline-code"></code>` pills, guarded `blur` handlers during `BlockEditor.render()` DOM rebuilds so `#`, `-`, and ```` ``` ```` no longer leak into converted blocks, and stripped Markdown trigger prefixes in `turnBlockInto`.

---

## [0.1.0] - 2026-11-29

### Added
- **Citation-Weighted Local Knowledge Graph (`core-engine/src/vault.rs`, `ui/graph.js`)**:
  - Tracks how many times note A cites note B via `[[wikilinks]]` (`GraphEdge.weight`, surfaced as `×N` weights in physics, midpoint edge pills on hover/selection, and weighted `Outgoing →` / `Incoming ←` chips in the Inspector).
  - Pulls heavily cited pairs tighter in the force-directed layout (`springStrength` boosted per citation) and elevates strongly linked neighbors in 1-hop relevance scoring.
- **Side-Docked (`Ctrl+G`) & True Fullscreen (`Ctrl+Shift+G`) Graph Modes (`ui/graph.js`, `ui/index.html`, `ui/app.js`)**:
  - Opening the graph defaults to a side-docked live drawer replacing the AI panel so you can navigate notes directly alongside your document.
  - Clicking **Expand (`⤢`)** or pressing `Ctrl+Shift+G` opens a `100vw × 100vh` fullscreen graph explorer with folder legend filtering, **Local (`L`)** 1-hop focus, `@skill` filtering, and a floating **Node Inspector Card** (`Open/Create Note`, `Focus 1-Hop`, `Ask AI (Node)` / `Ask AI (Cluster)`).
- **Auto-Reset & Manual Reset to Default (`R`) (`ui/graph.js`)**:
  - Closing the graph or exiting Fullscreen back to Side mode automatically resets filters, active folder focus, selected node, Local 1-hop mode, and manually dragged node coordinates back to default.
  - Added a dedicated **Reset (`R`)** button in both the fullscreen toolbar and side header (`ui/graph.js`, `ui/index.html`).
- **Left Collapsible Document Outline (`Ctrl+Shift+O`, `ui/outline.js`)**:
  - Replaced the hover right-edge rail with a stationary top-left `#btn-toggle-outline` button and collapsible left outline drawer synced two-way with `#`–`###` heading folds and live scroll position (zero startup overhead while closed).
- **`skillweaver.ai` Dawn Blue Website & Structured SEO (`docs/`)**:
  - Added [`docs/index.html`](docs/index.html), [`docs/CNAME`](docs/CNAME), [`docs/og-card.svg`](docs/og-card.svg), [`docs/robots.txt`](docs/robots.txt), [`docs/sitemap.xml`](docs/sitemap.xml), and [`docs/SEO_CHECKLIST.md`](docs/SEO_CHECKLIST.md) with `SoftwareApplication` and `FAQPage` JSON-LD metadata in the Frobbly Foundation Dawn Blue identity.
- **MCP Graph Enrichment & `--read-only` Mode (`core-engine/src/main.rs`, `core-engine/src/mcp.rs`, `core-engine/src/vault.rs`)**:
  - Extended `get_vault_graph` output with node `kind` (`note` / `skill` / `ghost`), `skill_slug`, `folder`, `in_degree`, `out_degree`, `est_tokens`, and directed edge citation `weight`.
  - Added `--read-only` CLI flag for `--mcp` to omit `create_note` and `append_to_note` from `tools/list` and reject write calls server-side.
- **Windows x64 + ARM64 CI Releases, `SECURITY.md` & Build Provenance (`.github/workflows/release.yml`)**:
  - Added native Windows ARM64 (`skillweaver-windows-arm64.exe` on `windows-11-arm`) alongside Windows x64 (`skillweaver-windows-x64.exe` on `windows-latest`), unified `SHA256SUMS.txt`, and GitHub Build Provenance Attestations (`actions/attest-build-provenance`).
  - Added [`SECURITY.md`](SECURITY.md) documenting DPAPI threat boundaries, native TLS transport, MCP guardrails, and release verification.

### Changed
- **Frobbly Foundation Identity & App Icons (`core-engine/icons/`, `LICENSE`, `NOTICE`, `core-engine/`, `ui/`)**:
  - Rebranded from Blue Frog Foundation to **Frobbly Foundation** across source headers, app metadata, documentation, and updated Skillweaver app icons (`128x128.png`, `32x32.png`, `icon.ico`) to the Frobbly Dawn Blue palette.
- **In-Process Native Rust HTTP/TLS AI Client (`core-engine/src/ai/`)**:
  - Replaced `curl.exe` subprocesses and `%TEMP%` request-body staging with in-process streaming via `reqwest` (`native-tls` / Windows Schannel + `system-proxy`) across chat SSE streaming and live model discovery.
- **Single Clean `<--->` & `--->` Arrows + Strength Color Coding (`ui/graph.js`)**:
  - Replaced duplicate curved incoming/outgoing wires between two connected notes with a single consolidated **bidirectional (`<--->`)** or **one-way (`--->`)** arrow.
  - Color-coded edges semantically by composite tie strength (`tieScore` combining citation counts, mutual links, and shared neighbors): **Emerald Green** (`tieScore >= 4.0`, strong tie), **Accent Blue** (`tieScore >= 2.5`, mutual/medium tie), and **Calm Slate** (`tieScore < 2.5`, passing mention), with line thickness scaling smoothly by `log2(totalWeight)`.
- **Active-Page Double-Ring Highlight & Hop Relevance Muting (`ui/graph.js`)**:
  - Highlights the currently open note with an unmistakable double blue ring and proportionally fades/mutes 2-hop and unconnected nodes so the active note's neighborhood stands out immediately.

### Fixed
- **Cross-Note Block Content Contamination (`ui/editor.js`)**:
  - Guarded `syncAllEditableFromDom()` with a document-generation (`docGen`) check and moved selection notifications after `render()` inside `loadDocument()` and `hotReloadDocument()`, preventing stale DOM text from overwriting newly opened notes that share block indices.
