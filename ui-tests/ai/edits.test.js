import assert from "node:assert/strict";
import test from "node:test";
import { buildContextPayload } from "../../ui/ai/context.js";
import { extractEditFences, parseEditOps } from "../../ui/ai/edits.js";
import { editorSlashMethods } from "../../ui/editor/slash.js";

globalThis.window = globalThis.window || globalThis;
globalThis.CSS = globalThis.CSS || { escape: (s) => s };

const P = (id, content, type = "paragraph", x = {}) => ({ id, type, content, ...x });
const note = () => [
  P("b-1", "Trip plan", "heading", { level: 1 }),
  P("b-2", "Leave at 6am"),
  P("b-3", "Bring passports"),
  P("b-4", "Hotel is booked"),
];

function applyOps(ops, blocks = note()) {
  const e = {
    ...editorSlashMethods,
    blocks: blocks.map((b) => ({ ...b })),
    collapsedIds: new Set(),
    collapsedFrontmatterIds: new Set(),
    rawFrontmatterIds: new Set(),
    containerEl: { querySelector: () => null },
    syncAllEditableFromDom() {},
    captureSelState: () => null,
    rebuildIndexMap() {},
    recordUndoTransaction() {},
    render() {},
    onDirty() {},
  };
  const r = e.applyAiEdits(ops);
  return { r, blocks: e.blocks, text: e.blocks.map((b) => b.content).join(" | ") };
}

function applyFence(answer, blocks = note()) {
  const f = extractEditFences(answer);
  const ops = f.length ? parseEditOps(f[0].rawJson) : null;
  if (!ops) return { state: "not understood", text: "", last: "" };
  const { r, blocks: out, text } = applyOps(ops, blocks);
  return { state: r.ok ? "applied" : r.error, text, last: out.at(-1)?.content || "" };
}

const F = (s) => "```skillweaver-edits\n" + s + "\n```\n";
const J = (o) => F(JSON.stringify(o));
const para = (content) => ({ type: "paragraph", content });

test("F27: every prompt tells the AI to use read_open_note and propose_edits (no word list)", async () => {
  for (const p of [
    "Fix the spelling in this note",
    "Add a packing list",
    "Write a conclusion",
    "Change the time to 7am",
    "Make this a table",
    "Translate this to Tagalog",
    "Correct the grammar",
    "yes, do it",
  ]) {
    const r = await buildContextPayload({
      ctx: { vaultName: "v", vaultPath: "C:/v", currentFile: "Trip.md", blocks: note(), pages: [] },
      userPrompt: p,
      provider: "gemini",
      model: "m",
      includeCurrentPage: true,
      searchFolder: true,
      useVaultTools: true,
      liveSelectedBlocks: [],
      invoke: async () => null,
    });
    const all = r.stableContext + r.dynamicContext;
    assert.ok(all.includes("read_open_note") && all.includes("propose_edits"), `missing tool instructions for: ${p}`);
  }
});

test("F27: without tools, every prompt includes line ids and edit schema", async () => {
  for (const p of ["Add a packing list", "Translate this to Tagalog", "yes, do it"]) {
    const r = await buildContextPayload({
      ctx: { vaultName: "v", vaultPath: "C:/v", currentFile: "Trip.md", blocks: note(), pages: [] },
      userPrompt: p,
      provider: "gemini",
      model: "m",
      includeCurrentPage: true,
      searchFolder: true,
      useVaultTools: false,
      liveSelectedBlocks: [],
      invoke: async () => null,
    });
    const all = r.stableContext + r.dynamicContext;
    assert.ok(all.includes("[b-3]") && all.includes("Block edit schema"), `missing schema for: ${p}`);
  }
});

test("F27: fence parsing and applyAiEdits handle all edge cases", () => {
  assert.ok(applyFence(J([{ op: "replace", block_id: "b-2", block: para("Leave at 7am") }])).text.includes("7am"));
  assert.equal(applyFence(J([{ op: "replace", block_id: "[b-3]", block: para("X") }])).state, "applied");
  assert.ok(
    applyFence(J(["One", "Two", "Three"].map((c) => ({ op: "insert_after", block_id: "b-2", block: para(c) })))).text.includes(
      "One | Two | Three"
    )
  );
  assert.equal(applyFence(J([{ op: "append", blocks: [para("Run ```npm i``` first")] }])).state, "applied");
  assert.equal(
    applyFence(J([{ op: "append", blocks: [{ type: "math", content: "\\alpha + 1" }] }])).last,
    "\\alpha + 1"
  );
  assert.equal(
    applyFence(J([{ op: "append", blocks: [{ type: "math", content: "\\frac{1}{2}" }] }])).last,
    "\\frac{1}{2}"
  );
  assert.equal(
    applyFence(J([{ op: "append", blocks: [para("line one\nline two")] }])).state,
    "applied"
  );
  assert.ok(
    applyFence(J([{ op: "replace", block_id: "b-3", blocks: [para("Passports"), para("Tickets")] }])).text.includes(
      "Passports | Tickets"
    )
  );
  const insBefore = applyFence(
    J([
      { op: "insert_before", block_id: "b-2", blocks: [para("Intro")] },
      { op: "replace", block_id: "b-2", block: para("Leave at 7am") },
    ])
  );
  assert.equal(insBefore.state, "applied");
  assert.ok(insBefore.text.includes("Intro | Leave at 7am"));

  // Unknown op must be refused, never silently reported as applied.
  const unknown = applyFence(J([{ op: "teleport", block_id: "b-2", block: para("Oops") }]));
  assert.notEqual(unknown.state, "applied");
});

test("F27: reopened note with line inserted above relocates via original_text or refuses without modifying wrong line", () => {
  // Original note had b-3 = "Bring passports". A line was inserted above before Accept, shifting it to b-4.
  const reopened = [
    P("b-1", "Trip plan", "heading", { level: 1 }),
    P("b-2", "Inserted above"),
    P("b-3", "Leave at 6am"),
    P("b-4", "Bring passports"),
    P("b-5", "Hotel is booked"),
  ];
  const relocated = applyOps(
    [
      {
        op: "replace",
        block_id: "b-3",
        original_text: "Bring passports",
        block: para("Bring passports and visas"),
      },
    ],
    reopened
  );
  assert.equal(relocated.r.ok, true);
  assert.equal(relocated.blocks[2].content, "Leave at 6am");
  assert.equal(relocated.blocks[3].content, "Bring passports and visas");

  // Missing original_text refuses and changes nothing.
  const missing = applyOps(
    [
      {
        op: "replace",
        block_id: "b-3",
        original_text: "Non-existent line",
        block: para("WRONG"),
      },
    ],
    reopened
  );
  assert.equal(missing.r.ok, false);
  assert.equal(missing.blocks[2].content, "Leave at 6am");

  // Ambiguous original_text refuses and changes nothing.
  const dup = [P("b-1", "same"), P("b-2", "same"), P("b-3", "other")];
  const ambig = applyOps(
    [{ op: "replace", block_id: "b-3", original_text: "same", block: para("WRONG") }],
    dup
  );
  assert.equal(ambig.r.ok, false);
  assert.equal(ambig.blocks[0].content, "same");
  assert.equal(ambig.blocks[1].content, "same");
  assert.equal(ambig.blocks[2].content, "other");
});
