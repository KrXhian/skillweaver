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

import assert from "node:assert/strict";
import test from "node:test";

function installMiniDom() {
  const listeners = new Map();
  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    _syncFromString(str) {
      this.set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    add(...cls) {
      for (const c of cls) this.set.add(c);
    }
    remove(...cls) {
      for (const c of cls) this.set.delete(c);
    }
    toggle(c, force) {
      const on = force === undefined ? !this.set.has(c) : Boolean(force);
      if (on) this.set.add(c);
      else this.set.delete(c);
      return on;
    }
    contains(c) {
      return this.set.has(c);
    }
  }

  class MockElement {
    constructor(tagName = "div") {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.dataset = {};
      this.attributes = new Map();
      this.classList = new MockClassList(this);
      this._listeners = new Map();
      this.hidden = false;
      this.tabIndex = -1;
      this.scrollTop = 0;
      this.clientHeight = 300;
      this._className = "";
      this._textContent = "";
      this._innerHTML = "";
    }
    set className(v) {
      this._className = String(v || "");
      this.classList._syncFromString(this._className);
    }
    get className() {
      return Array.from(this.classList.set).join(" ");
    }
    set innerHTML(v) {
      this._innerHTML = String(v || "");
      if (this._innerHTML === "") this.children = [];
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set textContent(v) {
      this._textContent = String(v ?? "");
    }
    get textContent() {
      return this._textContent;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    appendChild(child) {
      if (child._isFrag) {
        for (const c of child.children) this.appendChild(c);
        return child;
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    replaceChildren(...nodes) {
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    closest(sel) {
      const wantClass = sel.startsWith(".") ? sel.slice(1) : null;
      let cur = this;
      while (cur) {
        if (wantClass && cur.classList?.contains(wantClass)) return cur;
        if (!wantClass && cur.tagName?.toLowerCase() === sel.toLowerCase()) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const wantClass = sel.startsWith(".") ? sel.slice(1) : null;
      const out = [];
      const walk = (el) => {
        for (const c of el.children || []) {
          if (wantClass ? c.classList?.contains(wantClass) : true) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      ev.target = ev.target || this;
      ev.preventDefault = ev.preventDefault || (() => {});
      ev.stopPropagation = ev.stopPropagation || (() => {});
      for (const fn of this._listeners.get(ev.type) || []) {
        fn(ev);
      }
    }
    focus() {
      globalThis.document.activeElement = this;
    }
    select() {}
    getBoundingClientRect() {
      return { width: 240, height: 300, top: 0, left: 0 };
    }
  }

  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    innerWidth: 1200,
    innerHeight: 800,
  };
  globalThis.document = {
    activeElement: null,
    body: new MockElement("body"),
    createElement: (tag) => new MockElement(tag),
    createDocumentFragment: () => ({ _isFrag: true, children: [], appendChild(c) { this.children.push(c); } }),
    addEventListener() {},
  };
  globalThis.ResizeObserver = class {
    observe() {}
  };
  globalThis.requestAnimationFrame = (fn) => {
    fn();
    return 1;
  };
  return { MockElement };
}

test("QA-05 & QA-07: SidebarController exposes ARIA tree state, keyboard navigation, lazy loading, and modal labels", async () => {
  const { MockElement } = installMiniDom();
  const { ModalDialog, SidebarController } = await import("../ui/sidebar.js");

  const treeEl = new MockElement("div");
  treeEl.setAttribute("role", "tree");
  const contextMenuEl = new MockElement("div");
  contextMenuEl.hidden = true;
  const sidebarEl = new MockElement("aside");
  const resizerEl = new MockElement("div");
  const vaultHeaderEl = new MockElement("div");

  const openedFiles = [];
  let resolveLazy = null;
  const controller = new SidebarController(
    { treeEl, contextMenuEl, sidebarEl, resizerEl, vaultHeaderEl },
    {
      onOpenFile: (rel) => openedFiles.push(rel),
      onLoadDirChildren: () =>
        new Promise((resolve) => {
          resolveLazy = resolve;
        }),
      onResizeEnd: () => {},
    }
  );

  controller.setTree(
    [
      {
        name: "docs",
        rel_path: "docs",
        is_dir: true,
        has_children: true,
        children: [],
      },
      { name: "Readme.md", rel_path: "Readme.md", is_dir: false },
    ],
    "Readme.md"
  );

  const initialRows = treeEl.querySelectorAll(".tree-row");
  assert.equal(initialRows.length, 2);
  assert.equal(initialRows[0].getAttribute("aria-level"), "1");
  assert.equal(initialRows[0].getAttribute("aria-expanded"), "false");
  assert.equal(initialRows[0].getAttribute("aria-selected"), "false");
  assert.equal(initialRows[0].tabIndex, -1);
  assert.equal(initialRows[1].getAttribute("aria-selected"), "true");
  assert.equal(initialRows[1].tabIndex, 0);

  // Focus enters the tree onto the active item, then ArrowUp moves to `docs`
  initialRows[1].focus();
  treeEl.dispatchEvent({ type: "keydown", key: "ArrowUp", target: initialRows[1] });
  assert.equal(controller.focusedRelPath, "docs");
  assert.equal(globalThis.document.activeElement.dataset.relPath, "docs");

  // ArrowRight expands lazy branch `docs`; when children arrive, focus remains on `docs`
  treeEl.dispatchEvent({
    type: "keydown",
    key: "ArrowRight",
    target: globalThis.document.activeElement,
  });
  assert.equal(controller.expandedDirs.has("docs"), true);
  assert.equal(globalThis.document.activeElement.dataset.relPath, "docs");

  resolveLazy([{ name: "Guide.md", rel_path: "docs/Guide.md", is_dir: false }]);
  await new Promise((r) => setTimeout(r, 0));

  const expandedRows = treeEl.querySelectorAll(".tree-row");
  assert.equal(expandedRows.length, 3);
  assert.equal(expandedRows[0].getAttribute("aria-expanded"), "true");
  assert.equal(expandedRows[1].dataset.relPath, "docs/Guide.md");
  assert.equal(expandedRows[1].getAttribute("aria-level"), "2");
  assert.equal(globalThis.document.activeElement.dataset.relPath, "docs");

  // ArrowRight on already-expanded folder moves into child, Enter opens it, ArrowLeft returns to parent
  treeEl.dispatchEvent({
    type: "keydown",
    key: "ArrowRight",
    target: globalThis.document.activeElement,
  });
  assert.equal(globalThis.document.activeElement.dataset.relPath, "docs/Guide.md");
  treeEl.dispatchEvent({
    type: "keydown",
    key: "Enter",
    target: globalThis.document.activeElement,
  });
  assert.deepEqual(openedFiles, ["docs/Guide.md"]);

  treeEl.dispatchEvent({
    type: "keydown",
    key: "ArrowLeft",
    target: globalThis.document.activeElement,
  });
  assert.equal(globalThis.document.activeElement.dataset.relPath, "docs");

  // QA-07 ModalDialog labels
  const backdrop = new MockElement("div");
  const panel = new MockElement("div");
  panel.className = "modal-panel";
  backdrop.appendChild(panel);
  const titleEl = new MockElement("h2");
  const descEl = new MockElement("p");
  const fieldEl = new MockElement("input");
  const cancelBtn = new MockElement("button");
  const confirmBtn = new MockElement("button");
  const modal = new ModalDialog(backdrop, titleEl, descEl, fieldEl, cancelBtn, confirmBtn);

  const p = modal.prompt({
    title: "New Markdown Note",
    description: "Create in folder root",
    fieldLabel: "Note name",
  });
  assert.equal(fieldEl.getAttribute("aria-label"), "Note name");
  assert.equal(panel.getAttribute("aria-describedby"), "input-modal-desc");
  cancelBtn.dispatchEvent({ type: "click" });
  assert.equal(await p, null);

  // Dismissing an open confirmation dialog (e.g. on vault switch) closes it and resolves null
  const cfm = modal.confirm({
    title: "Delete Note?",
    description: "Move Shared.md to Deleted Notes?",
    confirmLabel: "Delete",
    danger: true,
    focusCancel: true,
  });
  assert.equal(globalThis.document.activeElement, cancelBtn, "F18: Cancel must be focused by default for destructive confirm");
  assert.equal(modal.isOpen(), true);
  assert.equal(backdrop.hidden, false);
  modal.dismiss();
  assert.equal(modal.isOpen(), false);
  assert.equal(backdrop.hidden, true);
  assert.equal(await cfm, null);
});
