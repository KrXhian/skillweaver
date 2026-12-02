# Skillweaver improvement planner

Handoff for an implementing agent (Antigravity, Cursor, or similar).
Read this file before editing. Ship one phase at a time. A phase is done only when its tests pass and the "Preserve" list still holds.

Product: local-first Windows Markdown vault (Rust + Tauri v2 core in `core-engine/`, vanilla ES modules in `ui/`). Version 1.1.0. Suite at the time of this plan: 103 tests passing, 1 ignored 10k benchmark.

## What "exponential" means here

Do not add surfaces (another provider, another theme, another panel). Make one document model that three systems already share:

1. The editor parses and serializes it (`core-engine/src/markdown.rs`, `ui/editor.js`).
2. The vault index derives links, weights, PageRank, and search from it (`core-engine/src/vault.rs`).
3. Agents change it through one patch function (in-app AI in `ui/ai/edits.js`, external agents in `core-engine/src/mcp.rs`).

Every note that survives import makes the graph, search, and agents more useful. Every safe patch makes the next skill and the next external agent more useful. That is the compounding loop. Features outside this loop wait.

## Preserve (do not regress)

These are already good. A change that weakens any of them is a failed phase.

- Plain `.md` on disk. No database, no proprietary note format.
- Path sandbox in `vault::normalize_rel_path` and `vault::resolve_vault_path`: reject `..`, drive letters, UNC, reserved device names (`CON`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), trailing dots and spaces, symlinks, and NTFS junctions. Windows opens are confirmed with `GetFinalPathNameByHandleW`.
- MCP defaults to read-only. `--allow-writes` is opt-in. No delete-file tool. No full-file overwrite tool. `create_note` uses `create_new`. `append_to_note` honors `expected_hash`. JSON-RPC lines cap at 2 MiB (`MAX_JSONRPC_LINE_BYTES`).
- API keys: per-profile DPAPI in `%USERPROFILE%\.skillweaver\ai.prefs`, redacted `Debug`, `sanitize_error_text` on HTTP errors, atomic writes via `fs_util::write_atomic`.
- Citation-weighted edges, weighted PageRank (damping 0.85, dangling mass), Barnes–Hut repulsion in `ui/graph.js` above 150 nodes.
- Watcher hot-reload for clean notes and the dirty-note banner (View Diff / Keep Mine / Reload).
- Skills as `SKILL.md` under `<vault>/skills/` and `~/.skillweaver/skills/`.
- Single Windows binary, no Node runtime, Clippy `-D warnings`, `cargo test`, `cargo audit` in CI.
- Block undo/redo in `ui/editor.js` (100-deep snapshot stacks).

## What is weak, in leverage order

1. **Import rewrites real Markdown.** `parse_markdown` treats a leading `---` as a divider, so YAML frontmatter becomes a divider plus paragraphs and the next save destroys it. `parse_bullet_line` / `parse_numbered_line` ignore indent up to 3 spaces and reject indent above 3, so nested lists flatten or fall out into paragraphs. Lines starting with `<details` are skipped and never serialized. The corpus test `corpus_idempotency_and_edge_cases_never_drift` only checks that the second save matches the first. It does not check that the first save matches the original. Headings 4–6 survive in Rust and then the editor paints them as H3 (`Math.min(3, block.level)` in `ui/editor.js`) and the AI prompt in `ui/ai/context.js` only documents levels 1–3.
2. **Search, graph, outline, and AI do not share one queryable index.** `search_vault` tokenizes on alphanumeric words, drops a fixed stopword list, scans note bodies, and boosts with PageRank. There is a file-stat cache (`VaultIndexCache`, keyed by mtime and length). There is no inverted index and no note-level property map. Folder properties already exist, but only as `.skillweaver/frontmatter.yml` (`folder.rs`), separate from note YAML.
3. **Agents cannot maintain a vault.** In-app AI may `replace`, `insert_after`, `append`, and `delete` blocks on the open note only, after the user accepts a `skillweaver-edits` fence. MCP with `--allow-writes` may `create_note` and `append_to_note` only. A closed note cannot receive a surgical edit. The editor and MCP do not call the same apply function.
4. **`ui/editor.js` is about 5,700 lines and `ui/app.js` about 2,400.** New block behavior lands in the contenteditable renderer. Rust has tests. The editor does not. That is why dialect bugs ship while path-sandbox bugs do not.
5. **The daily loop is missing.** There is quick open, backlinks, templates, and a graph. There is no daily note, no capture-into-today, and no unlinked-mention pass over the index. Single-page editing is an intentional product choice (stated in `STATIC_SYSTEM_PROMPT`). Keep it.
6. **Windows is the platform.** DPAPI, PowerShell, and WebView2 are real. A macOS/Linux port before the document model is stable copies the data-loss bugs onto two more operating systems.

## Phase 0 — Lock a lossless corpus before changing the parser

Goal: a failing test that names the data loss, so later phases cannot "pass" by canonicalizing it away.

Files:

- Add fixtures under `core-engine/tests/corpus/` (or `core-engine/src/markdown.rs` tests if a separate integration crate is awkward). Keep them small and owned by this repo.
- Extend `markdown::tests` with `import_corpus_matches_original_bytes`.

Fixtures, each as its own `.md` file:

- YAML frontmatter with `title`, `tags`, `status`, then a body that itself contains a `---` divider.
- Nested bullets and numbered lists at 2-space and 4-space indent, including a todo nested under a bullet.
- ATX headings H1 through H6.
- A `> [!note]` callout line followed by quote lines.
- A `<details><summary>` block. Today these lines are dropped in `parse_lines`. Preserve them.
- An existing Skillweaver note using `<!-- outdent:N -->`, `<!-- style:... -->`, `<!-- col-widths:... -->`, and `^block-id`. This one must stay byte-stable too.

Done when:

- The new test asserts `serialize_markdown(parse_markdown(original)) == original` for every fixture, after newline normalization (`\r\n` → `\n`) only.
- The test fails on today's parser for frontmatter, nested lists, and `<details>`. Commit the red test first, then make it green in Phase 1. Do not weaken it to "second serialize equals first serialize".
- Existing tests in `markdown::tests` still pass. Where an old sample depended on destructive canonicalization, split it: keep an explicit canonical-form test, and add an original-bytes test for the new fixtures.

Out of this phase: no UI work.

## Phase 1 — Lossless block model

Goal: opening a note and saving it without edits does not change bytes, for the Phase 0 corpus and for every note Skillweaver itself writes.

Work in `core-engine/src/markdown.rs`:

- Add `Block::Frontmatter { raw: String }` for a `---` document fence that is the first non-empty content. Serialize it unchanged at the top. A later `---` stays `Block::Divider`.
- Add `depth: u8` to `BulletList`, `NumberedList`, and `Todo`. Parse leading indent in steps of 2 spaces (tabs count as one level). Serialize with `depth * 2` spaces. Depth 0 matches today's files.
- Stop discarding `<details` / `</details>` / `<summary>` lines. Store them as a raw block (`Block::Raw { content }`) that serializes verbatim. Use the same raw block for any other HTML block line the parser does not understand. Unknown is preserved, not dropped.
- Parse `> [!note] Title` as a quote with an optional `callout: Option<String>` field. Serialize back to the same line. Plain quotes stay plain quotes.
- Keep Skillweaver HTML comments (`outdent`, `style`, `col-widths`) working. Do not invent new comment dialects.

Work in the UI, only enough to display the new fields:

- `ui/editor.js`: render `block.level` up to 6. Add Heading 4–6 to the slash menu and the turn-into menu. Indent nested lists visually from `depth`. Frontmatter renders as a read-only property strip at the top of the note (key/value rows). Editing a value rewrites the raw YAML scalar for that key and leaves unknown keys in `raw` untouched. If a value is too structured to edit safely (nested YAML, multiline `|`), show it read-only.
- `ui/ai/context.js`: document heading levels 1–6, `depth` on list blocks, and that frontmatter is not a divider. Tell the model to leave frontmatter alone unless the user asks to change a property.

Done when:

- Phase 0 corpus is green, including a second parse→serialize with the same bytes.
- A nested list fixture survives `cargo test`.
- A note with frontmatter, opened and saved with no edits, is byte-identical on disk (Rust test through `parse` + `serialize`; the save command uses that serializer).
- `cargo test` and `cargo clippy --all-targets -- -D warnings` pass.
- Graph link extraction still ignores code fences (`extract_links` tests stay green). Frontmatter is not scanned for wikilinks.

Do not rewrite `editor.js` in this phase. Touch the heading, list, and frontmatter render paths only.

## Phase 2 — One vault index

Goal: search, graph, backlinks, quick open, folder overview, and AI context read one in-memory index that updates per changed file.

Build on `VaultIndexCache` in `core-engine/src/vault.rs`. Do not add a crate unless the standard library cannot do the job. Prefer a `HashMap` inverted index of term → postings.

Each cached note record gains:

- `frontmatter` keys parsed from `Block::Frontmatter` (flat scalars only: strings, numbers, bools, and arrays of scalars). `tags` is the important one.
- Headings with level and source offset.
- Block ids.
- Outgoing wikilinks with multiplicity (this already feeds edge weight; store it on the record so graph build does not re-parse).
- Token postings: term → list of `(note_id, count)`.

Invalidation stays on `(mtime_nanos, byte_len)`. A watcher event refreshes one record and patches postings. It does not rebuild postings for untouched notes.

Then point these callers at the index:

- `search_vault` (Rust and the MCP tool of the same name).
- `build_vault_graph`.
- `get_backlinks`.
- Quick switcher data in `ui/links.js` (title, path, tags).
- AI "Search Folder" context.

Add one query feature: `tag:` filter, because frontmatter tags now exist. Example: `tag:rust pagerank`. Unknown `key:value` prefixes can wait.

Done when:

- The ignored benchmark `bench_10k_vault_disk_and_cache` is updated, not deleted. Record the new warm single-note refresh time in `CHANGELOG.md`. Target: warm single-note index update under 50 ms on that 10k fixture. Today's changelog figure for a 1-note graph refresh is about 350 ms; that is the number to beat.
- Search results for a term that lives in one note do not read the other 9,999 bodies on the warm path.
- A note whose frontmatter has `tags: [graph]` is returned by a `tag:graph` query and can be filtered in the graph legend.
- Path sandbox tests stay green. The index never returns `.git`, `.env`, `.skillweaver`, `node_modules`, or `target`.

## Phase 3 — One patch API for the editor and for agents

Goal: a block edit is a pure function in Rust. The accept button and MCP both call it. Stale edits conflict instead of clobbering.

Add `apply_note_patch` in `core-engine/src/markdown.rs` or a new `core-engine/src/patch.rs`:

```text
expected_hash: string
ops:
  replace       { block_id, block }
  insert_before { block_id, blocks }
  insert_after  { block_id, blocks }
  append        { blocks }
  delete        { block_id }
  set_property  { key, value }    # flat frontmatter scalar only
```

Rules:

- `block_id` matches `^block-id` when present, otherwise the runtime id the editor already shows the model (`b-2`). Document which one MCP must use: persistent `^block-id` only. Runtime ids are editor-session ids and must not appear on the MCP schema.
- Require `expected_hash` (the FNV-1a hash `read_note` already returns). Mismatch returns a typed conflict: current hash, current markdown, and the rejected ops. No partial apply.
- Refuse to create, rename, or delete files from this function.
- `set_property` rewrites one flat scalar inside `Block::Frontmatter` and preserves every other line of `raw`.

Wire it:

- `ui/ai/edits.js` accept path calls a Tauri command that calls `apply_note_patch`, then refreshes the open editor from the result.
- MCP `--allow-writes` gains `apply_note_patch` and keeps `create_note` and `append_to_note`. Read-only mode does not list the new tool. Same rejection message style as the existing write guard.
- If the note is dirty in the GUI, the existing diff banner handles the external patch. Do not auto-overwrite a dirty buffer. The watcher already distinguishes self-writes by content hash; a patch from MCP is an external write and must surface as View Diff / Keep Mine / Reload when the buffer is dirty.

Done when:

- A Rust test applies a replace against a known hash and checks the resulting markdown and new hash.
- A Rust test rejects a stale hash and asserts the file bytes did not change.
- An MCP test (next to `mcp_append_to_note_enforces_expected_hash_concurrency`) does the same through JSON-RPC, including the read-only refusal.
- The in-app AI still requires an explicit accept click. Prompt-injection rules in `STATIC_SYSTEM_PROMPT` stay.
- No new tool can delete a note, rewrite an entire file, or touch a non-`.md` path.

## Phase 4 — Split the editor along seams you are already touching

Goal: the next block feature does not require reading 5,700 lines. Do this only after Phase 1, and only move code that Phase 1 already edited.

From `ui/editor.js`, extract without behavior changes:

- `ui/editor/model.js` — pure functions: find block, apply a local op list, snapshot for undo. No DOM.
- `ui/editor/render-block.js` — one render function per block type, including heading level, list depth, and the frontmatter strip.
- Leave keybindings, slash menu, and drag handles in `editor.js` until a later change needs them.

`BlockEditor` remains the class `ui/app.js` constructs. Re-exports keep current imports working.

Done when:

- `model.js` functions are plain data in, data out, and have a small node-free test strategy: duplicate the op semantics by calling Rust `apply_note_patch` in `cargo test`, and keep the JS functions as a thin mirror. If a JS op and the Rust op disagree, Rust wins and the JS function is deleted in favor of calling the Tauri command.
- The app still opens a note, types, undoes, and saves. There is no automated browser suite in this repo; the implementing agent must run the app and exercise those four actions, then say so in the PR.
- File size of `editor.js` drops because code moved, not because features were deleted.

## Phase 5 — Daily loop on top of the index and the patch API

Goal: a person can capture a thought and an agent can file it, without a new storage system.

Ship only these three commands:

1. **Open today.** Resolve `daily/YYYY-MM-DD.md` (create from the folder template in `.skillweaver/templates/` when the file is absent). Bind it to a shortcut that does not collide with the existing map. `Ctrl+Shift+D` is free in `README.md`.
2. **Capture.** A one-line input appends a bullet (or a todo) to today's note via `apply_note_patch` + `expected_hash`, without switching away from the note the user is writing. If today was just created, the hash is the hash from `create_note`.
3. **Unlinked mentions.** Using the Phase 2 index, list notes whose body contains the current note's title as plain text and which do not already wikilink it. Show them under the existing backlinks section. Turning one into a link is a `replace` patch on that other note, with `expected_hash`, and it must show the diff accept UI.

A skill (`SKILL.md`) may ask the in-app AI to propose patches. Multi-note proposals are a list of `{ rel_path, expected_hash, ops }` using the Phase 3 schema. The user accepts per note. There is still no autonomous write.

Done when:

- Creating today twice does not overwrite the first file (`create_new` already guarantees this).
- Capture on a note that changed underneath shows the conflict path from Phase 3 and leaves the typed line in the capture box.
- Unlinked mentions ignore code fences, the same way `extract_links` does.
- `README.md` shortcut table and `STATIC_SYSTEM_PROMPT` shortcut list gain the new shortcut together.

## Explicitly later

Do these after Phases 0–5, or not at all in the same effort:

- macOS and Linux packages. The document model and patch API must be stable first. DPAPI needs a per-OS keystore behind the same `ai.prefs` format. The terminal already has a POSIX `sh` fallback; the keystore does not.
- A plugin host. Skills, MCP, and the index are the extension surface. A plugin API would fork the security model.
- Multi-note tabs. The product is single-page on purpose. If a second pane is needed, make it a read-only peek of the target of the current wikilink, not a tab strip.
- More model providers. The provider list already covers OpenAI, Gemini, Anthropic, OpenRouter, Ollama, and custom OpenAI-compatible endpoints.
- Rewriting graph physics, replacing contenteditable, or migrating errors from `Result<T, String>` to `error::Error` across the crate. Worthy cleanup, zero compounding until the loop above exists.
- Full CommonMark (reference links, footnotes, math, setext headings). Raw-block preservation from Phase 1 is the safety net. Add a structured block only when a fixture in the corpus is common enough to deserve UI.

## Order of work for the implementing agent

1. Read `SECURITY.md`, `core-engine/src/markdown.rs` (`parse_lines`, `serialize_markdown`), `core-engine/src/mcp.rs` (`tools_definitions`, `call_tool`), and `ui/ai/context.js` (`STATIC_SYSTEM_PROMPT`).
2. Phase 0 red tests. Stop and show the failures.
3. Phase 1 until the corpus is green and clippy is clean.
4. Phase 2 index, then re-run the 10k benchmark and paste the numbers into `CHANGELOG.md`.
5. Phase 3 patch API and MCP tool, tests first.
6. Phase 4 extraction only along the seams Phase 1 touched.
7. Phase 5 daily note, capture, unlinked mentions.

Each phase is its own PR. Do not start Phase N+1 in the same change set as Phase N.

## Definition of an exponentially better app

A vault of existing Markdown opens, saves, and still matches the files. Search and the graph update from one index when a single file changes. Antigravity, Cursor, or the in-app assistant can change one block in one note by hash, and a dirty editor shows a diff instead of losing keystrokes. Capture appends to today's note through that same patch. Those four properties make the next thousand notes and the next agent skill worth more than the last. Another panel will not.
