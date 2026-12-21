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


import { escapeHtml, isValidColorName } from "../inline.js";
import {
  SLASH_ITEMS,
  cloneBlock,
  genBlockId,
  replaceBrOutsideCode,
  stripBlockTriggerPrefix,
} from "./helpers.js";
import {
  createEmptyTableBlock,
  normalizeTableData,
  serializeTableFallbackText,
  tryParseMarkdownTable,
} from "./table-utils.js";

/**
 * Slash command menu, block normalization, AI edit application, and block conversion methods.
 */
/**
 * Classifies AI edit operations so bulk, destructive, multi-block, or whole-note
 * changes require a verified pre-overwrite rollback checkpoint before disk write.
 */
export function classifyAiEditOps(ops, existingBlocks = []) {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { validOpCount: 0, isBulk: false };
  }
  let validOpCount = 0;
  let hasDelete = false;
  let replaceCount = 0;
  let totalInsertedBlocks = 0;
  const touchedTargets = new Set();

  for (const op of ops) {
    if (!op || typeof op.op !== "string") continue;
    if (op.op === "replace" && (op.block || Array.isArray(op.blocks))) {
      const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
      if (list.length === 0) continue;
      validOpCount += 1;
      replaceCount += 1;
      totalInsertedBlocks += list.length;
      if (op.block_id) touchedTargets.add(String(op.block_id));
    } else if (op.op === "delete") {
      validOpCount += 1;
      hasDelete = true;
      if (op.block_id) touchedTargets.add(String(op.block_id));
    } else if (op.op === "insert_after" || op.op === "append") {
      const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
      if (list.length > 0) {
        validOpCount += 1;
        totalInsertedBlocks += list.length;
      }
    }
  }

  const totalExisting = Array.isArray(existingBlocks) ? existingBlocks.length : 0;
  const wholeNoteRewrite =
    replaceCount > 0 && (totalExisting <= 1 || touchedTargets.size >= totalExisting);
  const isBulk =
    validOpCount > 1 ||
    hasDelete ||
    touchedTargets.size > 1 ||
    totalInsertedBlocks > 1 ||
    wholeNoteRewrite;
  return { validOpCount, isBulk };
}

export const editorSlashMethods = {
  openSlashMenu(blockId, editableEl, query) {
    const q = query.trim().toLowerCase();
    let filtered = SLASH_ITEMS.filter(
      (item) => item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q)
    );
    const dimMatch = q.match(/^table\s+(\d+)\s*[x×]\s*(\d+)$/i);
    if (dimMatch) {
      const cols = Math.min(12, Math.max(1, Number(dimMatch[1]) || 3));
      const rows = Math.min(30, Math.max(2, Number(dimMatch[2]) || 2));
      filtered = [
        {
          id: "table",
          label: `Table (${cols}×${rows})`,
          hint: `${cols} columns × ${rows} rows`,
          cols,
          rows,
        },
      ];
    }
    if (!filtered.length) {
      this.closeSlashMenu();
      return;
    }

    this.slashState = {
      active: true,
      blockId,
      selectedIndex: 0,
      filtered,
    };

    this.renderSlashMenu(editableEl.getBoundingClientRect());
  },

  renderSlashMenu(anchorRect = null) {
    this.slashPopoverEl.innerHTML = this.slashState.filtered
      .map((item, idx) => {
        const cls = idx === this.slashState.selectedIndex ? " selected" : "";
        return `
          <button class="popover-item${cls}" data-idx="${idx}" role="option">
            <span class="popover-item-main">
              <span class="popover-item-title">${escapeHtml(item.label)}</span>
            </span>
            <span class="popover-item-sub">${escapeHtml(item.hint)}</span>
          </button>
        `;
      })
      .join("");

    this.slashPopoverEl.hidden = false;
    if (anchorRect) {
      const popRect = this.slashPopoverEl.getBoundingClientRect();
      const left = Math.min(window.innerWidth - popRect.width - 8, Math.max(8, anchorRect.left));
      const top = Math.min(window.innerHeight - popRect.height - 8, anchorRect.bottom + 4);
      this.slashPopoverEl.style.left = `${left}px`;
      this.slashPopoverEl.style.top = `${top}px`;
    }

    this.slashPopoverEl.querySelectorAll(".popover-item").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.commitSlashItem(Number(btn.dataset.idx));
      });
    });
  },

  handleSlashKeyDown(e) {
    if (!this.slashState.active) return false;
    const len = this.slashState.filtered.length;
    if (!len) return false;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.slashState.selectedIndex = (this.slashState.selectedIndex + 1) % len;
      this.renderSlashMenu(null);
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      this.slashState.selectedIndex = (this.slashState.selectedIndex - 1 + len) % len;
      this.renderSlashMenu(null);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      this.commitSlashItem(this.slashState.selectedIndex);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      this.closeSlashMenu();
      return true;
    }
    return false;
  },

  commitSlashItem(idx) {
    const item = this.slashState.filtered[idx];
    const blockId = this.slashState.blockId;
    this.closeSlashMenu();
    if (!item || !blockId) return;

    const blockIdx = this.indexOfBlockId(blockId);
    if (blockIdx === -1) return;

    if (item.id === "frontmatter") {
      this.ensureOrFocusFrontmatter(blockIdx);
      return;
    }

    let focusTargetId = blockId;
    let caretArg = "start";
    this.withSpliceUndo(blockIdx, 1, () => {
      if (item.id === "ai") {
        this.blocks[blockIdx] = { id: blockId, type: "paragraph", content: "" };
      } else if (item.id === "paragraph") {
        this.blocks[blockIdx] = { id: blockId, type: "paragraph", content: "" };
      } else if (/^h[1-5]$/.test(item.id)) {
        this.blocks[blockIdx] = {
          id: blockId,
          type: "heading",
          level: Number(item.id.slice(1)),
          content: "",
        };
      } else if (item.id === "bullet_list" || item.id === "numbered_list" || item.id === "quote") {
        this.blocks[blockIdx] = { id: blockId, type: item.id, content: "" };
      } else if (item.id === "todo") {
        this.blocks[blockIdx] = { id: blockId, type: "todo", checked: false, content: "" };
      } else if (item.id === "divider") {
        this.blocks[blockIdx] = { id: blockId, type: "divider" };
        if (blockIdx === this.blocks.length - 1) {
          const np = { id: genBlockId(), type: "paragraph", content: "" };
          this.blocks.push(np);
          focusTargetId = np.id;
        } else {
          focusTargetId = this.blocks[blockIdx + 1].id;
        }
      } else if (item.id === "code") {
        this.blocks[blockIdx] = { id: blockId, type: "code", language: "", content: "" };
      } else if (item.id === "mermaid") {
        this.blocks[blockIdx] = { id: blockId, type: "code", language: "mermaid", content: "" };
        this.editingMermaidIds.add(blockId);
      } else if (item.id === "math") {
        this.blocks[blockIdx] = { id: blockId, type: "math", content: "" };
        this.editingMathIds.add(blockId);
      } else if (item.id === "table") {
        this.blocks[blockIdx] = createEmptyTableBlock(blockId, item.cols || 3, item.rows || 2);
        caretArg = { row: 0, col: 0, atEnd: false };
      }
    });
    this.render(focusTargetId, caretArg);
    this.onDirty();
    if (item.id === "ai") {
      this.openInlineAi?.({ mode: "create", blockId, trigger: "slash" });
    }
  },

  closeSlashMenu() {
    this.slashState.active = false;
    this.slashState.blockId = null;
    this.slashPopoverEl.hidden = true;
    this.slashPopoverEl.innerHTML = "";
  },

  normalizeBlock(raw) {
    const copy = cloneBlock(raw) || {};
    const id = genBlockId();
    const type = copy.type || "paragraph";
    const base = {};
    if (isValidColorName(copy.color)) base.color = copy.color;
    if (isValidColorName(copy.bg)) base.bg = copy.bg;
    if (type !== "heading" && Number.isInteger(Number(copy.outdent)) && Number(copy.outdent) > 0) {
      base.outdent = Number(copy.outdent);
    }
    if (
      (type === "paragraph" ||
        type === "bullet_list" ||
        type === "numbered_list" ||
        type === "todo" ||
        type === "quote" ||
        type === "code" ||
        type === "math" ||
        type === "image") &&
      Number.isInteger(Number(copy.indent)) &&
      Number(copy.indent) > 0
    ) {
      base.indent = Math.min(24, Number(copy.indent));
    }

    if (type === "frontmatter") {
      return { id, type: "frontmatter", raw: String(copy.raw || "") };
    }
    if (type === "raw_markdown") {
      return { id, type: "raw_markdown", raw: String(copy.raw || "") };
    }
    if (type === "heading") {
      return {
        id,
        ...base,
        type: "heading",
        level: Math.min(5, Math.max(1, Number(copy.level) || 1)),
        content: String(copy.content || ""),
      };
    }
    if (type === "bullet_list") {
      return { id, ...base, type: "bullet_list", content: String(copy.content || "") };
    }
    if (type === "numbered_list") {
      const out = { id, ...base, type: "numbered_list", content: String(copy.content || "") };
      if (Number.isInteger(Number(copy.start)) && Number(copy.start) > 0) {
        out.start = Number(copy.start);
      }
      return out;
    }
    if (type === "todo") {
      return {
        id,
        ...base,
        type: "todo",
        checked: Boolean(copy.checked),
        content: String(copy.content || ""),
      };
    }
    if (type === "quote") {
      return { id, ...base, type: "quote", content: String(copy.content || "") };
    }
    if (type === "divider") {
      return { id, ...base, type: "divider" };
    }
    if (type === "code") {
      return {
        id,
        ...base,
        type: "code",
        language: String(copy.language || ""),
        content: String(copy.content || ""),
      };
    }
    if (type === "math") {
      return {
        id,
        ...base,
        type: "math",
        ...(copy.inline_delim ? { inline_delim: true } : {}),
        content: String(copy.content || ""),
      };
    }
    if (type === "image") {
      const out = {
        id,
        ...base,
        type: "image",
        src: String(copy.src || ""),
        alt: String(copy.alt || ""),
      };
      if (Number.isFinite(Number(copy.width)) && Number(copy.width) > 0) {
        out.width = Number(copy.width);
      }
      return out;
    }
    if (type === "table") {
      const norm = normalizeTableData(copy.rows, copy.alignments, copy.col_widths);
      return {
        id,
        ...base,
        type: "table",
        alignments: norm.alignments,
        col_widths: norm.col_widths,
        rows: norm.rows,
      };
    }
    return { id, ...base, type: "paragraph", content: String(copy.content || "") };
  },

  findBlockIndexByAnyId(idOrAnchorId) {
    if (!idOrAnchorId) return -1;
    const clean = String(idOrAnchorId).trim();
    const stripped = clean.startsWith("^") ? clean.slice(1) : clean;
    return this.blocks.findIndex((b) => b.id === clean || b.block_id === stripped);
  },

  normalizeAiBlockPayload(raw, preserveId = null, preserveAnchorId = null, preserveStyle = null) {
    const id = preserveId || genBlockId();
    const base = preserveAnchorId ? { block_id: preserveAnchorId } : {};
    const color = isValidColorName(raw?.color)
      ? raw.color
      : isValidColorName(preserveStyle?.color)
        ? preserveStyle.color
        : null;
    const bg = isValidColorName(raw?.bg)
      ? raw.bg
      : isValidColorName(preserveStyle?.bg)
        ? preserveStyle.bg
        : null;
    if (color) base.color = color;
    if (bg) base.bg = bg;
    const type = raw?.type || "paragraph";
    const rawOutdent = Number(raw?.outdent);
    const fallbackOutdent = Number(preserveStyle?.outdent);
    const outdent =
      type !== "heading"
        ? Number.isInteger(rawOutdent) && rawOutdent > 0
          ? rawOutdent
          : Number.isInteger(fallbackOutdent) && fallbackOutdent > 0
            ? fallbackOutdent
            : null
        : null;
    if (outdent) base.outdent = outdent;
    const rawIndent = Number(raw?.indent);
    const fallbackIndent = Number(preserveStyle?.indent);
    const indent =
      type === "paragraph" ||
      type === "bullet_list" ||
      type === "numbered_list" ||
      type === "todo" ||
      type === "quote" ||
      type === "code" ||
      type === "math" ||
      type === "image"
        ? Number.isInteger(rawIndent) && rawIndent > 0
          ? Math.min(24, rawIndent)
          : Number.isInteger(fallbackIndent) && fallbackIndent > 0
            ? Math.min(24, fallbackIndent)
            : null
        : null;
    if (indent) base.indent = indent;
    if (type === "frontmatter") {
      return {
        id,
        type: "frontmatter",
        raw: String(raw?.raw || ""),
      };
    }
    if (type === "raw_markdown") {
      return {
        id,
        ...(preserveAnchorId ? { block_id: preserveAnchorId } : {}),
        type: "raw_markdown",
        raw: String(raw?.raw || ""),
      };
    }
    if (type === "heading") {
      return {
        id,
        ...base,
        type: "heading",
        level: Math.min(5, Math.max(1, Number(raw.level) || 1)),
        content: replaceBrOutsideCode(String(raw.content || ""))
          .replace(/\s*\n\s*/g, " ")
          .trim(),
      };
    }
    if (type === "bullet_list" || type === "numbered_list") {
      return {
        id,
        ...base,
        type,
        content: replaceBrOutsideCode(String(raw.content || ""))
          .replace(/\s*\n\s*/g, " ")
          .trim(),
      };
    }
    if (type === "todo") {
      return {
        id,
        ...base,
        type: "todo",
        checked: Boolean(raw.checked),
        content: replaceBrOutsideCode(String(raw.content || ""))
          .replace(/\s*\n\s*/g, " ")
          .trim(),
      };
    }
    if (type === "quote") {
      return {
        id,
        ...base,
        type: "quote",
        content: replaceBrOutsideCode(String(raw.content || "")),
      };
    }
    if (type === "divider") {
      return {
        id,
        ...base,
        type: "divider",
      };
    }
    if (type === "code") {
      return {
        id,
        ...base,
        type: "code",
        language: String(raw.language || ""),
        content: String(raw.content || ""),
      };
    }
    if (type === "math") {
      return {
        id,
        ...base,
        type: "math",
        ...(raw.inline_delim ? { inline_delim: true } : {}),
        content: String(raw.content || ""),
      };
    }
    if (type === "table") {
      let rawRows = Array.isArray(raw.rows) ? raw.rows : [];
      if (Array.isArray(raw.headers) && raw.headers.length) {
        rawRows = [raw.headers, ...rawRows];
      }
      rawRows = rawRows.map((row) =>
        Array.isArray(row) ? row.map((cell) => replaceBrOutsideCode(String(cell ?? ""))) : []
      );
      const norm = normalizeTableData(rawRows, raw.alignments, raw.col_widths);
      return {
        id,
        ...base,
        type: "table",
        alignments: norm.alignments,
        col_widths: norm.col_widths,
        rows: norm.rows,
      };
    }
    return {
      id,
      ...base,
      type: "paragraph",
      content: replaceBrOutsideCode(String(raw?.content || "")),
    };
  },

  applyAiEdits(ops) {
    if (!Array.isArray(ops) || !ops.length) {
      return { ok: false, appliedCount: 0, missingIds: [], error: "No edit operations provided." };
    }
    this.syncAllEditableFromDom();
    const blocksBefore = this.blocks.slice();

    const sim = this.blocks.map((b) => ({ id: b.id, block_id: b.block_id || null }));
    const findSimIdx = (idOrAnchorId) => {
      if (!idOrAnchorId) return -1;
      const clean = String(idOrAnchorId).trim();
      const stripped = clean.startsWith("^") ? clean.slice(1) : clean;
      return sim.findIndex((b) => b.id === clean || b.block_id === stripped);
    };

    const missingIds = [];
    let validOpCount = 0;

    for (const op of ops) {
      if (!op || typeof op.op !== "string") continue;
      if (op.op === "replace" && op.block && typeof op.block === "object") {
        const idx = findSimIdx(op.block_id);
        if (idx === -1) {
          missingIds.push(String(op.block_id || "(missing id)"));
        } else {
          validOpCount += 1;
        }
      } else if (op.op === "insert_after") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        const idx = findSimIdx(op.block_id);
        if (idx === -1) {
          missingIds.push(String(op.block_id || "(missing id)"));
        } else {
          const placeholders = list.map(() => ({ id: null, block_id: null }));
          sim.splice(idx + 1, 0, ...placeholders);
          validOpCount += 1;
        }
      } else if (op.op === "append") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        for (let i = 0; i < list.length; i++) {
          sim.push({ id: null, block_id: null });
        }
        validOpCount += 1;
      } else if (op.op === "delete") {
        const idx = findSimIdx(op.block_id);
        if (idx === -1) {
          missingIds.push(String(op.block_id || "(missing id)"));
        } else {
          sim.splice(idx, 1);
          validOpCount += 1;
        }
      }
    }

    if (missingIds.length > 0) {
      return {
        ok: false,
        appliedCount: 0,
        missingIds,
        error: `Could not apply edits: target block(s) ${missingIds.join(", ")} were not found in this note.`,
      };
    }
    if (validOpCount === 0) {
      return {
        ok: false,
        appliedCount: 0,
        missingIds: [],
        error: "No valid edit operations found.",
      };
    }

    const sel0 = this.captureSelState();
    const patchOps = [];
    const touchedIds = [];
    for (const op of ops) {
      if (!op || typeof op.op !== "string") continue;
      if (op.op === "replace" && op.block && typeof op.block === "object") {
        const idx = this.findBlockIndexByAnyId(op.block_id);
        if (idx !== -1) {
          const prev = this.blocks[idx];
          let effectiveBlock = op.block;
          if (op._preserveTargetType || !op.block.type) {
            effectiveBlock = {
              ...op.block,
              type: prev.type,
              ...(prev.type === "heading" && op.block.level === undefined
                ? { level: prev.level }
                : {}),
              ...(prev.type === "todo" && op.block.checked === undefined
                ? { checked: prev.checked }
                : {}),
              ...(prev.type === "code" && op.block.language === undefined
                ? { language: prev.language }
                : {}),
              ...(prev.type === "numbered_list" && op.block.start === undefined && prev.start
                ? { start: prev.start }
                : {}),
            };
          }
          const nextBlock = this.normalizeAiBlockPayload(effectiveBlock, prev.id, prev.block_id, {
            color: prev.color,
            bg: prev.bg,
            indent: prev.indent,
            outdent: prev.outdent,
          });
          patchOps.push({
            kind: "block",
            id: prev.id,
            before: cloneBlock(prev),
            after: cloneBlock(nextBlock),
          });
          this.blocks[idx] = nextBlock;
          touchedIds.push(prev.id);
        }
      } else if (op.op === "insert_after") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        const idx = this.findBlockIndexByAnyId(op.block_id);
        if (idx !== -1) {
          const created = list.map((b) => this.normalizeAiBlockPayload(b));
          this.blocks.splice(idx + 1, 0, ...created);
          patchOps.push({
            kind: "splice",
            index: idx + 1,
            removed: [],
            inserted: created.map((b) => cloneBlock(b)),
          });
          created.forEach((b) => touchedIds.push(b.id));
        }
      } else if (op.op === "append") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        const created = list.map((b) => this.normalizeAiBlockPayload(b));
        const appIdx = this.blocks.length;
        this.blocks.push(...created);
        patchOps.push({
          kind: "splice",
          index: appIdx,
          removed: [],
          inserted: created.map((b) => cloneBlock(b)),
        });
        created.forEach((b) => touchedIds.push(b.id));
      } else if (op.op === "delete") {
        const idx = this.findBlockIndexByAnyId(op.block_id);
        if (idx !== -1) {
          const rem = this.blocks[idx];
          if (this.collapsedIds.has(rem.id)) {
            this.collapsedIds.delete(rem.id);
            patchOps.push({ kind: "collapse", added: [], removed: [rem.id] });
          }
          this.collapsedFrontmatterIds.delete(rem.id);
          this.rawFrontmatterIds.delete(rem.id);
          this.blocks.splice(idx, 1);
          patchOps.push({ kind: "splice", index: idx, removed: [cloneBlock(rem)], inserted: [] });
        }
      }
    }

    if (!this.blocks.length) {
      const nb = { id: genBlockId(), type: "paragraph", content: "" };
      this.blocks.push(nb);
      patchOps.push({ kind: "splice", index: 0, removed: [], inserted: [cloneBlock(nb)] });
    }
    this.rebuildIndexMap();
    this.recordUndoTransaction(patchOps, sel0, this.captureSelState());

    const editClass = classifyAiEditOps(ops, blocksBefore);
    this.render();
    this.onDirty(editClass.isBulk ? "ai_rollback" : "ai");

    for (const tid of touchedIds) {
      const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(tid)}"]`);
      if (row) {
        row.classList.add("block-highlight-flash");
        setTimeout(() => row.classList.remove("block-highlight-flash"), 2000);
      }
    }
    return { ok: true, appliedCount: validOpCount, missingIds: [] };
  },

  appendBlocks(newBlocks, { trigger = null } = {}) {
    if (!Array.isArray(newBlocks) || !newBlocks.length) return;
    this.syncAllEditableFromDom();
    const mapped = newBlocks.map((b) => ({ ...cloneBlock(b), id: genBlockId() }));
    const replaceSingleEmpty =
      this.blocks.length === 1 &&
      this.blocks[0].type === "paragraph" &&
      (this.blocks[0].content || "").trim() === "";
    this.withSpliceUndo(
      replaceSingleEmpty ? 0 : this.blocks.length,
      replaceSingleEmpty ? 1 : 0,
      () => {
        if (replaceSingleEmpty) this.blocks = mapped;
        else this.blocks.push(...mapped);
      }
    );
    this.render(mapped[mapped.length - 1].id, "end");
    this.onDirty(trigger);
  },

  turnBlockInto(idx, type, level = 1) {
    this.syncAllEditableFromDom();
    const old = this.blocks[idx];
    if (!old) return;
    if (type === "table" && old.type === "table") return;
    this.withBlockUndo(old.id, () => {
      this.collapsedIds.delete(old.id);
      const styleBase = {};
      if (isValidColorName(old.color)) styleBase.color = old.color;
      if (isValidColorName(old.bg)) styleBase.bg = old.bg;
      if (old.block_id) styleBase.block_id = old.block_id;
      const rawFallback =
        old.type === "table"
          ? serializeTableFallbackText(old)
          : old.type === "frontmatter" || old.type === "raw_markdown"
            ? old.raw || ""
            : old.content || "";
      const fallbackText =
        old.type === "paragraph" ? stripBlockTriggerPrefix(rawFallback, type) : rawFallback;
      if (type === "paragraph") {
        this.blocks[idx] = { id: old.id, ...styleBase, type: "paragraph", content: fallbackText };
      } else if (type === "heading") {
        this.blocks[idx] = {
          id: old.id,
          ...styleBase,
          type: "heading",
          level: Math.min(5, Math.max(1, Number(level) || 1)),
          content: fallbackText,
        };
      } else if (
        type === "bullet_list" ||
        type === "numbered_list" ||
        type === "quote"
      ) {
        const keepIndent =
          (type === "bullet_list" || type === "numbered_list") && (Number(old.indent) || 0) > 0
            ? { indent: Number(old.indent) }
            : {};
        this.blocks[idx] = { id: old.id, ...styleBase, ...keepIndent, type, content: fallbackText };
      } else if (type === "callout") {
        const hasTag = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test(fallbackText.trimStart());
        const calloutContent = hasTag
          ? fallbackText
          : `[!NOTE]\n${fallbackText || ""}`.trimEnd();
        this.blocks[idx] = { id: old.id, ...styleBase, type: "quote", content: calloutContent };
      } else if (type === "todo") {
        const keepIndent = (Number(old.indent) || 0) > 0 ? { indent: Number(old.indent) } : {};
        this.blocks[idx] = {
          id: old.id,
          ...styleBase,
          ...keepIndent,
          type: "todo",
          checked: Boolean(old.checked),
          content: fallbackText,
        };
      } else if (type === "divider") {
        this.blocks[idx] = { id: old.id, ...styleBase, type: "divider" };
      } else if (type === "raw_markdown") {
        this.blocks[idx] = {
          id: old.id,
          ...(old.block_id ? { block_id: old.block_id } : {}),
          type: "raw_markdown",
          raw: fallbackText,
        };
      } else if (type === "math") {
        this.blocks[idx] = {
          id: old.id,
          ...styleBase,
          type: "math",
          content: fallbackText.replace(/^\$\$\s*|\s*\$\$$/g, ""),
        };
        this.editingMathIds.add(old.id);
      } else if (type === "code") {
        let codeLang = old.language || "";
        let codeContent = fallbackText;
        if (old.type === "paragraph") {
          const fenceMatch = rawFallback.trim().match(/^```([a-zA-Z0-9_+-]*)\s*$/);
          if (fenceMatch) {
            if (!codeLang && fenceMatch[1]) codeLang = fenceMatch[1];
            codeContent = "";
          }
        }
        this.blocks[idx] = {
          id: old.id,
          ...styleBase,
          type: "code",
          language: codeLang,
          content: codeContent,
        };
      } else if (type === "table") {
        const parsed = tryParseMarkdownTable(fallbackText.trim());
        if (parsed) {
          const norm = normalizeTableData(parsed.rows, parsed.alignments);
          this.blocks[idx] = { id: old.id, ...styleBase, type: "table", ...norm };
        } else {
          const tbl = createEmptyTableBlock(old.id, 3, 2);
          if (fallbackText.trim()) tbl.rows[0][0] = fallbackText.trim();
          this.blocks[idx] = { ...tbl, ...styleBase };
        }
      }
    });
    this.render(old.id, type === "table" ? { row: 0, col: 0, atEnd: false } : "end");
    this.onDirty();
  },
};
