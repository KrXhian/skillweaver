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

import test from "node:test";
import assert from "node:assert/strict";

import { classifyImageSrc, isLocalAssetImageSrc } from "../ui/editor/helpers.js";
import { editorCardMethods } from "../ui/editor/cards.js";
import { renderInlineFormattedText } from "../ui/ai/edits.js";
import { inlineMarkdownToHtml } from "../ui/inline.js";

test("classifyImageSrc isolates remote, local, allowed raster data, and blocked SVG/scheme URIs", () => {
  assert.deepEqual(classifyImageSrc("https://cdn.example.com/a.png"), {
    kind: "remote",
    host: "cdn.example.com",
    isHttps: true,
    isAllowedData: false,
  });
  assert.deepEqual(classifyImageSrc("http://insecure.example.com/a.png"), {
    kind: "remote",
    host: "insecure.example.com",
    isHttps: false,
    isAllowedData: false,
  });
  assert.deepEqual(classifyImageSrc("//cdn.example.com/a.png"), {
    kind: "remote",
    host: "cdn.example.com",
    isHttps: false,
    isAllowedData: false,
  });
  assert.equal(classifyImageSrc("_assets/images/pasted-1.png").kind, "local");
  assert.equal(isLocalAssetImageSrc("_assets/images/pasted-1.png"), true);
  assert.equal(isLocalAssetImageSrc("https://example.com/a.png"), false);
  assert.equal(isLocalAssetImageSrc("//example.com/a.png"), false);

  assert.equal(classifyImageSrc("data:image/png;base64,AAAA").isAllowedData, true);
  assert.equal(classifyImageSrc("data:image/svg+xml;base64,AAAA").isAllowedData, false);
  assert.equal(classifyImageSrc("javascript:alert(1)").kind, "invalid");
});

test("inline markdown and AI chat markdown do not emit automatic remote <img> elements", () => {
  const inlineHtml = inlineMarkdownToHtml("Look ![alt](https://tracker.example/pixel.png) <img src=\"https://tracker.example/x.png\">", null);
  assert.equal(inlineHtml.includes("<img"), false);
  assert.equal(inlineHtml.includes("https://tracker.example/pixel.png") || inlineHtml.includes("&lt;img"), true);

  const aiHtml = renderInlineFormattedText("Check ![alt](https://tracker.example/pixel.png) <img src='https://tracker.example/x.png'>", new Set());
  assert.equal(aiHtml.includes("<img"), false);
});

test("R1 & R2: editor remote image gate blocks automatic fetch, isolates per-row grants, revokes blobs, and drops stale loads", async () => {
  const prevDoc = globalThis.document;
  const prevUrl = globalThis.URL;
  const prevBlob = globalThis.Blob;

  const revoked = [];
  let blobSeq = 0;
  function makeEl(tag) {
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      hidden: false,
      disabled: false,
      src: "",
      alt: "",
      type: "",
      title: "",
      value: "",
      placeholder: "",
      draggable: false,
      tabIndex: -1,
      parentNode: null,
      children: [],
      _isRoot: false,
      get isConnected() {
        let cur = el;
        while (cur) {
          if (cur._isRoot) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() {
          return false;
        },
      },
      setAttribute() {},
      getAttribute() {
        return null;
      },
      appendChild(c) {
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatchEvent(ev) {
        ev.preventDefault = ev.preventDefault || (() => {});
        ev.stopPropagation = ev.stopPropagation || (() => {});
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      focus() {},
      querySelectorAll(sel) {
        const out = [];
        for (const c of el.children) {
          if (sel.startsWith(".") && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c);
          out.push(...c.querySelectorAll(sel));
        }
        return out;
      },
    };
    return el;
  }

  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    activeElement: null,
  };
  globalThis.Blob = class MockBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type;
    }
  };
  globalThis.URL = class extends URL {
    static createObjectURL() {
      return `blob:test/${++blobSeq}`;
    }
    static revokeObjectURL(u) {
      revoked.push(u);
    }
  };

  try {
    const fetchCalls = [];
    let pendingResolve = null;
    const ed = {
      docGen: 1,
      blocks: [
        { id: "b1", type: "image", src: "https://img.example.com/pic.png", alt: "First" },
        { id: "b2", type: "image", src: "https://img.example.com/pic.png", alt: "Second" },
        { id: "b3", type: "image", src: "http://insecure.example.com/x.png", alt: "Http" },
      ],
      _remoteImageGrants: new Map(),
      makeRemoteImageGrantKey(gen, b) {
        return `${gen}::${b.id}::${b.src}`;
      },
      revokeRemoteImageUrl(key) {
        const entry = this._remoteImageGrants.get(key);
        if (entry?.blobUrl) URL.revokeObjectURL(entry.blobUrl);
        this._remoteImageGrants.delete(key);
      },
      revokeAllRemoteImageUrls() {
        for (const k of Array.from(this._remoteImageGrants.keys())) this.revokeRemoteImageUrl(k);
      },
      onLoadRemoteImage(url) {
        fetchCalls.push(url);
        if (pendingResolve) {
          return new Promise((res) => {
            pendingResolve = res;
          });
        }
        return Promise.resolve({
          mime: "image/png",
          bytes_base64: "iVBORw0KGgo=",
          width: 1,
          height: 1,
          byte_len: 8,
        });
      },
      ...editorCardMethods,
    };

    const root = makeEl("div");
    root._isRoot = true;
    const card1 = ed.createImageCard(ed.blocks[0], 0);
    const card2 = ed.createImageCard(ed.blocks[1], 1);
    const card3 = ed.createImageCard(ed.blocks[2], 2);
    root.appendChild(card1);
    root.appendChild(card2);
    root.appendChild(card3);

    // Zero remote image requests before user approval
    assert.equal(fetchCalls.length, 0);
    const img1 = card1.querySelectorAll(".block-image-el")[0];
    const img2 = card2.querySelectorAll(".block-image-el")[0];
    assert.equal(img1.src, "");
    assert.equal(img1.hidden, true);

    // Host is displayed on consent gate; insecure http:// has no load button
    const gate1Title = card1.querySelectorAll(".block-image-remote-title")[0];
    assert.match(gate1Title.textContent, /img\.example\.com/);
    assert.equal(card3.querySelectorAll(".block-image-remote-btn").length, 0);

    // Approve row 1 only: only row 1 loads via blob:, row 2 with identical URL stays blocked!
    const btn1 = card1.querySelectorAll(".block-image-remote-btn")[0];
    btn1.dispatchEvent({ type: "click" });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(fetchCalls, ["https://img.example.com/pic.png"]);
    assert.equal(img1.src, "blob:test/1");
    assert.equal(img1.hidden, false);
    assert.equal(img2.src, "");
    assert.equal(img2.hidden, true);
    assert.equal(ed.blocks[0].src, "https://img.example.com/pic.png");

    // Note switch mid-load: late response must not grant or leak a blob URL
    pendingResolve = true;
    const btn2 = card2.querySelectorAll(".block-image-remote-btn")[0];
    let resolveLate;
    ed.onLoadRemoteImage = () =>
      new Promise((res) => {
        resolveLate = res;
      });
    btn2.dispatchEvent({ type: "click" });
    ed.docGen += 1;
    ed.revokeAllRemoteImageUrls();
    assert.deepEqual(revoked, ["blob:test/1"]);
    resolveLate({ mime: "image/png", bytes_base64: "iVBORw0KGgo=", width: 1, height: 1, byte_len: 8 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(img2.src, "");
    assert.equal(ed._remoteImageGrants.size, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.URL = prevUrl;
    globalThis.Blob = prevBlob;
  }
});
