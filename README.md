# Skillweaver: Local-First Desktop Markdown Editor, Knowledge Graph & BYOK AI Workspace

[![Release](https://img.shields.io/github/v/release/KrXhian/skillweaver?style=flat-square&color=5b8def)](https://github.com/KrXhian/skillweaver/releases)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg?style=flat-square)](LICENSE)
[![Built with Rust & Tauri v2](https://img.shields.io/badge/Built%20with-Rust%20%2B%20Tauri%20v2-orange?style=flat-square)](core-engine/Cargo.toml)
[![Platform: Windows x64 & ARM64](https://img.shields.io/badge/Platform-Windows%2010%2F11%20(x64%20%26%20ARM64)-0078d4?style=flat-square)](https://github.com/KrXhian/skillweaver/releases)
[![MCP Server Included](https://img.shields.io/badge/MCP-Stdio%20Server%20Built--In-7c3aed?style=flat-square)](#mcp-server-mode-external-ai-agents)
[![Website](https://img.shields.io/badge/Website-skillweaver.ai-0b84ff?style=flat-square)](https://skillweaver.ai/)

> **A fast, local-first Notion & Obsidian alternative built over plain `.md` folders, combining structured block editing, side-by-side & fullscreen citation-weighted knowledge graphs (`<--->` / `--->` strength colors), multi-key BYOK AI, reusable `SKILL.md` agent workflows, and a zero-dependency MCP server in a single Rust + Tauri desktop binary.**

*Skillweaver: An open-source project by [Frobbly Foundation](https://frobbly.org/) (created & maintained by [@KrXhian](https://github.com/KrXhian)). Releases, docs, changelog & security: [github.com/KrXhian/skillweaver](https://github.com/KrXhian/skillweaver) · [skillweaver.ai](https://skillweaver.ai/) · [frobbly.org](https://frobbly.org/) · [CHANGELOG](CHANGELOG.md) · [SECURITY](SECURITY.md)*

---

## What Is Skillweaver?

**Skillweaver** is a native Windows desktop Markdown knowledge base and AI-ready editor built around **plain-file portability** and an **integrated core workflow**. Every note is stored directly on disk as standard human- and LLM-readable Markdown (`.md`), while giving you structured Notion-like blocks, Obsidian-style `[[wikilinks]]` and knowledge graphs, collapsible outlines, an integrated terminal, and multi-provider BYOK AI in a self-contained Rust + Tauri v2 desktop binary.

*(Note: This is the **Skillweaver desktop Markdown editor & knowledge workspace** by Frobbly Foundation, maintained by `@KrXhian`, distinct from the OSU-NLP-Group SkillWeaver web-agent research repository.)*

---

## Skillweaver vs. Obsidian vs. Notion

| Capability | Skillweaver | Obsidian | Notion |
| :--- | :--- | :--- | :--- |
| **Plain `.md` Files on Disk** | Yes (100% local folders) | Yes (local Markdown) | No (proprietary cloud DB) |
| **Built-In Core Capabilities** | Blocks, graph, BYOK AI, terminal & MCP included | Available via community plugins | Integrated cloud workspace |
| **Citation-Weighted Knowledge Graph** | Side (`Ctrl+G`) & fullscreen (`Ctrl+Shift+G`), WebGL2 `RG32F` `texelFetch` + MSAA renderer, multi-threaded Rust layout & `SWG1` binary IPC, `[[wikilink]]` citation weights (`×N`), `<--->` / `--->` strength-colored arrows, `Ghosts` toggle, 1-click Leiden `Clusters` (`B`) topic constellations (v1.7.0 10k bench: `0.44 ms` PageRank / `7.04 ms` Leiden), local GraphRAG-style community pre-index | Unweighted global/local graph | None |
| **Structured Block Editing + Markdown-Preserving Saves** | `#`-`#####` folding, sticky formatting top-bar with live active sync, `Shift+Tab` outdent & nested list indents, verbatim YAML frontmatter, first-class `$$` math blocks + currency-safe `$...$` KaTeX math, `~~strikethrough~~`, `RawMarkdown` passthrough (HTML, footnotes), resizable tables, block colors, `.skillweaver/blocks/` durable anchors | Plain text / Live Preview | Cloud blocks |
| **Multi-Key, Multi-Provider BYOK AI** | Unlimited named API key profiles (DPAPI-encrypted), 1-click switcher & in-process read-only **Read my notes** agent loop | Community plugins / third-party | Subscription add-on |
| **Portable `@skill` Workflows** | Standard `skills/*/SKILL.md` instructions | Not native | Not native |
| **Live External Agent Co-Editing** | Built-in `--mcp` stdio server + conflict diff resolver | Third-party REST/MCP bridges | API rate-limited |
| **Runtime Footprint** | Single Rust + WebView2 `.exe` (no bundled Node.js) | Electron desktop app | Web / Electron desktop app |

---

## Core Features

### 1. Structured Block Editor & Markdown-Preserving Saves
- **Structured Blocks, Read Mode, Smart Markdown Paste, Inline Editor AI, Sticky Format Bar, Wide Page Toggle & Tight List Spacing**: Edit headings (`#` through `#####`, with `26px` flush toggle child alignment and `Alt+Click` `+` insert-above), paragraphs, compact Notion-style nested bullet/numbered lists (per-indent counters keep `1.`/`2.`/`3.` intact around indented sub-bullets and list-nested images), interactive checklists (`- [ ]`), quotes/callouts (`> [!NOTE]` with icon/label dropdown), dividers, embedded media (`_assets/` with menu-toggled captions and viewBox-only SVG sizing), Prism-highlighted fenced code blocks, offline lazy-loaded Mermaid SVG diagrams (`/mermaid` and `mermaid`/`mmd` blocks with preview/edit cards and live debounced preview), offline lazy-loaded KaTeX `$$` display math & currency-safe `$...$` inline math (with `\` autocomplete, smart pairs, and 1-click `Copy LaTeX`), `~~strikethrough~~`, resizable GFM tables (`/table` or `| A | B |` + Enter), collapsible YAML frontmatter Properties (`/properties` + `YAML` toggle), and `RawMarkdown` blocks (`<details>` HTML, footnotes, reference links). Toggle global **Read Mode** from the top bar (locks document, Raw Mode, History restore, and Frobbly AI edits while keeping to-do checkboxes and heading/Properties toggles interactive). Switch between focused `860px` Default and full-width `Wide` editing surfaces from the topbar, press `Space` on an empty line, `/ai`, or `✦ AI` on selections for Notion-style Inline Editor AI, paste multi-block Markdown straight into structured blocks (`Ctrl+Shift+V` for plain text), click `::` on any parent heading or list item to highlight and act on its full subtree, use the toggleable sticky formatting top-bar (`Ctrl+Shift+T`), or flip instantaneously to Raw Markdown (`Ctrl+Shift+M`). Open loaded pictures or Mermaid diagrams in a full-window zoom and pan viewer (10% to 800%, Fit, also in Read Mode) via the View larger button or by double-clicking a picture.
- **Durable Block IDs (`.skillweaver/blocks/`), Opt-In Version History (`Alt+H`) & Crash-Safe `fsync` Saves**: Inline `^block-id` anchors sync to content-hashed `.skillweaver/blocks/` sidecars using `write_atomic_durable` (`FILE_FLAG_WRITE_THROUGH` + `sync_all` before `MoveFileExW` rename, with retry-time destination hash re-verification to prevent overwriting competing external edits) so `[[page#^id]]` links survive block reordering and external formatting. Optional per-vault local version history (`enabled: false` and `git_share: false` by default under `.skillweaver/history/`) retains up to 10 snapshots per note (4 MiB/note, 250 MiB/vault) with 3-minute coalescing for autosaves and consecutive MCP appends, fail-closed config/recovery guards, `Alt+H` diff/restore and deleted-note recovery, and mandatory rollback checkpoints for bulk AI edits and restores. Process-termination tests verify crash safety; sudden power-loss survival requires separate abrupt-shutdown filesystem testing.
- **Collapsible Sections & Block Outdenting (`Shift+Tab`)**: Fold any `#` through `#####` section (`ui.prefs` persists collapsed headings per note), indent/unindent nested list items with `Tab`/`Shift+Tab`, and outdent callouts cleanly without breaking heading nesting (`<!-- outdent:N -->`).
- **9 Semantic Text & Block Colors (`Ctrl+Shift+H`)**: Style inline spans or whole blocks using `<!-- style:color=...;bg=... -->` tokens tuned for Dark and Light themes.
- **Classified, Indexed Assets (`_assets/`)**: Paste screenshots (`Ctrl+V`) or drop files to organize automatically into `<vault>/_assets/images/`, `audio/`, `video/`, and `files/` (customizable via `.skillweaver/config.yml` `assets_dir`, backward-compatible with legacy `assets/`), indexed in memory by `AssetIndex` for instant bare-filename resolution and undo-safe session trash.

### 2. Workspaces Switcher, Lazy Virtualized Sidebar, Fast Folder Explorer, Properties & Templates
- **Workspaces Switcher & Per-Workspace Memory**: Click the folder name in the sidebar header to switch between saved/recent Markdown folders (persisted globally in `ui.prefs`, up to 20 entries, deduplicated across Windows case and `\\?\` prefixes), reopen each workspace's last active note, remove stale entries from the list without touching files on disk, or open a new folder (`Ctrl+O`).
- **20k-Scale Explorer & Quick Search**: Vaults above `1,500` notes prune the initial tree cleanly and load folder branches on demand (`list_dir_children`), while fixed-row windowing, `search_pages_quick`, and `150`-row paginated Folder Hubs keep navigation fast alongside `.skillweaver/frontmatter.yml` metadata and reusable `.skillweaver/templates/*.md` templates (`{{title}}`, `{{date}}`).
- **`hero.md` Landing & Single-Page Focus**: Opening a vault automatically opens `hero.md` when present, keeping writing focused and fast via Quick Open (`Ctrl+P` / `Ctrl+K`) and `[[wikilinks]]`.

### 3. Left-Edge Outline Minimap & Expandable Drawer (`Ctrl+Shift+O`)
- Navigate headings via the subtle left-edge Outline minimap tick rail (hover to open the floating outline popover with click-to-jump and two-way heading folding) or pin/expand it into the docked left outline panel (`Ctrl+Shift+O` or the popover pin icon) with live word/token/read-time stats, keeping the right side clear for AI and Graph panels. Drag the docked outline's right edge to resize (180-480 px). The width is remembered.

### 4. Crisp WebGL2 (`Ctrl+G`) & Fullscreen (`Ctrl+Shift+G`) Citation-Weighted Knowledge Graph
- **Side Drawer by Default (`Ctrl+G`), Rust Parallel Layout, `SWG1` IPC & Compact WebGL2 `RG32F`**: Computes deterministic graph layouts on multiple threads in Rust (`layout.rs`), streams nodes, `u32` edge triples, and `f32` positions in one zero-clone `SWG1` binary IPC buffer (`11.73 MiB` at 20k notes), stores `.swidx` v2 strings inside a flat `VaultStringPool` arena (`9.69 MiB` on 20k articles), evicts inactive vaults from Rust RAM on folder switch (`evict_other_vault_caches`), and renders crisp MSAA nodes/edges in WebGL2 (`ui/graph-webgl.js`) using `RG32F` `texelFetch` position textures, compact `8`-byte edge vertices (`Uint8` RGBA), shader-uniform hover dimming, batched 2D mega-hub overlays, and zoom-adaptive LOD. On v1.6.2 `--release --locked` across 10,000 synthetic notes (`49,975` links): `0.73 ms` PageRank, `10.29 ms` Leiden communities, `575.13 ms` cold graph, and `3.23 ms` `.swftx` v2 warm load (`6.37 MiB` single binary with `opt-level = "s"` + `lto = "fat"`). Across 20,001 Wikipedia articles (`simplewiki-vault`, v1.6.1): `59.88 ms` cold snapshot open, `53.84 ms` warm restart open, and `1,963.27 ms` full cold parse + layout + `.swidx` build.
- **Node-Safe Panning, `Ghosts` Filter & Calm Bounded Physics**: Pan cleanly anywhere, even straight across 20,000-node clusters, using **Right-click drag**, **Middle-click drag**, or **`Space + Left-drag`** without risking accidental node clicks or selection loss. Toggle unresolved links via **Ghosts** (smart top-4,000 ghost cap, auto-hidden on huge vaults so topic islands stay razor sharp), while softened Barnes-Hut repulsion, `O(1)` spatial hit-testing, and strict monotonic cooling keep large graphs calm at 0% idle CPU.
- **True Fullscreen Explorer (`Ctrl+Shift+G` or `⤢`)**: Expands edge-to-edge across the entire window (`100vw × 100vh`) with folder-color legend filtering, Local 1-hop Subgraph (`L`), `@skill` violet diamond badges, unresolved coral ghost links, and a floating **Node Inspector Card** (`Open/Create Note`, `Show only linked notes`, `Ask about this note` / `Ask about this and N linked notes`).
- **Citation-Frequency Edge Weights (`×N`)**: Repeated `[[wikilink]]` citations between two notes increment directed edge `weight` (`×2`, `×3`, ...) in Rust, pulling strongly tied pages closer, boosting 1-hop relevance, ranking Inspector neighbor chips by citation strength, and rendering midpoint `×N` citation pills on focus/hover.
- **Citation-Weighted Leiden Topic Clusters (`Clusters` / `B`)**: Runs deterministic multi-level citation-weighted Leiden community detection in Rust (`7.04 ms` on v1.7.0 across 10,000 nodes and 49,975 links, reproducible via `cargo test --manifest-path core-engine/Cargo.toml --release --locked -- --ignored bench_10k_vault_disk_and_cache --nocapture`, guaranteeing strictly connected communities and validated against analytical PageRank, Zachary's Karate Club `Q = 0.4188`, and Traag's disconnected-community trap) as a zero-LLM local GraphRAG-style pre-index. Click **Clusters** (or press `B`) to reorganize dense folders into clean separated topic constellations with tinted intra-cluster edges, thin neutral bridge threads (zero noisy polygons), topic legend filtering, and `communities` (`top_hubs`, `bridge_communities`) exposed via `--mcp` `get_vault_graph`.
- **Single Clean `<--->` & `--->` Arrows + Strength Color Coding**: Consolidates reciprocal links into a single bidirectional arrow (`<--->`) and one-way references into a single directional arrow (`--->`), color-coded Emerald Green (strong), Accent Blue (medium), and Calm Slate (passing mention), with 1-hop active-note focus rings and `R` reset anytime.

### 5. Multi-Key BYOK AI Assistant, In-Process Vault Tools, Full Markdown Rendering & Portable `SKILL.md` Bank
- **Unlimited Named Key Profiles**: Save multiple keys side-by-side across **OpenAI, Google Gemini, Anthropic Claude, OpenRouter, Ollama (local), and custom OpenAI-compatible endpoints** inside `%USERPROFILE%\.skillweaver\ai.prefs` (each key encrypted individually at rest using Windows DPAPI). Switch keys and fetched models in one click from the header badge.
- **In-Process Read-Only Tools, Opt-In Web Search & Smart Grounding**: Toggle **Read my notes** in the AI composer so any supported provider can natively invoke Skillweaver's 8 read-only vault and graph tools (`list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `find_graph_paths`, `get_vault_graph`) directly inside Rust (bounded to 10 rounds, `<tool_result>` delimiters, clickable `ok`/`partial`/`empty`/`error` pills, `evidence_paths` citation underlines, automatic HTTP 400 fallback, and general-knowledge fallback when vault search finds no matches), or toggle the opt-in **Web search** chip for `web_search` (zero-key DuckDuckGo default plus Tavily, Brave Search, Exa, or SearXNG) and SSRF-hardened `fetch_url`.
- **Full Streaming-Safe Chat Markdown, Offline KaTeX & Mermaid Diagrams**: Renders headings, horizontal rules, nested lists, task checkboxes, language-tagged code blocks, offline lazy-loaded Mermaid SVG diagrams (`Code`/`Diagram` toggle & `Copy`), blockquotes, GFM tables, display/inline LaTeX math with `Copy LaTeX` buttons, `[[wikilinks]]`, and safe external URLs natively in assistant bubbles, alongside Accept / Reject structured `skillweaver-edits` diffs, Notion-style Inline Editor AI (`Space`, `/ai`, `✦ AI`), `@skill` workflows, pinned skills, and per-vault restored chat history.

### 6. Persistent `.swidx` + `.swftx` v2 Incremental Search, Live Hot-Reload & MCP Server
- **Debounced Recursive Watcher & Persistent `.swidx` + `.swftx` v2**: Combines an atomic binary `.swidx` v2 graph cache, a bounded flat-arena `.swftx` v2 BM25 search cache (v1.5.2 benchmark: `32.09 ms` warm load and `22.86 ms` 1-edit delta patch across 20,001 SimpleWiki articles; `5.19 ms` watcher-active search), crash-safe `write_atomic_durable` note saves, zero-syscall `FindNextFileW` metadata stamps, temp-stub filtering (`~$*`, `*.tmp`, `*.crdownload`, `*.swtmp-*`), and burst-coalesced OS watcher sync to hot-reload clean notes seamlessly and show a **Compare / Keep Mine / Use saved file** banner on dirty buffers.
- **Built-In Stdio MCP Server (`--mcp`)**: Run `skillweaver.exe --mcp "<vault>"` to give Claude Code, Cursor, Codex, or Antigravity 8 read-only-by-default tools (`list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `find_graph_paths`, and hub-capped `get_vault_graph`), plus opt-in `--allow-writes` (`create_note`, `append_to_note` with `expected_hash`; explicit `--read-only` wins in either flag order).

### 7. Integrated PowerShell Terminal & Token Telemetry
- Press `` Ctrl+` `` / `Ctrl+~` for an integrated PowerShell terminal anchored in your vault folder with Unicode box-drawing (`tree`), ANSI colors, and path Tab completion.
- Live status bar tracks Git branch, words, characters, estimated LLM tokens (`~tokens`), selection slices, and reading time.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+O` | Open any local folder as a Markdown vault |
| `Ctrl+N` | Create a new `.md` note |
| `Ctrl+P` / `Ctrl+K` | Quick Switcher (fuzzy search notes) |
| `Alt+H` | Open Note Version History & Deleted Notes |
| `Ctrl+Shift+O` | Toggle Expandable Document Outline |
| `Ctrl+G` | Toggle Side-Docked Knowledge Graph |
| `Ctrl+Shift+G` | Toggle Fullscreen Knowledge Graph |
| `Ctrl+J` / `Ctrl+Shift+A` | Ask AI on block/selection or toggle AI drawer |
| `Ctrl+Shift+M` | Toggle Structured Block vs. Raw Markdown view |
| `Ctrl+Shift+[` / `]` | Collapse / expand all headings in note |
| `Shift+Tab` / `Tab` | Outdent block out of parent heading / re-indent |
| `Ctrl+B` / `Ctrl+I` / `Ctrl+E` | Bold / Italic / Inline code |
| `Ctrl+Shift+H` | Reapply last text or block color |
| `Alt+Shift+L` | Copy block wikilink (`[[page#^block-id]]`) |
| `Ctrl+D` | Duplicate focused or selected blocks |
| `Ctrl+\` | Toggle left File Explorer sidebar |
| `` Ctrl+~ `` / `` Ctrl+` `` | Toggle integrated PowerShell terminal |
| `Ctrl+S` | Save immediately (auto-saves on edit & switch) |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Zoom note and terminal in / out / reset to 100% |

**Graph View Shortcuts & Controls** *(when Graph View is open)*: `Right-click drag` / `Middle-click drag` / `Space + Left-drag` pan safely over any cluster · `/` focus search filter · `L` toggle Local 1-hop subgraph · `B` toggle Leiden topic clusters · `F` fit graph to viewport · `C` center on active note · `R` reset filters, focus & layout to default · `Enter` open selected node · `Esc` clear focus or return to Side view.

---

## Architecture

Skillweaver v1.7.0 ships as a single **Tauri v2 desktop binary (`core-engine/`, about `7.3 MB` on Windows x64)** with an embedded **vanilla ES-module frontend (`ui/`)** with zero bundler and zero Node.js runtime:

- `core-engine/src/main.rs` & `lib.rs`: Binary entrypoint (`--mcp` headless stdio server vs. Tauri GUI shell) and Tauri command wiring.
- `core-engine/src/commands/`: Tauri command handlers split by domain (`vault.rs`, `notes.rs`, `history.rs`, `assets.rs`, `ai.rs`, `terminal.rs`, `folders.rs`, `tests.rs`).
- `core-engine/src/vault/`: Traversal-guarded `.md` CRUD, opt-in `.swhst` version history with durable `prune-txn.json` compaction recovery (`history.rs`), `.swidx` binary disk index cache (`disk_cache.rs`), persistent parallel `DerivedVaultIndex` (`OnceLock`-cached `CachedFullGraph` with compact `edge_triples` & top-4k ghost cap) + `AssetIndex` inside `VaultIndexCache`, citation-weighted PageRank and pure-Rust Leiden community detection, backlinks, authority search, neighborhood traversal, and classified `_assets/` embeds (`types.rs`, `paths.rs`, `cache.rs`, `disk_cache.rs`, `history.rs`, `tree.rs`, `notes.rs`, `links.rs`, `assets.rs`, `search.rs`, `graph.rs`, `community.rs`, `neighborhood.rs`, `tests/`).
- `core-engine/src/folder/`: Fast Folder Explorer overviews (with parallel 2 KB title extraction), `.skillweaver/frontmatter.yml` metadata, and template substitution (`properties.rs`, `templates.rs`, `overview.rs`, `tests.rs`).
- `core-engine/src/markdown/`: Structured block parser/serializer, GFM table normalization, zero-allocation `[[wikilink]]` target extraction, wikilink rewriter, lazy `^block-id` anchors, outdent, and style metadata (`types.rs`, `table.rs`, `parser.rs`, `serializer.rs`, `links.rs`, `tests.rs`).
- `core-engine/src/watcher.rs`: Debounced recursive `notify` watcher with FNV-1a content-hash self-write suppression and persistent index sync.
- `core-engine/src/mcp/`: Zero-dependency JSON-RPC 2.0 MCP server and shared read-only tool registry/dispatcher (`protocol.rs`, `schema.rs`, `tools.rs`, `tests.rs`).
- `core-engine/src/ai/`: In-process streaming BYOK client (native Rust `reqwest` + OS TLS/Schannel), multi-provider Vault Tools & opt-in Web Search agent loop (`tools.rs`, `web_search.rs`), live model cache, multi-profile Windows DPAPI prefs, `SKILL.md` skills, and chat history store.
- `core-engine/src/terminal.rs`: Integrated PowerShell host with UTF-8/CP1252 handling and path completion.
- `ui/`: Vanilla HTML/CSS/ES modules (`app.js`, `app/save-queue.js`, `app/vault-ops.js`, `app/conflict.js`, `editor.js`, `editor/events.js`, `editor/paste.js`, `editor/composition.js`, `editor/typing.js`, `editor/keys.js`, `editor/key-enter.js`, `editor/key-backspace.js`, `editor/cards.js`, `editor/drag.js`, `editor/format-bar.js`, `editor/selection.js`, `editor/slash.js`, `editor/table.js`, `editor/table-utils.js`, `editor/helpers.js`, `editor/inline-ai.js`, `editor/find.js`, `editor/virtualizer.js`, `history.js`, `paste.js`, `frontmatter.js`, `highlight.js`, `math.js`, `mermaid.js`, `inline.js`, `outline.js`, `graph.js`, `graph-webgl.js`, `graph/renderer-2d.js`, `graph/draw-background.js`, `graph/draw-big-graph.js`, `graph/draw-links.js`, `graph/draw-notes.js`, `graph/draw-names.js`, `graph/physics.js`, `graph/inspector.js`, `graph/utils.js`, `folder.js`, `diff.js`, `sidebar.js`, `links.js`, `metrics.js`, `terminal.js`, `ai/`).
- `ui-tests/`: Separated Node.js frontend unit test suites (mirrored outside `ui/` and enforced by CI so test code never embeds into release binaries).

---

## Run & Build from Source

### Run Portable Executable

Download `skillweaver-windows-x64.exe` (Intel/AMD) or `skillweaver-windows-arm64.exe` (Windows ARM64) from [GitHub Releases](https://github.com/KrXhian/skillweaver/releases), or build locally and run `core-engine\target\release\skillweaver.exe` (no installer required).

### Prerequisites

- Rust toolchain (`rustup` / `cargo`)
- Microsoft Edge WebView2 Runtime (preinstalled on Windows 10/11)
- No Node.js or npm required

### Rebuild Release Binary

> **Windows tip**: Close any running `skillweaver.exe` window before rebuilding so Windows does not lock the binary (`os error 5`).

```powershell
cargo build --release --manifest-path core-engine/Cargo.toml
```

Fast compile & test verification:

```powershell
cargo test --manifest-path core-engine/Cargo.toml
cargo clippy --manifest-path core-engine/Cargo.toml --all-targets -- -D warnings
```

GitHub Actions in [`.github/workflows/`](.github/workflows) enforces `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo check --all-targets`, and `cargo test` on both Windows (`check-and-test`, plus Node frontend tests in `ui-tests/`) and Linux (`check-and-test-linux`) on pushes/PRs (`ci.yml`), and builds portable Windows x64 and ARM64 binaries with `SHA256SUMS.txt` and GitHub build provenance attestations on releases (`release.yml`).

---

## MCP Server Mode (External AI Agents)

Connect Claude Code, Cursor, Codex, OpenCode, or Antigravity directly to any Skillweaver Markdown vault (**read-only by default**):

```json
{
  "mcpServers": {
    "skillweaver": {
      "command": "C:\\path\\to\\skillweaver.exe",
      "args": ["--mcp", "C:\\path\\to\\your-markdown-folder"]
    }
  }
}
```

By default, `--mcp` exposes `list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `find_graph_paths`, and hub-capped `get_vault_graph`. Pass `--allow-writes` only when you want an external agent to create or append notes (`create_note` and `append_to_note` with `expected_hash` optimistic concurrency):

```json
"args": ["--mcp", "--allow-writes", "C:\\path\\to\\your-markdown-folder"]
```

Omit the folder path (`["--mcp"]` or `["--mcp", "--allow-writes"]`) to automatically attach external agents to whichever vault folder was last opened in the desktop app (`--read-only` remains accepted and overrides `--allow-writes` in either flag order). The MCP server blocks path traversal, dotfiles (`.git`, `.env`, `.skillweaver`), Windows reserved device names, symlinks/junctions, `node_modules`/`target`, and non-`.md` files, caps RPC lines at 2 MiB, refuses overwrites, and exposes no delete tools. Back up your vault with Git when passing `--allow-writes`. See [`SECURITY.md`](SECURITY.md) for the full threat model.

---

## Platform & Known Tradeoffs

- **Windows-first desktop release**: Built and packaged for Windows 10/11 (x64 and ARM64) using WebView2, PowerShell terminal, and Win32 DPAPI encryption. Basic POSIX `sh` terminal fallbacks exist in Rust, while macOS/Linux binaries are not currently packaged.
- **Block-oriented Markdown scope**: Supports headings (`#` through `#####`), paragraphs, lists, checklists, quotes/callouts, dividers, GFM tables, images, math blocks (`$$`), YAML frontmatter Properties, and fenced code blocks (including `mermaid`), persisting optional block metadata via HTML comments (`<!-- outdent:N -->`, `<!-- style:... -->`) and lazy `^block-id` anchors.
- **Local-first vaults**: All data stays plain `.md` on your filesystem; pair with Git, Syncthing, or cloud drive sync if you need multi-device syncing.

---

## FAQ

**How is Skillweaver different from Obsidian?**
Obsidian excels at deep customization through a broad third-party plugin ecosystem. Skillweaver takes an opinionated, batteries-included approach, shipping structured block editing, citation-weighted graphs, multi-key BYOK AI, `SKILL.md` workflows, a terminal, and `--mcp` support natively in a single Rust + Tauri binary over plain `.md` files with minimal setup.

**Can AI tools like Claude Code or Cursor read and edit my Skillweaver vault directly?**
Yes. Launch `skillweaver.exe --mcp "<vault>"` for read-only inspection (including PageRank search, block resolution, and weighted graph telemetry), or pass `--mcp --allow-writes "<vault>"` to enable `create_note` and `append_to_note`. External edits are detected automatically by Skillweaver's file watcher and hot-reloaded safely without overwriting unsaved typing.

**How is Skillweaver's knowledge graph different from an unweighted global graph?**
In unweighted full-vault graphs, a single passing mention looks identical to a core dependency. Skillweaver models your vault as a **citation-weighted local relationship network**: repeated `[[wikilinks]]` increase edge weight (`×N`) to pull tightly coupled pages closer, mutual links collapse into single bidirectional `<--->` or one-way `--->` arrows color-coded by relationship strength (emerald green, blue, slate), the active note stands out inside a double blue ring while distant hops calmly mute, and `Ask about this and N linked notes` loads a note's linked neighborhood straight into BYOK AI.

**Does Skillweaver lock my notes into a proprietary database?**
No. Every note is a plain `.md` file inside normal OS folders, and pasted/dropped assets organize cleanly inside `<vault>/_assets/` (`images/`, `audio/`, `video/`, `files/` - configurable in `.skillweaver/config.yml`, with legacy `assets/` support). You can open the same folder in VS Code, Obsidian, or Git at any time.

See [`CHANGELOG.md`](CHANGELOG.md) for the latest additions and fixes.

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution and third-party notices.
