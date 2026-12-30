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


import {
  createInlineMathElement,
  createPageLinkElement,
  domToInlineMarkdown,
  escapeHtml,
  isValidColorName,
} from "../inline.js";
import {
  attachMathInputEnhancements,
  ensureKatexLoaded,
  hydrateMathElements,
  renderMathToHtml,
} from "../math.js";
import {
  COLOR_OPTIONS,
  LAST_COLOR_STORAGE_KEY,
  createInlineColorSpan,
  createRangeAtCharOffsets,
  genBlockId,
  getCaretOffsetInText,
  getColorDisplayLabel,
  isCalloutBlock,
  stripCalloutPrefix,
  updateInlineColorSpanAttrs,
} from "./helpers.js";
import { serializeTableFallbackText } from "./table-utils.js";

const INLINE_ATOMIC_SELECTOR = ".page-link, .sw-inline-math";
const INLINE_WRAPPER_PRUNE_SELECTOR =
  "strong, b, em, i, del, s, strike, mark, code, span.sw-inline-color";
const PENDING_MARK_ORDER = ["STRONG", "EM", "DEL", "MARK", "CODE"];
const PENDING_UNWRAP_ORDER = ["CODE", "MARK", "DEL", "EM", "STRONG"];

const INLINE_TAG_CONFIG = {
  STRONG: { matchSelector: "strong, b", tag: "strong", className: "" },
  EM: { matchSelector: "em, i", tag: "em", className: "" },
  DEL: { matchSelector: "del, s, strike", tag: "del", className: "" },
  MARK: { matchSelector: "mark", tag: "mark", className: "inline-highlight" },
  CODE: { matchSelector: "code", tag: "code", className: "inline-code", noSpell: true },
};

function getChildIndex(node) {
  let idx = 0;
  let cur = node?.previousSibling;
  while (cur) {
    idx += 1;
    cur = cur.previousSibling;
  }
  return idx;
}

function getAtomicAncestor(editable, node) {
  const el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  if (!el || el === editable) return null;
  const atomic = el.closest?.(INLINE_ATOMIC_SELECTOR);
  return atomic && editable.contains(atomic) && atomic !== editable ? atomic : null;
}

function expandRangeOverAtomicUnits(editable, range) {
  const next = range.cloneRange();
  const startAtomic = getAtomicAncestor(editable, next.startContainer);
  if (startAtomic) {
    next.setStartBefore(startAtomic);
  } else if (next.startContainer.nodeType === Node.ELEMENT_NODE) {
    const child = next.startContainer.childNodes[next.startOffset];
    const childAtomic = child ? getAtomicAncestor(editable, child) : null;
    if (childAtomic) next.setStartBefore(childAtomic);
  }
  const endAtomic = getAtomicAncestor(editable, next.endContainer);
  if (endAtomic) {
    next.setEndAfter(endAtomic);
  } else if (next.endContainer.nodeType === Node.ELEMENT_NODE && next.endOffset > 0) {
    const child = next.endContainer.childNodes[next.endOffset - 1];
    const childAtomic = child ? getAtomicAncestor(editable, child) : null;
    if (childAtomic) next.setEndAfter(childAtomic);
  }
  return next;
}

function getOutermostMatchingAncestor(editable, matchSelector, node) {
  let el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
  let outermost = null;
  while (el && el !== editable) {
    if (el.matches?.(matchSelector)) outermost = el;
    el = el.parentElement;
  }
  return outermost;
}

function hasMatchingAncestor(editable, matchSelector, node) {
  return Boolean(getOutermostMatchingAncestor(editable, matchSelector, node));
}

function rangeFragmentHasContent(frag) {
  if (!frag) return false;
  if (frag.querySelector?.(INLINE_ATOMIC_SELECTOR + ", br, img")) return true;
  const txt = (frag.textContent || "").replace(/\u200B/g, "");
  return txt.length > 0;
}

function hasContentBeforeIn(root, container, offset) {
  const r = document.createRange();
  r.setStart(root, 0);
  r.setEnd(container, offset);
  return rangeFragmentHasContent(r.cloneContents());
}

function hasContentAfterIn(root, container, offset) {
  const r = document.createRange();
  r.setStart(container, offset);
  r.setEnd(root, root.childNodes.length);
  return rangeFragmentHasContent(r.cloneContents());
}

function splitOutermostMatchingAtPoint(editable, matchSelector, container, offset) {
  const outer = getOutermostMatchingAncestor(editable, matchSelector, container);
  if (!outer) return { container, offset };
  const parent = outer.parentNode;
  if (!parent) return { container, offset };
  if (!hasContentBeforeIn(outer, container, offset)) {
    return { container: parent, offset: getChildIndex(outer) };
  }
  if (!hasContentAfterIn(outer, container, offset)) {
    return { container: parent, offset: getChildIndex(outer) + 1 };
  }
  const tailRange = document.createRange();
  tailRange.setStart(container, offset);
  tailRange.setEnd(outer, outer.childNodes.length);
  const tailFrag = tailRange.extractContents();
  const rightOuter = outer.cloneNode(false);
  rightOuter.appendChild(tailFrag);
  parent.insertBefore(rightOuter, outer.nextSibling);
  return { container: parent, offset: getChildIndex(rightOuter) };
}

function unwrapMatchingInFragment(frag, matchSelector) {
  const matches = Array.from(frag.querySelectorAll(matchSelector)).reverse();
  for (const el of matches) {
    const parent = el.parentNode;
    if (!parent) continue;
    while (el.firstChild) {
      parent.insertBefore(el.firstChild, el);
    }
    parent.removeChild(el);
  }
}

function pruneEmptyInlineWrappers(root) {
  if (!root?.querySelectorAll) return;
  let removed = true;
  while (removed) {
    removed = false;
    const candidates = Array.from(root.querySelectorAll(INLINE_WRAPPER_PRUNE_SELECTOR));
    for (const el of candidates) {
      if (el.matches?.(INLINE_ATOMIC_SELECTOR)) continue;
      if (el.querySelector?.("br, img, " + INLINE_ATOMIC_SELECTOR)) continue;
      const txt = el.textContent || "";
      if (txt.length === 0) {
        el.parentNode?.removeChild(el);
        removed = true;
      }
    }
  }
}

function isNodeInsideRange(range, node) {
  const nodeRange = document.createRange();
  nodeRange.selectNode(node);
  return (
    range.compareBoundaryPoints(Range.END_TO_START, nodeRange) < 0 &&
    range.compareBoundaryPoints(Range.START_TO_END, nodeRange) > 0
  );
}

function isRangeFullyCoveredByTag(editable, range, matchSelector) {
  let nonWsCount = 0;
  let nonWsAllCovered = true;
  let wsCount = 0;
  let wsAllCovered = true;

  const walker = document.createTreeWalker(
    editable,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (node.matches?.(INLINE_ATOMIC_SELECTOR)) {
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        const parentAtomic = getAtomicAncestor(editable, node);
        if (parentAtomic) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  let cur = walker.nextNode();
  while (cur) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      if (isNodeInsideRange(range, cur)) {
        nonWsCount += 1;
        if (!hasMatchingAncestor(editable, matchSelector, cur)) {
          nonWsAllCovered = false;
          break;
        }
      }
    } else if (cur.nodeType === Node.TEXT_NODE && cur.nodeValue) {
      if (isNodeInsideRange(range, cur)) {
        const start = cur === range.startContainer ? range.startOffset : 0;
        const end = cur === range.endContainer ? range.endOffset : cur.nodeValue.length;
        const slice = cur.nodeValue.slice(start, end).replace(/\u200B/g, "");
        if (slice.length > 0) {
          const covered = hasMatchingAncestor(editable, matchSelector, cur);
          if (/^[\s\u00A0]+$/.test(slice)) {
            wsCount += 1;
            if (!covered) wsAllCovered = false;
          } else {
            nonWsCount += 1;
            if (!covered) {
              nonWsAllCovered = false;
              break;
            }
          }
        }
      }
    }
    cur = walker.nextNode();
  }

  if (nonWsCount > 0) return nonWsAllCovered;
  return wsCount > 0 && wsAllCovered;
}

function trimBoundaryWhitespaceFromFragment(frag) {
  let leadingWs = null;
  let trailingWs = null;
  const first = frag?.firstChild;
  if (first?.nodeType === Node.TEXT_NODE && first.nodeValue) {
    const m = first.nodeValue.match(/^([\s\u00A0]+)([\s\S]*)$/);
    if (m) {
      leadingWs = document.createTextNode(m[1]);
      if (m[2].length > 0) {
        first.nodeValue = m[2];
      } else {
        frag.removeChild(first);
      }
    }
  }
  const last = frag?.lastChild;
  if (last?.nodeType === Node.TEXT_NODE && last.nodeValue) {
    const m = last.nodeValue.match(/^([\s\S]*?)([\s\u00A0]+)$/);
    if (m && m[2]) {
      trailingWs = document.createTextNode(m[2]);
      if (m[1].length > 0) {
        last.nodeValue = m[1];
      } else {
        frag.removeChild(last);
      }
    }
  }
  return { leadingWs, trailingWs };
}

function mergeAdjacentEquivalentTag(wrapper, cfg) {
  if (!wrapper?.parentNode) return;
  const isSame = (node) =>
    node?.nodeType === Node.ELEMENT_NODE &&
    node.matches?.(cfg.matchSelector) &&
    (node.className || "") === (cfg.className || "");
  const isWsText = (node) =>
    node?.nodeType === Node.TEXT_NODE && /^[\s\u00A0]+$/.test(node.nodeValue || "");

  // Left merge (same parent only)
  const prev = wrapper.previousSibling;
  if (isSame(prev)) {
    while (prev.lastChild) {
      wrapper.insertBefore(prev.lastChild, wrapper.firstChild);
    }
    prev.parentNode?.removeChild(prev);
  } else if (isWsText(prev) && isSame(prev.previousSibling)) {
    const prevEl = prev.previousSibling;
    wrapper.insertBefore(prev, wrapper.firstChild);
    while (prevEl.lastChild) {
      wrapper.insertBefore(prevEl.lastChild, wrapper.firstChild);
    }
    prevEl.parentNode?.removeChild(prevEl);
  }

  // Right merge (same parent only)
  const next = wrapper.nextSibling;
  if (isSame(next)) {
    while (next.firstChild) {
      wrapper.appendChild(next.firstChild);
    }
    next.parentNode?.removeChild(next);
  } else if (isWsText(next) && isSame(next.nextSibling)) {
    const nextEl = next.nextSibling;
    wrapper.appendChild(next);
    while (nextEl.firstChild) {
      wrapper.appendChild(nextEl.firstChild);
    }
    nextEl.parentNode?.removeChild(nextEl);
  }
}

function createInlineTagElement(tagName) {
  const cfg = INLINE_TAG_CONFIG[tagName];
  const el = document.createElement(cfg.tag);
  if (cfg.className) el.className = cfg.className;
  if (cfg.noSpell) {
    el.spellcheck = false;
    el.setAttribute("spellcheck", "false");
  }
  return el;
}

function selectInsertedNodes(sel, insertedNodes) {
  const nodes = insertedNodes.filter((n) => n && n.isConnected);
  if (!nodes.length) return;
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const nextRange = document.createRange();
  if (first.nodeType === Node.TEXT_NODE) {
    nextRange.setStart(first, 0);
  } else {
    nextRange.setStartBefore(first);
  }
  if (last.nodeType === Node.TEXT_NODE) {
    nextRange.setEnd(last, last.length);
  } else {
    nextRange.setEndAfter(last);
  }
  sel.removeAllRanges();
  sel.addRange(nextRange);
}

/**
 * Selection toolbar, sticky formatting bar, color popover, and inline math popover methods.
 */
export const editorFormatBarMethods = {
  _getCollapsedDomMarks(editable, range) {
    const marks = { STRONG: false, EM: false, DEL: false, MARK: false, CODE: false };
    let el =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    while (el && el !== editable) {
      const tag = el.tagName?.toUpperCase();
      if (tag === "STRONG" || tag === "B") marks.STRONG = true;
      else if (tag === "EM" || tag === "I") marks.EM = true;
      else if (tag === "DEL" || tag === "S" || tag === "STRIKE") marks.DEL = true;
      else if (tag === "MARK") marks.MARK = true;
      else if (tag === "CODE") marks.CODE = true;
      el = el.parentElement;
    }
    return marks;
  },

  _isPendingMarksValid(editable, range) {
    const p = this._pendingInlineMarks;
    if (!p || p.editable !== editable || !range || !range.collapsed) return false;
    if (range.startContainer === p.anchorNode && range.startOffset === p.anchorOffset) {
      return true;
    }
    if (!editable.contains(p.anchorNode)) return false;
    return getCaretOffsetInText(editable) === p.charOffset;
  },

  _clearPendingInlineMarks({ syncBar = false } = {}) {
    if (!this._pendingInlineMarks) return;
    this._pendingInlineMarks = null;
    if (syncBar) this.syncFormatBarState();
  },

  _togglePendingInlineMark(editable, blockId, range, tagName) {
    const domMarks = this._getCollapsedDomMarks(editable, range);
    const baseMarks = this._isPendingMarksValid(editable, range)
      ? { ...this._pendingInlineMarks.marks }
      : { ...domMarks };
    baseMarks[tagName] = !baseMarks[tagName];
    const matchesDom = PENDING_MARK_ORDER.every((k) => Boolean(baseMarks[k]) === Boolean(domMarks[k]));
    if (matchesDom) {
      this._pendingInlineMarks = null;
    } else {
      this._pendingInlineMarks = {
        editable,
        blockId,
        anchorNode: range.startContainer,
        anchorOffset: range.startOffset,
        charOffset: getCaretOffsetInText(editable),
        marks: baseMarks,
      };
    }
    this.syncFormatBarState();
  },

  _applyTargetMarksToRange(editable, range, targetMarks) {
    let workRange = expandRangeOverAtomicUnits(editable, range);
    const sel = window.getSelection();
    if (!sel) return false;

    const unwrapOne = (tagKey) => {
      const cfg = INLINE_TAG_CONFIG[tagKey];
      const endPt = splitOutermostMatchingAtPoint(
        editable,
        cfg.matchSelector,
        workRange.endContainer,
        workRange.endOffset
      );
      const endMarker = document.createComment("sw-mark-end");
      const endR = document.createRange();
      endR.setStart(endPt.container, endPt.offset);
      endR.collapse(true);
      endR.insertNode(endMarker);

      const startPt = splitOutermostMatchingAtPoint(
        editable,
        cfg.matchSelector,
        workRange.startContainer,
        workRange.startOffset
      );
      const startMarker = document.createComment("sw-mark-start");
      const startR = document.createRange();
      startR.setStart(startPt.container, startPt.offset);
      startR.collapse(true);
      startR.insertNode(startMarker);

      const spanR = document.createRange();
      spanR.setStartAfter(startMarker);
      spanR.setEndBefore(endMarker);
      const frag = spanR.extractContents();
      unwrapMatchingInFragment(frag, cfg.matchSelector);
      const inserted = Array.from(frag.childNodes);
      startMarker.parentNode?.removeChild(startMarker);
      if (inserted.length) {
        endMarker.parentNode?.insertBefore(frag, endMarker);
        const first = inserted[0];
        const last = inserted[inserted.length - 1];
        workRange = document.createRange();
        workRange.setStartBefore(first);
        workRange.setEndAfter(last);
      }
      endMarker.parentNode?.removeChild(endMarker);
      pruneEmptyInlineWrappers(editable);
    };

    for (const tagKey of PENDING_UNWRAP_ORDER) {
      if (targetMarks[tagKey] === false) {
        const cfg = INLINE_TAG_CONFIG[tagKey];
        if (
          hasMatchingAncestor(editable, cfg.matchSelector, workRange.startContainer) ||
          hasMatchingAncestor(editable, cfg.matchSelector, workRange.endContainer) ||
          isRangeFullyCoveredByTag(editable, workRange, cfg.matchSelector)
        ) {
          unwrapOne(tagKey);
        }
      }
    }

    for (const tagKey of PENDING_MARK_ORDER) {
      if (targetMarks[tagKey] === true) {
        const cfg = INLINE_TAG_CONFIG[tagKey];
        if (isRangeFullyCoveredByTag(editable, workRange, cfg.matchSelector)) continue;
        const frag = workRange.extractContents();
        if (tagKey === "CODE") {
          const temp = document.createElement("div");
          temp.appendChild(frag);
          const literalMd = domToInlineMarkdown(temp);
          if (!literalMd) continue;
          const wrapper = createInlineTagElement("CODE");
          wrapper.textContent = literalMd;
          workRange.insertNode(wrapper);
          workRange = document.createRange();
          workRange.selectNode(wrapper);
        } else {
          unwrapMatchingInFragment(frag, cfg.matchSelector);
          const wrapper = createInlineTagElement(tagKey);
          wrapper.appendChild(frag);
          workRange.insertNode(wrapper);
          workRange = document.createRange();
          workRange.selectNode(wrapper);
        }
        pruneEmptyInlineWrappers(editable);
      }
    }

    const endCaret = document.createRange();
    endCaret.setStart(workRange.endContainer, workRange.endOffset);
    endCaret.collapse(true);
    sel.removeAllRanges();
    sel.addRange(endCaret);
    return true;
  },

  _insertTextWithTargetMarks(editable, range, text, targetMarks) {
    let pt = { container: range.startContainer, offset: range.startOffset };
    for (const tagKey of PENDING_UNWRAP_ORDER) {
      if (targetMarks[tagKey] === false) {
        const cfg = INLINE_TAG_CONFIG[tagKey];
        if (hasMatchingAncestor(editable, cfg.matchSelector, pt.container)) {
          pt = splitOutermostMatchingAtPoint(editable, cfg.matchSelector, pt.container, pt.offset);
        }
      }
    }

    const textNode = document.createTextNode(text);
    let payload = textNode;
    for (let i = PENDING_MARK_ORDER.length - 1; i >= 0; i -= 1) {
      const tagKey = PENDING_MARK_ORDER[i];
      if (!targetMarks[tagKey]) continue;
      const cfg = INLINE_TAG_CONFIG[tagKey];
      if (hasMatchingAncestor(editable, cfg.matchSelector, pt.container)) continue;
      const wrapper = createInlineTagElement(tagKey);
      wrapper.appendChild(payload);
      payload = wrapper;
    }

    const insertRange = document.createRange();
    insertRange.setStart(pt.container, pt.offset);
    insertRange.collapse(true);
    insertRange.insertNode(payload);
    pruneEmptyInlineWrappers(editable);

    const sel = window.getSelection();
    if (sel) {
      const nextCaret = document.createRange();
      nextCaret.setStart(textNode, textNode.length);
      nextCaret.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextCaret);
    }
    return textNode;
  },

  _handlePendingMarksBeforeInput(editable, blockId, e) {
    const pending = this._pendingInlineMarks;
    if (!pending || pending.editable !== editable) return false;
    if (e?.isComposing) return false;
    const inputType = String(e?.inputType || "");
    if (inputType !== "insertText" && inputType !== "insertReplacementText") return false;
    const insertStr = typeof e?.data === "string" ? e.data : "";
    if (!insertStr) return false;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) {
      this._clearPendingInlineMarks({ syncBar: true });
      return false;
    }
    const range = sel.getRangeAt(0);
    if (!this._isPendingMarksValid(editable, range)) {
      this._clearPendingInlineMarks({ syncBar: true });
      return false;
    }

    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) {
      this._clearPendingInlineMarks();
      return false;
    }
    const block = this.blocks[idx];
    const isTableCell = editable.classList?.contains("table-cell-editable");
    const rowIdx = isTableCell ? Number(editable.dataset.row) : -1;
    const colIdx = isTableCell ? Number(editable.dataset.col) : -1;
    const prevValue = isTableCell
      ? (block?.rows?.[rowIdx]?.[colIdx] ?? "")
      : String(block?.content ?? "");
    const beforeSel = this.captureSelState();

    e.preventDefault();
    this._applyingPendingMarks = true;
    try {
      this._pendingInlineMarks = null;
      if (editable._swGiantChunks) {
        if (editable._swGiantChunks.dirty) this._flushGiantChunkContent(editable, block);
        this._invalidateGiantChunkState(editable);
      }
      this._insertTextWithTargetMarks(editable, range, insertStr, pending.marks);
      this.syncEditableElToBlock(editable, idx);
      if (isTableCell) {
        const nextCell = this.blocks[idx]?.rows?.[rowIdx]?.[colIdx] ?? "";
        this.recordTableCellUndo(blockId, rowIdx, colIdx, prevValue, nextCell, { coalesce: true });
      } else {
        const nextContent = String(this.blocks[idx]?.content ?? "");
        this._syncGiantBlockClass(editable, nextContent);
        this.recordTextUndo(blockId, "content", prevValue, nextContent, {
          coalesce: true,
          beforeSel,
        });
      }
      if (this.linkAutocomplete?.active || insertStr.includes("@")) {
        this.linkAutocomplete.inspectCaret(editable);
      }
      this.onDirty("auto", {
        blockId,
        structural: false,
        headingChanged: !isTableCell && block?.type === "heading",
      });
      this.syncFormatBarState();
    } finally {
      this._applyingPendingMarks = false;
    }
    return true;
  },

  toggleInlineTag(tagName) {
    if (this._guardReadOnly?.()) return;
    const cfg = INLINE_TAG_CONFIG[tagName];
    if (!cfg) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const rawRange = sel.getRangeAt(0);
    const editable = (
      rawRange.startContainer.nodeType === Node.ELEMENT_NODE
        ? rawRange.startContainer
        : rawRange.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !editable.contains(rawRange.endContainer)) return;

    const row = editable.closest?.(".block-row");
    const idx = row?.dataset?.id ? this.indexOfBlockId(row.dataset.id) : -1;
    const blockId = idx !== -1 ? this.blocks[idx]?.id : row?.dataset?.id;

    if (rawRange.collapsed) {
      this._togglePendingInlineMark(editable, blockId, rawRange, tagName);
      return;
    }

    this._pendingInlineMarks = null;
    const range = expandRangeOverAtomicUnits(editable, rawRange);
    const allCovered = isRangeFullyCoveredByTag(editable, range, cfg.matchSelector);

    const applyToggleDom = () => {
      if (editable._swGiantChunks) {
        if (editable._swGiantChunks.dirty) {
          this._flushGiantChunkContent(editable, idx !== -1 ? this.blocks[idx] : undefined);
        }
        this._invalidateGiantChunkState(editable);
      }

      if (allCovered) {
        const endPt = splitOutermostMatchingAtPoint(
          editable,
          cfg.matchSelector,
          range.endContainer,
          range.endOffset
        );
        const endMarker = document.createComment("sw-toggle-end");
        const endR = document.createRange();
        endR.setStart(endPt.container, endPt.offset);
        endR.collapse(true);
        endR.insertNode(endMarker);

        const startPt = splitOutermostMatchingAtPoint(
          editable,
          cfg.matchSelector,
          range.startContainer,
          range.startOffset
        );
        const startMarker = document.createComment("sw-toggle-start");
        const startR = document.createRange();
        startR.setStart(startPt.container, startPt.offset);
        startR.collapse(true);
        startR.insertNode(startMarker);

        const workRange = document.createRange();
        workRange.setStartAfter(startMarker);
        workRange.setEndBefore(endMarker);
        const frag = workRange.extractContents();
        unwrapMatchingInFragment(frag, cfg.matchSelector);
        const insertedNodes = Array.from(frag.childNodes);
        if (!insertedNodes.length) {
          startMarker.parentNode?.removeChild(startMarker);
          endMarker.parentNode?.removeChild(endMarker);
          return false;
        }
        startMarker.parentNode?.removeChild(startMarker);
        endMarker.parentNode?.insertBefore(frag, endMarker);
        endMarker.parentNode?.removeChild(endMarker);
        pruneEmptyInlineWrappers(editable);
        selectInsertedNodes(sel, insertedNodes);
      } else {
        const frag = range.extractContents();
        if (tagName === "CODE") {
          const temp = document.createElement("div");
          temp.appendChild(frag);
          const literalMd = domToInlineMarkdown(temp);
          if (!literalMd) return false;
          const wrapper = createInlineTagElement("CODE");
          wrapper.textContent = literalMd;
          range.insertNode(wrapper);
          pruneEmptyInlineWrappers(editable);
          const nextRange = document.createRange();
          nextRange.selectNodeContents(wrapper);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        } else {
          unwrapMatchingInFragment(frag, cfg.matchSelector);
          const { leadingWs, trailingWs } = trimBoundaryWhitespaceFromFragment(frag);
          if (!rangeFragmentHasContent(frag)) {
            if (leadingWs || trailingWs) {
              const restoreFrag = document.createDocumentFragment();
              if (leadingWs) restoreFrag.appendChild(leadingWs);
              if (trailingWs) restoreFrag.appendChild(trailingWs);
              range.insertNode(restoreFrag);
            }
            return false;
          }
          const origInnerNodes = Array.from(frag.childNodes);
          const wrapper = createInlineTagElement(tagName);
          wrapper.appendChild(frag);
          const insertFrag = document.createDocumentFragment();
          if (leadingWs) insertFrag.appendChild(leadingWs);
          insertFrag.appendChild(wrapper);
          if (trailingWs) insertFrag.appendChild(trailingWs);
          range.insertNode(insertFrag);
          mergeAdjacentEquivalentTag(wrapper, cfg);
          pruneEmptyInlineWrappers(editable);
          const selNodes = [leadingWs, ...origInnerNodes, trailingWs].filter(Boolean);
          selectInsertedNodes(sel, selNodes);
        }
      }

      if (
        typeof document !== "undefined" &&
        document.activeElement !== editable &&
        typeof editable.focus === "function" &&
        sel.rangeCount > 0
      ) {
        const nextRange = sel.getRangeAt(0).cloneRange();
        editable.focus({ preventScroll: true });
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }

      if (idx !== -1) this.syncEditableElToBlock(editable, idx);
      return true;
    };

    if (idx !== -1) {
      let ran = true;
      this.withBlockUndo(blockId, () => {
        ran = applyToggleDom() !== false;
      });
      if (!ran) return;
    } else if (applyToggleDom() === false) {
      return;
    }
    this.onDirty("auto", { blockId, structural: false, headingChanged: false });
    this.updateSelectionToolbar();
    this.syncFormatBarState();
  },

  updateSelectionToolbar() {
    if (this.readOnly) {
      if (this.selectionToolbarEl && !this.selectionToolbarEl.hidden) {
        this.hideSelectionToolbar();
      }
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      if (this.selectionToolbarEl && !this.selectionToolbarEl.hidden) {
        this.hideSelectionToolbar();
      }
      return;
    }
    const range = sel.getRangeAt(0);
    const editable = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !editable.contains(range.endContainer) || !range.toString().trim()) {
      this.hideSelectionToolbar();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      this.hideSelectionToolbar();
      return;
    }

    const inlineState = this.detectInlineMarksInSelection(editable, range);
    const setSelBtnState = (btn, active) => {
      if (!btn) return;
      btn.classList.toggle("active", Boolean(active));
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    };
    setSelBtnState(this.selBoldBtn, inlineState.bold);
    setSelBtnState(this.selItalicBtn, inlineState.italic);
    setSelBtnState(this.selStrikeBtn, inlineState.strike);
    setSelBtnState(this.selCodeBtn, inlineState.code);
    setSelBtnState(this.selHighlightBtn, inlineState.highlight);

    if (this.colorSelBtn) {
      if (isValidColorName(inlineState.color)) this.colorSelBtn.dataset.color = inlineState.color;
      else delete this.colorSelBtn.dataset.color;
      if (isValidColorName(inlineState.bg)) this.colorSelBtn.dataset.bg = inlineState.bg;
      else delete this.colorSelBtn.dataset.bg;
      setSelBtnState(this.colorSelBtn, Boolean(inlineState.color || inlineState.bg));
    }

    this.selectionToolbarEl.hidden = false;
    const tbRect = this.selectionToolbarEl.getBoundingClientRect();
    const left = Math.min(
      window.innerWidth - tbRect.width - 8,
      Math.max(8, rect.left + rect.width / 2 - tbRect.width / 2)
    );
    const top = Math.max(8, rect.top - tbRect.height - 8);
    this.selectionToolbarEl.style.left = `${left}px`;
    this.selectionToolbarEl.style.top = `${top}px`;
  },

  hideSelectionToolbar() {
    this.selectionToolbarEl.hidden = true;
    if (this.colorPopoverEl && !this.colorPopoverEl.hidden && this.colorPopoverEl.dataset.mode === "inline") {
      this.closeColorPopover();
    }
  },

  recordLastUsedColor(kind, value) {
    if (!isValidColorName(value)) return;
    this.lastUsedColor = { kind, value };
    try {
      localStorage.setItem(LAST_COLOR_STORAGE_KEY, JSON.stringify(this.lastUsedColor));
    } catch {
      // Ignore storage error
    }
  },

  openColorPopover({
    mode,
    anchorRect,
    sideFlyout = false,
    activeColor = "",
    activeBg = "",
    onPick,
  }) {
    clearTimeout(this._colorFlyoutTimer);
    if (!this.colorPopoverEl) return;

    const last = this.lastUsedColor || { kind: "bg", value: "yellow" };
    const lastLabel = getColorDisplayLabel(last.kind, last.value);
    const lastSwatch =
      last.kind === "text"
        ? `<span class="color-swatch-text" data-swatch="${escapeHtml(last.value)}">A</span>`
        : `<span class="color-swatch-bg" data-swatch="${escapeHtml(last.value)}"></span>`;

    const textItemsHtml = COLOR_OPTIONS.map((opt) => {
      const isActive = opt.id === "default" ? !activeColor : activeColor === opt.id;
      return `
        <button class="popover-item color-option-btn${isActive ? " selected" : ""}" data-kind="text" data-value="${opt.id}" type="button" role="menuitem">
          <span class="popover-item-main">
            <span class="color-swatch-text" data-swatch="${opt.id}">A</span>
            <span class="popover-item-title">${escapeHtml(opt.label)} text</span>
          </span>
          ${isActive ? '<span class="color-check" aria-hidden="true">✓</span>' : ""}
        </button>
      `;
    }).join("");

    const bgItemsHtml = COLOR_OPTIONS.map((opt) => {
      const isActive = opt.id === "default" ? !activeBg : activeBg === opt.id;
      return `
        <button class="popover-item color-option-btn${isActive ? " selected" : ""}" data-kind="bg" data-value="${opt.id}" type="button" role="menuitem">
          <span class="popover-item-main">
            <span class="color-swatch-bg" data-swatch="${opt.id}"></span>
            <span class="popover-item-title">${escapeHtml(opt.label)} background</span>
          </span>
          ${isActive ? '<span class="color-check" aria-hidden="true">✓</span>' : ""}
        </button>
      `;
    }).join("");

    this.colorPopoverEl.dataset.mode = mode || "block";
    this.colorPopoverEl.innerHTML = `
      <div class="popover-section-label">Last used</div>
      <button class="popover-item color-option-btn" data-kind="${escapeHtml(last.kind)}" data-value="${escapeHtml(last.value)}" type="button" role="menuitem">
        <span class="popover-item-main">
          ${lastSwatch}
          <span class="popover-item-title">${escapeHtml(lastLabel)}</span>
        </span>
        <span class="popover-shortcut">Ctrl+Shift+H</span>
      </button>
      <div class="popover-divider"></div>
      <div class="popover-section-label">Text color</div>
      ${textItemsHtml}
      <div class="popover-divider"></div>
      <div class="popover-section-label">Background color</div>
      ${bgItemsHtml}
    `;

    this.colorPopoverEl.hidden = false;
    this.colorPopoverEl.scrollTop = 0;

    const popRect = this.colorPopoverEl.getBoundingClientRect();
    let left;
    let top;
    if (sideFlyout && anchorRect) {
      left = anchorRect.right + 4;
      if (left + popRect.width > window.innerWidth - 8) {
        left = Math.max(8, anchorRect.left - popRect.width - 4);
      }
      top = Math.max(
        8,
        Math.min(window.innerHeight - popRect.height - 8, anchorRect.top)
      );
    } else if (anchorRect) {
      left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, anchorRect.left));
      top = anchorRect.bottom + 6;
      if (top + popRect.height > window.innerHeight - 8) {
        top = Math.max(8, anchorRect.top - popRect.height - 6);
      }
    } else {
      left = 12;
      top = 12;
    }

    this.colorPopoverEl.style.left = `${left}px`;
    this.colorPopoverEl.style.top = `${top}px`;

    this.colorPopoverEl.querySelectorAll(".color-option-btn").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const kind = btn.dataset.kind;
        const value = btn.dataset.value;
        onPick?.(kind, value);
      });
    });
  },

  closeColorPopover() {
    clearTimeout(this._colorFlyoutTimer);
    if (!this.colorPopoverEl) return;
    this.colorPopoverEl.hidden = true;
    this.colorPopoverEl.innerHTML = "";
    delete this.colorPopoverEl.dataset.mode;
  },

  applyColorToBlocks(blockIds, kind, value) {
    if (this._guardReadOnly?.()) return;
    if (!Array.isArray(blockIds) || !blockIds.length) return;
    this.syncAllEditableFromDom();
    const idSet = new Set(blockIds);
    const targets = this.blocks.filter((b) => idSet.has(b.id));
    if (!targets.length) return;

    const field = kind === "text" ? "color" : "bg";
    this.withMultiBlockUndo(
      targets.map((b) => b.id),
      () => {
        for (const b of targets) {
          if (value === "default" || !isValidColorName(value)) {
            delete b[field];
          } else {
            b[field] = value;
          }
        }
      }
    );
    if (value !== "default") {
      this.recordLastUsedColor(kind, value);
    }
    const hadMulti = this.selectedBlockIds.size > 0;
    this.render();
    if (hadMulti) {
      this.syncSelectedClasses();
    }
    this.onDirty();
  },

  getActiveInlineColorState() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return { color: "", bg: "" };
    const range = sel.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const span = startEl?.closest?.(".sw-inline-color");
    if (!span || !this.containerEl.contains(span)) return { color: "", bg: "" };
    return {
      color: isValidColorName(span.dataset.color) ? span.dataset.color : "",
      bg: isValidColorName(span.dataset.bg) ? span.dataset.bg : "",
    };
  },

  applyInlineColor(kind, value) {
    if (this._guardReadOnly?.()) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const editable = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !this.containerEl.contains(editable) || !editable.contains(range.endContainer)) {
      return false;
    }

    const idx = this.findBlockIndexByEl(editable);
    if (idx === -1) return false;

    const cleanVal = value === "default" ? "" : isValidColorName(value) ? value : "";
    if (value !== "default" && !cleanVal) return false;

    const blockId = this.blocks[idx]?.id;
    this.withBlockUndo(blockId, () => {

    const startSpan = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".sw-inline-color");
    const endSpan = (
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement
    )?.closest(".sw-inline-color");

    if (startSpan && startSpan === endSpan && editable.contains(startSpan)) {
      const origColor = isValidColorName(startSpan.dataset.color) ? startSpan.dataset.color : "";
      const origBg = isValidColorName(startSpan.dataset.bg) ? startSpan.dataset.bg : "";
      const nextColor = kind === "text" ? cleanVal : origColor;
      const nextBg = kind === "bg" ? cleanVal : origBg;

      const afterRange = document.createRange();
      afterRange.setStart(range.endContainer, range.endOffset);
      afterRange.setEnd(startSpan, startSpan.childNodes.length);
      const afterFrag = afterRange.extractContents();
      const midFrag = range.extractContents();

      const hasBefore =
        (startSpan.textContent || "").length > 0 || Boolean(startSpan.querySelector(".page-link"));
      const hasAfter =
        (afterFrag.textContent || "").length > 0 || Boolean(afterFrag.querySelector?.(".page-link"));

      let selectTargetStart = null;
      let selectTargetEnd = null;
      const parent = startSpan.parentNode;
      let insertRef = startSpan.nextSibling;

      if (hasAfter) {
        const afterSpan = createInlineColorSpan(origColor, origBg);
        afterSpan.appendChild(afterFrag);
        parent.insertBefore(afterSpan, insertRef);
        insertRef = afterSpan;
      }

      if (nextColor || nextBg) {
        const midSpan = createInlineColorSpan(nextColor, nextBg);
        midSpan.appendChild(midFrag);
        parent.insertBefore(midSpan, insertRef);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(midSpan);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        selectTargetStart = midFrag.firstChild;
        selectTargetEnd = midFrag.lastChild;
        parent.insertBefore(midFrag, insertRef);
        if (selectTargetStart && selectTargetEnd) {
          const nextRange = document.createRange();
          nextRange.setStartBefore(selectTargetStart);
          nextRange.setEndAfter(selectTargetEnd);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }

      if (!hasBefore) {
        startSpan.remove();
      }
    } else {
      const frag = range.extractContents();
      frag.querySelectorAll(".sw-inline-color").forEach((sp) => {
        const curC = kind === "text" ? "" : sp.dataset.color || "";
        const curB = kind === "bg" ? "" : sp.dataset.bg || "";
        if (!curC && !curB) {
          sp.replaceWith(...Array.from(sp.childNodes));
        } else {
          updateInlineColorSpanAttrs(sp, curC, curB);
        }
      });

      if (cleanVal) {
        const wrapper = createInlineColorSpan(
          kind === "text" ? cleanVal : "",
          kind === "bg" ? cleanVal : ""
        );
        wrapper.appendChild(frag);
        range.insertNode(wrapper);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(wrapper);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        const first = frag.firstChild;
        const last = frag.lastChild;
        range.insertNode(frag);
        if (first && last) {
          const nextRange = document.createRange();
          nextRange.setStartBefore(first);
          nextRange.setEndAfter(last);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }
    }

    if (cleanVal) {
      this.recordLastUsedColor(kind, cleanVal);
    }
    this.syncEditableElToBlock(editable, idx);
    });
    this.onDirty("auto", { blockId, structural: false, headingChanged: false });
    this.updateSelectionToolbar();
    this.scheduleFormatBarSync();
    return true;
  },

  applyLastUsedColor() {
    if (this._guardReadOnly?.()) return false;
    const last = this.lastUsedColor || { kind: "bg", value: "yellow" };
    if (this.applyInlineColor(last.kind, last.value)) {
      return true;
    }
    if (this.selectedBlockIds.size > 0) {
      this.applyColorToBlocks(Array.from(this.selectedBlockIds), last.kind, last.value);
      return true;
    }
    const focused = this.getFocusedBlock();
    if (focused) {
      this.applyColorToBlocks([focused.block.id], last.kind, last.value);
      return true;
    }
    return false;
  },

  initMathPopover() {
    if (!this.mathPopoverEl || !this.mathPopoverInput) return;

    const updatePreview = () => {
      if (!this.mathPopoverPreview) return;
      const val = this.mathPopoverInput.value;
      if (!val.trim()) {
        this.mathPopoverPreview.innerHTML = '<span class="math-live-empty">Live KaTeX preview</span>';
        return;
      }
      if (window.katex?.renderToString) {
        this.mathPopoverPreview.innerHTML = renderMathToHtml(val, false);
      } else {
        this.mathPopoverPreview.textContent = val;
        ensureKatexLoaded()
          .then(() => {
            if (!this.mathPopoverEl.hidden && this.mathPopoverPreview.isConnected) {
              this.mathPopoverPreview.innerHTML = renderMathToHtml(this.mathPopoverInput.value, false);
            }
          })
          .catch(() => {});
      }
    };

    attachMathInputEnhancements(this.mathPopoverInput, {
      onValueChange: () => updatePreview(),
    });
    this._updateMathPopoverPreview = updatePreview;

    this.mathPopoverInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.defaultPrevented) {
        e.preventDefault();
        this.commitMathPopover();
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        this.closeMathPopover();
      }
    });

    this.mathPopoverApply?.addEventListener("click", () => this.commitMathPopover());
    this.mathPopoverCancel?.addEventListener("click", () => this.closeMathPopover());
    this.mathPopoverDelete?.addEventListener("click", () => this.deleteMathPopoverTarget());
  },

  openMathPopoverForElement(mathSpan) {
    if (this._guardReadOnly?.()) return;
    if (!this.mathPopoverEl || !this.mathPopoverInput || !mathSpan) return;
    const editable = mathSpan.closest(".block-editable, .table-cell-editable");
    if (!editable || !this.containerEl.contains(editable)) return;

    this._mathPopoverCtx = {
      mode: "edit",
      mathSpan,
      editable,
      savedRange: null,
    };
    this.mathPopoverInput.value = mathSpan.dataset.latex || "";
    if (this.mathPopoverDelete) this.mathPopoverDelete.hidden = false;
    this.positionMathPopover(mathSpan.getBoundingClientRect());
    this._updateMathPopoverPreview?.();
    this.mathPopoverInput.focus();
    this.mathPopoverInput.select();
  },

  openMathPopoverForInsertion(editable, range, anchorRect) {
    if (this._guardReadOnly?.()) return;
    if (!this.mathPopoverEl || !this.mathPopoverInput || !editable || !range) return;
    this._mathPopoverCtx = {
      mode: "insert",
      mathSpan: null,
      editable,
      savedRange: range.cloneRange(),
    };
    this.mathPopoverInput.value = "";
    if (this.mathPopoverDelete) this.mathPopoverDelete.hidden = true;
    this.positionMathPopover(anchorRect);
    this._updateMathPopoverPreview?.();
    this.mathPopoverInput.focus();
  },

  positionMathPopover(anchorRect) {
    if (!this.mathPopoverEl) return;
    this.mathPopoverEl.hidden = false;
    const popRect = this.mathPopoverEl.getBoundingClientRect();
    const rect = anchorRect || { left: 40, top: 80, bottom: 100 };
    const left = Math.min(window.innerWidth - popRect.width - 8, Math.max(8, rect.left));
    let top = rect.bottom + 6;
    if (top + popRect.height > window.innerHeight - 8 && rect.top - popRect.height - 6 > 8) {
      top = rect.top - popRect.height - 6;
    }
    this.mathPopoverEl.style.left = `${left}px`;
    this.mathPopoverEl.style.top = `${Math.max(8, top)}px`;
  },

  closeMathPopover() {
    if (!this.mathPopoverEl) return;
    const ctx = this._mathPopoverCtx;
    this._mathPopoverCtx = null;
    this.mathPopoverEl.hidden = true;
    if (ctx?.editable?.isConnected && ctx.savedRange) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(ctx.savedRange);
    }
  },

  commitMathPopover() {
    const ctx = this._mathPopoverCtx;
    if (!ctx || !ctx.editable?.isConnected) {
      this.closeMathPopover();
      return;
    }
    const latex = (this.mathPopoverInput?.value || "").trim();
    const idx = this.findBlockIndexByEl(ctx.editable);
    if (idx === -1) {
      this.closeMathPopover();
      return;
    }

    if (ctx.mode === "edit" && ctx.mathSpan?.isConnected) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        if (!latex) {
          ctx.mathSpan.remove();
        } else {
          ctx.mathSpan.dataset.latex = latex;
          ctx.mathSpan.setAttribute("aria-label", latex);
          delete ctx.mathSpan.dataset.mathRendered;
          const slot = ctx.mathSpan.querySelector(".sw-inline-math-render");
          if (slot) slot.textContent = latex;
          hydrateMathElements(ctx.editable);
        }
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    } else if (ctx.mode === "insert" && latex && ctx.savedRange) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        const chip = createInlineMathElement(latex);
        const trailing = document.createTextNode("\u200B");
        const range = ctx.savedRange;
        range.deleteContents();
        range.insertNode(trailing);
        range.insertNode(chip);

        const nextRange = document.createRange();
        nextRange.setStart(trailing, 1);
        nextRange.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(nextRange);

        hydrateMathElements(ctx.editable);
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    }

    this._mathPopoverCtx = null;
    if (this.mathPopoverEl) this.mathPopoverEl.hidden = true;
    this.scheduleFormatBarSync();
  },

  deleteMathPopoverTarget() {
    const ctx = this._mathPopoverCtx;
    if (!ctx || ctx.mode !== "edit" || !ctx.mathSpan?.isConnected || !ctx.editable?.isConnected) {
      this.closeMathPopover();
      return;
    }
    const idx = this.findBlockIndexByEl(ctx.editable);
    if (idx !== -1) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        const plain = document.createTextNode(ctx.mathSpan.dataset.latex || "");
        ctx.mathSpan.replaceWith(plain);
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    }
    this._mathPopoverCtx = null;
    if (this.mathPopoverEl) this.mathPopoverEl.hidden = true;
    this.scheduleFormatBarSync();
  },

  triggerInlineMathFromBar() {
    if (this._guardReadOnly?.()) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const existingChip = startEl?.closest?.(".sw-inline-math");
      if (existingChip && this.containerEl.contains(existingChip)) {
        this.openMathPopoverForElement(existingChip);
        return;
      }
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (editable && this.containerEl.contains(editable) && editable.contains(range.endContainer)) {
        const selected = range.toString().trim();
        if (!range.collapsed && selected) {
          const idx = this.findBlockIndexByEl(editable);
          if (idx === -1) return;
          this.withBlockUndo(this.blocks[idx].id, () => {
            const chip = createInlineMathElement(selected);
            const trailing = document.createTextNode("\u200B");
            range.deleteContents();
            range.insertNode(trailing);
            range.insertNode(chip);

            const nextRange = document.createRange();
            nextRange.setStart(trailing, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);

          hydrateMathElements(editable);
          this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.updateSelectionToolbar();
          this.scheduleFormatBarSync();
          return;
        }
        const rect = range.getBoundingClientRect();
        const anchorRect =
          rect.width || rect.height ? rect : this.fmtMathBtn?.getBoundingClientRect();
        this.openMathPopoverForInsertion(editable, range, anchorRect);
        return;
      }
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    this.focusBlock(target.block.id, "end");
    const selAfter = window.getSelection();
    if (selAfter && selAfter.rangeCount > 0) {
      const r = selAfter.getRangeAt(0);
      const ed = (
        r.startContainer.nodeType === Node.ELEMENT_NODE
          ? r.startContainer
          : r.startContainer.parentElement
      )?.closest?.(".block-editable, .table-cell-editable");
      if (ed) {
        this.openMathPopoverForInsertion(ed, r, this.fmtMathBtn?.getBoundingClientRect());
      }
    }
  },

  triggerLinkFromBar() {
    if (this._guardReadOnly?.()) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const existingLink = startEl?.closest?.(".page-link");
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (existingLink && editable && this.containerEl.contains(editable)) {
        const idx = this.findBlockIndexByEl(editable);
        if (idx !== -1) {
          this.withBlockUndo(this.blocks[idx].id, () => {
            const label = existingLink.dataset.label || existingLink.dataset.target || existingLink.textContent || "";
            const txt = document.createTextNode(label);
            existingLink.replaceWith(txt);
            const nextRange = document.createRange();
            nextRange.selectNodeContents(txt);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.scheduleFormatBarSync();
        }
        return;
      }
      if (editable && this.containerEl.contains(editable) && editable.contains(range.endContainer)) {
        const selected = range.toString().trim();
        if (!range.collapsed && selected) {
          const idx = this.findBlockIndexByEl(editable);
          if (idx === -1) return;
          this.withBlockUndo(this.blocks[idx].id, () => {
            const lookup = this.getPageLookup();
            const linkEl = createPageLinkElement(selected, "", lookup.has(selected));
            const trailing = document.createTextNode("\u200B");
            range.deleteContents();
            range.insertNode(trailing);
            range.insertNode(linkEl);
            const nextRange = document.createRange();
            nextRange.setStart(trailing, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.updateSelectionToolbar();
          this.scheduleFormatBarSync();
          return;
        }
        // Collapsed caret: insert `@@` and open link autocomplete immediately
        const idx = this.findBlockIndexByEl(editable);
        if (idx === -1) return;
        this.withBlockUndo(this.blocks[idx].id, () => {
          const tokenNode = document.createTextNode("@@");
          range.deleteContents();
          range.insertNode(tokenNode);
          const nextRange = document.createRange();
          nextRange.setStart(tokenNode, 2);
          nextRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextRange);
          this.syncEditableElToBlock(editable, idx);
        });
        this.onDirty();
        this.linkAutocomplete.inspectCaret(editable);
        this.scheduleFormatBarSync();
        return;
      }
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    this.focusBlock(target.block.id, "end");
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(target.block.id)}"]`);
    const ed = row?.querySelector(".block-editable");
    if (!ed) return;
    const selAfter = window.getSelection();
    if (selAfter && selAfter.rangeCount > 0) {
      const r = selAfter.getRangeAt(0);
      this.withBlockUndo(target.block.id, () => {
        const tokenNode = document.createTextNode("@@");
        r.insertNode(tokenNode);
        const nextRange = document.createRange();
        nextRange.setStart(tokenNode, 2);
        nextRange.collapse(true);
        selAfter.removeAllRanges();
        selAfter.addRange(nextRange);
        this.syncEditableElToBlock(ed, target.idx);
      });
      this.onDirty();
      this.linkAutocomplete.inspectCaret(ed);
      this.scheduleFormatBarSync();
    }
  },

  initFormatBar() {
    if (!this.formatBarEl) return;

    this.formatBarEl.addEventListener("mousedown", (e) => {
      const btn = e.target.closest("button");
      if (btn) {
        e.preventDefault();
      }
    });

    this.fmtUndoBtn?.addEventListener("click", () => this.undo());
    this.fmtRedoBtn?.addEventListener("click", () => this.redo());

    this.fmtHeadingBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.formatPopoverEl.hidden && this.formatPopoverEl.dataset.kind === "heading") {
        this.closeFormatPopover();
        return;
      }
      this.openHeadingDropdownPopover();
    });

    this.fmtBoldBtn?.addEventListener("click", () => this.toggleInlineTag("STRONG"));
    this.fmtItalicBtn?.addEventListener("click", () => this.toggleInlineTag("EM"));
    this.fmtStrikeBtn?.addEventListener("click", () => this.toggleInlineTag("DEL"));
    this.fmtHighlightBtn?.addEventListener("click", () => this.toggleInlineTag("MARK"));
    this.fmtCodeBtn?.addEventListener("click", () => this.toggleInlineTag("CODE"));
    this.fmtMathBtn?.addEventListener("click", () => this.triggerInlineMathFromBar());
    this.fmtLinkBtn?.addEventListener("click", () => this.triggerLinkFromBar());

    this.fmtColorBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.colorPopoverEl.hidden && this.colorPopoverEl.dataset.mode === "format-bar") {
        this.closeColorPopover();
        return;
      }
      const sel = window.getSelection();
      const hasInlineRange = Boolean(
        sel &&
          sel.rangeCount > 0 &&
          !sel.isCollapsed &&
          this.containerEl.contains(sel.getRangeAt(0).startContainer)
      );
      if (hasInlineRange) {
        const { color, bg } = this.getActiveInlineColorState();
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: color,
          activeBg: bg,
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyInlineColor(kind, value);
          },
        });
      } else if (this.selectedBlockIds.size > 0) {
        const firstId = Array.from(this.selectedBlockIds)[0];
        const firstBlock = this.blocks.find((b) => b.id === firstId);
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: this.selectedBlockIds.size === 1 ? firstBlock?.color || "" : "",
          activeBg: this.selectedBlockIds.size === 1 ? firstBlock?.bg || "" : "",
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyColorToBlocks(Array.from(this.selectedBlockIds), kind, value);
          },
        });
      } else {
        const target = this.getActiveOrFallbackBlock();
        if (!target) return;
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: target.block.color || "",
          activeBg: target.block.bg || "",
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyColorToBlocks([target.block.id], kind, value);
          },
        });
      }
    });

    this.fmtBulletBtn?.addEventListener("click", () => this.toggleBlockComponent("bullet_list"));
    this.fmtNumberedBtn?.addEventListener("click", () => this.toggleBlockComponent("numbered_list"));
    this.fmtTodoBtn?.addEventListener("click", () => this.toggleBlockComponent("todo"));
    this.fmtCodeBlockBtn?.addEventListener("click", () => this.toggleBlockComponent("code"));
    this.fmtMathBlockBtn?.addEventListener("click", () => this.toggleBlockComponent("math"));
    this.fmtTableBtn?.addEventListener("click", () => this.toggleBlockComponent("table"));

    this.fmtImageBtn?.addEventListener("click", () => {
      this.fmtImageInput?.click();
    });
    this.fmtImageInput?.addEventListener("change", () => {
      const file = this.fmtImageInput.files?.[0];
      this.fmtImageInput.value = "";
      if (!file) return;
      const target = this.getActiveOrFallbackBlock();
      this.insertImageFromFile(file, target?.block?.id || null);
    });

    this.fmtMoreBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.formatPopoverEl.hidden && this.formatPopoverEl.dataset.kind === "more") {
        this.closeFormatPopover();
        return;
      }
      this.openMoreBlocksPopover();
    });

    this.scheduleFormatBarSync();
  },

  closeFormatPopover() {
    if (!this.formatPopoverEl) return;
    this.formatPopoverEl.hidden = true;
    this.formatPopoverEl.innerHTML = "";
    delete this.formatPopoverEl.dataset.kind;
    this.fmtHeadingBtn?.setAttribute("aria-expanded", "false");
    this.fmtMoreBtn?.setAttribute("aria-expanded", "false");
  },

  openHeadingDropdownPopover() {
    if (this._guardReadOnly?.()) return;
    if (!this.formatPopoverEl || !this.fmtHeadingBtn) return;
    const active = this.getActiveOrFallbackBlock();
    const curType = active?.block?.type || "paragraph";
    const curLevel = curType === "heading" ? Math.min(5, Math.max(1, Number(active.block.level) || 1)) : 0;

    const options = [
      { id: "paragraph", label: "Text", prefix: "P", level: 0, cls: "fmt-hopt-text" },
      { id: "heading", label: "Heading 1", prefix: "#", level: 1, cls: "fmt-hopt-1" },
      { id: "heading", label: "Heading 2", prefix: "##", level: 2, cls: "fmt-hopt-2" },
      { id: "heading", label: "Heading 3", prefix: "###", level: 3, cls: "fmt-hopt-3" },
      { id: "heading", label: "Heading 4", prefix: "####", level: 4, cls: "fmt-hopt-4" },
      { id: "heading", label: "Heading 5", prefix: "#####", level: 5, cls: "fmt-hopt-5" },
    ];

    this.formatPopoverEl.dataset.kind = "heading";
    this.formatPopoverEl.innerHTML = options
      .map((opt, i) => {
        const isSel =
          (opt.level === 0 && curType === "paragraph") ||
          (opt.level > 0 && curType === "heading" && curLevel === opt.level);
        return `
          <button type="button" class="popover-item fmt-heading-option${isSel ? " selected" : ""}" data-h-idx="${i}" role="menuitem">
            <span class="popover-item-main">
              <span class="${opt.cls}">${escapeHtml(opt.label)}</span>
            </span>
            <span class="popover-shortcut">${escapeHtml(opt.prefix)}</span>
          </button>
        `;
      })
      .join("");

    this.formatPopoverEl.hidden = false;
    this.fmtHeadingBtn.setAttribute("aria-expanded", "true");
    const btnRect = this.fmtHeadingBtn.getBoundingClientRect();
    const popRect = this.formatPopoverEl.getBoundingClientRect();
    this.formatPopoverEl.style.left = `${Math.min(window.innerWidth - popRect.width - 8, Math.max(8, btnRect.left))}px`;
    this.formatPopoverEl.style.top = `${Math.min(window.innerHeight - popRect.height - 8, btnRect.bottom + 4)}px`;

    this.formatPopoverEl.querySelectorAll("[data-h-idx]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        const opt = options[Number(btn.dataset.hIdx)];
        this.closeFormatPopover();
        if (!opt) return;
        this.applyHeadingSelection(opt.id, opt.level);
      });
    });
  },

  openMoreBlocksPopover() {
    if (!this.formatPopoverEl || !this.fmtMoreBtn) return;
    const active = this.getActiveOrFallbackBlock();
    const b = active?.block;
    const isCallout = isCalloutBlock(b);
    const isQuote = b?.type === "quote" && !isCallout;

    const options = [
      { type: "inline_code", label: "Inline Code", hint: "Ctrl+E", inlineTag: "CODE", active: false },
      { type: "inline_math", label: "Inline Math", hint: "$...$", inlineAction: "math", active: false },
      { type: "code", label: "Code Block", hint: "```", active: b?.type === "code" },
      { type: "math", label: "Math Block", hint: "$$", active: b?.type === "math" },
      { type: "quote", label: "Quote", hint: ">", active: isQuote },
      { type: "callout", label: "Callout", hint: "> [!NOTE]", active: isCallout },
      { type: "divider", label: "Divider", hint: "---", active: b?.type === "divider" },
      { type: "frontmatter", label: "Properties (YAML)", hint: "/properties", active: b?.type === "frontmatter" },
      { type: "raw_markdown", label: "Raw Markdown", hint: "verbatim", active: b?.type === "raw_markdown" },
    ];

    this.formatPopoverEl.dataset.kind = "more";
    this.formatPopoverEl.innerHTML = options
      .map(
        (opt, i) => `
        <button type="button" class="popover-item${opt.active ? " selected" : ""}" data-more-idx="${i}" role="menuitem">
          <span class="popover-item-main">
            <span class="popover-item-title">${escapeHtml(opt.label)}</span>
          </span>
          <span class="popover-shortcut">${escapeHtml(opt.hint)}</span>
        </button>
      `
      )
      .join("");

    this.formatPopoverEl.hidden = false;
    this.fmtMoreBtn.setAttribute("aria-expanded", "true");
    const btnRect = this.fmtMoreBtn.getBoundingClientRect();
    const popRect = this.formatPopoverEl.getBoundingClientRect();
    this.formatPopoverEl.style.left = `${Math.min(window.innerWidth - popRect.width - 8, Math.max(8, btnRect.right - popRect.width))}px`;
    this.formatPopoverEl.style.top = `${Math.min(window.innerHeight - popRect.height - 8, btnRect.bottom + 4)}px`;

    this.formatPopoverEl.querySelectorAll("[data-more-idx]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        const opt = options[Number(btn.dataset.moreIdx)];
        this.closeFormatPopover();
        if (!opt) return;
        if (opt.inlineTag) {
          this.toggleInlineTag(opt.inlineTag);
        } else if (opt.inlineAction === "math") {
          this.insertInlineMathAtSelection?.();
        } else {
          this.toggleBlockComponent(opt.type);
        }
      });
    });
  },

  getActiveOrFallbackBlock() {
    const active = document.activeElement;
    const row = active?.closest?.(".block-row");
    if (row && this.containerEl.contains(row)) {
      const idx = this.indexOfBlockId(row.dataset.id);
      if (idx !== -1) return { idx, block: this.blocks[idx] };
    }
    if (this._lastFocusedBlockId) {
      const idx = this.indexOfBlockId(this._lastFocusedBlockId);
      if (idx !== -1) return { idx, block: this.blocks[idx] };
    }
    if (this.blocks.length > 0) {
      return { idx: 0, block: this.blocks[0] };
    }
    return null;
  },

  applyHeadingSelection(type, level) {
    if (this.selectedBlockIds.size > 0) {
      const indices = [];
      for (let i = 0; i < this.blocks.length; i++) {
        if (this.selectedBlockIds.has(this.blocks[i].id)) indices.push(i);
      }
      if (!indices.length) return;
      this.syncAllEditableFromDom();
      const targetIds = indices.map((i) => this.blocks[i].id);
      this.withMultiBlockUndo(
        targetIds,
        () => {
          for (const idx of indices) {
            const old = this.blocks[idx];
            if (!old || old.type === "image") continue;
            this.collapsedIds.delete(old.id);
            const styleBase = {};
            if (isValidColorName(old.color)) styleBase.color = old.color;
            if (isValidColorName(old.bg)) styleBase.bg = old.bg;
            if (old.block_id) styleBase.block_id = old.block_id;
            const text =
              old.type === "table"
                ? serializeTableFallbackText(old)
                : old.type === "quote"
                  ? stripCalloutPrefix(old.content || "")
                  : old.content || "";
            this.blocks[idx] =
              type === "heading"
                ? { id: old.id, ...styleBase, type: "heading", level, content: text }
                : { id: old.id, ...styleBase, type: "paragraph", content: text };
          }
        },
        { trackCollapse: true }
      );
      this.render();
      this.syncSelectedClasses();
      this.onDirty();
      this.scheduleFormatBarSync();
      return;
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    if (type === "heading") {
      this.turnBlockInto(target.idx, "heading", level);
    } else {
      this.turnBlockInto(target.idx, "paragraph");
    }
  },

  ensureOrFocusFrontmatter(slashSourceIdx = -1) {
    this.syncAllEditableFromDom();
    const existing = this.blocks.find((b) => b.type === "frontmatter");
    if (existing) {
      this.collapsedFrontmatterIds.delete(existing.id);
      if (slashSourceIdx >= 0 && slashSourceIdx < this.blocks.length) {
        const src = this.blocks[slashSourceIdx];
        if (src && src.id !== existing.id && src.type === "paragraph") {
          const prevC = src.content ?? "";
          src.content = "";
          this.recordTextUndo(src.id, "content", prevC, "", { coalesce: false });
        }
      }
      this.render(existing.id, "start");
      return;
    }

    const sel0 = this.captureSelState();
    const fmBlock = {
      id: genBlockId(),
      type: "frontmatter",
      raw: "---\nproperty:\n---",
    };
    const ops = [{ kind: "splice", index: 0, removed: [], inserted: [{ ...fmBlock }] }];
    this.blocks.unshift(fmBlock);
    if (slashSourceIdx >= 0) {
      const shiftedIdx = slashSourceIdx + 1;
      const src = this.blocks[shiftedIdx];
      if (src && src.type === "paragraph" && this.blocks.length > 2) {
        const [rem] = this.blocks.splice(shiftedIdx, 1);
        ops.push({ kind: "splice", index: shiftedIdx, removed: [{ ...rem }], inserted: [] });
      } else if (src && src.type === "paragraph") {
        const prevC = src.content ?? "";
        src.content = "";
        const diff = this.diffTextRange(prevC, "");
        if (diff) ops.push({ kind: "text", id: src.id, field: "content", ...diff });
      }
    }
    this.rebuildIndexMap();
    this.recordUndoTransaction(ops, sel0, { blockId: fmBlock.id, offset: null });
    this.collapsedFrontmatterIds.delete(fmBlock.id);
    this.rawFrontmatterIds.delete(fmBlock.id);
    this.render();
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(fmBlock.id)}"]`);
    const keyInput = row?.querySelector(".fm-key-input");
    if (keyInput) {
      keyInput.focus();
      keyInput.select();
    }
    this.onDirty();
    this.scheduleFormatBarSync();
  },

  toggleBlockComponent(type) {
    if (this._guardReadOnly?.()) return;
    if (type === "frontmatter") {
      this.ensureOrFocusFrontmatter(-1);
      return;
    }
    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    const { idx, block } = target;
    if (block.type === "image" && type !== "math" && type !== "code") return;

    if (type === "callout") {
      this.turnBlockInto(idx, isCalloutBlock(block) ? "paragraph" : "callout");
      return;
    }
    if (block.type === type) {
      this.turnBlockInto(idx, "paragraph");
    } else {
      this.turnBlockInto(idx, type);
    }
  },

  detectInlineMarksInSelection(editable, range) {
    const result = {
      bold: false,
      italic: false,
      strike: false,
      code: false,
      highlight: false,
      link: false,
      math: false,
      color: "",
      bg: "",
    };
    if (!editable || !range || !this.containerEl.contains(editable)) return result;

    const inspectElementChain = (node) => {
      let el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      while (el && el !== editable) {
        const tag = el.tagName?.toUpperCase();
        if (tag === "STRONG" || tag === "B") result.bold = true;
        else if (tag === "EM" || tag === "I") result.italic = true;
        else if (tag === "DEL" || tag === "S" || tag === "STRIKE") result.strike = true;
        else if (tag === "CODE") result.code = true;
        else if (tag === "MARK") result.highlight = true;
        if (el.classList?.contains("page-link")) result.link = true;
        if (el.classList?.contains("sw-inline-math")) result.math = true;
        if (el.classList?.contains("sw-inline-color")) {
          if (!result.color && isValidColorName(el.dataset.color)) result.color = el.dataset.color;
          if (!result.bg && isValidColorName(el.dataset.bg)) result.bg = el.dataset.bg;
        }
        el = el.parentElement;
      }
    };

    inspectElementChain(range.startContainer);
    if (!range.collapsed && range.endContainer !== range.startContainer) {
      inspectElementChain(range.endContainer);
    }
    if (range.collapsed && this._pendingInlineMarks?.editable === editable) {
      if (this._isPendingMarksValid(editable, range)) {
        const m = this._pendingInlineMarks.marks;
        result.bold = Boolean(m.STRONG);
        result.italic = Boolean(m.EM);
        result.strike = Boolean(m.DEL);
        result.highlight = Boolean(m.MARK);
        result.code = Boolean(m.CODE);
      } else {
        this._pendingInlineMarks = null;
      }
    }
    return result;
  },

  scheduleFormatBarSync() {
    if (!this.formatBarEl || this._formatBarSyncRaf !== null) return;
    this._formatBarSyncRaf = requestAnimationFrame(() => {
      this._formatBarSyncRaf = null;
      this.syncFormatBarState();
    });
  },

  syncFormatBarState() {
    if (!this.formatBarEl || this.formatBarEl.hidden) return;

    const wantUndoDisabled = this.undoStack.length === 0;
    const wantRedoDisabled = this.redoStack.length === 0;
    if (this.fmtUndoBtn && this.fmtUndoBtn.disabled !== wantUndoDisabled) {
      this.fmtUndoBtn.disabled = wantUndoDisabled;
    }
    if (this.fmtRedoBtn && this.fmtRedoBtn.disabled !== wantRedoDisabled) {
      this.fmtRedoBtn.disabled = wantRedoDisabled;
    }

    const setActive = (btn, active) => {
      if (!btn) return;
      const next = active ? "true" : "false";
      if (btn.getAttribute("aria-pressed") === next) return;
      btn.classList.toggle("active", Boolean(active));
      btn.setAttribute("aria-pressed", next);
    };

    // 1. Inline mark active states
    let inlineMarks = {
      bold: false,
      italic: false,
      strike: false,
      code: false,
      highlight: false,
      link: false,
      math: false,
      color: "",
      bg: "",
    };
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (editable && this.containerEl.contains(editable)) {
        inlineMarks = this.detectInlineMarksInSelection(editable, range);
      }
    }

    setActive(this.fmtBoldBtn, inlineMarks.bold);
    setActive(this.fmtItalicBtn, inlineMarks.italic);
    setActive(this.fmtStrikeBtn, inlineMarks.strike);
    setActive(this.fmtCodeBtn, inlineMarks.code);
    setActive(this.fmtHighlightBtn, inlineMarks.highlight);
    setActive(this.fmtLinkBtn, inlineMarks.link);
    setActive(this.fmtMathBtn, inlineMarks.math);

    if (this.fmtColorBtn) {
      const nextColor = isValidColorName(inlineMarks.color) ? inlineMarks.color : "";
      if ((this.fmtColorBtn.dataset.color || "") !== nextColor) {
        if (nextColor) this.fmtColorBtn.dataset.color = nextColor;
        else delete this.fmtColorBtn.dataset.color;
      }
      const nextBg = isValidColorName(inlineMarks.bg) ? inlineMarks.bg : "";
      if ((this.fmtColorBtn.dataset.bg || "") !== nextBg) {
        if (nextBg) this.fmtColorBtn.dataset.bg = nextBg;
        else delete this.fmtColorBtn.dataset.bg;
      }
      setActive(this.fmtColorBtn, Boolean(nextColor || nextBg));
    }

    // 2. Block & nested list active states
    let headingLabel = "Text";
    let headingActive = false;
    const activeTypes = new Set();
    let moreActive = false;

    if (this.selectedBlockIds.size > 0) {
      const selected = this.blocks.filter((b) => this.selectedBlockIds.has(b.id));
      if (selected.length > 0) {
        const firstType = selected[0].type;
        const uniformType = selected.every((b) => b.type === firstType);
        if (uniformType) {
          if (firstType === "heading") {
            const lvl = Math.min(5, Math.max(1, Number(selected[0].level) || 1));
            if (selected.every((b) => Math.min(5, Math.max(1, Number(b.level) || 1)) === lvl)) {
              headingLabel = `H${lvl}`;
              headingActive = true;
            }
          } else {
            activeTypes.add(firstType);
            if (
              firstType === "quote" ||
              firstType === "divider" ||
              firstType === "frontmatter" ||
              firstType === "raw_markdown"
            ) {
              moreActive = true;
            }
          }
        }
      }
    } else {
      const target = this.getActiveOrFallbackBlock();
      if (target) {
        const { idx, block } = target;
        if (block.type === "heading") {
          const lvl = Math.min(5, Math.max(1, Number(block.level) || 1));
          headingLabel = `H${lvl}`;
          headingActive = true;
        } else if (
          block.type === "bullet_list" ||
          block.type === "numbered_list" ||
          block.type === "todo"
        ) {
          activeTypes.add(block.type);
          let minIndent = Number(block.indent) || 0;
          if (minIndent > 0) {
            for (let k = idx - 1; k >= 0; k -= 1) {
              const prev = this.blocks[k];
              if (!prev) break;
              const pIndent = Number(prev.indent) || 0;
              if (
                prev.type === "bullet_list" ||
                prev.type === "numbered_list" ||
                prev.type === "todo"
              ) {
                if (pIndent < minIndent) {
                  activeTypes.add(prev.type);
                  minIndent = pIndent;
                  if (minIndent === 0) break;
                }
              } else if (
                (prev.type === "paragraph" ||
                  prev.type === "code" ||
                  prev.type === "math" ||
                  prev.type === "quote") &&
                pIndent >= minIndent
              ) {
                continue;
              } else {
                break;
              }
            }
          }
        } else {
          activeTypes.add(block.type);
          if (
            block.type === "quote" ||
            block.type === "divider" ||
            block.type === "frontmatter" ||
            block.type === "raw_markdown"
          ) {
            moreActive = true;
          }
        }
      }
    }

    if (this.fmtHeadingLabel && this.fmtHeadingLabel.textContent !== headingLabel) {
      this.fmtHeadingLabel.textContent = headingLabel;
    }
    setActive(this.fmtHeadingBtn, headingActive);
    setActive(this.fmtBulletBtn, activeTypes.has("bullet_list"));
    setActive(this.fmtNumberedBtn, activeTypes.has("numbered_list"));
    setActive(this.fmtTodoBtn, activeTypes.has("todo"));
    setActive(this.fmtCodeBlockBtn, activeTypes.has("code"));
    setActive(this.fmtMathBlockBtn, activeTypes.has("math"));
    setActive(this.fmtTableBtn, activeTypes.has("table"));
    setActive(this.fmtMoreBtn, moreActive);
  },
};
