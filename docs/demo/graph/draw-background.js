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

/**
 * Word-wraps canvas text to fit within maxWidth pixels, breaking a single
 * overlong word only when necessary so text never clips past the edge.
 */
export function wrapCanvasText(ctx, text, maxWidth) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  const limit = Math.max(48, Number(maxWidth) || 240);
  const words = clean.split(/\s+/);
  const lines = [];
  let current = "";
  const measure = (s) => (ctx?.measureText ? ctx.measureText(s).width : s.length * 7);

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate) <= limit) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    if (measure(word) <= limit) {
      current = word;
      continue;
    }
    let chunk = "";
    for (const ch of word) {
      const next = chunk + ch;
      if (chunk && measure(next) > limit) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    current = chunk;
  }
  if (current) lines.push(current);
  return lines;
}

/**

/**
 * Draws the flat dot grid, empty graph message, or unlinked-notes hint.
 * Returns false when there are no nodes so draw() can restore and return early.
 */
export function drawBackground(graph, frame) {
  const { ctx } = frame;
  ctx.setTransform(graph.dpr, 0, 0, graph.dpr, 0, 0);
  ctx.clearRect(0, 0, graph.width, graph.height);

  // Flat dot grid background (zero center radial glow)
  const gridSpacing = 28 * graph.camera.zoom;
  if (gridSpacing >= 10) {
    const ox =
      ((graph.width / 2 + graph.camera.x * graph.camera.zoom) % gridSpacing + gridSpacing) %
      gridSpacing;
    const oy =
      ((graph.height / 2 + graph.camera.y * graph.camera.zoom) % gridSpacing + gridSpacing) %
      gridSpacing;
    ctx.fillStyle = frame.colors.graphGrid;
    for (let x = ox; x < graph.width; x += gridSpacing) {
      for (let y = oy; y < graph.height; y += gridSpacing) {
        ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
      }
    }
  }

  if (graph.nodes.length === 0) {
    graph.glRenderer?.clear();
    graph.renderEmptyOverlay?.();
    if (!graph.emptyOverlayEl || graph.emptyOverlayEl.hidden) {
      const emptyText = graph._loadInFlight
        ? "Loading graph..."
        : graph._loadError
          ? "Could not load graph."
          : graph.rawNodes.length === 0
            ? "Open a folder with Markdown notes to view the graph."
            : "No notes match the current filter.";
      ctx.fillStyle = frame.colors.textMuted;
      ctx.font = "13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const maxWidth = Math.max(80, graph.width - 32);
      const lineHeight = 18;
      const lines = wrapCanvasText(ctx, emptyText, maxWidth);
      const totalH = lines.length * lineHeight;
      const startY = Math.round((graph.height - totalH) / 2);
      lines.forEach((line, i) => {
        ctx.fillText(line, graph.width / 2, startY + i * lineHeight);
      });
    }
    return false;
  }
  if (graph.emptyOverlayEl) graph.emptyOverlayEl.hidden = true;

  if (graph.edgeCount === 0 && !graph._loadInFlight) {
    ctx.save();
    ctx.setTransform(graph.dpr, 0, 0, graph.dpr, 0, 0);
    ctx.fillStyle = frame.colors.textMuted;
    ctx.font = "12.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const hintText = graph.localMode
      ? "This note has no links yet. Type @@ to link it to another note."
      : "Your notes are not linked yet. Type @@ in a note to link to another one.";
    const maxWidth = Math.max(80, graph.width - 32);
    const lineHeight = 17;
    const lines = wrapCanvasText(ctx, hintText, maxWidth);
    const blockH = lines.length * lineHeight;
    const topSafeY = graph.displayMode === "fullscreen" ? 72 : 20;
    const bottomSafeY = graph.height - 68;
    let minNodeTop = Infinity;
    let maxNodeBottom = -Infinity;
    const zoom = graph.camera?.zoom || 1;
    const camY = graph.camera?.y || 0;
    for (const n of graph.nodes) {
      const sy = graph.height / 2 + (n.y + camY) * zoom;
      const r = (graph.getNodeRadius?.(n, frame.currentFile) || 8) * Math.min(1.5, Math.max(0.7, zoom));
      minNodeTop = Math.min(minNodeTop, sy - r - 12);
      maxNodeBottom = Math.max(maxNodeBottom, sy + r + 32);
    }
    const bottomCandidate = Math.max(topSafeY, bottomSafeY - blockH);
    let startY = bottomCandidate;
    if (Number.isFinite(maxNodeBottom) && bottomCandidate < maxNodeBottom + 14) {
      const bottomGap = bottomSafeY - maxNodeBottom;
      const topGap = minNodeTop - topSafeY;
      if (topGap >= blockH + 14 || topGap > bottomGap) {
        startY = topSafeY;
      }
    }
    lines.forEach((line, i) => {
      ctx.fillText(line, graph.width / 2, Math.round(startY + i * lineHeight));
    });
    ctx.restore();
  }

  return true;
}
