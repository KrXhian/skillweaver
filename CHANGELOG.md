# Changelog

All notable changes to **Skillweaver** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), focusing on shipped capabilities across the Rust + Tauri v2 core engine, Knowledge Graph, Block Editor, BYOK AI assistant, and stdio MCP server.

---

## [1.7.0] - <RELEASE DATE>

### Data Safety, Markdown Preservation & Crash Recovery
- **Byte-preserving saves & raw mode (`core-engine/src/vault/notes.rs`, `core-engine/src/commands/notes.rs`, `core-engine/src/markdown/patch.rs`, `ui/app/raw-window.js`)**: Preserves untouched Markdown formatting, CRLF/LF/CR endings, mixed endings, and BOM during block and raw edits. Raw mode diffs edits against a normalized view and groups continuous typing and deleting in CRLF notes into Undo/Redo entries (breaking on pause, caret move, newline, and paste within the 8 MiB budget).
- **Atomic Recreate & Save, version-bound Keep Mine & session-scoped recovery (`core-engine/src/recovery.rs`, `core-engine/src/vault/notes.rs`, `ui/app/conflict.js`, `ui/app/recovery-prompt.js`, `ui/app/save-queue.js`, `ui/sidebar.js`)**: Recreate & Save uses atomic create-only writes (`expect_absent`) and refuses to overwrite files that reappeared on disk. Keep Mine re-checks the disk version, backs it up, and binds saves to `expected_hash`. Typing during Keep Mine or Recreate succeeds cleanly, closes the banner, and schedules autosave for newer text. Unresolved conflicts continuously update crash-recovery drafts. The recovery prompt separates Recover as New Note, Later (also Escape/backdrop), and confirmed Discard. Deferred drafts from earlier sessions survive subsequent normal saves and second conflicts, store distinct per-session draft IDs alongside legacy draft files, and clear only after verified recovery, confirmed discard, or 14-day expiry.
- **Trash recovery, wide tables, AI fetch approval & failed-save retries**: Deleted notes and folders move to `.skillweaver/.trash/` for restoration and stay excluded from search and graph. Failed saves automatically retry with backoff (never forcing overwrites) and show a lasting status with Retry now. Pasting wide Markdown tables preserves extra cells instead of truncating to the header width. External AI `fetch_url` and note-grounded `web_search` require explicit user approval in Rust before DNS lookup or HTTP requests and re-check cross-origin redirects.

### Global Read Mode & Workspaces Switcher
- **Global Read Mode (`core-engine/src/prefs.rs`, `ui/index.html`, `ui/app.js`, `ui/editor.js`, `ui/app/raw-window.js`, `ui/history.js`)**: Added a global **Read Mode** button in the top bar (next to Graph and `...`) and Page menu switch persisted in `ui.prefs` (`read_mode`, default `false`). Read Mode locks document edits, formatting, drag-reordering, Raw Mode editing, Version History restore, and Frobbly AI edits while hiding the format bar, preserving title/gutter alignment, and keeping to-do checkboxes (`- [ ]`), heading collapse/expand toggles, Properties card collapse/expand toggles, links, search, zoom, and copy actions interactive. Edit attempts show a prompt toast with a **Turn off** action and briefly highlight the Read Mode button.
- **Workspaces Switcher (`core-engine/src/prefs.rs`, `core-engine/src/commands/vault.rs`, `ui/app/workspaces.js`, `ui/index.html`, `ui/app.js`, `ui/styles/shell.css`)**: Clicking the sidebar folder name opens a **Workspaces** popover listing saved/recent folders (up to `20`, deduplicated across Windows case and `\\?\` prefixes, with parent-folder disambiguation when two folders share a name), reopens each workspace's last active note (`last_files_by_workspace`), removes inactive entries from the list without touching files on disk, checks crash-recovery drafts after switching, keeps Read Mode intact on Raw Mode `textarea` across switches, and preserves `Ctrl+O` for adding folders.

### Editor, Formatting, Tables, Callouts & SVG Sizing
- **Node-preserving inline formatting & type-in formatting (`ui/editor/format-bar.js`, `ui/editor.js`, `ui/editor/table.js`)**: Formatting a selection moves real DOM nodes instead of rebuilding plain text, preserving wikilinks (including partial selections inside `[[Other|my link]]`), math, colors, italic, code, and highlight in paragraphs and table cells, with single-step Undo. Pressing `Ctrl+B`, `Ctrl+I`, strike, highlight, or code (or toolbar buttons) with no selection toggles formatting for newly typed text across paragraphs, headings, lists, and table cells, surviving autosave, IME, and trailing spaces without emitting empty markers like `****`.
- **Bold+italic, cursor preservation & scroll safety (`ui/inline.js`, `ui/editor.js`, `ui/editor/table.js`)**: Disambiguated nested bold and italic combinations (`***a***`, `**bold *it***`, `*it **bold** it*`, `*it **bold***`, `***it* bold**`, `***bold** it*`), normalized leading/trailing spaces outside markers on save, collapsed adjacent equivalent runs on round-trip, and adjusted double-click bold + Right Arrow caret boundaries. Skipping unchanged blur redraws keeps the cursor and selection in place across window switches. Fixed Undo scroll jumps after mouse-driven table edits and restored scroll positions per note.
- **Callouts, tables, divider, SVG sizing, search & outline (`ui/editor/`, `ui/styles/editor.css`, `ui/app/assets.js`, `ui/links.js`, `ui/outline.js`)**: Callout blocks show an accessible icon/label dropdown (Note, Tip, Important, Warning, Caution) while keeping raw Markdown byte-identical, and Callout is available in both the block **Turn into** menu and the `/` menu (matching `/callout`, `/note`, `/tip`, and `/warning`). Multi-column table selections support drag-to-reorder in one Undo transaction while keeping selection intact. Fixed table column shrinking and Turn into > Divider keeping non-empty text. Fixed viewBox-only local SVG images collapsing to `0x0` in the editor and asset preview modal. Search (`Ctrl+K` / `Ctrl+P`) finds words inside note bodies, and long-note outline minimap ticks sample evenly across headings.
- **Picture & diagram zoom viewer (`ui/app/image-viewer.js`, `ui/editor/cards.js`, `ui/mermaid.js`, `ui/styles/editor.css`, `ui/styles/overlays.css`)**: Loaded pictures and rendered Mermaid diagrams now include a **View larger** button (and double-click on pictures) that opens a full-window zoom and pan viewer with zoom controls (`10%`-`800%`), Fit, wheel-toward-pointer zoom, drag panning, sharp vector resizing for SVG and Mermaid diagrams, keyboard navigation (`+`, `-`, `0`, Arrow keys, `Esc`, trapped `Tab`), automatic close on note/folder/disk changes, and full Read Mode support.

### Visual Polish, Contrast, Graph, Settings & System Integration
- **Top bar, note-only zoom, Morning aqua palette & Frobbly button (`ui/styles/shell.css`, `ui/styles/base.css`, `ui/styles/workspace.css`, `ui/app/theme.js`, `ui/app/frobbly-fab.js`, `core-engine/src/lib.rs`)**: Locked the top bar at 110% visual scale while scoping zoom strictly to the note area and terminal. Updated Morning theme aqua shell colors (`#84d0d4`). Redesigned the Frobbly floating action button with a solid accent fill and high-contrast border/ink across Morning, Afternoon, and Night themes.
- **Design, consistency & wording fixes**: Removed `#doc-path-hint` under the note title; hid table `+` bars at rest (shown on hover/focus); unified `"Read my notes"` across Settings and the AI composer; simplified Graph inspector wording (`"Ask about this note"`, `"Ask about this and N linked notes"`, `"Show only linked notes"`, `"N links in, N links out"`, `"Not in a folder"`); updated AI account form labels (`"Show"`/`"Hide"`, `"My AI key"`, provider-matched model placeholder, `"(stored encrypted on this PC)"`); made Conflict choices neutral (`"Compare"`, `"Use saved file"`); matched status token font to words/chars; unified Settings `<kbd>` styling everywhere; aligned `Raw Markdown` and `Terminal` in the `...` menu; balanced top bar `/` spacing; darkened Night unchecked checkboxes; and used theme-accent `:focus-visible` outlines. Raised foreground contrast across Morning, Afternoon, and Night themes (including syntax comments/punctuation, Night highlight H, and Afternoon `"Read my notes"` chip).
- **Graph defaults, 8-tab Settings & durable preferences (`ui/graph.js`, `ui/graph/physics.js`, `ui/graph/renderer-2d.js`, `ui/graph/inspector.js`, `ui/graph/utils.js`, `ui/styles/graph.css`, `ui/index.html`, `ui/app/settings.js`, `ui/app.js`, `ui/app/frobbly-fab.js`, `ui/app/status.js`, `ui/styles/shell.css`, `ui/styles/editor.css`, `ui/styles/workspace.css`, `core-engine/src/prefs.rs`, `core-engine/src/lib.rs`)**: Graph opens on **This note** by default with a side-panel globe / circle-dot scope toggle (`Show whole vault (L)` / `Show this note only (L)`, no active highlight, fits view on switch), keeps **This note** and **Whole vault** folder dots (`>= 3:1`) and rest labels (`>= 4.5:1`, no faded pills at rest, label-aware fit keeping names clear of panel edges and other dots/labels) readable in both side panel and fullscreen with ghost nodes in `#8a4a6b`, displays `#graph-side-stats` in normal UI font (`"N notes"` with links in tooltip), uses plain `"N in · N out"` footer metadata with explanatory tooltip and theme-accent Frobbly button, shrinks gracefully to `260 px` beside the note (or opens as an overlay closed by `Esc` / `X` when space is too narrow, without moving scroll or cursor), and creates the 2D canvas context lazily when opened. Top bar keeps the note name visible by hiding vault/folder ancestors first, drops `.md` before showing a single `…` when tight (full path stays in tooltip), and hides the drag pill when space is tight so nothing overlaps at `720x480`. Note padding expands for the Frobbly button only while it is visible, container queries tighten narrow notes/format bar and hide low-priority status bar items without cutting words, and auto-width table cells keep normal words unbroken while wrapping very long links, code, and words at ~`320 px` and preserving custom column widths. Reorganized Settings into 8 tabs (`Appearance`, `Editor`, `Performance`, `Starting and closing`, `Frobbly AI`, `History & Storage`, `Shortcuts`, `About`) with responsive `720x480` wrapping. Persisted `ai_enable_vault_tools`, `ai_enable_web_search`, `format_bar_visible`, `editor_width_mode`, and `reduce_animations` in `ui.prefs` so all five survive forced termination (with one-time migration from `localStorage`). Extracted `build_browser_args` with unit tests verifying a single `--disable-features` list and mode-specific `--force_low_power_gpu`.
- **Tray pre-warming, Save power GPU mode, Reduce animations, AI edits & Updates (`core-engine/src/lib.rs`, `core-engine/src/prefs.rs`, `core-engine/src/ai/open_note_tools.rs`, `ui/app/settings.js`, `scripts/check-demo-sync.mjs`)**: Keeps Skillweaver warm in the Windows system tray with single-instance wake, Close to tray, and opt-in launch at login (`--tray`). Added opt-in **Save power** GPU preference (`low_power` with automatic fallback to `auto`; updated Settings wording to note integrated graphics shared memory), renamed *Performance mode* to **Reduce animations**, added `read_open_note` / `propose_edits` tools without English keyword gating, added Settings > About **Check for Updates** (opens the GitHub release page; nothing downloads or installs automatically), and updated `scripts/check-demo-sync.mjs` to catch single-, double-, and backtick-quoted command names.
- **Frobbly speech-bubble messages, table cell width & graph counts (`ui/app/toast.js`, `ui/app/frobbly-fab.js`, `ui/app.js`, `ui/styles/overlays.css`, `ui/styles/shell.css`, `ui/styles/editor.css`, `ui/styles/graph.css`)**: Pop-up messages now appear as a speech bubble above Frobbly with an open mouth and hidden hover pill when the button is visible and uncovered (with dynamic positioning in the note area when a docked panel is open, above overlay composers/zoom/footer controls, and above fullscreen graph legend/zoom controls), with normal, heads-up warning, and high-contrast error styles (errors without an action button stay for 6 seconds). Auto-width table cells span their full column width (`min-width: 100%`) with exact 3-column balancing (`calc((100cqi - 8px) / 3)` capped at `320px`), and fullscreen graph counts use the normal UI font.
- **Window-switch formatting, atomic link selection, graph/AI responsive layout & Read Mode Tab (`ui/editor.js`, `ui/editor/table.js`, `ui/editor/cards.js`, `ui/styles/editor.css`, `ui/styles/graph.css`, `ui/styles/ai.css`, `ui/graph/renderer-2d.js`, `ui/ai/panel.js`, `ui/app.js`)**: Switching windows and returning no longer redraws the active block or table cell, keeping trailing spaces inside bold and pending inline formatting intact across window switches. Non-collapsed selections inside a wikilink or inline math span expand to wrap the full atomic element so `Ctrl+B`/`Ctrl+I` format it cleanly without affecting clicks. Fullscreen `.graph-controls` wrap clear of `Side`/`X` actions, `#graph-legend` caps at `min(120px, 30%)` with scrolling, side-graph empty/no-links canvas messages wrap cleanly inside narrow panels with tailored local-mode wording, the Frobbly AI panel shrinks to `260px` or opens as an overlay with layered `Esc` dismissal while preserving saved width and active drafts/streams, and `Tab`/`Shift+Tab` move focus normally with zero toast in Read Mode.
- **Measured v1.7.0 RAM (Private Working Set, isolated 2048x1200 Morning, 3 runs, 60 s settle)**: **Let Windows decide** (`auto`): `117 MB` RAM (+ `293 MB` NVIDIA GPU memory) on a plain note, `169 MB` RAM (+ `331 MB` NVIDIA GPU memory) after `Paper.md`, `Diagram Gallery.md`, and a 294-note graph. **Save power** (`low_power`): `284 MB` RAM (`0 MB` NVIDIA GPU memory) on a plain note, `309 MB` RAM after heavy notes. Startup median `481 ms` (`low_power`), idle GPU `0` active samples while Skillweaver sits in the tray. Portable Windows x64 binary is about `7.3 MB`; verify official release downloads against `SHA256SUMS.txt` on the GitHub Release page.

## [1.6.5] - 2026-12-22

### Time-of-Day Pond UI, Frameless Titlebar, Frobbly & Web Demo
- **Time-of-Day Pond theme system**: Added Morning, Afternoon, and Night themes with a 3-stop pill slider above Settings and clean flat Graph View nodes in Night mode.
- **Unified frameless titlebar & canvas**: Merged window controls into the drag header with drag pill, double-click maximize, `F11` fullscreen, rounded canvas frame, persistent History button (`Alt+H`), and Settings pinned at the bottom of the sidebar (`Ctrl+,`).
- **Frobbly assistant, tables & scrollbars**: Rebranded the AI sidebar to Frobbly with bottom-right floating action button, interactive pond frog, Performance mode toggle, table column/row drag-to-reorder with Undo/Redo, column alignment shortcuts (`Ctrl+L` / `Ctrl+E` / `Ctrl+R`), and auto-hiding thin overlay scrollbars.
- **Startup & web demo**: Switched chrome shadows to zero-blur layered shadows and added the 1:1 browser web demo under `docs/demo/`.

## [1.6.4] - 2026-12-21

### Large-Document Editor Engine & Typing Responsiveness
- **Incremental Metrics, IME Guards & Patch-Based Structural Undo (`ui/editor.js`, `ui/metrics.js`, `ui/app/status.js`, `ui/outline.js`, `ui/app/oversized-delete.js`)**: Replaced full-document `cloneBlocks` undo snapshots with reversible minimal patch and compact O(1) structural operations (`text`, `table_cell`, `block`, `block_meta`, `split`, `merge`, `move`, `splice`, `collapse`) carrying symmetric selection state and forward/inverse byte accounting within 100 entries / 8 MiB (50 distant edits on 10,000 blocks retain `8,120` bytes instead of `6.6 MiB` for 2 snapshots). Added race-safe oversized delete/replace/Enter/paste confirmation with optional atomic **Save Backup** copy (no forced saves), checked clipboard cut validation, giant-block chunked wrapped rendering (`> 100,000` chars, `4,096`-char runs) with O(chunk) typing fast path, giant-block spellcheck gating, and batched plain-text inline rendering, `IncrementalBlockMetrics`, O(1) `_indexById` lookups, IME composition protection, and fixed `toggleInlineTag` / `redo()` revision increment bugs.
- **Fenwick-Tree Viewport Virtualizer & Fixed Selection Geometry (`ui/editor/virtualizer.js`, `ui/editor.js`, `ui/editor/selection.js`, `ui/styles/editor.css`)**: Activates strictly above `150` blocks (keeping short notes unchanged with `0` virtualizer bytes), using `90,004` bytes for `HeightFenwick` at `N = 10,000` (independently measured `-85.7%` peak private working set while active typing, `1,079.15 -> 154.44 MiB`, and `-79.8%` while active scrolling, `1,147.60 -> 231.68 MiB`, vs v1.6.3). Replaced container flex `gap` with row `margin-bottom: 5px` under `.blocks-container.is-virtualized` (`overflow-anchor: none`), added container-relative marquee geometry with horizontal overlap and exact mounted-row rect checks (fixing E3a 150/151/10,000-row drag selection), width-aware height estimation, and cached-margin batch measurement.
- **Model-Level Find, Settled Reveal & Bounded Raw Markdown (`ui/editor/find.js`, `ui/editor.js`, `ui/app/raw-window.js`, `ui/app.js`)**: Added model-level `Ctrl+F` shared across Block (including unmounted/folded) and Raw modes with focus retention and Escape scroll preservation, pre-reflow `_virtAnchor` tracking with bounded 3-rAF `revealBlock` settling (fixing E4a narrow-width wrapping and resize anchoring), and gap-free bounded raw-Markdown windowing (`> 100,000` chars or `> 2,000` lines, `4,096`-char giant-line slicing, boundary-anchored `Prev`/`Next`) with single-source-of-truth `_fullText`, window-local diffing, lazy line indexing, safe `Ctrl+A` full-text copy/cut/undo, and caret-move truncation protection.

### Remote Image Privacy & Tightened CSP
- **One-Time Remote Image Consent & Native SSRF-Safe Loader (`core-engine/tauri.conf.json`, `core-engine/src/vault/remote_image.rs`, `ui/editor/cards.js`, `ui/mermaid.js`)**: Tightened `img-src` to `'self' data: blob:`, removing automatic HTTPS image loading from the editor. Remote Markdown images render behind a per-row `(docGen, block.id, block.src)` **Load once** prompt backed by HTTPS-only, redirect-free, DNS/address-validated `fetch_remote_image` (`10 s` / `10 MiB` caps, raster magic-byte/dimension checks rejecting SVG/HTML/XML), pre-sanitized external references from Mermaid diagram source before `mermaid.render()` and stripped external references from Mermaid SVG output, and removed all 6 first-party inline `style` attributes.

### Windows Save Durability, Retry Conflict Safety & 10-Snapshot History
- **Write-Through Publication & Retry-Time Hash Re-Verification (`core-engine/src/fs_util.rs`, `core-engine/src/vault/notes.rs`, `core-engine/tests/durability.rs`)**: Added `FILE_FLAG_WRITE_THROUGH` staging/append (with fallback warnings on unsupported filesystems) and `MoveFileExW(..., MOVEFILE_WRITE_THROUGH)` publication. Checked saves and MCP appends now re-verify the destination hash before attempt 0 and after every transient retry backoff (returning `ModifiedOnDisk` / `DeletedOnDisk` / `Conflict` instead of overwriting competing external edits) and update coalesce hashes only after successful publication.
- **10-Snapshot Retention & MCP Burst Recovery (`core-engine/src/vault/history.rs`, `core-engine/tests/history_integration.rs`)**: Lowered `MAX_SNAPSHOTS_PER_NOTE` from `60` to `10` (keeping 4 MiB/note, 250 MiB/vault, 3-minute coalescing, and lazy capture-only pruning that preserves existing over-limit v1.6.3 packs on open/preview). Added 3-minute `McpWrite` burst coalescing so consecutive MCP appends preserve the exact pre-agent human revision inside the 10-slot cap.

### UI Scale Rebase, Footer Fix, MCP Docs & Performance Gate
- **Rebased Default `100%` UI Scale (`core-engine/src/prefs.rs`, `core-engine/src/lib.rs`, `core-engine/src/commands/vault.rs`)**: Made the former `90%` look the new logical `100%` (`ZOOM_BASE_SCALE = 0.90`) with a one-time `zoom_scale_version` migration (`missing/0/90/100 -> 100`, `120 -> 130`, `200 -> 200`).
- **Website Footer Mask, MCP Accuracy, Perf Gate & Unsafe Audit (`docs/`, `core-engine/src/mcp/tests.rs`, `scripts/check-perf-regression.ps1`, `.github/workflows/perf-regression.yml`)**: Masked opaque white canvas pixels in `docs/styles.css` `.footer-brand img`, aligned `docs/index.html` FAQ JSON-LD and `README.md` with all 8 default read-only MCP tools (including `find_graph_paths`) and 10 write-enabled tools (`--read-only` overrides in either order), renamed the stale nine-tool test to `mcp_tools_list_exposes_write_enabled_registry`, added the strict case-sensitive token-validated 10k-note + history performance regression gate with CI artifact upload, added rAF-deferred offscreen Undo/Redo caret reveal with CSS zoom-scaled convergence (`0.5x`/`1x`/`2x`) and immediate note-switch cancellation, audited all 14 explicit `unsafe` blocks across 5 files (zero defects), and built a `6.80 MiB` (`7,129,088` bytes) Windows x64 binary (`253` Rust tests passed, `3` ignored; `162` frontend tests passed across `29` files; zero new Rust crates).

## [1.6.3] - 2026-12-14

### Opt-In Local Version History & Rollback Checkpoints
- **Per-Vault Opt-In History & `.swhst` Pack Storage (`core-engine/src/vault/history.rs`, `core-engine/src/commands/history.rs`, `ui/history.js`, `ui/app.js`, `ui/app/save-queue.js`)**: Added opt-in local note version history defaulting to `enabled: false` and `git_share: false` independently per vault, with managed `.gitignore` isolation for `.skillweaver/history/`. Captures delta-compressed `.swhst` snapshot packs with autosave coalescing (`0.166 ms` median combined overhead in `history_bench_autosave_overhead_timing_gate`), fail-closed warnings on corrupt config/index state, deleted notes recovery, and an `Alt+H` History modal featuring preview, diff, copy, restore, and explicit per-note/vault purge controls.
- **Mandatory AI Rollback Checkpoints & Durable Compaction Recovery (`core-engine/src/vault/history.rs`, `ui/app.js`, `ui/app/save-queue.js`, `core-engine/tests/history_integration.rs`)**: Enforced mandatory pre-write rollback checkpoints for bulk, multi-block, or whole-note AI edits and version restores over existing content (preserved across queue serialization, conflict resolution, and retries) while keeping ordinary inline edits best-effort. Added a persisted `prune-txn.json` rollback state machine with explicit owned `.swtmp-*` temp tracking and reverse backup restoration so locked-file failures and mid-compaction process interruptions recover cleanly inside vault storage caps without touching unrelated files.

### Left-Edge Outline Minimap & Targeted Equation Card Updates
- **Left-Edge Outline Rail & Focused Math Viewport Behavior (`ui/outline.js`, `ui/styles/workspace.css`, `ui/editor.js`, `ui/editor/cards.js`, `ui-tests/editor-undo.test.js`)**: Moved the outline minimap tick rail and floating popover/drawer to the left edge of the editor stage to keep the right side clear for AI and Graph drawers, updated single-equation open/close toggles to patch only the affected math card instead of rebuilding all editor rows, and ensured opened math inputs near the bottom edge scroll cleanly into view.

### Durability, Rename Safety & Cross-Platform CI
- **Windows Hard-Link Protection & Case-Only Renames (`core-engine/src/fs_util.rs`, `core-engine/src/vault/notes.rs`, `core-engine/tests/durability.rs`)**: Guarded Windows tracked renames against hard-link overwrites and competing concurrent external saves while preserving case-only leaf filename updates.
- **Linux CI & Verification (`core-engine/Cargo.toml`, `.github/workflows/ci.yml`)**: Added Linux build/test verification (`check-and-test-linux`) to CI and shipped v1.6.3 as a `6.71 MiB` (`7,038,976` bytes) Windows x64 binary cleared across `239` Rust tests, `94` frontend tests, and a `90/90` Windows stability matrix.

## [1.6.2] - 2026-12-13

### Opt-In AI Web Search, SSRF-Safe `fetch_url` & Smart Vault Grounding
- **Zero-Key Default Web Search & BYOK Backends (`core-engine/src/ai/{web_search.rs,prefs.rs,tools.rs,stream.rs}`, `core-engine/src/commands/ai.rs`)**: Added opt-in in-app AI `web_search` (supporting **DuckDuckGo** with zero configuration by default, plus **Tavily**, **Brave Search**, **Exa**, and **SearXNG** with DPAPI-encrypted `web_search_api_key`) and SSRF-hardened `fetch_url` across Gemini, OpenAI/OpenRouter/Ollama/Custom, and Anthropic tool loops (never exposed to `--mcp`). `fetch_url` disables proxy routing (`.no_proxy()`), blocks local/private/metadata/CGNAT/IPv6-mapped addresses across DNS and up to `3` validated redirect hops, pins resolved addresses, enforces one shared `12 s` deadline across DNS + redirects + body reads, caps downloads (`256 KiB`) and cleaned text (`12 KiB`), redacts query strings on HTTP errors, and escapes `<web_result>` delimiters.
- **AI Web Controls & Smart Vault Grounding (`ui/ai/{panel,composer,profiles,chats,context,edits}.js`, `ui/index.html`, `ui/styles/ai.css`, `core-engine/src/ai/tools.rs`)**: Added an opt-in `Web` composer chip (default OFF), a Web Search section in AI Settings with `Test Search` diagnostics, Vault vs. Web routing instructions, clickable web tool trace pills with icons, `[WEB EVIDENCE GUARD]`, and Smart Vault Grounding fallback so general questions answered when `Vault Tools` finds zero matches transparently use general knowledge instead of stalling.

### Editor UX & Layout Polish
- **Tighter Notion-Style List Spacing (`ui/styles/editor.css`)**: Tightened line-height (`1.52`) and inter-item vertical spacing (`-3px` negative overlap between consecutive bullet, numbered, and checklist blocks) while keeping `5px` gaps for headings, paragraphs, code blocks, quotes, and cards.
- **Scoped Right-Edge Outline Minimap + Expandable Drawer (`ui/outline.js`, `ui-tests/outline.test.js`, `ui/index.html`, `ui/styles/workspace.css`, `ui/app.js`)**: Replaced the top-left outline toggle icon with a sleek right-edge minimap tick rail pinned inside `.editor-stage-body` (5 distinct tick widths for `H1`-`H5`), live scroll highlighting, hover-activated floating outline popover with heading folding and jump navigation, and 1-click expansion (`Ctrl+Shift+O`) into the resizable docked outline panel.
- **Expandable Editing Surface (`ui/index.html`, `ui/app.js`, `ui/styles/editor.css`, `ui/editor/drag.js`)**: Added a persistent `Wide` topbar toggle (`Default` `860px` centered sheet vs. full-width `.wide-surface` mode with right-edge minimap clearance and proportional block drag ghosts).

### Correctness, Concurrency, Accessibility & QA Hardening
- **Sequential Save Coordination & Stale-Navigation Protection (`ui/app/save-queue.js`, `ui/app.js`, `ui/app/conflict.js`, `ui/app/vault-ops.js`, `ui/sidebar.js`, `core-engine/src/commands/{vault,notes,folders}.rs`, `core-engine/src/{fs_util,watcher}.rs`)**: Added `createSaveCoordinator`, `createNavigationTracker`, `runGuardedNavigation`, and desktop `createCloseGuard` (`WindowEvent::CloseRequested` + `confirm_window_close` + `beforeunload`) to eliminate dropped saves on concurrent edits, note/folder switches, or window close, separated OS folder selection (`pick_folder_path`) from vault activation (`open_folder`), locked edits and dismissed open modals on folder switch, added full lazy-tree folder disk enumeration (`list_dir_children`), single-step atomic `create_note_with_content`, short `.swtmp-` atomic temp filenames for 252-character paths, server-side `expected_vault_root` checks on saves/creates/renames/deletes, active-vault watcher gating (`matches_active_root`), fixed `unquoteDouble` single-pass escaping in `ui/frontmatter.js`, structured `partial_write` sidecar reporting across saves and creates, iterative min/max scans in `ui/editor/table-utils.js` & `ui/ai/context.js`, `Escape` asset modal ordering in `ui/app.js`, cross-vault chat ownership tracking in `ui/ai/{chats,history}.js`, full keyboard ARIA tree navigation in `ui/sidebar.js`, indent-only image drag guide anchoring in `ui/editor/drag.js`, and moved all frontend `*.test.js` suites into `ui-tests/` with CI enforcement in `.github/workflows/ci.yml` so production test code never embeds into release binaries.

## [1.6.1] - 2026-12-10

### Offline Lazy-Loaded Mermaid Diagrams
- **Zero-Overhead Offline Mermaid SVG Rendering (`ui/mermaid.js`, `ui/vendor/mermaid/mermaid.min.js`, `scripts/update-mermaid.ps1`, `ui/styles/mermaid.css`, `ui/index.html`)**: Vendored **Mermaid 11.4.1** offline with lazy injection on first diagram encounter (`0 ms` / `0 MB` overhead on diagram-free notes), serialized render queue, 48-entry theme-keyed SVG cache, automatic Light/Dark theme re-rendering (`refreshMermaidTheme()`), orphan DOM cleanup, and graceful error fallback to highlighted source.
- **Block Editor Mermaid Cards & `/mermaid` (`ui/editor/cards.js`, `ui/editor.js`, `ui/editor/helpers.js`, `ui/editor/slash.js`)**: Non-empty `mermaid`/`mmd` code blocks render as crisp SVG diagrams inside `.block-mermaid-card` with hover-revealed `Copy` and pencil `Edit` controls, click/`Enter`/double-click edit switching with live 220 ms debounced SVG preview, `Done` / `Escape` / `Ctrl+Enter` / blur return-to-preview, and `/mermaid` slash insertion.
- **AI Chat & Inline AI Mermaid Diagrams (`ui/ai/{edits,panel}.js`, `ui/editor/inline-ai.js`, `ui/app.js`)**: Closed ```` ```mermaid ```` / ```` ```mmd ```` fences in assistant responses and Inline AI previews render as interactive SVG diagrams with `Code`/`Diagram` view toggling and `Copy` buttons while streaming unclosed fences stay readable as code until closed.

### Knowledge Graph Memory, Hover Performance & Physics Fixes
- **Compact WebGL2 Edge Buffers & Uniform Hover Dimming (`ui/graph-webgl.js`, `ui/graph/renderer-2d.js`, `ui/graph/utils.js`)**: Packed WebGL2 edge vertices from `20` down to `8` bytes/vertex (`float32` node index + normalized `Uint8` RGBA = `16` bytes/edge) with exact-size VBO uploads, added `u_edgeDimColor` shader-uniform dimming so hovering or selecting nodes no longer rebuilds or re-uploads all edges, replaced `hi`/`med`/`lo` plain JS arrays with 2-pass direct typed-buffer packing + immediate staging buffer release, batched mega-hub 2D overlay strokes, arrowheads, and plain neighbor circles with weight-prioritized collision-free capping (`28` max) on `×N` badges, and sliced `SWG1` IPC buffers so raw JSON header bytes are freed immediately.
- **Zero-Map CSR Deduplication, Lazy Physics & No Black-Hole Pull (`ui/graph/physics.js`, `ui/graph.js`, `ui/graph/inspector.js`)**: Replaced `pairIndexByKey` JS `Map` and power-of-2 doubling with 2-pass CSR `seenStamp` deduplication and lazy `ensurePhysicsEdgeParams()`, updated active node objects in-place without cloning or `_needsSpiral`, omitted `hop === 3` entries from `relevanceMap`, removed the duplicate gravity loop in `stepPhysics()`, and stopped clicks, prewarming, and topology filters on `> 1,500`-node Rust-laid-out graphs from waking repulsion-less JS physics.
- **Vault-Switch RAM & GPU Cleanup (`core-engine/src/vault/{cache,mod}.rs`, `core-engine/src/commands/vault.rs`, `ui/graph.js`)**: Added `evict_other_vault_caches(keep_root)` on folder switch to free inactive vault RAM while preserving `.swidx`/`.swftx` disk caches, disposed WebGL2 context and canvas elements in `GraphView.clearData()`, and shrank closed 2D canvas buffers.

### Release Binary Optimization
- **Compact LTO Release Profile (`core-engine/Cargo.toml`)**: Enabled `opt-level = "s"` and `lto = "fat"` after verifying 10k-node release benchmarks (`leiden_only_ms = 5.58 ms`, `warm_graph_ms = 186.78 ms`, `cold_graph_ms = 585.77 ms`), shrinking `skillweaver.exe` from `8.00 MiB` (`v1.6.0`) to **`6.29 MiB`** (`6,594,048` bytes) even with offline Mermaid 11.4.1 embedded.

## [1.6.0] - 2026-12-09

### Notion-Style Inline Editor AI & Resilient AI Proposals
- **Inline Editor AI (`ui/editor/inline-ai.js`, `ui/editor.js`, `ui/editor/slash.js`, `ui/ai/panel.js`, `ui/styles/editor.css`)**: Added floating Notion-style inline AI triggered by pressing `Space` on an empty paragraph, typing `/ai`, or clicking `✦ AI` / `✦ Inline AI` in the text and block selection bars, with context-aware presets, streaming Markdown + KaTeX preview, `Accept` / `Replace` / `Insert below` with single-step `Ctrl+Z` undo, `Try again`, and `Continue in sidebar`.
- **Per-Vault Startup AI Chat Restore (`ui/ai/chats.js`, `ui/ai/panel.js`, `ui/app.js`, `core-engine/src/prefs.rs`)**: Normalized `\\?\` / `//?/` extended Windows vault paths, persisted `ai_panel_open` in `ui.prefs` and last active `chatId` per vault in `localStorage`, and fixed `ensurePrefsLoaded()` / `syncActiveVault()` so launching Skillweaver automatically restores the most recently active conversation for the current vault.
- **Resilient AI Edit Proposals (`ui/ai/context.js`, `ui/ai/edits.js`, `ui/editor/slash.js`)**: Broadened `isEditIntentPrompt` to inject active-note `[b-*]` block IDs and `EDITS_SCHEMA_HINT` on natural polishing prompts (`polish`, `cohesive`, `professional`, `tighten`, etc.), normalized `"action"` / `"content"` aliases in `parseEditOps` and `extractEditFences` (handling ` ```json ` and bare JSON edit arrays without altering normal JSON code examples), and preserved target block types on `Apply`.

### Notion-Style Block Editor & Image Nesting Polish
- **Toggle Header Child Alignment & Gutter `+` `Alt+Click` (`ui/styles/editor.css`, `ui/editor.js`, `ui/editor/selection.js`)**: Updated `.block-row` depth step to `26px` so nested blocks and images align flush under collapsible heading text, added `insertParagraphBefore(idx)` with `Alt+Click` on the gutter `+` button, and added `Insert block above` / `Insert block below` to the block menu.
- **Image Paste Focus & Menu-Toggled Captions (`ui/editor.js`, `ui/editor/cards.js`, `ui/editor/selection.js`, `ui/styles/editor.css`)**: Pasting or inserting an image now places focus on the following text block ready to type, hides empty captions by default, and reveals caption editing via the hover `Caption` pill or `::` block menu (`Add caption` / `Edit caption` / `Remove caption`).
- **List-Nested Images & Unified Subtree `::` Selection (`core-engine/src/markdown/`, `ui/editor/helpers.js`, `ui/editor/selection.js`, `ui/editor/drag.js`, `ui/styles/editor.css`)**: Added `indent` support to `Block::Image` with tight list serialization and `Tab`/`Shift+Tab` indenting inside bullet/numbered lists without breaking numbering, plus `getSubtreeIndices` and seamless `.block-selected::before` highlighting when clicking `::` or dragging a parent heading or list item.

## [1.5.5] - 2026-12-08

### AI Chat Vault Isolation & Clean Citation Pills
- **Cross-Vault AI Chat Isolation (`ui/ai/chats.js`, `ui/ai/panel.js`, `ui/app.js`)**: Added `normalizeVaultPath`, `sameVaultPath`, and `syncActiveVault(vaultPath)` (wired inside `applyVaultSnapshot`), and updated `ensurePrefsLoaded()` so opening a vault only auto-loads chats belonging to that active vault instead of falling back to `chats[0]` from another vault.
- **Shortened Citation Pill Labels & Verbatim Target Rule (`ui/ai/edits.js`, `ui/ai/context.js`, `ui/styles/ai.css`, `ui/inline.test.js`)**: Added `formatAiCitationLabel` so full-path citation aliases render cleanly with their short note title while preserving full `data-target` navigation and ungrounded tooltips, tightened `.ai-ref-link.ai-inline-link-btn` horizontal padding (`0 2px`), and updated `STATIC_SYSTEM_PROMPT` to copy `target_ref` or `rel_path` verbatim.

### UI & Stylesheet Modularization (Zero Behavior Change)
- **Ordered CSS Sheets (`ui/index.html`, `ui/styles/*.css`)**: Split the 7,707-line `ui/styles.css` into 9 ordered stylesheets (`base.css`, `shell.css`, `editor.css`, `overlays.css`, `terminal.css`, `ai.css`, `graph.css`, `workspace.css`, `math.css`) with byte-for-byte identical cascade output.
- **Native ES Module Decomposition (`ui/ai/*.js`, `ui/graph/*.js`, `ui/app/*.js`, `ui/editor/*.js`)**: Extracted focused sub-modules from `ui/ai/panel.js`, `ui/graph.js`, `ui/app.js`, and `ui/editor.js` while keeping all public facades (`AiPanel`, `GraphView`, `BlockEditor`), prototype bindings, and behavior intact, plus new unit tests in `ui/ai/chats.test.js`, `ui/graph/utils.test.js`, and `ui/editor/table-utils.test.js`.

## [1.5.4] - 2026-12-08

### Smart Multi-Block Markdown Paste
- **Structured Clipboard Markdown Parsing (`ui/paste.js`, `ui/editor.js`, `ui/app.js`, `core-engine/src/commands/notes.rs`)**: Pasting multi-line or block-level Markdown into `.block-editable` blocks now routes through `parse_raw_markdown` via `shouldParseMarkdownPaste`, rendering headings (`H1`-`H5`), nested bullet/numbered lists, dividers (`---`), quotes/callouts, tables, math blocks, and fenced code blocks immediately as structured blocks.
- **Bare Mermaid Auto-Fencing, Mid-Block Splicing & Undo/Plain Overrides (`ui/paste.js`, `ui/editor.js`)**: Added `normalizeBareMermaidBlocks` to wrap unfenced `mermaid\n<diagram>...` blocks (preserving `[[...]]` inside diagram code instead of converting to wikilink pills), clean mid-block `before`/`after` splicing around the caret/selection, single-step `Ctrl+Z` undo for the full paste, `Ctrl+Shift+V` plain-text paste bypass, and raw textarea guards (`code`, `math`, `frontmatter`, `raw_markdown`).

### Collapsible YAML Frontmatter Properties UI (Lossless)
- **Lossless YAML Line Patcher (`ui/frontmatter.js`)**: Added `extractFrontmatterBody`, `hasFrontmatterSyntax`, `parseFrontmatterEntries`, `patchFrontmatterProperty`, `addFrontmatterProperty`, and `removeFrontmatterProperty` supporting text, quoted strings, numbers, booleans, dates, inline `[a, b]` arrays, multi-line `- a` lists, and safe `complex` read-only fallbacks while preserving untouched keys, comments, blank lines, quotes, line endings, and `---`/`...` delimiters byte-for-byte.
- **Collapsible Properties Card (`ui/editor.js`, `ui/styles.css`, `ui/index.html`)**: Replaced the monospace frontmatter box with a borderless collapsible **Properties** view (`Properties N` pill + `YAML` raw toggle), typed inline editors, removable tag chips, `+ Add property`, zero-touch view/fold state (never mutating or dirtying on open/fold/toggle), and `/properties` (`/frontmatter`) slash & format-bar `More` creation affordances.

### Mermaid Code Block Support
- **Language Registry, Auto-Detection & Highlighting (`ui/editor.js`, `ui/highlight.js`)**: Added `"mermaid"` (`"mmd"` alias) to `CODE_LANGUAGES`, `CODE_LANG_ALIASES`, and `detectCodeLanguage`, plus a lightweight single-pass `highlightMermaid` tokenizer in `ui/highlight.js` with zero external bundle dependencies.

## [1.5.3] - 2026-12-07

### Sticky Formatting Top-Bar, H1-H5 Headings & Live Active-State Sync
- **Sticky Formatting Top-Bar & Synced Selection Toolbar (`ui/index.html`, `ui/editor.js`, `ui/app.js`, `ui/styles.css`)**: Added a toggleable sticky `#editor-format-bar` inside `#editor-stage` (default visible, toggled via topbar button or `Ctrl+Shift+T`, persisted in `localStorage` under `skillweaver.formatBarVisible`, auto-hidden outside block note editing) with Undo/Redo disabled states, `H1`-`H5` heading dropdown, inline marks (`B`, `I`, `S`, `H`, `Color`, `Code`, `fx` Math, `Link`), and block components (`Bullet`, `Numbered`, `Todo`, `Code`, `Math`, `Table`, `Image`, `...` More menu), keeping active-state highlights synchronized via rAF across both `#editor-format-bar` and `#selection-toolbar` including nested list parent+child states.
- **H1-H5 Heading Hierarchy & Lossless Strikethrough (`ui/editor.js`, `ui/inline.js`, `ui/outline.js`, `ui/styles.css`)**: Upgraded editor heading clamps, slash commands, block menus, and outline indentation from `H1-H3` to `H1-H5`, added lossless `~~strikethrough~~` <-> `<del>` serialization and auto-formatting, `Ctrl+Shift+X`, and `#btn-sel-strike` in `#selection-toolbar`.
- **Notion-Style Table Selection Highlight & Compact Menus (`ui/editor.js`, `ui/styles.css`)**: Clicking any 6-dot column or row handle highlights the full column or row using paint-only `inset box-shadow` rings and keeps the handle active, added delegated any-cell column handle hover (`O(1)` boundary-only class toggle), replaced verbose alignment rows with a compact 4-button segmented alignment strip (removing menu scrollbars), added inline icons, `Ctrl+D` / `Arrow` / `Enter` keyboard support, `Clear contents`, and `Move left` / `Move right` column actions.

### Offline Lazy-Loaded KaTeX Math & Authoring UX
- **Zero-CDN Vendored KaTeX (`ui/vendor/katex/`, `ui/math.js`, `scripts/update-katex.ps1`)**: Bundled KaTeX 0.16.22 offline with `.woff2`-only fonts (stripping `.ttf`/`.woff`/`.eot` fallbacks) and lazy loading on first math formula (`0 ms` / `~0 MB` overhead on math-free notes).
- **First-Class `Block::Math` & Currency-Safe Inline Math (`core-engine/src/markdown/`, `vault/{blocks.rs, search.rs}`, `ui/{inline.js, editor.js}`)**: Added `Block::Math` with `inline_delim` round-tripping (`$$ E = mc^2 $$` and multi-line `$$\n...\n$$`), durable `^block-id` sidecar hashing and BM25 search indexing, interactive display math cards (`$$` + `Enter`, `/math`) with live KaTeX preview, currency-safe inline `$...$` parsing (`$5 and $10`, `$100-$200`, `\$50` stay literal), `#math-popover` inline math editor, and full AI chat math rendering (`$$...$$`, `\[...\]`, `$...$`, `\(...\)`) inside `ui/ai/{edits.js, panel.js}`.
- **Built-In LaTeX Authoring Ergonomics (`ui/math.js`, `ui/editor.js`, `ui/ai/panel.js`)**: Added `\` command autocomplete (~80 KaTeX commands with live previews and `Tab` placeholder jumps), smart `{}`/`()`/`[]` pair auto-close/skip-over/backspace, and 1-click `Copy LaTeX` buttons on editor math cards and AI chat display equations.

### Exact Vault Graph Breakdown (`get_vault_graph`)
- **Explicit Graph Telemetry (`core-engine/src/vault/{types.rs, cache.rs, graph.rs}`, `mcp/schema.rs`, `ui/ai/context.js`)**: Exposed `note_count`, `ghost_node_count`, `omitted_ghost_count`, `resolved_edge_count`, and `raw_wikilink_count` alongside `total_nodes` and `total_edges` across `CappedVaultGraph`, MCP `get_vault_graph`, and in-process AI Vault Tools.

## [1.5.2] - 2026-12-07

### Search Index & Core Reliability
- **`.swftx` v2 Flat-Arena Search Cache & Incremental Delta Updates (`core-engine/src/vault/search_index.rs`, `search.rs`, `cache.rs`)**: Upgraded `SWFTX_VERSION` to `2` with flat `term_data` + `term_offsets` and CSR `posting_offsets` + `posting_data`, hard decode allocation caps (`MAX_SWFTX_DOCS`, `MAX_SWFTX_TERMS`, `MAX_SWFTX_TERM_BYTES`, `MAX_SWFTX_POSTINGS`), 4-lane 64-bit payload checksums, per-note `(rel_hash, mtime_nanos, byte_len)` stamps, and `patch_swftx_delta` incremental updates (falling back cleanly to full rebuild above 25% churn).
- **Crash-Safe Atomic `fsync` Writes & Watcher Burst Coalescing (`core-engine/src/fs_util.rs`, `vault/notes.rs`, `watcher.rs`)**: Added `write_atomic_durable` calling `flush()` and `sync_all()` (`FlushFileBuffers` on Windows) before atomic rename for note saves and `.skillweaver/blocks/` sidecars, extended `should_ignore_rel_path` to skip temporary sync/editor stubs (`~$*`, `*.tmp`, `*.part`, `*.crdownload`, `*.swtmp-*`, `.DS_Store`, `Thumbs.db`, `.skillweaver/`), and added burst coalescing (`>150` files or `>40` directory changes) to collapse high-volume external churn into one clean structural rescan.

### Lossless Markdown & Durable Block Anchors
- **Lossless Markdown Round-Tripping & Numbered-List Fix (`core-engine/src/markdown/{types.rs, parser.rs, serializer.rs, tests.rs}`, `ui/editor.js`, `ui/styles.css`)**: Added verbatim `Block::Frontmatter` preservation, `Block::RawMarkdown` passthrough (raw HTML `<details>`/`<div>`/`<style>` blocks, custom HTML comments, `$$ ... $$` math blocks, footnote definitions, reference link definitions), `indent` and `start` preservation with per-indent-level numbered-list counters across parser, serializer, and editor (fixing nested sub-bullet numbering resets), callout (`> [!NOTE]`) styling, and `Tab`/`Shift+Tab` list indentation.
- **Durable Block IDs & `.skillweaver/blocks/` Sidecars (`core-engine/src/vault/blocks.rs`, `notes.rs`, `search.rs`, `types.rs`, `ui/app.js`)**: Stored durable content-hashed block anchors under `<vault>/.skillweaver/blocks/<rel_hash>.json`, synced lifecycle updates across write/rename/delete/folder-rename, and upgraded `resolve_block_reference` with 3-tier resolution (inline `^id` -> `.skillweaver/blocks/` sidecar content-hash / heading-path / block-index match -> heading slug fallback).

### AI Context Token Economy & Grounded Path Snippets
- **AI Context & Compact Tool Output (`ui/ai/{context.js, panel.js}`, `core-engine/src/mcp/tools.rs`, `ai/tools.rs`, `vault/paths_graph.rs`)**: Compressed `STATIC_SYSTEM_PROMPT` to ~2.5 KB with explicit non-backtick clickable `[[relative/path|Title]]` citation guidance, skipped eager `searchFolder` and full active-note body injection when `Vault Tools` is active (unless highlighted, pinned, or `@@`-mentioned), switched in-process tool results to compact JSON, deduplicated `GraphPathsResult::node_meta` with omitted empty `link_anchors`, and upgraded `one_anchor` to match wikilink basenames/aliases and extract `#Heading: snippet` hop context.

### Measured Release Benchmarks (`--release --locked`)
- **10,000-Note Synthetic Vault (`bench_10k_vault_disk_and_cache`, 49,975 links)**: `warm_swftx_v2_load_ms = 3.50 ms`, `incremental_1edit_swftx_ms = 2.78 ms`, `warm_search_watcher_ms = 8.71 ms`, `pagerank_only_ms = 0.62 ms`, `leiden_only_ms = 10.75 ms`, `warm_restart_swidx_ms = 259.96 ms`, `cold_graph_ms = 750.43 ms`.
- **20,001-Article SimpleWiki Vault (`bench_simplewiki_vault_v151`)**: `warm_swftx_v2_load_ms = 32.09 ms` (vs `2,418.44 ms` cold first-search in `v1.5.1`), `incremental_1edit_swftx_ms = 22.86 ms`, `warm_search_watcher_ms = 5.19 ms`, `.swftx` v2 size `35,147,496` bytes (`33.52 MiB`), `cold_open_ms = 116.31 ms`, `warm_restart_snap_ms = 124.65 ms`, `warm_swg1_ms = 882.57 ms`, `find_graph_paths` `566.19 ms`.

## [1.5.1] - 2026-12-06

### Knowledge Graph & Native Renderer
- **Crisp WebGL2 `RG32F` `texelFetch` & Reopen Fix (`ui/graph-webgl.js`, `ui/graph.js`)**: Rewrote WebGL2 node/edge shaders to sample live coordinates from an `RG32F` position texture via `texelFetch`, added `antialias: true` and zoom-adaptive SDF edge/node feathering, fixed zoomed-in blur by calling `glRenderer.resize()` inside lazy `ensureGlRenderer()` init, and replaced the `#graph-gl-canvas` element on 15s close (`cloneNode(false)`) with `_hasFramedView` reset so reopening the graph stays on WebGL2 instead of falling back to CPU 2D.
- **Parallel Rust Graph Layout & Zero-Clone `SWG1` Binary IPC (`core-engine/src/vault/layout.rs`, `graph.rs`, `commands/vault.rs`)**: Added deterministic multi-threaded spatial-grid force layout (`compute_graph_layout`) cached lazily via `OnceLock`, binary `SWG1` IPC commands (`get_vault_graph_binary`, `get_graph_layout_binary`) streaming header JSON + `u32` edge triples + `f32` layout positions directly to typed arrays, and hub-only edge materialization in `build_capped_vault_graph`.

### Memory Footprint & Large-Vault Responsiveness
- **CSR-Only Graph Index & Flat-Arena String Pool (`core-engine/src/vault/cache.rs`, `disk_cache.rs`, `links.rs`, `neighborhood.rs`, `search.rs`, `tree.rs`)**: Consolidated `VaultStringPool` into a contiguous arena with droppable `dedup` (`freeze()`), decoded `.swidx` v2 strings straight into one shared pool (`MAX_STRING_TABLE_BYTES = 64 MiB`, `MAX_DECODED_LINK_IDS = 16M`), removed duplicate `note_edges`, `reverse_links`, `in_deg`, and `out_deg` vectors in favor of CSR queries, and shared `Arc<[PageEntry]>` across cache and derived snapshots.
- **WebView2 Idle Memory Targeting & Lazy `>1,500`-Note Sidebar Tree (`core-engine/src/lib.rs`, `tree.rs`, `ui/sidebar.js`, `ui/links.js`, `ui/editor.js`, `ui/ai/mentions.js`, `ui/app.js`)**: Wired Windows `ICoreWebView2_19::SetMemoryUsageTargetLevel` (`LOW` on window blur, `NORMAL` on focus), added `tree_lazy` pruning on large vaults (`> 1,500` notes) with on-demand `list_dir_children`, and routed quick switcher / `@@` mention search through Rust `search_pages_quick`.

### AI Vault Tools, Evidence Guards & Search Fixes
- **Structured 32 KB JSON Shrink, `tool_status` & `[EVIDENCE GUARD]` (`core-engine/src/mcp/tools.rs`, `core-engine/src/ai/{stream.rs, chats.rs, tools.rs}`, `ui/ai/{context.js, edits.js, panel.js}`, `ui/styles.css`)**: Replaced mid-string slicing with `shrink_tool_json_to_budget` (preserving valid JSON with `truncated: true`), classified tool results as `ok`/`partial`/`empty`/`error` with amber status pills and persisted `StoredToolCall.status`, appended `[EVIDENCE GUARD]` after empty/no-path tool outputs, seeded `evidence_paths` from `context_paths`, underlined ungrounded citations in amber (`ungroundedTargets`), and updated `STATIC_SYSTEM_PROMPT` to cover all 8 tools.
- **BM25 Coverage Ranking & Folder Scope (`core-engine/src/vault/search.rs`)**: Deduplicated per-term postings per note, applied `folder` / `exclude_rel` filtering before the 40-file read cap, and preserved primary `coverage desc` sorting across partial matches.

### Measured Release Benchmarks (`--release --locked`)
- **10,000-Note Synthetic Vault (`bench_10k_vault_disk_and_cache`, 49,975 links)**: `pagerank_only_ms = 0.63 ms`, `leiden_only_ms = 11.90 ms`, `neighborhood_2hop_ms = 234.75 ms`, `warm_graph_ms = 240.04 ms`, `list_paginated_ms = 248.20 ms`, `center_folder_search_ms = 250.46 ms`, `warm_restart_swidx_ms = 284.88 ms`, `incremental_1edit_ms = 307.37 ms`, `warm_search_ms = 474.27 ms`, `cold_graph_ms = 588.02 ms`.
- **20,001-Article SimpleWiki Vault (`bench_simplewiki_vault_v151`)**: `cold_open_ms = 59.88 ms`, `warm_restart_snap_ms = 53.84 ms`, `cold_graph_layout_ms = 1,963.27 ms`, `warm_swg1_ms = 873.48 ms`, `.swidx` cache `10,157,052` bytes (`9.69 MiB`), `SWG1` payload `12,299,660` bytes (`11.73 MiB`), first lazy BM25 `search_vault` `2,418.44 ms`, warm `search_vault` `273.70 ms`, `find_graph_paths` (`Artificial intelligence` -> `Philosophy`) `315.89 ms`.

## [1.5.0] - 2026-12-05

Shipped on 2026-12-05. Installers are on the [v1.5.0 GitHub release](https://github.com/KrXhian/skillweaver/releases/tag/v1.5.0). Numbers below are the behavior in this tree, not a new `simplewiki-vault` timing pass.

### Streams and recovery
- A chat stream that dies after visible text, or an empty HTTP 200, finishes as `stream_interrupted` instead of a silent stop. Transport errors before any text stay errors. Truncated tool-call JSON is not executed.
- Provider stop reasons are normalized once (`MAX_TOKENS` to `length`, `STOP` to `stop`).
- Chat requests use a 20-second connect timeout and a 120-second idle read timeout, with no total request deadline.
- Gemini records a `functionCall` only when the name is non-empty and the round is still under 12 accepted calls. A repeated full OpenAI tool name is ignored. Replacing the active stream aborts the previous task while the slot lock is held.
- Continue and Retry live on the assistant message when a reply was cut off (`ui/ai/recovery.js`).

### Vault index
- Cache generation mismatches report the generation the rebuild used. A save that lands during a rebuild is not overwritten, and `dirty_entries` is no longer cleared wholesale.
- `.swidx` is version 2. Version 1 files are rejected and rebuilt. Expanded link text above 256 MiB aborts the decode.
- Note bodies are not kept in the bulk text cache. `find_backlinks` and `search_vault` no longer ask for every note body.
- Link and asset names are `u32` ids in one shared string pool. The hot graph keeps integer triples, nodes, PageRank, and communities, and does not keep a second list of path-string edges.
- Wikilink extraction strips titles, `./`, and fragments, and resolves reference-style links in the same note.
- Search scores from a lazy BM25 posting index (`Posting` is 8 bytes). The index can be stored in `.swftx` and is not built just because a folder was opened.

### Graph tools and the graph view
- `graph_neighborhood` charges a flat 80 tokens per neighbor. The center is free. Rank 1 is kept even at a 100-token cap. Hop order is deterministic. Optional `direction_filter` and a generation-bound `cursor` are accepted. The tool default `max_tokens` is 12000.
- `find_graph_paths` is the 8th read-only tool. It returns shortest hops first and merges a bidirectional pair into one step.
- Opening a vault does not build the graph in the page. WebGL2 starts only when the graph is open and has more than 1500 nodes, on the default GPU. Closing the graph drops that context after 15 seconds.
- Edges in the page are typed arrays (`edgeSrc`, `edgeDst`, weights, spring, bias, flags) instead of one object per link.
- The image preview cache stops at 24 entries or 32 MB of data-URL text.

### Editor
- After Copy on a note, right-clicking empty file-tree space or the welcome screen offers Paste into the vault root.
- The document outline can be dragged from 180 to 480 px. The width is remembered.
- Dragging a table column divider gives that width to the next column, down to 64 px, so the last column wraps and keeps its right border.
- Markdown notes in the file tree use a filled page icon.

### Not in this cut yet
- Structured 32 KB tool-result shrinking, `tool_status` pills, the `[EVIDENCE GUARD]` trailer, and citation underlines.
- One shared `pages` table, and graph IPC that serializes the compact graph without cloning it.
- New `simplewiki-vault` private-working-set numbers, and the published GitHub release tag.

## [1.4.1] - 2026-12-05

### Editor and sidebar
- Code-block language menu keeps `text` first and lists the other languages in alphabetical order.
- A single click on a folder row expands or collapses it. A double-click opens the folder hub.
- `Ctrl+A` selects the text in the focused block, and a second `Ctrl+A` selects every block on the page.
- Block selection stays selected while scrolling. Dragging the scrollbar no longer clears it or starts a selection marquee. A drag-marquee stays anchored to the document, so scrolling while the button is held does not drop blocks that leave the screen. The selection bar follows a visible selected block, or pins to the editor edge when the selection is offscreen.
- Copy path writes the full Windows path, such as `C:\vault\note.md`.
- File-tree menus can copy a path, cut, copy, and paste notes and folders. Block menus can cut, copy, and paste blocks.

## [1.4.0] - 2026-12-03

### AI Assistant & In-Process Vault Tools
- **In-Process Read-Only Vault Tools Agent Loop Across All 6 BYOK Providers (`core-engine/src/ai/tools.rs`, `core-engine/src/ai/stream.rs`, `core-engine/src/mcp/{schema,tools}.rs`, `core-engine/src/commands/ai.rs`)**:
  - Upgraded Skillweaver's built-in BYOK AI sidebar so **Google Gemini, OpenAI, OpenRouter, Ollama, Custom OpenAI-compatible, and Anthropic Claude** natively invoke Skillweaver's 7 read-only vault and graph tools (`list_notes`, `read_note`, `get_note_outline`, `search_vault`, `resolve_block`, `graph_neighborhood`, `get_vault_graph`) directly in-process with zero stdio or subprocess overhead.
  - Reused `read_only_tool_definitions()` and `execute_read_only_tool()` from `core-engine/src/mcp/` (`allow_writes = false`, strict 7-tool allowlist, `MAX_TOOL_RESULT_BYTES = 32,768` UTF-8 boundary truncation, `<tool_result name="...">` delimiter escaping, and `tauri::async_runtime::spawn_blocking` execution).
  - Added provider-specific tool schema builders (stripping unsupported `additionalProperties` for Gemini `v1beta`), SSE tool-call accumulators (preserving Gemini `thoughtSignature` parts, OpenAI `delta.tool_calls` by `index`, and Anthropic `tool_use` + `input_json_delta` blocks), bounded `MAX_TOOL_ROUNDS = 10` with graceful tool-disabled final synthesis on round limit, instant `Cancel` checks before/after every tool call, and automatic one-time HTTP 400 fallback retry without `tools` for unsupported local/Ollama models.
- **`Vault Tools` Toggle Chip, Clickable Output Inspector, Explicit `rank` & Strict Grounding (`ui/ai/{panel,edits,context}.js`, `ui/styles.css`, `core-engine/src/vault/`, `core-engine/src/ai/chats.rs`)**:
  - Added a **`Vault Tools`** composer toggle chip next to `Page` / `Search Folder` / `Skills` (enabled by default when a vault is open, persisted in `localStorage`) and updated `STATIC_SYSTEM_PROMPT` with parallel tool-batching, zero-memory-padding grounding, exact rank preservation, and `<tool_result>` prompt-injection rules.
  - Added explicit 1-based `rank` fields to `VaultSearchHit` and `NeighborhoodNode`, bounded `output_preview` (`MAX_TOOL_PREVIEW_CHARS = 2400`) telemetry in `AiStreamEvent` and `StoredToolCall`, and clickable collapsible tool activity pills in assistant bubbles (`get_vault_graph · 12 ms`, `resolve_block(...) · 6 ms`) that open a scrollable monospace `args` + `output_preview` inspector.

### Architecture & Code Hygiene
- **Modularized Monolithic Rust Modules (`core-engine/src/{vault,markdown,mcp,commands,folder}/`)**: Split the five large single-file modules (`vault.rs`, `markdown.rs`, `mcp.rs`, `commands.rs`, `folder.rs`) into domain submodules with dedicated unit test modules, keeping every Rust source file in `core-engine/src/` under ~850 lines with shared helper extraction (`commands::notes::save_note_markdown_checked`, `vault::is_ignored_name`).
- **Pure-ASCII Rust Test Hygiene & Clippy Pedantic Cleanups**: Escaped literal Unicode emoji and box-drawing test fixtures (`\u{...}`) in `ai/stream.rs`, `vault/tests/assets.rs`, and `terminal.rs`, and replaced 4 assigning clones with `clone_from` and 5 empty `.into()` strings with `String::new()`.

### Graph Math & Performance
- **Pure-Rust Citation-Weighted Leiden & Reference Validation (`core-engine/src/vault/community.rs`, `core-engine/src/vault/graph.rs`, `ui/graph.js`)**:
  - Replaced Louvain with deterministic multi-level citation-weighted Leiden community detection (Traag et al., 2019), guaranteeing 100% connected communities across refinement and final component verification (`leiden_only_ms = 5.27 ms` at 10k baseline; `10.43 ms` in latest `--release --locked` pass), and raised weighted PageRank `MAX_ITERS` from `40` to `100` (`pagerank_only_ms = 0.77 ms`).
  - Added reference validation tests in `vault/tests/graph.rs`: exact analytical/NetworkX-matched PageRank tests (4-cycle, dangling chain, weighted 3-node, slow-mixing 30-node path, and personalized `center_seed`), Zachary's Karate Club (`Q = 0.4188`, connected communities, deterministic), and Traag's disconnected-community trap.
- **`.swidx` Binary Disk Cache, Zero-Syscall Stamps, Lock-Free Graph Cache & O(N) Indexing (`core-engine/src/vault/`)**:
  - Added pure-`std` `SWIDX001` binary disk cache (`vault/disk_cache.rs`, `%USERPROFILE%\.skillweaver\cache\vault-<hash>.swidx`) with deduplicated string table, FNV-1a checksum verification, and atomic writes (`crate::fs_util::write_atomic`) so warm app restarts skip re-reading untouched Markdown files.
  - Captured `(mtime_nanos, byte_len)` directly during Windows `FindNextFileW` (`scan_vault_dir` / `list_pages_with_stamps`), added zero-allocation `visit_non_code_segments` + `extract_link_targets` (`markdown/links.rs`), zero-allocation `resolve_in_lookup_maps_fast`, early-exit `push_asset_name_candidate`, single-flight per-vault build locks, `OnceLock<Arc<CachedFullGraph>>` materialization, and O(1) cache updates eliminating O(N^2) cold-scan key lookups.
  - Added single-pass parallel edge collection with a citation-ranked `MAX_GRAPH_GHOST_NODES = 4,000` top-K ghost cap (`omitted_ghost_count`), compact integer `edge_triples` IPC (`CompactVersionedVaultGraph`), and live `vault:index-progress` Tauri prewarm events.
  - Measured `--release --locked` `bench_10k_vault_disk_and_cache` (10,000 notes / 49,975 links): `cold_graph_ms = 335.51 ms` (6.0x faster vs. 1,997.83 ms), `warm_graph_ms = 56.76 ms`, `warm_restart_swidx_ms = 121.83 ms`, `incremental_1edit_ms = 121.68 ms`, `warm_search_ms = 338.91 ms`, `center_folder_search_ms = 57.22 ms`, `list_paginated_ms = 50.80 ms`, `neighborhood_2hop_ms = 52.18 ms`, `pagerank_only_ms = 0.77 ms`, `leiden_only_ms = 10.43 ms`.
  - Measured `--release --locked` `--mcp` benchmark on **20,001 real Simple English Wikipedia articles** (`61.56 MB`, `1,020,831` wikilinks, `9.69 MB` `.swidx` cache): cold `get_vault_graph` dropped from `41,424.94 ms` to **`2,987.63 ms`** (`13.9x` faster), warm process-restart `get_vault_graph` from `.swidx` ran in **`1,607.62 ms - 2,049.37 ms`** (`20x - 25.8x` faster), warm in-memory `get_vault_graph` in **`290.37 ms`**, `list_notes` in **`124.18 ms`**, `graph_neighborhood` in **`228.72 ms`**, and `get_note_outline` in **`8.45 ms`**.
- **WebGL2 Hybrid Graph Renderer, Flat CSR `Int32Array` Engine & `Ghosts` Toggle (`ui/graph-webgl.js`, `ui/graph.js`, `ui/app.js`, `ui/index.html`, `ui/styles.css`)**:
  - Added a zero-dependency WebGL2 GPU renderer (`ui/graph-webgl.js`, instanced anti-aliased SDF circles + `gl.LINES` edge VBO with uniform-only pan/zoom above 1,500 visible nodes) paired with a crisp 2D Canvas overlay for active labels, arrows, and HUD controls.
  - Replaced 700k+ JS `Set`/`Map` adjacency allocations with flat CSR `Int32Array` arrays and an `O(1)` uniform spatial hit-testing grid, added smart `Ghosts` (`#graph-ghosts-toggle`) defaulting off on huge multi-thousand-ghost vaults, fast `O(N + E)` physics mode past 8,000 nodes, and a non-blocking `#index-progress-pill` (with a 180 ms grace timer so small vaults never flash).

---

## [1.3.0] - 2026-12-03

### Performance & Graph Stability
- **Calm, Bounded Graph Physics & Instant 1-Frame `Ctrl+G` (`ui/graph.js`, `ui/app.js`, `core-engine/src/vault.rs`, `core-engine/src/commands.rs`)**:
  - Replaced runaway node-count repulsion scaling (`14500 + nLen * 240`) and cluster-mass overlap impulses with bounded softened inverse-square repulsion and degree-normalized spring weighting (`1 / min(degA, degB)`), eliminating violent oscillation on high-degree hubs and 9,500+ node vaults.
  - Switched simulation energy to strict monotonic cooling so large graphs settle compactly and drop to 0% idle CPU.
  - Added instant `Ctrl+G` graph reopening by preserving settled node coordinates and graph maps in memory across close/open cycles and fullscreen-to-side transitions, backed by generation-gated `get_vault_graph(known_generation)` (`VersionedVaultGraph` returns 0 bytes when unchanged), background Rust + idle-slice prewarming, 0 ms blocking warmup on large vaults, and same-tick toggling when clean.
  - Added **node-safe panning** (`Right-click drag`, `Middle-click drag`, and `Space + Left-drag`) bypassing node hit-testing cleanly with canvas `contextmenu` suppression and selection preservation (clicking empty background on right/middle button never clears selection).
  - Added compact phyllotaxis folder-grouped placement, expanded min zoom down to `0.04` for multi-thousand-note `Fit` framing, cached theme colors, prebound `srcNode`/`dstNode` pointers, priority-sorted label culling, color/alpha-batched Canvas rendering, and link-signature-gated auto-save graph reloads.
- **Virtualized Sidebar & Paginated Folder Explorer (`ui/sidebar.js`, `ui/folder.js`, `core-engine/src/folder.rs`)**:
  - Virtualized `#file-tree` with fixed `27 px` row windowing, cached SVG templates, delegated events, and in-place `.active` row updates so switching notes or expanding 2,900+ file folders mounts only ~30-45 DOM rows instead of 30,000+ nodes.
  - Paginated `FolderView` in `150`-row chunks with auto-load-on-scroll, delegated row clicks, and pre-normalized lowercase filter keys.
  - Added a `HUGE_FOLDER_TITLE_THRESHOLD` (`250` files) fast path and parallel 2 KB header title extraction inside `core-engine/src/folder.rs` so opening folders with thousands of files completes in milliseconds.
- **Zero-Stall Block Editor & Cached Status Metrics (`ui/editor.js`, `ui/app.js`, `ui/links.js`)**:
  - Eliminated O(B^2) `this.blocks.find(...)` scans in `syncAllEditableFromDom()` via a per-sync `Map`, cached `PageLookup` per vault snapshot, added zero-clone `getBlocksReadOnly()` for status metrics and Outline refreshes, and added frame-budgeted chunked mounting for notes exceeding 400 visible blocks.
  - Cached document word/char/token metrics in `ui/app.js` so cursor movement (`selectionchange`) never re-scans or deep-clones block arrays.
  - Pre-indexed lowercase page metadata in `ui/links.js` (`WeakMap`) and replaced `localeCompare` with bucketed ASCII sorting for instant `Ctrl+P` Quick Switcher and `@@` autocomplete.
- **Persistent Parallel Rust Vault, Backlink & Graph Index (`core-engine/src/vault.rs`, `core-engine/src/watcher.rs`, `core-engine/src/commands.rs`)**:
  - Added persistent `DerivedVaultIndex` (forward/reverse links, degree counts, global PageRank, cached `VaultGraph`, reverse asset-ref lookup) with generation tracking and `std::thread::scope` parallel cold/warm indexing across CPU cores.
  - Upgraded `find_backlinks`, `resolve_link`, `build_vault_graph`, `list_notes_paginated`, `search_vault_with_options`, and `build_graph_neighborhood` to serve from the persistent index (measured `--release --locked` `bench_10k_vault_disk_and_cache`: `pagerank_only_ms = 0.41 ms`, `louvain_only_ms = 4.33 ms`, `list_paginated_ms = 123.73 ms`, `neighborhood_2hop_ms = 131.94 ms`, `warm_graph_ms = 140.00 ms`, `warm_search_ms = 141.49 ms`, `center_folder_search_ms = 145.17 ms`, `incremental_1edit_ms = 196.13 ms`, `cold_graph_ms = 2,910.17 ms`).
  - Synced `VaultWatcherState` directly with the persistent cache, eliminated triple directory walks on create/rename/delete/refresh (`sync_known_vault_from_scan`), added startup background prewarming for `VaultGraph` and `AssetIndex`, and moved `open_note` `prefs.json` persistence off the hot path.

### Added & Fixed
- **Citation-Weighted Louvain Communities & 1-Click `Clusters` (`B`) Constellation View (`core-engine/src/vault.rs`, `core-engine/src/mcp.rs`, `ui/graph.js`, `ui/index.html`, `ui/app.js`)**:
  - Added deterministic multi-level citation-weighted Louvain community detection in Rust (`louvain_only_ms = 4.33 ms` on 10,000 nodes / 49,975 edges), acting as a local zero-LLM GraphRAG-style pre-index across every rebuild.
  - Exposes top 12 auto-named topic communities (labeled by #1 PageRank hub, with `top_hubs`, `node_count`, `existing_count`, and `bridge_communities`) directly in `get_vault_graph`, plus per-node `community_id` and `community_label` metadata.
  - Added 1-click **`Clusters`** (`B`) toggle in both Side and Fullscreen Graph View separating topic galaxies via golden-angle circle-packed anchors, weaker cross-cluster bridge springs, tinted color-batched intra-cluster edges, thin neutral cross-cluster bridge threads (no noisy shaded blobs), topic legend filtering, and Inspector topic chips.
- **Classified, Indexed `_assets/` Storage (`core-engine/src/vault.rs`, `core-engine/src/watcher.rs`, `ui/sidebar.js`, `ui/app.js`)**:
  - Changed the default asset root from `assets/` to collision-safe `_assets/` with automatic media subfolders (`_assets/images/`, `_assets/audio/`, `_assets/video/`, `_assets/files/`), configurable per vault via `assets_dir` or `attachments_dir` in `.skillweaver/config.yml`, while remaining backward-compatible with legacy `assets/` files.
  - Added an in-memory `AssetIndex` and reverse reference index (`asset_ref_notes_by_name`) inside `VaultIndexCache` for O(1) bare-filename resolution and sub-millisecond unused asset trash checks without scanning the entire vault from disk.
- **Full Streaming-Safe AI Assistant Markdown Renderer (`ui/ai/edits.js`, `ui/ai/panel.js`, `ui/styles.css`, `core-engine/src/commands.rs`)**:
  - Replaced plain inline-only chat formatting with a complete streaming-safe, HTML-escaped Markdown renderer supporting `#`-`######` headings, `---` horizontal rules, nested ordered/unordered lists and task checkboxes, fenced code blocks with language headers, blockquotes, GFM tables, `~~strikethrough~~`, `==highlight==`, interactive `[[wikilink]]` chips, and safe external `[label](https://...)` links opened via `open_external_url`.

---

## [1.2.0] - 2026-12-02

### Added
- **Progressive-Disclosure MCP Graph Traversal & Token Budgets (`core-engine/src/vault.rs`, `core-engine/src/mcp.rs`)**:
  - Added `graph_neighborhood(center, depth?, max_tokens?, max_nodes?)` to walk 1-2 hops from any note or wikilink target ordered by hop, edge citation weight, and center-seeded link authority, stopping cleanly inside a configurable token budget and returning exact `#Heading` / `^block-id` citation anchors (`resolve_block` `target_ref`s).
  - Added `get_note_outline(rel_path)` returning headings with per-section token estimates and anchored `^block-id` previews (~50-80 tokens vs reading whole files).
  - Upgraded `search_vault` (`search_vault_with_options`) with `target_ref` block/heading pointers, `est_tokens`, structured heading and wikilink target scoring, optional `folder` filtering, and `center`-seeded local authority tie-breaking.
  - Upgraded `list_notes` (`list_notes_paginated`) with `folder` filtering, cursor pagination (`limit`/`cursor`), `est_tokens`, `in_degree`, and `out_degree`; defaulted `read_note` `include_backlinks` to `false` (still opt-in) with `est_tokens` included; and capped `get_vault_graph(max_nodes?)` at top 200 hubs by default with truncation guidance.

### Performance
- **10,000-Note Fast Path Optimization (`core-engine/src/vault.rs`)**:
  - Replaced 10,000 per-note `HashMap` allocations during edge collection (`collect_note_weighted_edges`) with a reused, stack-sorted `Vec<usize>` buffer.
  - Measured `--release --locked` `bench_10k_vault_disk_and_cache` (10,000 notes, 49,975 edges): `pagerank_only_ms = 0.42 ms`, `list_paginated_ms = 224.34 ms`, `neighborhood_2hop_ms = 227.63 ms`, `center_folder_search_ms = 234.80 ms`, `warm_search_ms = 242.74 ms`, `incremental_1edit_ms = 265.01 ms`, `warm_graph_ms = 277.91 ms`, and `cold_graph_ms = 636.94 ms`.

### Fixed & Docs
- **Block Type Conversion Anchor Preservation (`ui/editor.js`)**: Preserved `block_id` (`^id`) inside `turnBlockInto` so converting a linked paragraph to a heading, quote, or list keeps incoming `[[page#^block-id]]` references intact.
- **Native Graphite Website & 2x Retina Captures (`docs/`)**: Redesigned `/`, `/releases/`, and `/download/` at 1280px desktop width with OS theme auto-detection (`prefers-color-scheme` + persisted manual toggle), 2x Retina (`2880x1680`) WebP screenshots with click-to-zoom lightbox, trademark-safe citation-weighted copy, and reproducible 10k-note benchmark commands.

---

## [1.1.0] - 2026-11-30

### Security
- **MCP Read-Only by Default & Bounded RPC (`core-engine/src/mcp.rs`, `core-engine/src/main.rs`)**:
  - Switched `--mcp` to read-only by default (`list_notes`, `read_note`, `search_vault`, `resolve_block`, `get_vault_graph`); pass `--allow-writes` explicitly to opt into `create_note` and `append_to_note` (`--read-only` remains accepted as a strict override).
  - Added bounded stdio framing (`MAX_JSONRPC_LINE_BYTES = 2 MiB`, `read_bounded_line`) so oversized stdin lines fail cleanly with JSON-RPC `-32600` instead of risking OOM, plus malformed-JSON and truncation fuzz tests.
  - Added `content_hash` to `read_note` / `create_note` / `append_to_note` outputs and optional `expected_hash` optimistic concurrency checks on `append_to_note` to detect concurrent edits between the GUI, `--mcp`, and Git.
- **Windows Path & Supply-Chain Hardening (`core-engine/src/vault.rs`, `.github/workflows/ci.yml`, `ui/graph.js`)**:
  - Rejected Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`), trailing dots/spaces, and UNC prefixes inside `normalize_rel_path`.
  - Audited `innerHTML` surfaces across `ui/` (escaping group legend tooltips in `ui/graph.js`) and added `cargo audit --file core-engine/Cargo.lock` to CI.

### Performance & Scalability
- **10,000-Note Graph & Search Scalability (`core-engine/src/vault.rs`, `ui/graph.js`)**:
  - Added an incremental `(mtime_nanos, byte_len)`-keyed in-memory `VaultIndexCache` (`collect_cached_notes`) with automatic invalidation on write, create, delete, and rename so unchanged notes skip disk reads and Markdown parsing during `build_vault_graph` and `search_vault`.
  - Replaced $O(N^2)$ pairwise repulsion in `ui/graph.js` with an $O(N \log N)$ **Barnes-Hut quadtree** (`QuadTreeNode`) for vaults above 150 nodes, scaled initial synchronous warmup steps, added Canvas viewport culling, batched background edge drawing, and formatted `PR` authority as relative vault multiples (`PR 4.2×`) on large vaults.
  - Verified on a synthetic **10,000-note, 49,975-edge** Windows release benchmark (`bench_10k_vault_disk_and_cache`): PageRank convergence in `0.52 ms`, warm cached graph rebuild in `376.22 ms`, 1-note incremental refresh in `350.72 ms`, warm PageRank search in `335.44 ms`, and cold disk scan in `1,079.70 ms`.

### Added
- **Markdown Round-Trip Corpus & `skillweaver.ai/releases/` Tab (`core-engine/src/markdown.rs`, `docs/releases/index.html`, `docs/llms.txt`)**:
  - Added rich Markdown round-trip and 15-case idempotency/edge-case corpus tests covering headings H1-H6, YAML frontmatter, CRLF normalization, GFM tables with escaped pipes and alignments, nested lists, code fences inside quotes, block styles, outdents, and `^block-id` anchors.
  - Added a dedicated top-navigation **Releases** page (`https://skillweaver.ai/releases/`) and `https://skillweaver.ai/llms.txt` documenting every shipped feature, benchmark, security boundary, and release changelog directly in static HTML.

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
