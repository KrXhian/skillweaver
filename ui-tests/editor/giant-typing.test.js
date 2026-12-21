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

import {
  createRangeAtCharOffsets,
  gcBitAdd,
  gcBitFindIndex,
  gcBitPrefixSum,
  getCaretOffsetInText,
  getSelectionCharOffsets,
  scrollRangeIntoContainer,
  setCaretAtCharOffset,
  setSelectionByCharOffsets,
} from "../../ui/editor/helpers.js";
import { BlockEditor } from "../../ui/editor.js";
import { GIANT_CHUNK_CHARS, inlineMarkdownToHtml, tryAutoFormatInline } from "../../ui/inline.js";

function makeChunkNode(text, idx) {
  const textNode = {
    nodeType: 3,
    nodeValue: text,
    parentNode: null,
    parentElement: null,
  };
  const chunk = {
    nodeType: 1,
    tagName: "SPAN",
    classList: { contains: (cls) => cls === "sw-giant-chunk" },
    children: [],
    childNodes: [textNode],
    firstChild: textNode,
    textContent: text,
    _swChunkIdx: idx,
    _swCleanLen: text.replace(/\u200B/g, "").length,
    parentNode: null,
  };
  textNode.parentNode = chunk;
  textNode.parentElement = chunk;
  return { chunk, textNode };
}

test("getCaretOffsetInText uses chunk-aware O(chunks) math without Range cloning for giant blocks", () => {
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

  const c0 = makeChunkNode("a".repeat(4096), 0);
  const c1 = makeChunkNode("b".repeat(4096), 1);
  const c2 = makeChunkNode("c\u200Bdef", 2);
  const root = {
    classList: { contains: (cls) => cls === "is-giant-block" },
    childNodes: [c0.chunk, c1.chunk, c2.chunk],
    contains(target) {
      return (
        target === this ||
        target === c0.chunk ||
        target === c0.textNode ||
        target === c1.chunk ||
        target === c1.textNode ||
        target === c2.chunk ||
        target === c2.textNode
      );
    },
  };
  c0.chunk.parentNode = root;
  c1.chunk.parentNode = root;
  c2.chunk.parentNode = root;

  let cloneCalls = 0;
  const makeSel = (container, offset) => ({
    rangeCount: 1,
    getRangeAt: () => ({
      startContainer: container,
      startOffset: offset,
      cloneRange: () => {
        cloneCalls++;
        throw new Error("Should not cloneRange on pure single-text giant chunk");
      },
    }),
  });

  try {
    globalThis.window = { getSelection: () => makeSel(c0.textNode, 17) };
    assert.equal(getCaretOffsetInText(root), 17);

    globalThis.window = { getSelection: () => makeSel(c1.textNode, 500) };
    assert.equal(getCaretOffsetInText(root), 4096 + 500);

    globalThis.window = { getSelection: () => makeSel(c2.textNode, 4) };
    assert.equal(getCaretOffsetInText(root), 8192 + 3); // "c\u200Bde" -> 3 clean chars

    globalThis.window = { getSelection: () => makeSel(root, 2) };
    assert.equal(getCaretOffsetInText(root), 8192);
    assert.equal(cloneCalls, 0);
  } finally {
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});

test("tryAutoFormatInline fast-exits on non-marker characters while preserving closing markers", () => {
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

  try {
    let sliceCalled = false;
    const textNode = {
      nodeType: 3,
      nodeValue: {
        length: 6,
        charCodeAt: (i) => "helloa".charCodeAt(i),
        slice: () => {
          sliceCalled = true;
          return "helloa";
        },
      },
      parentElement: { closest: () => null },
    };
    const root = { contains: (n) => n === textNode };
    globalThis.window = {
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: true,
        getRangeAt: () => ({ startContainer: textNode, startOffset: 6 }),
      }),
    };
    assert.equal(tryAutoFormatInline(root), false);
    assert.equal(sliceCalled, false);
  } finally {
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});

test("inlineMarkdownToHtml emits plain sw-giant-chunk spans matching GIANT_CHUNK_CHARS for 100k+ single run", () => {
  const text = "x".repeat(GIANT_CHUNK_CHARS * 25 + 17);
  const html = inlineMarkdownToHtml(text, null, { chunkGiantRuns: true });
  const matches = html.match(/<span class="sw-giant-chunk">/g) || [];
  assert.equal(matches.length, 26);
});

test("gcBitAdd/gcBitPrefixSum keep O(log chunks) prefix sums exact across updates", () => {
  const sizes = [4096, 4096, 4096, 1234, 4096, 99];
  const bit = new Int32Array(sizes.length + 1);
  for (let i = 0; i < sizes.length; i++) gcBitAdd(bit, i, sizes[i]);

  const checkAll = () => {
    let expected = 0;
    for (let i = 0; i <= sizes.length; i++) {
      assert.equal(gcBitPrefixSum(bit, i), expected);
      if (i < sizes.length) expected += sizes[i];
    }
  };
  checkAll();

  gcBitAdd(bit, 0, -3);
  sizes[0] -= 3;
  gcBitAdd(bit, 3, 17);
  sizes[3] += 17;
  gcBitAdd(bit, 5, -9);
  sizes[5] -= 9;
  checkAll();
});

test("getCaretOffsetInText uses Fenwick prefix sums when _swGiantChunks.bit is present", () => {
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  const c0 = makeChunkNode("a".repeat(4096), 0);
  const c1 = makeChunkNode("b".repeat(4096), 1);
  const c2 = makeChunkNode("c".repeat(4096), 2);
  const bit = new Int32Array(4);
  gcBitAdd(bit, 0, 4096);
  gcBitAdd(bit, 1, 4096);
  gcBitAdd(bit, 2, 4096);
  const root = {
    classList: { contains: (cls) => cls === "is-giant-block" },
    childNodes: [c0.chunk, c1.chunk, c2.chunk],
    _swGiantChunks: { chunks: [c0.chunk, c1.chunk, c2.chunk], bit },
    contains: (t) => [c0.chunk, c0.textNode, c1.chunk, c1.textNode, c2.chunk, c2.textNode].includes(t),
  };
  c0.chunk.parentNode = root;
  c1.chunk.parentNode = root;
  c2.chunk.parentNode = root;
  try {
    globalThis.window = {
      getSelection: () => ({
        rangeCount: 1,
        getRangeAt: () => ({ startContainer: c2.textNode, startOffset: 25 }),
      }),
    };
    assert.equal(getCaretOffsetInText(root), 8192 + 25);

    // Update chunk 0 length via Fenwick tree and confirm offset shifts immediately.
    gcBitAdd(bit, 0, -4);
    assert.equal(getCaretOffsetInText(root), 8188 + 25);
  } finally {
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});

test("getCaretOffsetInText ignores stale _swCleanLen when giant-block cache is null", () => {
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  try {
    for (const [label, delta, rootAnchor] of [
      ["unchanged control", 0, false],
      ["cross-span shrink", -3, false],
      ["cross-span growth", 96, false],
      ["root boundary", -3, true],
    ]) {
      const root = {
        classList: { contains: (c) => c === "is-giant-block" },
        _swGiantChunks: null,
        contains: () => true,
      };
      const mk = (text, i) => {
        const span = { _swCleanLen: 4096, _swChunkIdx: i, parentNode: root, textContent: text, nodeType: 1 };
        span.childNodes = [{ nodeType: 3, nodeValue: text, parentNode: span, textContent: text }];
        return span;
      };
      const a = mk("x".repeat(4096 + delta), 0);
      const b = mk("y".repeat(4096), 1);
      const c = mk("z".repeat(4096), 2);
      root.childNodes = [a, b, c];
      const range = { startContainer: rootAnchor ? root : c.childNodes[0], startOffset: rootAnchor ? 2 : 10 };
      globalThis.window = { getSelection: () => ({ rangeCount: 1, getRangeAt: () => range }) };
      const expected = a.textContent.length + b.textContent.length + (rootAnchor ? 0 : 10);
      assert.equal(getCaretOffsetInText(root), expected, label);
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});

test("getSelectionCharOffsets handles collapsed, forward, backward, Fenwick cache, and stale _swCleanLen", () => {
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  try {
    const c0 = makeChunkNode("a".repeat(4096), 0);
    const c1 = makeChunkNode("b".repeat(4096), 1);
    const c2 = makeChunkNode("c\u200Bdef", 2);
    const bit = new Int32Array(4);
    gcBitAdd(bit, 0, 4096);
    gcBitAdd(bit, 1, 4096);
    gcBitAdd(bit, 2, 4);
    const root = {
      classList: { contains: (cls) => cls === "is-giant-block" },
      childNodes: [c0.chunk, c1.chunk, c2.chunk],
      _swGiantChunks: { chunks: [c0.chunk, c1.chunk, c2.chunk], bit },
      contains: (t) => [c0.chunk, c0.textNode, c1.chunk, c1.textNode, c2.chunk, c2.textNode].includes(t),
    };
    c0.chunk.parentNode = root;
    c1.chunk.parentNode = root;
    c2.chunk.parentNode = root;

    const setMockSel = (anchorNode, anchorOffset, focusNode, focusOffset) => {
      globalThis.window = {
        getSelection: () => ({
          rangeCount: 1,
          anchorNode,
          anchorOffset,
          focusNode,
          focusOffset,
          getRangeAt: () => ({
            startContainer: anchorNode,
            startOffset: anchorOffset,
            endContainer: focusNode,
            endOffset: focusOffset,
          }),
        }),
      };
    };

    // Collapsed
    setMockSel(c1.textNode, 12, c1.textNode, 12);
    assert.deepEqual(getSelectionCharOffsets(root), {
      anchor: 4108,
      focus: 4108,
      start: 4108,
      end: 4108,
    });

    // Forward across chunks with ZWSP
    setMockSel(c1.textNode, 4090, c2.textNode, 4);
    assert.deepEqual(getSelectionCharOffsets(root), {
      anchor: 8186,
      focus: 8195,
      start: 8186,
      end: 8195,
    });

    // Backward inside one chunk
    setMockSel(c0.textNode, 50, c0.textNode, 10);
    assert.deepEqual(getSelectionCharOffsets(root), {
      anchor: 50,
      focus: 10,
      start: 10,
      end: 50,
    });

    // Null cache with stale _swCleanLen must read live textContent
    const s0 = { _swCleanLen: 4096, _swChunkIdx: 0, parentNode: null, textContent: "x".repeat(4090), nodeType: 1 };
    const s0t = { nodeType: 3, nodeValue: s0.textContent, parentNode: s0, textContent: s0.textContent };
    s0.childNodes = [s0t];
    const s1 = { _swCleanLen: 4096, _swChunkIdx: 1, parentNode: null, textContent: "y".repeat(4096), nodeType: 1 };
    const s1t = { nodeType: 3, nodeValue: s1.textContent, parentNode: s1, textContent: s1.textContent };
    s1.childNodes = [s1t];
    const staleRoot = {
      classList: { contains: (cls) => cls === "is-giant-block" },
      childNodes: [s0, s1],
      _swGiantChunks: null,
      contains: () => true,
    };
    s0.parentNode = staleRoot;
    s1.parentNode = staleRoot;
    setMockSel(s1t, 20, s1t, 5);
    assert.deepEqual(getSelectionCharOffsets(staleRoot), {
      anchor: 4110,
      focus: 4095,
      start: 4095,
      end: 4110,
    });

    // Outside root returns null
    const outsideNode = { nodeType: 3, nodeValue: "out", parentNode: null };
    const guardedRoot = {
      ...root,
      contains: (t) => t !== outsideNode,
    };
    setMockSel(outsideNode, 0, outsideNode, 1);
    assert.equal(getSelectionCharOffsets(guardedRoot), null);
  } finally {
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
  }
});

test("setSelectionByCharOffsets preserves forward/backward direction and falls back when collapsed", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  try {
    const t0 = { nodeType: 3, nodeValue: "ab\u200Bcd" };
    const t1 = { nodeType: 3, nodeValue: "efgh" };
    const makeWalker = () => {
      const nodes = [t0, t1];
      let idx = 0;
      return { nextNode: () => (idx < nodes.length ? nodes[idx++] : null) };
    };
    const calls = [];
    const sel = {
      setBaseAndExtent: (...args) => calls.push(["extent", ...args]),
      removeAllRanges: () => calls.push(["remove"]),
      addRange: (r) => calls.push(["add", r.startContainer, r.startOffset, r.collapsed]),
    };
    globalThis.window = { getSelection: () => sel };
    globalThis.document = {
      createTreeWalker: makeWalker,
      createRange: () => ({
        setStart(node, off) {
          this.startContainer = node;
          this.startOffset = off;
        },
        collapse(flag) {
          this.collapsed = flag;
        },
      }),
    };
    const root = { focus: () => {} };

    // Forward across nodes (clean 2 -> DOM 3 after \u200B? "ab\u200Bcd": index 0=a,1=b,2=\u200B,3=c,4=d)
    setSelectionByCharOffsets(root, 2, 6, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "extent");
    assert.equal(calls[0][1], t0);
    assert.equal(calls[0][2], 2);
    assert.equal(calls[0][3], t1);
    assert.equal(calls[0][4], 2);

    // Backward selection preserves anchor > focus
    calls.length = 0;
    setSelectionByCharOffsets(root, 7, 1, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "extent");
    assert.equal(calls[0][1], t1);
    assert.equal(calls[0][2], 3);
    assert.equal(calls[0][3], t0);
    assert.equal(calls[0][4], 1);

    // Collapsed delegates to setCaretAtCharOffset
    calls.length = 0;
    setSelectionByCharOffsets(root, 5, 5, true);
    assert.deepEqual(calls, [
      ["remove"],
      ["add", t1, 1, true],
    ]);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.NodeFilter = prevFilter;
  }
});

test("gcBitFindIndex locates exact chunk and prefix sum across boundaries and updates", () => {
  const sizes = [4096, 4096, 4096, 1234, 4096, 99, 17];
  const bit = new Int32Array(sizes.length + 1);
  for (let i = 0; i < sizes.length; i++) gcBitAdd(bit, i, sizes[i]);

  const verifyAll = () => {
    let prefix = 0;
    for (let i = 0; i < sizes.length; i++) {
      assert.deepEqual(gcBitFindIndex(bit, sizes.length, prefix), { index: i, chunkStart: prefix });
      assert.deepEqual(gcBitFindIndex(bit, sizes.length, prefix + Math.floor(sizes[i] / 2)), {
        index: i,
        chunkStart: prefix,
      });
      assert.deepEqual(gcBitFindIndex(bit, sizes.length, prefix + sizes[i] - 1), {
        index: i,
        chunkStart: prefix,
      });
      prefix += sizes[i];
    }
    assert.deepEqual(gcBitFindIndex(bit, sizes.length, prefix + 50), {
      index: sizes.length - 1,
      chunkStart: prefix - sizes[sizes.length - 1],
    });
  };

  verifyAll();
  gcBitAdd(bit, 0, -5);
  sizes[0] -= 5;
  gcBitAdd(bit, 3, 21);
  sizes[3] += 21;
  gcBitAdd(bit, 6, 40);
  sizes[6] += 40;
  verifyAll();
});

test("setCaretAtCharOffset and setSelectionByCharOffsets use Fenwick fast path on giant blocks without TreeWalker", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  try {
    const c0 = makeChunkNode("a".repeat(4096), 0);
    const c1 = makeChunkNode("b\u200B" + "c".repeat(4095), 1);
    const c2 = makeChunkNode("d".repeat(100), 2);
    c0.chunk.firstChild = c0.textNode;
    c1.chunk.firstChild = c1.textNode;
    c2.chunk.firstChild = c2.textNode;
    const bit = new Int32Array(4);
    gcBitAdd(bit, 0, 4096);
    gcBitAdd(bit, 1, 4096);
    gcBitAdd(bit, 2, 100);
    const root = {
      focus: () => {},
      classList: { contains: (cls) => cls === "is-giant-block" },
      childNodes: [c0.chunk, c1.chunk, c2.chunk],
      _swGiantChunks: { chunks: [c0.chunk, c1.chunk, c2.chunk], bit },
    };
    const calls = [];
    globalThis.window = {
      getSelection: () => ({
        setBaseAndExtent: (...args) => calls.push(["extent", ...args]),
        removeAllRanges: () => calls.push(["remove"]),
        addRange: (r) => calls.push(["add", r.startContainer, r.startOffset, r.collapsed]),
      }),
    };
    globalThis.document = {
      createTreeWalker: () => {
        throw new Error("Should not invoke TreeWalker when Fenwick giant cache is valid");
      },
      createRange: () => ({
        setStart(node, off) {
          this.startContainer = node;
          this.startOffset = off;
        },
        collapse(flag) {
          this.collapsed = flag;
        },
      }),
    };

    // Clean offset 4098 inside c1 ("b\u200Bc...") maps to DOM offset 3
    setCaretAtCharOffset(root, 4098, true);
    assert.deepEqual(calls, [
      ["remove"],
      ["add", c1.textNode, 3, true],
    ]);

    calls.length = 0;
    setSelectionByCharOffsets(root, 8197, 4097, true);
    assert.deepEqual(calls, [
      ["extent", c2.textNode, 5, c1.textNode, 1],
    ]);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.NodeFilter = prevFilter;
  }
});

test("scrollRangeIntoContainer converges across content-visibility expansion shifts", () => {
  let pass = 0;
  const scrollEl = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }),
  };
  const range = {
    getBoundingClientRect: () => {
      pass++;
      // Pass 1 sees estimated offscreen rect; pass 2 sees post-expansion shift below viewport; pass 3 lands centered
      if (pass === 1) return { top: 2100, bottom: 2120, height: 20 };
      if (pass === 2) return { top: 1100, bottom: 1120, height: 20 };
      return { top: 390, bottom: 410, height: 20 };
    },
  };
  const didScroll = scrollRangeIntoContainer(scrollEl, range, "center");
  assert.equal(didScroll, true);
  assert.equal(pass, 3);
  assert.ok(scrollEl.scrollTop > 0);
});

test("lazy giant-block content descriptor materializes on first direct read and restores plain data property", () => {
  const gc = { dirty: false, content: "old", texts: ["hello ", "world"] };
  const dirtyIds = new Set();
  const block = { id: "g1", type: "paragraph", content: "old" };

  // Mirror _markGiantChunkDirty contract
  gc.dirty = true;
  dirtyIds.add("g1");
  Object.defineProperty(block, "content", {
    configurable: true,
    enumerable: true,
    get() {
      const joined = gc.dirty ? gc.texts.join("") : gc.content;
      gc.content = joined;
      gc.dirty = false;
      dirtyIds.delete("g1");
      Object.defineProperty(block, "content", {
        value: joined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return joined;
    },
    set(val) {
      gc.dirty = false;
      dirtyIds.delete("g1");
      Object.defineProperty(block, "content", {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  });

  // Still lazy before access
  assert.equal(gc.dirty, true);
  assert.equal(dirtyIds.has("g1"), true);

  // Direct read materializes and replaces accessor with plain writable data property
  assert.equal(block.content, "hello world");
  assert.equal(gc.dirty, false);
  assert.equal(dirtyIds.has("g1"), false);
  const desc = Object.getOwnPropertyDescriptor(block, "content");
  assert.equal(typeof desc.get, "undefined");
  assert.equal(desc.writable, true);
  assert.equal(desc.enumerable, true);
  assert.equal(desc.value, "hello world");
});

test("createRangeAtCharOffsets uses O(log chunks) Fenwick lookup without TreeWalker on giant blocks", () => {
  const prevDoc = globalThis.document;
  const prevNodeFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  let walkerCalls = 0;

  const c0 = makeChunkNode("a".repeat(4096), 0);
  const c1 = makeChunkNode("b".repeat(4096), 1);
  const c2 = makeChunkNode("c".repeat(4096), 2);
  const bit = new Int32Array(4);
  gcBitAdd(bit, 0, 4096);
  gcBitAdd(bit, 1, 4096);
  gcBitAdd(bit, 2, 4096);

  const root = {
    classList: { contains: (cls) => cls === "is-giant-block" },
    childNodes: [c0.chunk, c1.chunk, c2.chunk],
    _swGiantChunks: { chunks: [c0.chunk, c1.chunk, c2.chunk], bit },
  };
  c0.chunk.parentNode = root;
  c1.chunk.parentNode = root;
  c2.chunk.parentNode = root;

  globalThis.document = {
    createTreeWalker: () => {
      walkerCalls++;
      throw new Error("Should not use TreeWalker for giant block");
    },
    createRange: () => ({
      setStart(n, o) {
        this.startContainer = n;
        this.startOffset = o;
      },
      setEnd(n, o) {
        this.endContainer = n;
        this.endOffset = o;
      },
    }),
  };

  try {
    const collapsed = createRangeAtCharOffsets(root, 4096 + 25);
    assert.equal(collapsed.startContainer, c1.textNode);
    assert.equal(collapsed.startOffset, 25);
    assert.equal(collapsed.endContainer, c1.textNode);
    assert.equal(collapsed.endOffset, 25);

    const span = createRangeAtCharOffsets(root, 4090, 8200);
    assert.equal(span.startContainer, c0.textNode);
    assert.equal(span.startOffset, 4090);
    assert.equal(span.endContainer, c2.textNode);
    assert.equal(span.endOffset, 8);
    assert.equal(walkerCalls, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.NodeFilter = prevNodeFilter;
  }
});

test("scrollRangeIntoContainer scrolls skipped content-visibility chunk before measuring line rect", () => {
  let pass = 0;
  const scrollEl = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }),
  };
  const chunkEl = {
    getBoundingClientRect: () => ({ top: 5000, bottom: 5700, height: 700 }),
  };
  const range = {
    startContainer: {
      nodeType: 3,
      parentElement: { closest: (sel) => (sel === ".sw-giant-chunk" ? chunkEl : null) },
    },
    getClientRects: () => [],
    getBoundingClientRect: () => {
      pass++;
      // Pass 1 is skipped by content-visibility: auto -> zero-height rect
      if (pass === 1) return { top: 0, bottom: 0, height: 0 };
      // Pass 2 after scrolling chunk into view -> real visible line rect
      return { top: 380, bottom: 400, height: 20 };
    },
  };

  const didScroll = scrollRangeIntoContainer(scrollEl, range, "center");
  assert.equal(didScroll, true);
  assert.equal(pass, 2);
  assert.equal(scrollEl.scrollTop, 4876);
});

test("scrollRangeIntoContainer divides rect deltas by CSS zoom scale (0.5x and 2.0x)", () => {
  // 0.5x zoom: sr.height=400, clientHeight=800 -> scaleY=0.5.
  // Rect at visual top=2195 (height=10) -> desired visual top=40+(400-10)/2=235 -> visual delta=1960 -> scrollTop delta=3920.
  {
    let pass = 0;
    const scrollEl = {
      scrollTop: 0,
      clientHeight: 800,
      getBoundingClientRect: () => ({ top: 40, bottom: 440, height: 400 }),
    };
    const range = {
      getBoundingClientRect: () => {
        pass++;
        if (pass === 1) return { top: 2195, bottom: 2205, height: 10 };
        return { top: 235, bottom: 245, height: 10 };
      },
    };
    assert.equal(scrollRangeIntoContainer(scrollEl, range, "center"), true);
    assert.equal(pass, 2);
    assert.equal(scrollEl.scrollTop, 3920);
  }

  // 2.0x zoom: sr.height=800, clientHeight=400 -> scaleY=2.0.
  // Rect at visual top=1380 (height=40) -> desired visual top=0+(800-40)/2=380 -> visual delta=1000 -> scrollTop delta=500.
  {
    let pass = 0;
    const scrollEl = {
      scrollTop: 0,
      clientHeight: 400,
      getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }),
    };
    const range = {
      getBoundingClientRect: () => {
        pass++;
        if (pass === 1) return { top: 1380, bottom: 1420, height: 40 };
        return { top: 380, bottom: 420, height: 40 };
      },
    };
    assert.equal(scrollRangeIntoContainer(scrollEl, range, "center"), true);
    assert.equal(pass, 2);
    assert.equal(scrollEl.scrollTop, 500);
  }
});

test("_revealRestoredSelectionEndpoint preserves viewport when visible, reveals offscreen backward selection, and cancels cleanly", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancel = globalThis.cancelAnimationFrame;

  const makeMockEnv = (initialRect, laterRects = []) => {
    const rafQueue = [];
    let rafId = 1;
    const listeners = new Map();
    const scrollEl = {
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 100, bottom: 700, height: 600 }),
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => {
        listeners.get(type)?.delete(fn);
      },
      emit: (type) => {
        for (const fn of Array.from(listeners.get(type) || [])) fn();
      },
      listenerCount: (type) => listeners.get(type)?.size || 0,
    };
    const focusNode = { nodeType: 3, parentElement: { closest: () => null } };
    const anchorNode = { nodeType: 3, parentElement: { closest: () => null } };
    const editable = {
      isConnected: true,
      contains: (n) => n === focusNode || n === anchorNode,
    };
    let rectCalls = 0;
    const sel = {
      rangeCount: 1,
      anchorNode,
      anchorOffset: 90,
      focusNode,
      focusOffset: 10,
      removeAllRanges: () => {
        throw new Error("Must not mutate window.getSelection()");
      },
      addRange: () => {
        throw new Error("Must not mutate window.getSelection()");
      },
      getRangeAt: () => ({ endContainer: focusNode, endOffset: 10 }),
    };
    globalThis.window = { getSelection: () => sel };
    globalThis.document = {
      createRange: () => ({
        setStart(n, o) {
          this.startContainer = n;
          this.startOffset = o;
        },
        collapse() {},
        getClientRects: () => [],
        getBoundingClientRect: () => {
          const idx = rectCalls++;
          if (idx === 0) return initialRect;
          return laterRects[Math.min(idx - 1, laterRects.length - 1)] || initialRect;
        },
      }),
    };
    globalThis.requestAnimationFrame = (cb) => {
      const id = rafId++;
      rafQueue.push({ id, cb });
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      const i = rafQueue.findIndex((x) => x.id === id);
      if (i !== -1) rafQueue.splice(i, 1);
    };
    const ctx = Object.create(BlockEditor.prototype);
    ctx._getVirtScrollEl = () => scrollEl;
    ctx.docGen = 1;
    ctx._docRevision = 10;
    ctx._lastFocusedBlockId = "b1";
    ctx._caretRevealRaf = null;
    ctx._caretRevealSeq = 0;
    ctx._caretRevealCleanup = null;
    return { ctx, scrollEl, editable, rafQueue, flushRaf: () => { const item = rafQueue.shift(); if (item) item.cb(); } };
  };

  try {
    // 1. Already visible (including within 8px of viewport edge) -> defers check to rAF, zero scroll, cleans up
    {
      const env = makeMockEnv({ top: 100, bottom: 120, height: 20 });
      const acted = env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      assert.equal(acted, true);
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.rafQueue.length, 1);
      env.flushRaf();
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.rafQueue.length, 0);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);
    }

    // 2. Offscreen backward selection -> zero synchronous scroll, reveals focus endpoint in rAF without mutating selection
    {
      const env = makeMockEnv(
        { top: 4500, bottom: 4520, height: 20 },
        [
          { top: 4500, bottom: 4520, height: 20 },
          { top: 390, bottom: 410, height: 20 },
        ]
      );
      const acted = env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      assert.equal(acted, true);
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.rafQueue.length, 1);
      assert.equal(env.scrollEl.listenerCount("wheel"), 1);
      env.flushRaf();
      assert.equal(env.scrollEl.scrollTop, 4110);
      assert.equal(env.rafQueue.length, 0);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);
    }

    // 3. Manual scroll before rAF cancels pending correction with zero jump
    {
      const env = makeMockEnv(
        { top: 4500, bottom: 4520, height: 20 },
        [{ top: 4500, bottom: 4520, height: 20 }, { top: 9000, bottom: 9020, height: 20 }]
      );
      env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      env.scrollEl.scrollTop = 123;
      env.flushRaf();
      assert.equal(env.scrollEl.scrollTop, 123);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);
    }

    // 4. Wheel event cancels pending correction immediately before any scroll
    {
      const env = makeMockEnv({ top: 4500, bottom: 4520, height: 20 });
      env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      assert.equal(env.rafQueue.length, 1);
      env.scrollEl.emit("wheel");
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.rafQueue.length, 0);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);
    }

    // 5. Note switch (docGen) and edit (_docRevision) cancel pending correction before any scroll
    {
      const env = makeMockEnv(
        { top: 4500, bottom: 4520, height: 20 },
        [{ top: 4500, bottom: 4520, height: 20 }, { top: 9000, bottom: 9020, height: 20 }]
      );
      env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      env.ctx.docGen = 2;
      env.flushRaf();
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);

      env.ctx.docGen = 2;
      env.ctx._revealRestoredSelectionEndpoint(env.editable, "b1");
      env.ctx._docRevision = 11;
      env.flushRaf();
      assert.equal(env.scrollEl.scrollTop, 0);
      assert.equal(env.scrollEl.listenerCount("wheel"), 0);
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancel;
  }
});
