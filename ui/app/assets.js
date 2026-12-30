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


import { applySvgImageSizing } from "../editor/helpers.js";

export const IMAGE_ASSET_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

export function computeRelativeAssetRef(assetRelPath, fromNoteRel) {
  const cleanAsset = String(assetRelPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!fromNoteRel) return cleanAsset;
  const cleanFrom = String(fromNoteRel).replace(/\\/g, "/").replace(/^\/+/, "");
  const depth = Math.max(0, cleanFrom.split("/").length - 1);
  return depth === 0 ? cleanAsset : `${"../".repeat(depth)}${cleanAsset}`;
}

/**
 * Asset image LRU cache, sequential trash/restore queue, and preview modal handlers.
 */
export function createAssetHandlers(ctx) {
  const IMAGE_CACHE_MAX_ENTRIES = 16;
  const IMAGE_CACHE_MAX_CHARS = 16 * 1024 * 1024;
  const imageCache = new Map();
  let imageCacheChars = 0;

  function imageCacheKey(src) {
    return `${ctx.state.currentFile || ""}::${src}`;
  }

  function imageCacheRemember(key, dataUrl) {
    if (!key || typeof dataUrl !== "string") return;
    if (dataUrl.length > IMAGE_CACHE_MAX_CHARS) {
      imageCacheForget(key);
      return;
    }
    if (imageCache.has(key)) {
      imageCacheChars -= imageCache.get(key).length;
      imageCache.delete(key);
    }
    imageCache.set(key, dataUrl);
    imageCacheChars += dataUrl.length;
    while (
      imageCache.size > 0 &&
      (imageCache.size > IMAGE_CACHE_MAX_ENTRIES || imageCacheChars > IMAGE_CACHE_MAX_CHARS)
    ) {
      const oldest = imageCache.keys().next().value;
      imageCacheChars -= imageCache.get(oldest).length;
      imageCache.delete(oldest);
    }
  }

  function imageCacheRead(key) {
    if (!imageCache.has(key)) return undefined;
    const value = imageCache.get(key);
    imageCache.delete(key);
    imageCache.set(key, value);
    return value;
  }

  function imageCacheForget(key) {
    if (!imageCache.has(key)) return;
    imageCacheChars -= imageCache.get(key).length;
    imageCache.delete(key);
  }

  function imageCacheClear() {
    imageCache.clear();
    imageCacheChars = 0;
  }

  let assetOpQueue = Promise.resolve();
  function enqueueAssetOp(fn) {
    const run = assetOpQueue.then(fn, fn);
    assetOpQueue = run.catch(() => {});
    return run;
  }

  function waitAssetOpQueue() {
    return assetOpQueue;
  }

  let activePreviewRelPath = null;

  async function copyAssetMarkdown(relPath) {
    const mdSrc = computeRelativeAssetRef(relPath, ctx.state.currentFile);
    const mdSnippet = `![](${mdSrc})`;
    try {
      await navigator.clipboard.writeText(mdSnippet);
      ctx.showToast(`Copied ${mdSnippet}`);
    } catch {
      ctx.showToast(mdSnippet);
    }
  }

  function closeAssetPreview() {
    if (!ctx.el.assetPreviewModal) return;
    ctx.el.assetPreviewModal.hidden = true;
    applySvgImageSizing(ctx.el.assetPreviewImg, null, "");
    ctx.el.assetPreviewImg?.removeAttribute("src");
    activePreviewRelPath = null;
  }

  async function openAssetPreview(relPath) {
    if (!relPath || !ctx.el.assetPreviewModal) return;
    try {
      const cacheKey = `::${relPath}`;
      let dataUrl = imageCacheRead(cacheKey);
      if (!dataUrl) {
        await assetOpQueue;
        dataUrl = await ctx.invoke("read_image_data_url", {
          currentRel: null,
          src: relPath,
        });
        imageCacheRemember(cacheKey, dataUrl);
      }
      activePreviewRelPath = relPath;
      ctx.el.assetPreviewTitle.textContent = relPath;
      applySvgImageSizing(ctx.el.assetPreviewImg, null, dataUrl, { maxHeightPx: 0 });
      ctx.el.assetPreviewImg.src = dataUrl;
      ctx.el.assetPreviewImg.alt = relPath;
      ctx.el.assetPreviewModal.hidden = false;
      ctx.el.assetPreviewDone?.focus();
    } catch (err) {
      ctx.showToast(`Failed to preview image: ${err}`, true);
    }
  }

  function invalidateAssetEntry(name, relPath) {
    for (const k of Array.from(imageCache.keys())) {
      if (k.endsWith(`/${name}`) || k.endsWith(`::${relPath}`)) {
        imageCacheForget(k);
      }
    }
    if (activePreviewRelPath === relPath) {
      closeAssetPreview();
    }
  }

  function bindAssetPreviewListeners() {
    ctx.el.assetPreviewClose?.addEventListener("click", closeAssetPreview);
    ctx.el.assetPreviewDone?.addEventListener("click", closeAssetPreview);
    ctx.el.assetPreviewModal?.addEventListener("mousedown", (e) => {
      if (e.target === ctx.el.assetPreviewModal) closeAssetPreview();
    });
    ctx.el.assetPreviewCopy?.addEventListener("click", () => {
      if (activePreviewRelPath) copyAssetMarkdown(activePreviewRelPath);
    });
  }

  return {
    imageCacheKey,
    imageCacheRemember,
    imageCacheRead,
    imageCacheForget,
    imageCacheClear,
    enqueueAssetOp,
    waitAssetOpQueue,
    copyAssetMarkdown,
    closeAssetPreview,
    openAssetPreview,
    invalidateAssetEntry,
    bindAssetPreviewListeners,
  };
}
