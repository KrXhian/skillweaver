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

// Minimal spec-aligned DOM/Range/Selection implementation for pure Node unit tests.

export const NODE = {
  ELEMENT_NODE: 1,
  TEXT_NODE: 3,
  COMMENT_NODE: 8,
  DOCUMENT_FRAGMENT_NODE: 11,
};

export const NODE_FILTER = {
  SHOW_ELEMENT: 1,
  SHOW_TEXT: 4,
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
};

export const RANGE_CONST = {
  START_TO_START: 0,
  START_TO_END: 1,
  END_TO_END: 2,
  END_TO_START: 3,
};

function escapeAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function escapeText(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, "\u00A0")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseSimpleSelectorPart(part) {
  const tokens = part.trim().match(/(?:[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g) || [];
  let tag = null;
  const classes = [];
  const attrs = [];
  for (const tok of tokens) {
    if (tok.startsWith(".")) classes.push(tok.slice(1));
    else if (tok.startsWith("[")) {
      const m = tok.slice(1, -1).match(/^([a-zA-Z0-9_-]+)(?:="([^"]*)")?$/);
      if (m) attrs.push([m[1], m[2]]);
    } else {
      tag = tok.toUpperCase();
    }
  }
  return { tag, classes, attrs };
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== NODE.ELEMENT_NODE || !selector) return false;
  const list = String(selector).split(",").map((s) => s.trim()).filter(Boolean);
  for (const sel of list) {
    const parts = sel.split(/\s+/).filter(Boolean);
    const last = parseSimpleSelectorPart(parts[parts.length - 1]);
    if (last.tag && el.tagName !== last.tag) continue;
    if (last.classes.some((c) => !el.classList.contains(c))) continue;
    if (last.attrs.some(([k, v]) => (v === undefined ? !el.hasAttribute(k) : el.getAttribute(k) !== v))) {
      continue;
    }
    if (parts.length === 1) return true;
    // Compound descendant check (e.g. "span.sw-inline-color") already single-part;
    // handle simple ancestor chain if present.
    let cur = el.parentElement;
    let pi = parts.length - 2;
    while (cur && pi >= 0) {
      const p = parseSimpleSelectorPart(parts[pi]);
      const ok =
        (!p.tag || cur.tagName === p.tag) &&
        p.classes.every((c) => cur.classList.contains(c)) &&
        p.attrs.every(([k, v]) => (v === undefined ? cur.hasAttribute(k) : cur.getAttribute(k) === v));
      if (ok) pi -= 1;
      cur = cur.parentElement;
    }
    if (pi < 0) return true;
  }
  return false;
}

class MiniNode {
  constructor(nodeType) {
    this.nodeType = nodeType;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === NODE.ELEMENT_NODE
      ? this.parentNode
      : null;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] : null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[i + 1]
      : null;
  }

  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return Boolean(cur._isDocRoot);
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  addEventListener(type, fn) {
    let list = this._listeners.get(type);
    if (!list) {
      list = [];
      this._listeners.set(type, list);
    }
    list.push(fn);
  }

  dispatchEvent(evt) {
    const e = evt || {};
    if (!e.target) e.target = this;
    if (typeof e.preventDefault !== "function") {
      e.defaultPrevented = false;
      e.preventDefault = () => { e.defaultPrevented = true; };
    }
    if (typeof e.stopPropagation !== "function") {
      e.stopPropagation = () => {};
    }
    const list = this._listeners.get(e.type) || [];
    for (const fn of [...list]) fn.call(this, e);
    return !e.defaultPrevented;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  insertBefore(node, ref) {
    if (node.nodeType === NODE.DOCUMENT_FRAGMENT_NODE) {
      const kids = [...node.childNodes];
      for (const k of kids) this.insertBefore(k, ref);
      return node;
    }
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    if (ref === null || ref === undefined) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
    }
    return node;
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx === -1) throw new Error("Node is not a child");
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    return node;
  }

  replaceChild(newNode, oldNode) {
    this.insertBefore(newNode, oldNode);
    return this.removeChild(oldNode);
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

class MiniText extends MiniNode {
  constructor(value = "") {
    super(NODE.TEXT_NODE);
    this.nodeValue = String(value);
  }
  get length() {
    return this.nodeValue.length;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? "");
  }
  splitText(offset) {
    const off = Math.max(0, Math.min(this.nodeValue.length, offset));
    const right = new MiniText(this.nodeValue.slice(off));
    this.nodeValue = this.nodeValue.slice(0, off);
    if (this.parentNode) {
      this.parentNode.insertBefore(right, this.nextSibling);
    }
    return right;
  }
  cloneNode() {
    return new MiniText(this.nodeValue);
  }
}

class MiniComment extends MiniNode {
  constructor(data = "") {
    super(NODE.COMMENT_NODE);
    this.nodeValue = String(data);
  }
  get textContent() {
    return this.nodeValue;
  }
  cloneNode() {
    return new MiniComment(this.nodeValue);
  }
}

class MiniFragment extends MiniNode {
  constructor() {
    super(NODE.DOCUMENT_FRAGMENT_NODE);
  }
  get textContent() {
    return this.childNodes.map((c) => (c.nodeType === NODE.COMMENT_NODE ? "" : c.textContent)).join("");
  }
  querySelector(selector) {
    return queryFirst(this, selector);
  }
  querySelectorAll(selector) {
    return queryAll(this, selector);
  }
  cloneNode(deep = false) {
    const f = new MiniFragment();
    if (deep) {
      for (const c of this.childNodes) f.appendChild(c.cloneNode(true));
    }
    return f;
  }
}

function queryAll(root, selector, out = []) {
  for (const child of root.childNodes) {
    if (child.nodeType === NODE.ELEMENT_NODE) {
      if (matchesSelector(child, selector)) out.push(child);
      queryAll(child, selector, out);
    }
  }
  return out;
}

function queryFirst(root, selector) {
  for (const child of root.childNodes) {
    if (child.nodeType === NODE.ELEMENT_NODE) {
      if (matchesSelector(child, selector)) return child;
      const found = queryFirst(child, selector);
      if (found) return found;
    }
  }
  return null;
}

function camelToDash(k) {
  return k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function dashToCamel(k) {
  return k.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class MiniElement extends MiniNode {
  constructor(tagName) {
    super(NODE.ELEMENT_NODE);
    this.tagName = String(tagName).toUpperCase();
    this._attrs = new Map();
    this.style = {};
    this.spellcheck = true;
    const self = this;
    this.dataset = new Proxy(
      {},
      {
        get(_, prop) {
          if (typeof prop !== "string") return undefined;
          return self.getAttribute(`data-${camelToDash(prop)}`) ?? undefined;
        },
        set(_, prop, val) {
          self.setAttribute(`data-${camelToDash(String(prop))}`, String(val));
          return true;
        },
        deleteProperty(_, prop) {
          self.removeAttribute(`data-${camelToDash(String(prop))}`);
          return true;
        },
      }
    );
    this.classList = {
      contains(cls) {
        return self._getClasses().has(cls);
      },
      add(...clss) {
        const s = self._getClasses();
        for (const c of clss) if (c) s.add(c);
        self._setClasses(s);
      },
      remove(...clss) {
        const s = self._getClasses();
        for (const c of clss) s.delete(c);
        self._setClasses(s);
      },
      toggle(cls, force) {
        const s = self._getClasses();
        const next = force === undefined ? !s.has(cls) : Boolean(force);
        if (next) s.add(cls);
        else s.delete(cls);
        self._setClasses(s);
        return next;
      },
    };
  }

  _getClasses() {
    const raw = this._attrs.get("class") || "";
    return new Set(raw.split(/\s+/).filter(Boolean));
  }

  _setClasses(set) {
    const val = Array.from(set).join(" ");
    if (val) this._attrs.set("class", val);
    else this._attrs.delete("class");
  }

  get className() {
    return this._attrs.get("class") || "";
  }

  set className(val) {
    if (val) this._attrs.set("class", String(val));
    else this._attrs.delete("class");
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === NODE.ELEMENT_NODE);
  }

  focus() {
    if (globalThis.document?.setActiveElement) {
      globalThis.document.setActiveElement(this);
    }
  }

  setAttribute(k, v) {
    this._attrs.set(String(k).toLowerCase(), String(v));
  }

  getAttribute(k) {
    const key = String(k).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(k) {
    return this._attrs.has(String(k).toLowerCase());
  }

  removeAttribute(k) {
    this._attrs.delete(String(k).toLowerCase());
  }

  matches(sel) {
    return matchesSelector(this, sel);
  }

  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === NODE.ELEMENT_NODE) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(sel) {
    return queryFirst(this, sel);
  }

  querySelectorAll(sel) {
    return queryAll(this, sel);
  }

  get textContent() {
    return this.childNodes
      .map((c) => (c.nodeType === NODE.COMMENT_NODE ? "" : c.textContent))
      .join("");
  }

  set textContent(v) {
    this.childNodes = [];
    const s = String(v ?? "");
    if (s.length) this.appendChild(new MiniText(s));
  }

  cloneNode(deep = false) {
    const el = new MiniElement(this.tagName);
    for (const [k, v] of this._attrs.entries()) el._attrs.set(k, v);
    el.spellcheck = this.spellcheck;
    if (deep) {
      for (const c of this.childNodes) el.appendChild(c.cloneNode(true));
    }
    return el;
  }

  get innerHTML() {
    return this.childNodes.map(serializeNode).join("");
  }

  set innerHTML(html) {
    this.childNodes = [];
    parseHtmlInto(this, String(html ?? ""));
  }
}

const VOID_TAGS = new Set(["BR", "IMG", "HR", "INPUT"]);

function serializeNode(node) {
  if (node.nodeType === NODE.TEXT_NODE) return escapeText(node.nodeValue);
  if (node.nodeType === NODE.COMMENT_NODE) return `<!--${node.nodeValue}-->`;
  if (node.nodeType === NODE.ELEMENT_NODE) {
    const tag = node.tagName.toLowerCase();
    let attrs = "";
    for (const [k, v] of node._attrs.entries()) {
      attrs += ` ${k}="${escapeAttr(v)}"`;
    }
    if (VOID_TAGS.has(node.tagName)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${node.childNodes.map(serializeNode).join("")}</${tag}>`;
  }
  return "";
}

function parseHtmlInto(root, html) {
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    const top = stack[stack.length - 1];
    if (m[0].startsWith("<!--")) {
      top.appendChild(new MiniComment(m[0].slice(4, -3)));
    } else if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const el = new MiniElement(m[2]);
      const attrStr = m[3] || "";
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let am;
      while ((am = attrRe.exec(attrStr)) !== null) {
        const val = am[2] ?? am[3] ?? am[4] ?? "";
        el.setAttribute(am[1], decodeEntities(val));
      }
      top.appendChild(el);
      if (!m[4] && !VOID_TAGS.has(el.tagName)) {
        stack.push(el);
      }
    } else if (m[5]) {
      top.appendChild(new MiniText(decodeEntities(m[5])));
    }
  }
}

function getNodePath(node) {
  const path = [];
  let cur = node;
  while (cur.parentNode) {
    path.push(cur.parentNode.childNodes.indexOf(cur));
    cur = cur.parentNode;
  }
  path.reverse();
  return { root: cur, path };
}

function comparePoints(c1, o1, c2, o2) {
  if (c1 === c2) return o1 < o2 ? -1 : o1 > o2 ? 1 : 0;
  const p1 = getNodePath(c1);
  const p2 = getNodePath(c2);
  if (p1.root !== p2.root) return 0;
  const a1 = [...p1.path, o1];
  const a2 = [...p2.path, o2];
  const minLen = Math.min(a1.length, a2.length);
  for (let i = 0; i < minLen; i += 1) {
    if (a1[i] !== a2[i]) return a1[i] < a2[i] ? -1 : 1;
  }
  return a1.length < a2.length ? -1 : a1.length > a2.length ? 1 : 0;
}

function lowestCommonAncestor(a, b) {
  const ancestors = new Set();
  let cur = a;
  while (cur) {
    ancestors.add(cur);
    cur = cur.parentNode;
  }
  cur = b;
  while (cur) {
    if (ancestors.has(cur)) return cur;
    cur = cur.parentNode;
  }
  return null;
}

class MiniRange {
  constructor() {
    this.startContainer = null;
    this.startOffset = 0;
    this.endContainer = null;
    this.endOffset = 0;
  }

  get collapsed() {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }

  get commonAncestorContainer() {
    return lowestCommonAncestor(this.startContainer, this.endContainer);
  }

  setStart(node, offset) {
    this.startContainer = node;
    this.startOffset = offset;
  }

  setEnd(node, offset) {
    this.endContainer = node;
    this.endOffset = offset;
  }

  setStartBefore(node) {
    this.startContainer = node.parentNode;
    this.startOffset = node.parentNode.childNodes.indexOf(node);
  }

  setStartAfter(node) {
    this.startContainer = node.parentNode;
    this.startOffset = node.parentNode.childNodes.indexOf(node) + 1;
  }

  setEndBefore(node) {
    this.endContainer = node.parentNode;
    this.endOffset = node.parentNode.childNodes.indexOf(node);
  }

  setEndAfter(node) {
    this.endContainer = node.parentNode;
    this.endOffset = node.parentNode.childNodes.indexOf(node) + 1;
  }

  selectNode(node) {
    this.setStartBefore(node);
    this.setEndAfter(node);
  }

  selectNodeContents(node) {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node.nodeType === NODE.TEXT_NODE ? node.length : node.childNodes.length;
  }

  collapse(toStart = false) {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }

  cloneRange() {
    const r = new MiniRange();
    r.setStart(this.startContainer, this.startOffset);
    r.setEnd(this.endContainer, this.endOffset);
    return r;
  }

  compareBoundaryPoints(how, sourceRange) {
    if (how === RANGE_CONST.START_TO_START) {
      return comparePoints(this.startContainer, this.startOffset, sourceRange.startContainer, sourceRange.startOffset);
    }
    if (how === RANGE_CONST.END_TO_END) {
      return comparePoints(this.endContainer, this.endOffset, sourceRange.endContainer, sourceRange.endOffset);
    }
    if (how === RANGE_CONST.START_TO_END) {
      return comparePoints(this.endContainer, this.endOffset, sourceRange.startContainer, sourceRange.startOffset);
    }
    if (how === RANGE_CONST.END_TO_START) {
      return comparePoints(this.startContainer, this.startOffset, sourceRange.endContainer, sourceRange.endOffset);
    }
    return 0;
  }

  _extractOrClone(extract) {
    const frag = new MiniFragment();
    if (this.collapsed) return frag;

    if (
      this.startContainer === this.endContainer &&
      this.startContainer.nodeType === NODE.TEXT_NODE
    ) {
      const t = this.startContainer;
      const slice = t.nodeValue.slice(this.startOffset, this.endOffset);
      if (extract) {
        const tail = t.nodeValue.slice(this.endOffset);
        t.nodeValue = t.nodeValue.slice(0, this.startOffset);
        if (tail.length > 0 && t.parentNode) {
          const tailNode = new MiniText(tail);
          t.parentNode.insertBefore(tailNode, t.nextSibling);
          this.setStart(t.parentNode, t.parentNode.childNodes.indexOf(tailNode));
          this.collapse(true);
        } else {
          this.endOffset = this.startOffset;
        }
      }
      frag.appendChild(new MiniText(slice));
      return frag;
    }

    const common = this.commonAncestorContainer;
    if (!common) return frag;

    const topKids = [...common.childNodes];
    const startDirectChild = (node) => {
      let cur = node;
      while (cur && cur.parentNode !== common) cur = cur.parentNode;
      return cur;
    };

    const startIsCommon = this.startContainer === common;
    const endIsCommon = this.endContainer === common;
    const startChild = startIsCommon ? null : startDirectChild(this.startContainer);
    const endChild = endIsCommon ? null : startDirectChild(this.endContainer);

    const startIdx = startIsCommon ? this.startOffset : topKids.indexOf(startChild);
    const endIdxExclusive = endIsCommon ? this.endOffset : topKids.indexOf(endChild) + 1;
    if (startIdx < 0 || endIdxExclusive <= startIdx) return frag;

    const afterAnchor = endIdxExclusive < topKids.length ? topKids[endIdxExclusive] : null;
    let leadAnchor = null;

    const extractFromStartBoundary = (node, startContainer, startOffset) => {
      if (node.nodeType === NODE.TEXT_NODE) {
        if (startOffset === 0) return extract ? node : node.cloneNode(true);
        const piece = node.nodeValue.slice(startOffset);
        if (extract) {
          node.nodeValue = node.nodeValue.slice(0, startOffset);
          leadAnchor = node;
        }
        return piece.length > 0 ? new MiniText(piece) : null;
      }
      const kids = [...node.childNodes];
      const sc = startContainer === node ? null : (() => {
        let cur = startContainer;
        while (cur && cur.parentNode !== node) cur = cur.parentNode;
        return cur;
      })();
      const si = startContainer === node ? startOffset : kids.indexOf(sc);
      const copy = node.cloneNode(false);
      for (let i = si; i < kids.length; i += 1) {
        const k = kids[i];
        if (i === si && sc) {
          const sub = extractFromStartBoundary(k, startContainer, startOffset);
          if (sub) copy.appendChild(sub);
        } else {
          copy.appendChild(extract ? k : k.cloneNode(true));
        }
      }
      return copy;
    };

    const extractFromEndBoundary = (node, endContainer, endOffset) => {
      if (node.nodeType === NODE.TEXT_NODE) {
        if (endOffset >= node.length) return extract ? node : node.cloneNode(true);
        const piece = node.nodeValue.slice(0, endOffset);
        if (extract) {
          node.nodeValue = node.nodeValue.slice(endOffset);
        }
        return piece.length > 0 ? new MiniText(piece) : null;
      }
      const kids = [...node.childNodes];
      const ec = endContainer === node ? null : (() => {
        let cur = endContainer;
        while (cur && cur.parentNode !== node) cur = cur.parentNode;
        return cur;
      })();
      const ei = endContainer === node ? endOffset : kids.indexOf(ec) + 1;
      const copy = node.cloneNode(false);
      for (let i = 0; i < ei && i < kids.length; i += 1) {
        const k = kids[i];
        if (i === ei - 1 && ec) {
          const sub = extractFromEndBoundary(k, endContainer, endOffset);
          if (sub) copy.appendChild(sub);
        } else {
          copy.appendChild(extract ? k : k.cloneNode(true));
        }
      }
      return copy;
    };

    const origStartContainer = this.startContainer;
    const origStartOffset = this.startOffset;
    const origEndContainer = this.endContainer;
    const origEndOffset = this.endOffset;
    let tailAnchor = afterAnchor;

    for (let i = startIdx; i < endIdxExclusive && i < topKids.length; i += 1) {
      const k = topKids[i];
      const isStartBoundary = i === startIdx && !startIsCommon;
      const isEndBoundary = i === endIdxExclusive - 1 && !endIsCommon;

      if (isStartBoundary && !isEndBoundary) {
        const sub = extractFromStartBoundary(k, origStartContainer, origStartOffset);
        if (sub) frag.appendChild(sub);
      } else if (isEndBoundary && !isStartBoundary) {
        const sub = extractFromEndBoundary(k, origEndContainer, origEndOffset);
        if (sub) frag.appendChild(sub);
        if (extract && k.parentNode === common) {
          tailAnchor = k;
        }
      } else if (isStartBoundary && isEndBoundary) {
        const sub = extractFromStartBoundary(k, origStartContainer, origStartOffset);
        if (sub) frag.appendChild(sub);
      } else {
        frag.appendChild(extract ? k : k.cloneNode(true));
      }
    }

    if (extract) {
      let collapseOffset;
      if (leadAnchor && leadAnchor.parentNode === common) {
        collapseOffset = common.childNodes.indexOf(leadAnchor) + 1;
      } else if (tailAnchor && tailAnchor.parentNode === common) {
        collapseOffset = common.childNodes.indexOf(tailAnchor);
      } else {
        collapseOffset = Math.min(startIdx, common.childNodes.length);
      }
      collapseOffset = Math.max(0, Math.min(common.childNodes.length, collapseOffset));
      this.setStart(common, collapseOffset);
      this.collapse(true);
    }

    return frag;
  }

  cloneContents() {
    return this._extractOrClone(false);
  }

  extractContents() {
    return this._extractOrClone(true);
  }

  deleteContents() {
    this._extractOrClone(true);
  }

  insertNode(node) {
    if (this.startContainer.nodeType === NODE.TEXT_NODE) {
      const t = this.startContainer;
      const parent = t.parentNode;
      if (this.startOffset === 0) {
        parent.insertBefore(node, t);
      } else if (this.startOffset >= t.length) {
        parent.insertBefore(node, t.nextSibling);
      } else {
        const right = t.splitText(this.startOffset);
        parent.insertBefore(node, right);
      }
      this.startContainer = parent;
      this.startOffset = parent.childNodes.indexOf(node);
    } else {
      const ref = this.startContainer.childNodes[this.startOffset] || null;
      this.startContainer.insertBefore(node, ref);
    }
  }

  toString() {
    return this.cloneContents().textContent;
  }

  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
}

class MiniTreeWalker {
  constructor(root, whatToShow, filter) {
    this._nodes = [];
    this._idx = -1;
    const visit = (node) => {
      for (const child of node.childNodes) {
        const typeMask = child.nodeType === NODE.ELEMENT_NODE
          ? NODE_FILTER.SHOW_ELEMENT
          : child.nodeType === NODE.TEXT_NODE
            ? NODE_FILTER.SHOW_TEXT
            : 0;
        let decision = NODE_FILTER.FILTER_SKIP;
        if (typeMask & whatToShow) {
          decision = filter?.acceptNode ? filter.acceptNode(child) : NODE_FILTER.FILTER_ACCEPT;
        }
        if (decision === NODE_FILTER.FILTER_REJECT) continue;
        if (decision === NODE_FILTER.FILTER_ACCEPT) this._nodes.push(child);
        if (child.nodeType === NODE.ELEMENT_NODE) visit(child);
      }
    };
    visit(root);
  }
  nextNode() {
    this._idx += 1;
    return this._idx < this._nodes.length ? this._nodes[this._idx] : null;
  }
}

export function installMiniDom() {
  const body = new MiniElement("body");
  body._isDocRoot = true;

  let _focused = true;
  let _activeElement = body;
  let _ranges = [];
  let _anchor = null;
  let _focus = null;

  const selection = {
    get rangeCount() {
      return _ranges.length;
    },
    get isCollapsed() {
      return _ranges.length === 0 || _ranges[0].collapsed;
    },
    get anchorNode() {
      return _anchor ? _anchor.node : _ranges[0]?.startContainer || null;
    },
    get anchorOffset() {
      return _anchor ? _anchor.offset : _ranges[0]?.startOffset || 0;
    },
    get focusNode() {
      return _focus ? _focus.node : _ranges[0]?.endContainer || null;
    },
    get focusOffset() {
      return _focus ? _focus.offset : _ranges[0]?.endOffset || 0;
    },
    getRangeAt(i) {
      return _ranges[i];
    },
    removeAllRanges() {
      _ranges = [];
      _anchor = null;
      _focus = null;
    },
    addRange(r) {
      _ranges = [r];
      _anchor = { node: r.startContainer, offset: r.startOffset };
      _focus = { node: r.endContainer, offset: r.endOffset };
    },
    setBaseAndExtent(an, ao, fn, fo) {
      _anchor = { node: an, offset: ao };
      _focus = { node: fn, offset: fo };
      const r = new MiniRange();
      if (comparePoints(an, ao, fn, fo) <= 0) {
        r.setStart(an, ao);
        r.setEnd(fn, fo);
      } else {
        r.setStart(fn, fo);
        r.setEnd(an, ao);
      }
      _ranges = [r];
    },
  };

  const docListeners = new Map();
  const doc = {
    body,
    get activeElement() {
      return _activeElement;
    },
    setActiveElement(el) {
      _activeElement = el;
    },
    hasFocus() {
      return _focused;
    },
    setHasFocus(v) {
      _focused = Boolean(v);
    },
    createElement(tag) {
      return new MiniElement(tag);
    },
    createTextNode(text) {
      return new MiniText(text);
    },
    createComment(data) {
      return new MiniComment(data);
    },
    createDocumentFragment() {
      return new MiniFragment();
    },
    createRange() {
      return new MiniRange();
    },
    createTreeWalker(root, whatToShow, filter) {
      return new MiniTreeWalker(root, whatToShow, filter);
    },
    addEventListener(type, fn) {
      let list = docListeners.get(type);
      if (!list) {
        list = [];
        docListeners.set(type, list);
      }
      list.push(fn);
    },
    dispatchEvent(evt) {
      const list = docListeners.get(evt.type) || [];
      for (const fn of [...list]) fn(evt);
    },
    getSelection() {
      return selection;
    },
  };

  globalThis.Node = NODE;
  globalThis.NodeFilter = NODE_FILTER;
  globalThis.Range = RANGE_CONST;
  globalThis.document = doc;
  globalThis.window = {
    getSelection: () => selection,
    innerWidth: 1280,
    innerHeight: 800,
  };
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};

  return { doc, body, selection };
}
