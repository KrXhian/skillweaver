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

export const BASE_ID_MISSING_ERR = "BASE_ID_MISSING";
export const BASE_ID_MISSING_SAVE_TOAST =
  "Skillweaver could not save this note yet. Your text is still here, and it will try again.";

export function formatSaveErrorToast(err) {
  return isBaseIdMissingError(err) ? BASE_ID_MISSING_SAVE_TOAST : `Save failed: ${err}`;
}

export function setLoadedBase(state, md, id = null) {
  state.loadedBaseGen = (state.loadedBaseGen || 0) + 1;
  state.loadedBaseMd = typeof md === "string" ? md : null;
  state.loadedBaseId = id ?? null;
  return state.loadedBaseGen;
}

export function clearLoadedBase(state) {
  return setLoadedBase(state, null, null);
}

export function captureLoadedBase(state) {
  return {
    baseGen: state.loadedBaseGen || 0,
    baseId: state.loadedBaseId ?? null,
    baseMd: typeof state.loadedBaseMd === "string" ? state.loadedBaseMd : null,
  };
}

export function bindLoadedBaseIdIfCurrent(state, baseGen, baseId) {
  if (baseId == null) return false;
  if (baseGen != null && (state.loadedBaseGen || 0) !== baseGen) return false;
  if (typeof state.loadedBaseMd !== "string") return false;
  state.loadedBaseId = baseId;
  return true;
}

export function isBaseIdMissingError(err) {
  const msg = String(err?.message ?? err ?? "");
  return msg === BASE_ID_MISSING_ERR || msg.includes(BASE_ID_MISSING_ERR);
}

export async function invokeSaveNoteBlocksWithBase(invoke, state, args, baseSnap = null) {
  const snap = baseSnap || captureLoadedBase(state);
  const hasBaseId = snap.baseId != null;
  let res = await invoke("save_note_blocks", {
    ...args,
    baseId: hasBaseId ? snap.baseId : null,
    baseMd: !hasBaseId && typeof snap.baseMd === "string" ? snap.baseMd : null,
  });
  if (res?.base_missing && hasBaseId && typeof snap.baseMd === "string") {
    if ((state.loadedBaseGen || 0) === snap.baseGen) {
      state.loadedBaseId = null;
    }
    res = await invoke("save_note_blocks", {
      ...args,
      baseId: null,
      baseMd: snap.baseMd,
    });
  }
  if (res?.base_missing) {
    throw new Error(BASE_ID_MISSING_ERR);
  }
  if (res?.base_id != null) {
    bindLoadedBaseIdIfCurrent(state, snap.baseGen, res.base_id);
  }
  return res;
}

export async function invokeSerializeBlocksWithBase(
  invoke,
  state,
  { blocks, relPath = null },
  baseSnap = null
) {
  const snap = baseSnap || captureLoadedBase(state);
  const hasBaseId = snap.baseId != null;
  try {
    return await invoke("serialize_blocks_to_md", {
      blocks,
      relPath,
      baseId: hasBaseId ? snap.baseId : null,
      baseMd: !hasBaseId && typeof snap.baseMd === "string" ? snap.baseMd : null,
    });
  } catch (err) {
    if (isBaseIdMissingError(err) && hasBaseId && typeof snap.baseMd === "string") {
      if ((state.loadedBaseGen || 0) === snap.baseGen) {
        state.loadedBaseId = null;
      }
      return invoke("serialize_blocks_to_md", {
        blocks,
        relPath,
        baseId: null,
        baseMd: snap.baseMd,
      });
    }
    throw err;
  }
}
