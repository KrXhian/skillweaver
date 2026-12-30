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
import { summarizeBlockPayload } from "./edits.js";
import { createAiSkillChipEl, normalizeEmptyComposer } from "./mentions.js";

/**
 * Composer attachments, chips, and skill pinning methods for AiPanel.
 */
export const aiComposerMethods = {
  setSkills(list, opts = {}) {
    this.skills = Array.isArray(list) ? list : [];
    this.skillsLoaded = true;

    if (opts?.renamedFrom && opts?.renamedTo) {
      this.pinnedSkillIds = this.pinnedSkillIds.map((id) =>
        id === opts.renamedFrom ? opts.renamedTo : id
      );
    }

    const validIds = new Set(this.skills.map((s) => s.id));
    const pruned = [];
    const seen = new Set();
    for (const id of this.pinnedSkillIds) {
      if (validIds.has(id) && !seen.has(id)) {
        seen.add(id);
        pruned.push(id);
      }
    }
    this.pinnedSkillIds = pruned;

    this.renderChips();
    this.skillsDrawer.refresh();
    if (!this.isStreaming && this.messages.length > 0) {
      this.renderMessages();
    }
  },

  async refreshSkills() {
    try {
      const list = await this.invoke("ai_list_skills");
      if (Array.isArray(list)) {
        this.setSkills(list);
      }
    } catch {
      // Ignore skill refresh errors when backend is unavailable
    }
  },

  togglePinSkill(skillOrId, forceState = null, persistNow = true) {
    const id = typeof skillOrId === "string" ? skillOrId : skillOrId?.id;
    if (!id) return false;

    const currentlyPinned = this.pinnedSkillIds.includes(id);
    const shouldPin = forceState === null ? !currentlyPinned : Boolean(forceState);
    if (shouldPin && !currentlyPinned) {
      this.pinnedSkillIds = [...this.pinnedSkillIds, id];
    } else if (!shouldPin && currentlyPinned) {
      this.pinnedSkillIds = this.pinnedSkillIds.filter((x) => x !== id);
    }

    this.renderChips();
    this.skillsDrawer.refresh();
    if (persistNow && this.messages.length > 0) {
      this.persistActiveChat();
    }
    return shouldPin;
  },

  insertSkillMentionInComposer(skill) {
    if (!skill || !this.inputEl) return;
    if (this.skillsDrawer.isDrawerOpen()) {
      this.skillsDrawer.toggle(false);
    }

    const chip = createAiSkillChipEl(skill.slug, skill.id, skill.description || "");
    const spaceNode = document.createTextNode(" ");
    const frag = document.createDocumentFragment();
    frag.appendChild(chip);
    frag.appendChild(spaceNode);

    this.inputEl.focus();
    const sel = window.getSelection();
    let range = null;
    if (sel && sel.rangeCount > 0 && this.inputEl.contains(sel.getRangeAt(0).startContainer)) {
      range = sel.getRangeAt(0);
      range.deleteContents();
    } else {
      range = document.createRange();
      range.selectNodeContents(this.inputEl);
      range.collapse(false);
    }

    range.insertNode(frag);
    if (sel) {
      const next = document.createRange();
      next.setStart(spaceNode, 1);
      next.collapse(true);
      sel.removeAllRanges();
      sel.addRange(next);
    }
    normalizeEmptyComposer(this.inputEl);
    this.mentions.close();
  },

  attachBlock(block) {
    if (!block) return;
    const bid = block.block_id ? `^${block.block_id}` : block.id;
    const preview = summarizeBlockPayload(block).replace(/\s+/g, " ").trim().slice(0, 40) || block.type;
    const id = `blk:${bid}`;
    if (!this.pinnedAttachments.some((a) => a.id === id)) {
      this.pinnedAttachments.push({
        id,
        kind: "block",
        label: `${block.type}: ${preview}`,
        blockId: block.id,
        anchorId: block.block_id || null,
        text: summarizeBlockPayload(block),
      });
    }
    this.open();
    this.renderChips();
  },

  syncLiveSelection(selectedBlocks) {
    this.liveSelectedBlocks = Array.isArray(selectedBlocks) ? selectedBlocks.slice() : [];
    const count = this.liveSelectedBlocks.length;
    if (this.inputEl) {
      this.inputEl.dataset.placeholder =
        count > 0
          ? `Ask about these ${count} highlighted block${count === 1 ? "" : "s"}...`
          : "Ask Frobbly, @skill, or @@page...";
    }
    this.renderChips();
  },

  async focusOnHighlightedBlocks(blocks) {
    this.syncLiveSelection(blocks);
    await this.open();
    this.inputEl?.focus();
  },

  attachBlocks(blocks) {
    this.focusOnHighlightedBlocks(blocks);
  },

  attachSelection({ blockId, block, text }) {
    const clean = String(text || "").trim();
    if (!clean) return;
    const preview = clean.replace(/\s+/g, " ").slice(0, 42);
    const id = `sel:${Date.now().toString(36)}`;
    this.pinnedAttachments.push({
      id,
      kind: "selection",
      label: `"${preview}${clean.length > 42 ? "…" : ""}"`,
      blockId: blockId || block?.id || "",
      anchorId: block?.block_id || null,
      text: clean,
    });
    this.open();
    this.renderChips();
  },

  renderChips() {
    const parts = [];
    const hasVault = Boolean(this.getCurrentContext?.()?.vaultPath);
    const toolsActive = hasVault && this.enableVaultTools;
    parts.push(
      `<button class="ai-chip${this.includeCurrentPage ? " active" : ""}" data-chip="page" type="button" title="Toggle sending current page blocks">Page</button>`
    );
    parts.push(
      `<button class="ai-chip${this.searchFolder ? " active" : ""}" data-chip="vault" type="button" title="Toggle searching across all .md files in folder">Search Folder</button>`
    );
    parts.push(
      `<button class="ai-chip ai-tools-chip${toolsActive ? " active" : ""}" data-chip="tools" type="button"${hasVault ? "" : " disabled"} title="${hasVault ? "Let Frobbly read notes and links in this folder" : "Open a folder to enable Read my notes"}">Read my notes</button>`
    );
    parts.push(
      `<button class="ai-chip ai-web-chip${this.enableWebSearch ? " active" : ""}" data-chip="web" type="button" title="Toggle opt-in Web Search (web_search &amp; fetch_url)">Web</button>`
    );

    const skillById = new Map(this.skills.map((s) => [s.id, s]));
    const activePinnedSkills = this.pinnedSkillIds
      .map((id) => skillById.get(id))
      .filter(Boolean);
    const skillsTriggerActive = this.skillsDrawer.isDrawerOpen() || activePinnedSkills.length > 0;
    const skillsBadgeLabel = activePinnedSkills.length > 0
      ? `✦ Skills (${activePinnedSkills.length})`
      : "✦ Skills";

    parts.push(
      `<button class="ai-chip ai-skills-trigger${skillsTriggerActive ? " active" : ""}" data-chip="skills" type="button" title="Manage, create, or pin AI skills (@skill)">${skillsBadgeLabel}</button>`
    );

    for (const skill of activePinnedSkills) {
      const tip = skill.description
        ? `@${skill.slug} (${skill.scope}): ${skill.description}`
        : `@${skill.slug} (${skill.scope})`;
      parts.push(`
        <span class="ai-chip ai-skill-chip" data-open-skill="${escapeHtml(skill.id)}" title="${escapeHtml(tip)}">
          <span class="ai-chip-label">✦ @${escapeHtml(skill.slug)}</span>
          <button class="ai-chip-remove" data-unpin-skill="${escapeHtml(skill.id)}" type="button" title="Unpin skill">×</button>
        </span>
      `);
    }

    if (this.liveSelectedBlocks.length > 0) {
      const count = this.liveSelectedBlocks.length;
      parts.push(`
        <span class="ai-chip ai-focus-chip" title="LLM will focus specifically on your currently highlighted blocks">
          <span class="ai-chip-label">✦ Focus: ${count} highlighted block${count === 1 ? "" : "s"}</span>
          <button class="ai-chip-remove" data-clear-focus="1" type="button" title="Clear highlighted selection">×</button>
        </span>
      `);
    }

    for (const att of this.pinnedAttachments) {
      parts.push(`
        <span class="ai-chip pinned">
          <span class="ai-chip-label">${escapeHtml(att.label)}</span>
          <button class="ai-chip-remove" data-remove="${escapeHtml(att.id)}" type="button" title="Remove">×</button>
        </span>
      `);
    }

    this.chipsEl.innerHTML = parts.join("");

    this.chipsEl.querySelector('[data-chip="page"]')?.addEventListener("click", () => {
      this.includeCurrentPage = !this.includeCurrentPage;
      this.renderChips();
    });
    this.chipsEl.querySelector('[data-chip="vault"]')?.addEventListener("click", () => {
      this.searchFolder = !this.searchFolder;
      this.renderChips();
    });
    this.chipsEl.querySelector('[data-chip="tools"]')?.addEventListener("click", () => {
      this.enableVaultTools = !this.enableVaultTools;
      try {
        localStorage.setItem("skillweaver.ai.vaultTools", this.enableVaultTools ? "1" : "0");
      } catch {
        // Ignore storage access errors
      }
      this.onToolPermissionsChange?.({
        enableVaultTools: this.enableVaultTools,
        enableWebSearch: this.enableWebSearch,
      });
      this.renderChips();
    });
    this.chipsEl.querySelector('[data-chip="web"]')?.addEventListener("click", () => {
      this.enableWebSearch = !this.enableWebSearch;
      try {
        localStorage.setItem("skillweaver.ai.webSearch", this.enableWebSearch ? "1" : "0");
      } catch {
        // Ignore storage access errors
      }
      this.onToolPermissionsChange?.({
        enableVaultTools: this.enableVaultTools,
        enableWebSearch: this.enableWebSearch,
      });
      this.renderChips();
    });
    this.chipsEl.querySelector('[data-chip="skills"]')?.addEventListener("click", () => {
      this.skillsDrawer.toggle();
    });
    this.chipsEl.querySelectorAll("[data-open-skill]").forEach((chip) => {
      chip.addEventListener("click", (e) => {
        if (e.target.closest("[data-unpin-skill]")) return;
        const skill = this.skills.find((s) => s.id === chip.dataset.openSkill);
        if (skill) {
          this.skillsDrawer.openEditForm(skill);
        }
      });
    });
    this.chipsEl.querySelectorAll("[data-unpin-skill]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.togglePinSkill(btn.dataset.unpinSkill, false, true);
      });
    });
    this.chipsEl.querySelector('[data-clear-focus="1"]')?.addEventListener("click", () => {
      this.onClearEditorSelection?.();
    });
    this.chipsEl.querySelectorAll("[data-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.remove;
        this.pinnedAttachments = this.pinnedAttachments.filter((a) => a.id !== id);
        this.renderChips();
      });
    });
  },
};
