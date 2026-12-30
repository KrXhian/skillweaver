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
  parseCalloutContent,
  replaceBrOutsideCode,
  stripBlockTriggerPrefix,
  stripCalloutPrefix,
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
  let hasUnknown = false;
  let replaceCount = 0;
  let totalInsertedBlocks = 0;
  const touchedTargets = new Set();

  const validOps = new Set(["replace", "insert_after", "insert_before", "append", "delete"]);
  for (const op of ops) {
    if (!op || typeof op.op !== "string") continue;
    if (op._unknown || !validOps.has(op.op)) {
      validOpCount += 1;
      hasUnknown = true;
      continue;
    }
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
    } else if (op.op === "insert_after" || op.op === "insert_before" || op.op === "append") {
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
    hasUnknown ||
    validOpCount > 1 ||
    hasDelete ||
    touchedTargets.size > 1 ||
    totalInsertedBlocks > 1 ||
    wholeNoteRewrite;
  return { validOpCount, isBulk };
}

export const editorSlashMethods = {
  openSlashMenu(blockId, editableEl, query) {
    if (this._guardReadOnly?.()) return;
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
      } else if (item.id === "callout") {
        this.blocks[blockIdx] = { id: blockId, type: "quote", content: "[!NOTE]" };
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
    let clean = String(idOrAnchorId).trim();
    if (clean.startsWith("[") && clean.endsWith("]")) {
      clean = clean.slice(1, -1).trim();
    }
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
    if (this._guardReadOnly?.("Read Mode is on. Frobbly cannot edit this note until you turn Read Mode off.")) {
      return { ok: false, blocked: true, appliedCount: 0, missingIds: [] };
    }
    if (!Array.isArray(ops) || !ops.length) {
      return { ok: false, appliedCount: 0, missingIds: [], error: "No edit operations provided." };
    }
    this.syncAllEditableFromDom();
    const blocksBefore = this.blocks.slice();

    const stripBrackets = (raw) => {
      let s = String(raw ?? "").trim();
      if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1).trim();
      return s;
    };
    const compareText = (b) => {
      if (!b) return "";
      if (b.type === "frontmatter" || b.type === "raw_markdown") return String(b.raw || "");
      if (b.type === "table") {
        return (Array.isArray(b.rows) ? b.rows : []).map((r) => (Array.isArray(r) ? r.join(" | ") : "")).join("\n");
      }
      if (b.type === "divider") return "---";
      if (b.type === "image") return String(b.alt || "");
      return String(b.content || "");
    };
    const resolveIn = (arr, rawId, originalText) => {
      const clean = stripBrackets(rawId);
      const stripped = clean.startsWith("^") ? clean.slice(1) : clean;
      const byId = clean
        ? arr.findIndex((b) => b && (b.id === clean || (b.block_id && b.block_id === stripped)))
        : -1;
      if (typeof originalText === "string" && originalText.length > 0) {
        const wt = originalText.trim();
        if (byId !== -1) {
          const actual = compareText(arr[byId]);
          if (actual === originalText || (wt && actual.trim() === wt)) {
            return { idx: byId };
          }
        }
        const exact = [];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] && compareText(arr[i]) === originalText) exact.push(i);
        }
        if (exact.length === 1) return { idx: exact[0] };
        if (exact.length > 1) return { idx: -1, reason: `target "${rawId || originalText}" is ambiguous (${exact.length} matches)` };
        if (wt) {
          const trimmed = [];
          for (let i = 0; i < arr.length; i++) {
            if (arr[i] && compareText(arr[i]).trim() === wt) trimmed.push(i);
          }
          if (trimmed.length === 1) return { idx: trimmed[0] };
          if (trimmed.length > 1) return { idx: -1, reason: `target "${rawId || wt}" is ambiguous (${trimmed.length} matches)` };
        }
        return { idx: -1, reason: `line "${wt}" was not found at ${rawId || "(no id)"}` };
      }
      if (byId === -1) return { idx: -1, reason: String(rawId || "(missing id)") };
      return { idx: byId };
    };

    const allowedOps = new Set(["replace", "insert_after", "insert_before", "append", "delete"]);
    const sim = this.blocks.map((b) => ({ ...b }));
    const simAfterCounts = new Map();
    const missingIds = [];
    const invalidOps = [];
    let validOpCount = 0;
    const resolvedTargets = [];

    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      if (!op || typeof op.op !== "string") {
        invalidOps.push("(missing op)");
        resolvedTargets.push(null);
        continue;
      }
      if (op._unknown || !allowedOps.has(op.op)) {
        invalidOps.push(op.op);
        resolvedTargets.push(null);
        continue;
      }
      const origText =
        typeof op.original_text === "string"
          ? op.original_text
          : typeof op.expected_text === "string"
            ? op.expected_text
            : undefined;
      if (op.op === "replace") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block && typeof op.block === "object" ? [op.block] : [];
        if (!list.length) {
          invalidOps.push("replace (missing block)");
          resolvedTargets.push(null);
          continue;
        }
        const r = resolveIn(sim, op.block_id, origText);
        if (r.idx === -1) {
          missingIds.push(r.reason);
          resolvedTargets.push(null);
        } else {
          resolvedTargets.push({ anchorId: sim[r.idx].id });
          const placeholders = list.map((b, k) => ({ id: k === 0 ? sim[r.idx].id : null, type: b?.type || "paragraph", content: "" }));
          sim.splice(r.idx, 1, ...placeholders);
          validOpCount += 1;
        }
      } else if (op.op === "insert_after" || op.op === "insert_before") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) {
          resolvedTargets.push(null);
          continue;
        }
        const r = resolveIn(sim, op.block_id, origText);
        if (r.idx === -1) {
          missingIds.push(r.reason);
          resolvedTargets.push(null);
        } else {
          const anchorId = sim[r.idx].id;
          const prevOffset = op.op === "insert_after" ? simAfterCounts.get(anchorId) || 0 : 0;
          const insertPos = op.op === "insert_after" ? r.idx + 1 + prevOffset : r.idx;
          const placeholders = list.map(() => ({ id: null, type: "paragraph", content: "" }));
          sim.splice(insertPos, 0, ...placeholders);
          if (op.op === "insert_after") {
            simAfterCounts.set(anchorId, prevOffset + list.length);
          }
          resolvedTargets.push({ anchorId });
          validOpCount += 1;
        }
      } else if (op.op === "append") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) {
          resolvedTargets.push(null);
          continue;
        }
        for (let i = 0; i < list.length; i++) {
          sim.push({ id: null, type: "paragraph", content: "" });
        }
        resolvedTargets.push({ append: true });
        validOpCount += 1;
      } else if (op.op === "delete") {
        const r = resolveIn(sim, op.block_id, origText);
        if (r.idx === -1) {
          missingIds.push(r.reason);
          resolvedTargets.push(null);
        } else {
          resolvedTargets.push({ anchorId: sim[r.idx].id });
          sim.splice(r.idx, 1);
          validOpCount += 1;
        }
      }
    }

    if (invalidOps.length > 0) {
      return {
        ok: false,
        appliedCount: 0,
        missingIds,
        error: `Could not apply edits: unsupported action(s) ${invalidOps.join(", ")}. Nothing was changed.`,
      };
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
    const afterCounts = new Map();
    for (let oi = 0; oi < ops.length; oi++) {
      const op = ops[oi];
      const meta = resolvedTargets[oi];
      if (!op || !meta) continue;
      if (op.op === "replace") {
        const idx = this.blocks.findIndex((b) => b.id === meta.anchorId);
        if (idx === -1) continue;
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        const prev = this.blocks[idx];
        const buildReplaced = (raw, preserveMeta) => {
          let effectiveBlock = raw;
          if (preserveMeta && (op._preserveTargetType || !raw.type)) {
            effectiveBlock = {
              ...raw,
              type: prev.type,
              ...(prev.type === "heading" && raw.level === undefined ? { level: prev.level } : {}),
              ...(prev.type === "todo" && raw.checked === undefined ? { checked: prev.checked } : {}),
              ...(prev.type === "code" && raw.language === undefined ? { language: prev.language } : {}),
              ...(prev.type === "numbered_list" && raw.start === undefined && prev.start
                ? { start: prev.start }
                : {}),
            };
          }
          return this.normalizeAiBlockPayload(
            effectiveBlock,
            preserveMeta ? prev.id : null,
            preserveMeta ? prev.block_id : null,
            preserveMeta
              ? { color: prev.color, bg: prev.bg, indent: prev.indent, outdent: prev.outdent }
              : null
          );
        };
        if (list.length === 1) {
          const nextBlock = buildReplaced(list[0], true);
          patchOps.push({
            kind: "block",
            id: prev.id,
            before: cloneBlock(prev),
            after: cloneBlock(nextBlock),
          });
          this.blocks[idx] = nextBlock;
          touchedIds.push(prev.id);
        } else {
          const created = list.map((b, k) => buildReplaced(b, k === 0));
          this.blocks.splice(idx, 1, ...created);
          patchOps.push({
            kind: "splice",
            index: idx,
            removed: [cloneBlock(prev)],
            inserted: created.map((b) => cloneBlock(b)),
          });
          created.forEach((b) => touchedIds.push(b.id));
        }
      } else if (op.op === "insert_after" || op.op === "insert_before") {
        const list = Array.isArray(op.blocks) ? op.blocks : op.block ? [op.block] : [];
        if (!list.length) continue;
        const idx = this.blocks.findIndex((b) => b.id === meta.anchorId);
        if (idx === -1) continue;
        const prevOffset = op.op === "insert_after" ? afterCounts.get(meta.anchorId) || 0 : 0;
        const insertPos = op.op === "insert_after" ? idx + 1 + prevOffset : idx;
        const created = list.map((b) => this.normalizeAiBlockPayload(b));
        this.blocks.splice(insertPos, 0, ...created);
        if (op.op === "insert_after") {
          afterCounts.set(meta.anchorId, prevOffset + created.length);
        }
        patchOps.push({
          kind: "splice",
          index: insertPos,
          removed: [],
          inserted: created.map((b) => cloneBlock(b)),
        });
        created.forEach((b) => touchedIds.push(b.id));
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
        const idx = this.blocks.findIndex((b) => b.id === meta.anchorId);
        if (idx === -1) continue;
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
    if (this._guardReadOnly?.("Read Mode is on. Frobbly cannot edit this note until you turn Read Mode off.")) {
      return false;
    }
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
    if (this._guardReadOnly?.()) return;
    this.syncAllEditableFromDom();
    const old = this.blocks[idx];
    if (!old) return;
    if (type === "table" && old.type === "table") return;
    if (type === "callout" && parseCalloutContent(old.content) && old.type === "quote") return;
    if (type === "divider") {
      const rawFallback =
        old.type === "table"
          ? serializeTableFallbackText(old)
          : old.type === "frontmatter" || old.type === "raw_markdown"
            ? old.raw || ""
            : old.content || "";
      const fallbackText =
        old.type === "paragraph" ? stripBlockTriggerPrefix(rawFallback, type) : rawFallback;
      const hasContent =
        old.type === "table" || old.type === "image" || fallbackText.trim().length > 0;
      if (hasContent) {
        const dividerBlock = { id: genBlockId(), type: "divider" };
        this.withSpliceUndo(idx + 1, 0, () => {
          this.blocks.splice(idx + 1, 0, dividerBlock);
        });
        this.render(old.id, "end");
        this.onDirty();
        return;
      }
    }
    this.withBlockUndo(old.id, () => {
      this.collapsedIds.delete(old.id);
      const styleBase = {};
      if (isValidColorName(old.color)) styleBase.color = old.color;
      if (isValidColorName(old.bg)) styleBase.bg = old.bg;
      if (old.block_id) styleBase.block_id = old.block_id;
      const rawBase =
        old.type === "table"
          ? serializeTableFallbackText(old)
          : old.type === "frontmatter" || old.type === "raw_markdown"
            ? old.raw || ""
            : old.content || "";
      const rawFallback =
        old.type === "quote" && type !== "callout" ? stripCalloutPrefix(rawBase) : rawBase;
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
        const calloutContent = parseCalloutContent(fallbackText)
          ? fallbackText
          : fallbackText
            ? `[!NOTE]\n${fallbackText}`
            : "[!NOTE]";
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

  turnBlocksInto(blockIds, type, level = 1) {
    if (this._guardReadOnly?.()) return;
    this.syncAllEditableFromDom();
    const idSet = new Set((blockIds || []).filter(Boolean));
    const indices = [];
    for (let i = 0; i < this.blocks.length; i++) {
      if (idSet.has(this.blocks[i].id)) indices.push(i);
    }
    if (!indices.length) return;
    if (indices.length === 1) {
      this.turnBlockInto(indices[0], type, level);
      return;
    }

    const sel0 = this.captureSelState();
    const patchOps = [];
    const nextSelectedIds = [];
    const targetLevel = Math.min(5, Math.max(1, Number(level) || 1));

    // Iterate from last to first so divider insertions do not shift earlier indices.
    for (let k = indices.length - 1; k >= 0; k--) {
      const idx = indices[k];
      const old = this.blocks[idx];
      if (!old) continue;
      if (old.type === "frontmatter" || old.type === "image") {
        nextSelectedIds.push(old.id);
        continue;
      }
      if (type === "table" && old.type === "table") {
        nextSelectedIds.push(old.id);
        continue;
      }
      if (type === "callout" && old.type === "quote" && parseCalloutContent(old.content)) {
        nextSelectedIds.push(old.id);
        continue;
      }

      const rawBase =
        old.type === "table"
          ? serializeTableFallbackText(old)
          : old.type === "raw_markdown"
            ? old.raw || ""
            : old.content || "";
      const rawFallback =
        old.type === "quote" && type !== "callout" ? stripCalloutPrefix(rawBase) : rawBase;
      const fallbackText =
        old.type === "paragraph" ? stripBlockTriggerPrefix(rawFallback, type) : rawFallback;

      if (type === "divider") {
        const hasContent = old.type === "table" || fallbackText.trim().length > 0;
        if (hasContent) {
          const dividerBlock = { id: genBlockId(), type: "divider" };
          this.blocks.splice(idx + 1, 0, dividerBlock);
          patchOps.push({
            kind: "splice",
            index: idx + 1,
            removed: [],
            inserted: [cloneBlock(dividerBlock)],
          });
          nextSelectedIds.push(old.id);
          continue;
        }
      }

      const styleBase = {};
      if (isValidColorName(old.color)) styleBase.color = old.color;
      if (isValidColorName(old.bg)) styleBase.bg = old.bg;
      if (old.block_id) styleBase.block_id = old.block_id;
      if (this.collapsedIds.has(old.id)) {
        this.collapsedIds.delete(old.id);
        patchOps.push({ kind: "collapse", added: [], removed: [old.id] });
      }

      let nextBlock = old;
      if (type === "paragraph") {
        nextBlock = { id: old.id, ...styleBase, type: "paragraph", content: fallbackText };
      } else if (type === "heading") {
        nextBlock = { id: old.id, ...styleBase, type: "heading", level: targetLevel, content: fallbackText };
      } else if (type === "bullet_list" || type === "numbered_list" || type === "quote") {
        const keepIndent =
          (type === "bullet_list" || type === "numbered_list") && (Number(old.indent) || 0) > 0
            ? { indent: Number(old.indent) }
            : {};
        nextBlock = { id: old.id, ...styleBase, ...keepIndent, type, content: fallbackText };
      } else if (type === "callout") {
        const calloutContent = parseCalloutContent(fallbackText)
          ? fallbackText
          : fallbackText
            ? `[!NOTE]\n${fallbackText}`
            : "[!NOTE]";
        nextBlock = { id: old.id, ...styleBase, type: "quote", content: calloutContent };
      } else if (type === "todo") {
        const keepIndent = (Number(old.indent) || 0) > 0 ? { indent: Number(old.indent) } : {};
        nextBlock = {
          id: old.id,
          ...styleBase,
          ...keepIndent,
          type: "todo",
          checked: Boolean(old.checked),
          content: fallbackText,
        };
      } else if (type === "divider") {
        nextBlock = { id: old.id, ...styleBase, type: "divider" };
      } else if (type === "code") {
        nextBlock = { id: old.id, ...styleBase, type: "code", language: old.language || "", content: fallbackText };
      } else if (type === "math") {
        nextBlock = {
          id: old.id,
          ...styleBase,
          type: "math",
          content: fallbackText.replace(/^\$\$\s*|\s*\$\$$/g, ""),
        };
      } else if (type === "table") {
        const parsed = tryParseMarkdownTable(fallbackText.trim());
        if (parsed) {
          const norm = normalizeTableData(parsed.rows, parsed.alignments);
          nextBlock = { id: old.id, ...styleBase, type: "table", ...norm };
        } else {
          const tbl = createEmptyTableBlock(old.id, 3, 2);
          if (fallbackText.trim()) tbl.rows[0][0] = fallbackText.trim();
          nextBlock = { ...tbl, ...styleBase };
        }
      }

      if (nextBlock !== old) {
        patchOps.push({
          kind: "block",
          id: old.id,
          before: cloneBlock(old),
          after: cloneBlock(nextBlock),
        });
        this.blocks[idx] = nextBlock;
      }
      nextSelectedIds.push(old.id);
    }

    if (patchOps.length === 0) return;
    this.rebuildIndexMap();
    this.recordUndoTransaction(patchOps, sel0, this.captureSelState());
    this.selectedBlockIds = new Set(nextSelectedIds);
    this.render(null);
    this.syncSelectedClasses();
    this.onDirty();
  },
};
