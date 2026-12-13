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
import { streamRecovery, ungroundedTargets } from "../../ui/ai/recovery.js";

test("streamRecovery shows continue and retry when visible text was cut off", () => {
  for (const reason of ["length", "stream_interrupted"]) {
    assert.deepEqual(streamRecovery(reason, true), {
      showBanner: true,
      canContinue: true,
      canRetry: true,
      message: "Reply cut off. Continue or Retry.",
    });
  }
});

test("streamRecovery offers retry only when an interrupted reply is empty", () => {
  assert.deepEqual(streamRecovery("stream_interrupted", false), {
    showBanner: true,
    canContinue: false,
    canRetry: true,
    message: "Reply came back empty. Retry.",
  });
});

test("streamRecovery stays quiet for completed, filtered, cancelled, and empty reasons", () => {
  for (const reason of ["stop", "end_turn", "tool_calls", "tool_round_limit", "content_filter", "SAFETY", "", null]) {
    assert.deepEqual(streamRecovery(reason, true), {
      showBanner: false,
      canContinue: false,
      canRetry: false,
      message: "",
    });
    assert.deepEqual(streamRecovery(reason, false), {
      showBanner: false,
      canContinue: false,
      canRetry: false,
      message: "",
    });
  }
  assert.equal(streamRecovery("length", false).showBanner, false);
});

test("ungroundedTargets keeps grounded notes and flags [[Other]]", () => {
  const evidence = ["Notes/Open.md", "Tools/Found.md"];
  const answer = "See [[Open]] and [[Found]] plus [[Other]]. Also Notes/Open.md.";
  assert.deepEqual(ungroundedTargets(answer, evidence), ["Other"]);
});
