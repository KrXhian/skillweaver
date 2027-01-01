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


import { escapeHtml } from "../inline.js";
import {
  computeTextMetrics,
  extractBlocksMetrics,
  extractRawMarkdownMetrics,
  IncrementalBlockMetrics,
} from "../metrics.js";

/**
 * Status bar metrics, git branch badge, fold button, breadcrumbs, and backlinks handlers.
 */
function basenameForBacklink(target) {
  const clean = String(target || "").trim().replace(/^<|>$/g, "").replace(/\\/g, "/");
  const base = clean.split("/").pop() || clean;
  return base.trim();
}

/**
 * Formats a raw backlink snippet for plain-text display in the Backlinks list.
 * Handles both complete and truncated Markdown markers without modifying Rust search output.
 */
export function formatBacklinkSnippet(snippet, fallbackRelPath = "") {
  const raw = String(snippet ?? "").trim();
  if (!raw) return String(fallbackRelPath || "");

  const hadEllipsis = raw.endsWith("…");
  let s = hadEllipsis ? raw.slice(0, -1) : raw;

  // Strip HTML comments (complete and truncated).
  s = s.replace(/<!--[\s\S]*?-->/g, " ").replace(/<!--[\s\S]*$/g, "");

  // Protect backslash-escaped Markdown punctuation so marker stripping leaves the plain char.
  const escapedChars = [];
  s = s.replace(/\x00/g, "").replace(/\\([\\`*_{}\[\]()#+\-.!~=|>$<])/g, (_, ch) => {
    const idx = escapedChars.length;
    escapedChars.push(ch);
    return `\x00SWESC${idx}\x00`;
  });

  // Strip leading block prefixes (looping handles nested forms like `> - [x] `).
  let prev = null;
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^\s*(?:>\s*)+/, "")
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s*/, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
      .replace(/^\s*\|+\s*/, "");
  }

  // Strip trailing table pipe separators and block anchor IDs.
  s = s.replace(/\s*\|+\s*$/, "").replace(/\s+\^[A-Za-z0-9-]+$/g, "");

  // Convert images before links (complete and truncated).
  s = s.replace(/!\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, (_, target, alt) => {
    const trimmedAlt = alt.trim();
    if (!trimmedAlt || /^\d+(?:x\d+)?$/i.test(trimmedAlt)) {
      return basenameForBacklink(target);
    }
    return trimmedAlt;
  });
  s = s.replace(/!\[\[([^\]\n]+)\]\]/g, (_, target) => basenameForBacklink(target));
  s = s.replace(/!\[\[([^\]|\n]+)\|([^\]\n]*)$/g, (_, target, alt) => {
    const trimmedAlt = alt.trim();
    if (!trimmedAlt || /^\d+(?:x\d+)?$/i.test(trimmedAlt)) {
      return basenameForBacklink(target);
    }
    return trimmedAlt;
  });
  s = s.replace(/!\[\[([^\]\n]*)$/g, (_, target) => basenameForBacklink(target));

  s = s.replace(/!\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g, (_, alt, url) => {
    const trimmedAlt = alt.trim();
    return trimmedAlt || basenameForBacklink(url);
  });
  s = s.replace(/!\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*(?:\([^)\n]*)?)$/g, (_, alt, url) => {
    const trimmedAlt = alt.trim();
    return trimmedAlt || basenameForBacklink(url);
  });
  s = s.replace(/!\[([^\]\n]*)$/g, (_, alt) => alt.trim());

  // Convert wikilinks (complete and truncated), preserving #heading and ^block targets.
  s = s.replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, (_, target, label) => {
    return label.trim() || target.trim();
  });
  s = s.replace(/\[\[([^\]\n]+)\]\]/g, (_, target) => target.trim());
  s = s.replace(/\[\[([^\]|\n]+)\|([^\]\n]*)$/g, (_, target, label) => {
    return label.trim() || target.trim();
  });
  s = s.replace(/\[\[([^\]\n]*)$/g, (_, target) => target.trim());

  // Convert Markdown links (complete and truncated), allowing one level of balanced parentheses.
  s = s.replace(/\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g, "$1");
  s = s.replace(/\[([^\]\n]+)\]\(((?:[^()\n]|\([^()\n]*\))*(?:\([^)\n]*)?)$/g, "$1");
  s = s.replace(/\[([^\]\n]+)$/g, "$1");

  // Unwrap inline spans (including Skillweaver colors) and remove remaining HTML tags.
  let spanPrev = null;
  while (s !== spanPrev) {
    spanPrev = s;
    s = s.replace(/<span\b[^>]*>([\s\S]*?)<\/span>/gi, "$1");
  }
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  s = s.replace(/<\/?[A-Za-z][^>]*>/g, "");
  s = s.replace(/<[A-Za-z][^>]*$/g, "");

  // Strip inline math delimiters (complete and truncated non-currency math).
  s = s.replace(/\$\$([^$\n]+)\$\$/g, "$1");
  s = s.replace(/\$\$([^$\n]+)$/g, "$1");
  s = s.replace(/\$([^$\n]+)\$/g, "$1");
  s = s.replace(/(^|[^\d\\])\$([A-Za-z\\{][^$\n]*)$/g, "$1$2");

  // Strip complete inline formatting markers.
  s = s
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1$2");

  // Strip truncated/unclosed inline formatting markers.
  s = s
    .replace(/\*\*/g, "")
    .replace(/==/g, "")
    .replace(/~~/g, "")
    .replace(/`/g, "")
    .replace(/__/g, "");
  s = s.replace(/(^|\s)\*(?=\S)/g, "$1").replace(/(\S)\*(?=\s|$)/g, "$1");

  // Restore backslash-escaped characters as plain characters (renderBacklinks still runs escapeHtml).
  if (escapedChars.length > 0) {
    s = s.replace(/\x00SWESC(\d+)\x00/g, (_, idx) => escapedChars[Number(idx)] ?? "");
  }

  // Clean internal table pipes and collapse whitespace.
  s = s.replace(/\s*\|\s*/g, " ").replace(/\s+/g, " ").trim();

  if (!s) return String(fallbackRelPath || "");
  return hadEllipsis && !s.endsWith("…") ? `${s}…` : s;
}

function pluralUnit(count, singular, plural) {
  return count === 1 ? singular : plural;
}

export function formatStatusCounts(tot, sel = null) {
  const wordUnit = pluralUnit(tot.words, "word", "words");
  const charUnit = pluralUnit(tot.chars, "char", "chars");
  const tokenUnit = pluralUnit(tot.tokens, "token", "tokens");
  if (sel) {
    return {
      words: `${sel.words.toLocaleString()} / ${tot.words.toLocaleString()} ${wordUnit}`,
      chars: `${sel.chars.toLocaleString()} / ${tot.chars.toLocaleString()} ${charUnit}`,
      tokens: `~${sel.tokens.toLocaleString()} / ~${tot.tokens.toLocaleString()} ${tokenUnit}`,
      tokensTitle: `Selected ~${sel.tokens.toLocaleString()} ${pluralUnit(sel.tokens, "token", "tokens")} · Full note ~${tot.tokens.toLocaleString()} ${tokenUnit}`,
    };
  }
  const blockNote =
    typeof tot.blockCount === "number"
      ? ` across ${tot.blockCount} ${pluralUnit(tot.blockCount, "block", "blocks")}`
      : "";
  return {
    words: `${tot.words.toLocaleString()} ${wordUnit}`,
    chars: `${tot.chars.toLocaleString()} ${charUnit}`,
    tokens: `~${tot.tokens.toLocaleString()} ${tokenUnit}`,
    tokensTitle: `Estimated LLM input tokens (~${tot.tokens.toLocaleString()}${blockNote})`,
  };
}

export function createStatusHandlers(ctx) {
  const incMetrics = new IncrementalBlockMetrics();
  let pendingDirtyMeta = null;
  let selectionMetricsVisible = false;
  let selectionRafId = null;

  const setText = (node, val) => {
    if (node && node.textContent !== val) node.textContent = val;
  };
  const setTitle = (node, val) => {
    if (node && node.title !== val) node.title = val;
  };
  const setHidden = (node, hidden) => {
    const next = Boolean(hidden);
    if (node && node.hidden !== next) node.hidden = next;
  };

  function clearPendingSelectionUpdate() {
    if (selectionRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(selectionRafId);
      }
      selectionRafId = null;
    }
    if (ctx.state.statusSelectionTimer !== null && ctx.state.statusSelectionTimer !== undefined) {
      clearTimeout(ctx.state.statusSelectionTimer);
      ctx.state.statusSelectionTimer = null;
    }
  }

  function hasNonCollapsedSelection() {
    if (!ctx.state.currentFile || ctx.isGraphFullscreen()) return false;
    if (ctx.state.rawMode) {
      const isFullRawSel =
        typeof ctx.rawEditor?.isSelectAllFull === "function"
          ? ctx.rawEditor.isSelectAllFull()
          : Boolean(ctx.rawEditor?._windowed && ctx.rawEditor?._selectAllFull);
      if (isFullRawSel) {
        return Boolean(ctx.rawEditor.getValue?.().length);
      }
      const ta = ctx.el.rawTextarea;
      if (ta) {
        return (ta.selectionEnd ?? 0) > (ta.selectionStart ?? 0);
      }
      if (ctx.rawEditor?.getSelectedText) {
        return Boolean(ctx.rawEditor.getSelectedText());
      }
      return false;
    }
    if (ctx.editor?.selectedBlockIds?.size > 0) return true;
    const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    if (ctx.el.blocksContainer && typeof sel.getRangeAt === "function") {
      const range = sel.getRangeAt(0);
      if (range && !ctx.el.blocksContainer.contains(range.commonAncestorContainer)) {
        return false;
      }
    }
    return true;
  }
  function syncFoldButton() {
    if (!ctx.el.btnToggleFold) return;
    const allCollapsed = ctx.editor.areVisibleHeadingsCollapsed();
    ctx.el.btnToggleFold.textContent = allCollapsed ? "Expand" : "Collapse";
    ctx.el.btnToggleFold.title = allCollapsed
      ? "Expand All Headers (Ctrl+Shift+])"
      : "Collapse All Headers (Ctrl+Shift+[)";
    ctx.el.btnToggleFold.classList.toggle("active", allCollapsed);
  }

  function updateGitBranchUi(branch) {
    if (!ctx.el.statusGitBranch || !ctx.el.statusGitBranchName) return;
    const clean = typeof branch === "string" ? branch.trim() : "";
    if (!clean) {
      ctx.el.statusGitBranch.hidden = true;
      ctx.el.statusGitBranchName.textContent = "";
      return;
    }
    ctx.el.statusGitBranchName.textContent = clean;
    ctx.el.statusGitBranch.title = `Git branch: ${clean} · Click to toggle terminal`;
    ctx.el.statusGitBranch.hidden = false;
  }

  async function refreshGitBranch() {
    if (!ctx.state.vault) {
      updateGitBranchUi(null);
      return;
    }
    try {
      const branch = await ctx.invoke("get_git_branch");
      if (ctx.state.vault) {
        ctx.state.vault.git_branch = branch || null;
      }
      updateGitBranchUi(branch);
    } catch {
      // Keep existing branch display on transient error
    }
  }

  function getActiveSelectionMetrics(tot = null) {
    if (!ctx.state.currentFile || ctx.isGraphFullscreen()) return null;

    if (ctx.state.rawMode) {
      const isFullRawSel =
        typeof ctx.rawEditor?.isSelectAllFull === "function"
          ? ctx.rawEditor.isSelectAllFull()
          : Boolean(ctx.rawEditor?._windowed && ctx.rawEditor?._selectAllFull);
      if (isFullRawSel && tot) {
        if (tot.chars === 0 && tot.words === 0) return null;
        return {
          label: "Selection",
          words: tot.words,
          chars: tot.chars,
          tokens: tot.tokens,
          readMins: tot.readMins,
        };
      }
      const slice = ctx.rawEditor
        ? ctx.rawEditor.getSelectedText()
        : (() => {
            const ta = ctx.el.rawTextarea;
            if (!ta) return "";
            const start = ta.selectionStart ?? 0;
            const end = ta.selectionEnd ?? 0;
            return end > start ? ta.value.slice(start, end) : "";
          })();
      if (!slice) return null;
      const m = extractRawMarkdownMetrics(slice);
      if (m.chars === 0 && m.words === 0) return null;
      return {
        label: "Selection",
        ...m,
      };
    }

    if (ctx.editor.selectedBlockIds?.size > 0) {
      const selIds = ctx.editor.selectedBlockIds;
      const blocks = ctx.editor.getBlocksReadOnly?.();
      if (Array.isArray(blocks) && blocks.length > 0) {
        const count = selIds.size;
        const label = `${count} block${count === 1 ? "" : "s"}`;
        if (count === blocks.length && tot) {
          return {
            label,
            words: tot.words,
            chars: tot.chars,
            tokens: tot.tokens,
            readMins: tot.readMins,
          };
        }
        if (incMetrics.byId.size === blocks.length) {
          let totalWords = 0;
          let totalProseChars = 0;
          let nonEmptyProse = 0;
          let totalTokens = 0;
          let allHit = true;
          for (const id of selIds) {
            const m = incMetrics.byId.get(id);
            if (!m) {
              allHit = false;
              break;
            }
            totalWords += m.words;
            totalProseChars += m.proseChars;
            nonEmptyProse += m.hasProse;
            totalTokens += m.tokens;
          }
          if (allHit) {
            const words = Math.max(0, totalWords);
            const chars = Math.max(0, totalProseChars + Math.max(0, nonEmptyProse - 1));
            const tokens = Math.max(0, totalTokens);
            const readMins = words === 0 ? 0 : Math.max(1, Math.round(words / 225));
            return { label, words, chars, tokens, readMins };
          }
        }
      }
      const selectedBlocks = ctx.editor.getSelectedBlocks();
      if (selectedBlocks.length > 0) {
        const m = extractBlocksMetrics(selectedBlocks.map((s) => s.block || s));
        return {
          label: `${selectedBlocks.length} block${selectedBlocks.length === 1 ? "" : "s"}`,
          ...m,
        };
      }
    }

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !ctx.el.blocksContainer) {
      return null;
    }
    if (sel.anchorNode === sel.focusNode && sel.anchorOffset === sel.focusOffset) {
      return null;
    }
    if (sel.isCollapsed) {
      return null;
    }
    const range = sel.getRangeAt(0);
    if (!ctx.el.blocksContainer.contains(range.commonAncestorContainer)) {
      return null;
    }
    const selText = sel.toString().replace(/\u200B/g, "");
    if (!selText) return null;
    return {
      label: "Selection",
      ...computeTextMetrics(selText),
    };
  }

  function updateStatusBarMetrics() {
    clearPendingSelectionUpdate();
    if (!ctx.el.statusWords || !ctx.el.statusChars || !ctx.el.statusTokens) return;

    const hasVault = Boolean(ctx.state.vault);
    const showFolder = ctx.state.currentFolderView !== null && hasVault && !ctx.isGraphFullscreen();

    if (ctx.el.statusModeBtn) {
      if (ctx.isGraphFullscreen() && hasVault) {
        setText(ctx.el.statusModeBtn, "Graph");
        setTitle(ctx.el.statusModeBtn, "Dock Graph to Side Panel");
        setHidden(ctx.el.statusModeBtn, false);
      } else if (showFolder) {
        setText(ctx.el.statusModeBtn, "Folder");
        setTitle(
          ctx.el.statusModeBtn,
          ctx.state.currentFolderView
            ? `Folder Explorer: ${ctx.state.currentFolderView}`
            : "Folder Explorer: Vault Root"
        );
        setHidden(ctx.el.statusModeBtn, false);
      } else if (ctx.state.currentFile) {
        if (ctx.state.readMode) {
          setText(ctx.el.statusModeBtn, ctx.state.rawMode ? "Read Mode (Raw)" : "Read Mode");
          setTitle(
            ctx.el.statusModeBtn,
            "Read Mode is on · Click to toggle Block / Raw Markdown (Ctrl+Shift+M)"
          );
        } else {
          setText(ctx.el.statusModeBtn, ctx.state.rawMode ? "Raw Markdown" : "Block Editor");
          setTitle(ctx.el.statusModeBtn, "Toggle Block / Raw Markdown (Ctrl+Shift+M)");
        }
        setHidden(ctx.el.statusModeBtn, false);
      } else {
        setHidden(ctx.el.statusModeBtn, true);
      }
    }

    if (showFolder) {
      selectionMetricsVisible = false;
      setHidden(ctx.el.statusSelectionBadge, true);
      const entries = ctx.folderView.overview?.entries || [];
      let noteCount = 0;
      let dirCount = 0;
      for (const item of entries) {
        if (item.kind === "dir") dirCount++;
        else if (item.kind === "note") noteCount++;
      }
      setText(
        ctx.el.statusWords,
        `${noteCount} ${noteCount === 1 ? "note" : "notes"} · ${dirCount} ${dirCount === 1 ? "folder" : "folders"}`
      );
      setHidden(ctx.el.statusWords, false);
      setHidden(ctx.el.statusChars, true);
      setHidden(ctx.el.statusTokens, true);
      setHidden(ctx.el.statusReadtime, true);
      return;
    }

    if (!ctx.state.currentFile || ctx.isGraphFullscreen()) {
      selectionMetricsVisible = false;
      setHidden(ctx.el.statusSelectionBadge, true);
      setHidden(ctx.el.statusWords, true);
      setHidden(ctx.el.statusChars, true);
      setHidden(ctx.el.statusTokens, true);
      setHidden(ctx.el.statusReadtime, true);
      return;
    }

    if (ctx.state.docMetricsDirty || !ctx.state.cachedDocMetrics) {
      if (ctx.state.rawMode) {
        const rawText = ctx.rawEditor ? ctx.rawEditor.getValue() : (ctx.el.rawTextarea?.value || "");
        ctx.state.cachedDocMetrics = extractRawMarkdownMetrics(rawText);
      } else {
        const blocks = ctx.editor.getBlocksReadOnly();
        const meta = pendingDirtyMeta;
        pendingDirtyMeta = null;
        let updated = null;
        if (meta && !meta.structural && meta.blockId && ctx.state.cachedDocMetrics) {
          const idx = ctx.editor.indexOfBlockId ? ctx.editor.indexOfBlockId(meta.blockId) : -1;
          if (idx !== -1) {
            updated = incMetrics.updateBlock(blocks[idx], blocks.length);
          }
        }
        ctx.state.cachedDocMetrics = updated || incMetrics.reset(blocks);
      }
      ctx.state.docMetricsDirty = false;
    }
    const tot = ctx.state.cachedDocMetrics;
    const sel = getActiveSelectionMetrics(tot);

    setHidden(ctx.el.statusWords, false);
    setHidden(ctx.el.statusChars, false);
    setHidden(ctx.el.statusTokens, !ctx.state.prefs?.show_token_count);

    const formatted = formatStatusCounts(tot, sel);
    if (sel) {
      selectionMetricsVisible = true;
      setText(ctx.el.statusSelectionBadge, sel.label);
      setHidden(ctx.el.statusSelectionBadge, false);
    } else {
      selectionMetricsVisible = false;
      setHidden(ctx.el.statusSelectionBadge, true);
    }
    setText(ctx.el.statusWords, formatted.words);
    setText(ctx.el.statusChars, formatted.chars);
    setText(ctx.el.statusTokens, formatted.tokens);
    setTitle(ctx.el.statusTokens, formatted.tokensTitle);

    if (ctx.el.statusReadtime) {
      if (tot.words > 0) {
        setText(ctx.el.statusReadtime, `${tot.readMins} min read`);
        setHidden(ctx.el.statusReadtime, false);
      } else {
        setHidden(ctx.el.statusReadtime, true);
      }
    }
  }

  function scheduleStatusMetricsUpdate(delayMs = 120, meta = null) {
    if (meta && !meta.structural && meta.blockId) {
      if (
        !pendingDirtyMeta ||
        (!pendingDirtyMeta.structural && pendingDirtyMeta.blockId === meta.blockId)
      ) {
        pendingDirtyMeta = meta;
      } else {
        pendingDirtyMeta = { structural: true };
      }
    } else {
      pendingDirtyMeta = { structural: true };
    }
    clearTimeout(ctx.state.statusMetricsTimer);
    ctx.state.statusMetricsTimer = setTimeout(() => {
      ctx.state.statusMetricsTimer = null;
      updateStatusBarMetrics();
    }, delayMs);
  }

  function scheduleStatusSelectionUpdate(delayMs = 32) {
    const hasSel = hasNonCollapsedSelection();
    if (!selectionMetricsVisible && !hasSel) {
      clearPendingSelectionUpdate();
      return;
    }
    if (selectionMetricsVisible !== hasSel) {
      if (selectionRafId !== null) return;
      if (ctx.state.statusSelectionTimer !== null && ctx.state.statusSelectionTimer !== undefined) {
        clearTimeout(ctx.state.statusSelectionTimer);
        ctx.state.statusSelectionTimer = null;
      }
      if (
        typeof requestAnimationFrame === "function" &&
        (typeof document === "undefined" || !document.hidden)
      ) {
        selectionRafId = requestAnimationFrame(() => {
          selectionRafId = null;
          updateStatusBarMetrics();
        });
      } else {
        ctx.state.statusSelectionTimer = setTimeout(() => {
          ctx.state.statusSelectionTimer = null;
          updateStatusBarMetrics();
        }, 0);
      }
      return;
    }
    if (selectionRafId !== null || ctx.state.statusSelectionTimer !== null) {
      return;
    }
    const clampedDelay = Math.max(16, Math.min(40, Number(delayMs) || 32));
    ctx.state.statusSelectionTimer = setTimeout(() => {
      ctx.state.statusSelectionTimer = null;
      updateStatusBarMetrics();
    }, clampedDelay);
  }

  function fitBreadcrumb() {
    const bc = ctx.el.breadcrumb;
    if (!bc) return;
    const titlebar = ctx.el.titlebar || bc.closest?.(".topbar") || null;
    const ancestors = Array.from(bc.querySelectorAll?.(".breadcrumb-ancestor") || []);
    const seps = Array.from(bc.querySelectorAll?.(".breadcrumb-ancestor-sep") || []);
    const currentEl = bc.querySelector?.(".breadcrumb-current") || null;

    titlebar?.classList?.remove?.("is-topbar-compact-1", "is-topbar-compact-2");
    for (const el of ancestors) el.hidden = false;
    for (const el of seps) el.hidden = false;
    if (currentEl?.dataset?.fullLeaf) {
      currentEl.textContent = currentEl.dataset.fullLeaf;
    }

    const hasContainerWidth = () => Boolean(bc.clientWidth > 0 || (titlebar && titlebar.clientWidth > 0));
    if (!hasContainerWidth()) return;
    const isCurrentTextOverflowing = () => {
      if (!currentEl) return false;
      if (currentEl.scrollWidth > currentEl.clientWidth) return true;
      if (
        typeof document !== "undefined" &&
        typeof document.createRange === "function" &&
        typeof currentEl.getBoundingClientRect === "function" &&
        currentEl.firstChild
      ) {
        const boxW = currentEl.getBoundingClientRect().width;
        if (boxW > 0) {
          const range = document.createRange();
          range.selectNodeContents(currentEl);
          const textW = range.getBoundingClientRect().width;
          if (textW > boxW + 0.05) return true;
        }
      }
      return false;
    };
    const isOverflowing = () => {
      if (bc.clientWidth === 0) return true;
      if (bc.scrollWidth > bc.clientWidth) return true;
      if (isCurrentTextOverflowing()) return true;
      return false;
    };

    const fitLeafAndAncestors = () => {
      for (const el of ancestors) el.hidden = false;
      for (const el of seps) el.hidden = false;
      if (currentEl?.dataset?.fullLeaf) {
        currentEl.textContent = currentEl.dataset.fullLeaf;
      }
      for (let i = 0; i < ancestors.length && isOverflowing(); i++) {
        ancestors[i].hidden = true;
        const g = ancestors[i].dataset?.bcGroup;
        const sep = g !== undefined ? seps.find((s) => s.dataset?.bcGroup === g) : seps[i];
        if (sep) sep.hidden = true;
      }
      if (currentEl?.dataset?.stemLeaf && isOverflowing()) {
        currentEl.textContent = currentEl.dataset.stemLeaf;
      }
    };

    fitLeafAndAncestors();

    // Progressive topbar compaction when wide sidebar + Read Mode squeeze #breadcrumb below usable width
    if (
      titlebar?.classList &&
      (bc.clientWidth < 56 || (currentEl && isCurrentTextOverflowing() && bc.clientWidth < 80))
    ) {
      titlebar.classList.add("is-topbar-compact-1");
      fitLeafAndAncestors();
    }
    if (titlebar?.classList && bc.clientWidth < 56) {
      titlebar.classList.add("is-topbar-compact-2");
      fitLeafAndAncestors();
    }
  }

  function renderBreadcrumb(folderRel = "", fileRel = null) {
    if (!ctx.el.breadcrumb) return;
    if (!ctx.state.vault) {
      ctx.el.breadcrumb.textContent = "Skillweaver";
      ctx.el.breadcrumb.title = "Skillweaver";
      return;
    }

    const rootName = ctx.state.vault.root_name || "Vault";
    const parts = folderRel ? folderRel.split("/").filter(Boolean) : [];
    const leaf = fileRel ? (fileRel.split("/").pop() || fileRel) : null;
    const fullPath = [rootName, ...parts, ...(leaf ? [leaf] : [])].join(" / ");
    const frag = document.createDocumentFragment();
    let groupIdx = 0;

    const addSep = (bcGroup = null) => {
      const sep = document.createElement("span");
      sep.className = bcGroup !== null ? "breadcrumb-sep breadcrumb-ancestor-sep" : "breadcrumb-sep";
      if (bcGroup !== null) sep.dataset.bcGroup = String(bcGroup);
      sep.textContent = "/";
      frag.appendChild(sep);
    };

    if (parts.length === 0 && !fileRel) {
      const rootBtn = document.createElement("button");
      rootBtn.type = "button";
      rootBtn.className = "breadcrumb-link breadcrumb-current";
      rootBtn.textContent = rootName;
      rootBtn.title = fullPath;
      rootBtn.addEventListener("click", () => ctx.openFolderView(""));
      frag.appendChild(rootBtn);
    } else {
      const g = groupIdx++;
      const rootBtn = document.createElement("button");
      rootBtn.type = "button";
      rootBtn.className = "breadcrumb-link breadcrumb-ancestor";
      rootBtn.dataset.bcGroup = String(g);
      rootBtn.textContent = rootName;
      rootBtn.title = `Open Root Folder Explorer (${rootName})`;
      rootBtn.addEventListener("click", () => ctx.openFolderView(""));
      frag.appendChild(rootBtn);
      addSep(g);
    }

    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      const isLastFolder = i === parts.length - 1 && !fileRel;
      if (isLastFolder) {
        const span = document.createElement("span");
        span.className = "breadcrumb-current";
        span.textContent = parts[i];
        span.title = fullPath;
        frag.appendChild(span);
      } else {
        const g = groupIdx++;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "breadcrumb-link breadcrumb-ancestor";
        btn.dataset.bcGroup = String(g);
        btn.textContent = parts[i];
        btn.title = `Open Folder "${prefix}"`;
        btn.addEventListener("click", () => ctx.openFolderView(prefix));
        frag.appendChild(btn);
        addSep(g);
      }
    }

    if (leaf) {
      const span = document.createElement("span");
      span.className = "breadcrumb-current";
      span.textContent = leaf;
      span.dataset.fullLeaf = leaf;
      const stem = leaf.replace(/\.md$/i, "");
      if (stem && stem !== leaf) {
        span.dataset.stemLeaf = stem;
      }
      span.title = fullPath;
      frag.appendChild(span);
    }

    ctx.el.breadcrumb.innerHTML = "";
    ctx.el.breadcrumb.title = fullPath;
    ctx.el.breadcrumb.appendChild(frag);
    fitBreadcrumb();
  }

  function renderBacklinks(backlinks = []) {
    if (!backlinks || backlinks.length === 0) {
      ctx.el.backlinksSection.hidden = true;
      ctx.el.backlinksList.innerHTML = "";
      return;
    }

    ctx.el.backlinksSection.hidden = false;
    ctx.el.backlinksCount.textContent = String(backlinks.length);
    ctx.el.backlinksList.innerHTML = backlinks
      .map(
        (bl) => `
          <button class="backlink-item" data-rel="${escapeHtml(bl.source_rel_path)}">
            <span class="backlink-title">${escapeHtml(bl.source_title)}</span>
            <span class="backlink-snippet">${escapeHtml(formatBacklinkSnippet(bl.snippet, bl.source_rel_path))}</span>
          </button>
        `
      )
      .join("");

    ctx.el.backlinksList.querySelectorAll(".backlink-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        ctx.openNote(btn.dataset.rel);
      });
    });
  }

  async function loadBacklinksAsync(relPath) {
    const seq = ++ctx.state.backlinksRequestSeq;
    try {
      const backlinks = await ctx.invoke("get_backlinks", { relPath });
      if (seq !== ctx.state.backlinksRequestSeq || ctx.state.currentFile !== relPath) {
        return;
      }
      renderBacklinks(backlinks || []);
    } catch {
      if (seq === ctx.state.backlinksRequestSeq && ctx.state.currentFile === relPath) {
        renderBacklinks([]);
      }
    }
  }

  return {
    syncFoldButton,
    updateGitBranchUi,
    refreshGitBranch,
    getActiveSelectionMetrics,
    updateStatusBarMetrics,
    scheduleStatusMetricsUpdate,
    scheduleStatusSelectionUpdate,
    fitBreadcrumb,
    renderBreadcrumb,
    renderBacklinks,
    loadBacklinksAsync,
  };
}
