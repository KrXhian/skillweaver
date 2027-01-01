import assert from "node:assert/strict";
import test from "node:test";
import { createConflictHandlers } from "../../ui/app/conflict.js";

test("F5: conflict getCurrentMineMarkdown passes baseMd and relPath to preserve untouched bytes", async () => {
  const calls = [];
  const baseMd = "\u{FEFF}# Title\r\n\r\n+ item\r\n\r\n----";
  const blocks = [{ id: "b-1", type: "paragraph", content: "x" }];
  const handlers = createConflictHandlers({
    state: {
      rawMode: false,
      currentFile: "T.md",
      lastKnownDiskMd: baseMd,
      loadedBaseMd: baseMd,
    },
    editor: {
      getBlocks: () => blocks,
    },
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      return baseMd;
    },
  });

  const md = await handlers.getCurrentMineMarkdown();
  assert.equal(md, baseMd);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "serialize_blocks_to_md");
  assert.equal(calls[0].args.relPath, "T.md");
  assert.equal(calls[0].args.baseMd, baseMd);
  assert.deepEqual(calls[0].args.blocks, blocks);
});

test("F5: conflict getCurrentMineMarkdown sends loadedBaseMd when it differs from lastKnownDiskMd", async () => {
  const calls = [];
  const loadedBaseMd = "\u{FEFF}# Loaded Base\r\n\r\n* keep star\r\n";
  const staleDiskMd = "# Stale Disk\n\n- different\n";
  const blocks = [{ id: "b-1", type: "paragraph", content: "edited" }];
  const handlers = createConflictHandlers({
    state: {
      rawMode: false,
      currentFile: "T.md",
      lastKnownDiskMd: staleDiskMd,
      loadedBaseMd,
    },
    editor: {
      getBlocks: () => blocks,
    },
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      return loadedBaseMd;
    },
  });

  const md = await handlers.getCurrentMineMarkdown();
  assert.equal(md, loadedBaseMd);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "serialize_blocks_to_md");
  assert.equal(calls[0].args.relPath, "T.md");
  assert.equal(calls[0].args.baseMd, loadedBaseMd);
  assert.notEqual(calls[0].args.baseMd, staleDiskMd);
  assert.deepEqual(calls[0].args.blocks, blocks);
});
