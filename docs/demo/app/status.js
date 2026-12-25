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
export function createStatusHandlers(ctx) {
  const incMetrics = new IncrementalBlockMetrics();
  let pendingDirtyMeta = null;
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

  function getActiveSelectionMetrics() {
    if (!ctx.state.currentFile || ctx.isGraphFullscreen()) return null;

    if (ctx.state.rawMode) {
      const slice = ctx.rawEditor
        ? ctx.rawEditor.getSelectedText()
        : (() => {
            const ta = ctx.el.rawTextarea;
            if (!ta) return "";
            const start = ta.selectionStart ?? 0;
            const end = ta.selectionEnd ?? 0;
            return end > start ? ta.value.slice(start, end) : "";
          })();
      if (!slice || !slice.replace(/\u200B/g, "")) return null;
      return {
        label: "Selection",
        ...computeTextMetrics(slice),
      };
    }

    if (ctx.editor.selectedBlockIds?.size > 0) {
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
    if (!ctx.el.statusWords || !ctx.el.statusChars || !ctx.el.statusTokens) return;

    const hasVault = Boolean(ctx.state.vault);
    const showFolder = ctx.state.currentFolderView !== null && hasVault && !ctx.isGraphFullscreen();

    if (ctx.el.statusModeBtn) {
      if (ctx.isGraphFullscreen() && hasVault) {
        ctx.el.statusModeBtn.textContent = "Graph";
        ctx.el.statusModeBtn.title = "Dock Graph to Side Panel";
        ctx.el.statusModeBtn.hidden = false;
      } else if (showFolder) {
        ctx.el.statusModeBtn.textContent = "Folder";
        ctx.el.statusModeBtn.title = ctx.state.currentFolderView
          ? `Folder Explorer: ${ctx.state.currentFolderView}`
          : "Folder Explorer: Vault Root";
        ctx.el.statusModeBtn.hidden = false;
      } else if (ctx.state.currentFile) {
        ctx.el.statusModeBtn.textContent = ctx.state.rawMode ? "Raw Markdown" : "Block Editor";
        ctx.el.statusModeBtn.title = "Toggle Block / Raw Markdown (Ctrl+Shift+M)";
        ctx.el.statusModeBtn.hidden = false;
      } else {
        ctx.el.statusModeBtn.hidden = true;
      }
    }

    if (showFolder) {
      if (ctx.el.statusSelectionBadge) ctx.el.statusSelectionBadge.hidden = true;
      const entries = ctx.folderView.overview?.entries || [];
      let noteCount = 0;
      let dirCount = 0;
      for (const item of entries) {
        if (item.kind === "dir") dirCount++;
        else if (item.kind === "note") noteCount++;
      }
      ctx.el.statusWords.textContent = `${noteCount} ${noteCount === 1 ? "note" : "notes"} · ${dirCount} ${dirCount === 1 ? "folder" : "folders"}`;
      ctx.el.statusWords.hidden = false;
      ctx.el.statusChars.hidden = true;
      ctx.el.statusTokens.hidden = true;
      if (ctx.el.statusReadtime) ctx.el.statusReadtime.hidden = true;
      return;
    }

    if (!ctx.state.currentFile || ctx.isGraphFullscreen()) {
      if (ctx.el.statusSelectionBadge) ctx.el.statusSelectionBadge.hidden = true;
      ctx.el.statusWords.hidden = true;
      ctx.el.statusChars.hidden = true;
      ctx.el.statusTokens.hidden = true;
      if (ctx.el.statusReadtime) ctx.el.statusReadtime.hidden = true;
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
    const sel = getActiveSelectionMetrics();

    ctx.el.statusWords.hidden = false;
    ctx.el.statusChars.hidden = false;
    ctx.el.statusTokens.hidden = !ctx.state.prefs?.show_token_count;

    if (sel) {
      if (ctx.el.statusSelectionBadge) {
        ctx.el.statusSelectionBadge.textContent = sel.label;
        ctx.el.statusSelectionBadge.hidden = false;
      }
      ctx.el.statusWords.textContent = `${sel.words.toLocaleString()} / ${tot.words.toLocaleString()} words`;
      ctx.el.statusChars.textContent = `${sel.chars.toLocaleString()} / ${tot.chars.toLocaleString()} chars`;
      ctx.el.statusTokens.textContent = `~${sel.tokens.toLocaleString()} / ~${tot.tokens.toLocaleString()} tokens`;
      ctx.el.statusTokens.title = `Selected ~${sel.tokens.toLocaleString()} tokens · Full note ~${tot.tokens.toLocaleString()} tokens`;
    } else {
      if (ctx.el.statusSelectionBadge) ctx.el.statusSelectionBadge.hidden = true;
      ctx.el.statusWords.textContent = `${tot.words.toLocaleString()} words`;
      ctx.el.statusChars.textContent = `${tot.chars.toLocaleString()} chars`;
      ctx.el.statusTokens.textContent = `~${tot.tokens.toLocaleString()} tokens`;
      const blockNote = typeof tot.blockCount === "number" ? ` across ${tot.blockCount} blocks` : "";
      ctx.el.statusTokens.title = `Estimated LLM input tokens (~${tot.tokens.toLocaleString()}${blockNote})`;
    }

    if (ctx.el.statusReadtime) {
      if (tot.words > 0) {
        ctx.el.statusReadtime.textContent = `${tot.readMins} min read`;
        ctx.el.statusReadtime.hidden = false;
      } else {
        ctx.el.statusReadtime.hidden = true;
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

  function scheduleStatusSelectionUpdate(delayMs = 60) {
    clearTimeout(ctx.state.statusSelectionTimer);
    ctx.state.statusSelectionTimer = setTimeout(() => {
      ctx.state.statusSelectionTimer = null;
      updateStatusBarMetrics();
    }, delayMs);
  }

  function renderBreadcrumb(folderRel = "", fileRel = null) {
    if (!ctx.el.breadcrumb) return;
    if (!ctx.state.vault) {
      ctx.el.breadcrumb.textContent = "Skillweaver";
      return;
    }

    const rootName = ctx.state.vault.root_name || "Vault";
    const parts = folderRel ? folderRel.split("/").filter(Boolean) : [];
    const frag = document.createDocumentFragment();

    const addSep = () => {
      const sep = document.createElement("span");
      sep.className = "breadcrumb-sep";
      sep.textContent = "/";
      frag.appendChild(sep);
    };

    if (parts.length === 0 && !fileRel) {
      const rootBtn = document.createElement("button");
      rootBtn.type = "button";
      rootBtn.className = "breadcrumb-link breadcrumb-current";
      rootBtn.textContent = rootName;
      rootBtn.title = "Open Root Folder Explorer";
      rootBtn.addEventListener("click", () => ctx.openFolderView(""));
      frag.appendChild(rootBtn);
    } else {
      const rootBtn = document.createElement("button");
      rootBtn.type = "button";
      rootBtn.className = "breadcrumb-link";
      rootBtn.textContent = rootName;
      rootBtn.title = "Open Root Folder Explorer";
      rootBtn.addEventListener("click", () => ctx.openFolderView(""));
      frag.appendChild(rootBtn);
    }

    for (let i = 0; i < parts.length; i++) {
      addSep();
      const prefix = parts.slice(0, i + 1).join("/");
      const isLastFolder = i === parts.length - 1 && !fileRel;
      if (isLastFolder) {
        const span = document.createElement("span");
        span.className = "breadcrumb-current";
        span.textContent = parts[i];
        frag.appendChild(span);
      } else {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "breadcrumb-link";
        btn.textContent = parts[i];
        btn.title = `Open Folder "${prefix}"`;
        btn.addEventListener("click", () => ctx.openFolderView(prefix));
        frag.appendChild(btn);
      }
    }

    if (fileRel) {
      addSep();
      const leaf = fileRel.split("/").pop() || fileRel;
      const span = document.createElement("span");
      span.className = "breadcrumb-current";
      span.textContent = leaf;
      frag.appendChild(span);
    }

    ctx.el.breadcrumb.innerHTML = "";
    ctx.el.breadcrumb.appendChild(frag);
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
            <span class="backlink-snippet">${escapeHtml(bl.snippet || bl.source_rel_path)}</span>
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
    renderBreadcrumb,
    renderBacklinks,
    loadBacklinksAsync,
  };
}
