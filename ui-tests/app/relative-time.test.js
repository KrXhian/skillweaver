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
import {
  formatHistoryExactTime,
  formatHistoryGroup,
  formatRelativeTime,
} from "../../ui/app/relative-time.js";

test("F16: formatRelativeTime covers every age row and short form", () => {
  const now = new Date(2026, 11, 25, 14, 0, 0).getTime(); // Dec 25, 2026 2:00 PM

  assert.equal(formatRelativeTime(now - 10 * 1000, now), "just now");
  assert.equal(formatRelativeTime(now - 5 * 60 * 1000, now), "5 minutes ago");
  assert.equal(formatRelativeTime(now - 5 * 60 * 1000, now, { short: true }), "5m");
  assert.equal(formatRelativeTime(now - 3 * 60 * 60 * 1000, now), "3 hours ago");
  assert.equal(formatRelativeTime(now - 3 * 60 * 60 * 1000, now, { short: true }), "3h");

  const yesterday = new Date(2026, 11, 24, 15, 0, 0).getTime();
  assert.equal(formatRelativeTime(yesterday, now), "yesterday");
  assert.equal(formatRelativeTime(yesterday, now, { short: true }), "1d");

  const fourDaysAgo = new Date(2026, 11, 21, 10, 0, 0).getTime();
  assert.equal(formatRelativeTime(fourDaysAgo, now), "4 days ago");

  const dec3 = new Date(2026, 11, 3, 12, 0, 0).getTime();
  assert.match(formatRelativeTime(dec3, now), /Dec 3/);

  const dec3LastYear = new Date(2025, 11, 3, 12, 0, 0).getTime();
  assert.match(formatRelativeTime(dec3LastYear, now), /Dec 3, 2025/);
});

test("F16: future timestamps clamp safely without negative ages", () => {
  const now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  assert.equal(formatRelativeTime(now + 60 * 60 * 1000, now), "just now");
  assert.equal(formatRelativeTime(now + 60 * 60 * 1000, now, { short: true }), "now");
});

test("F16: Version History groups Today/Yesterday/Earlier and omits seconds", () => {
  const now = new Date(2026, 11, 25, 14, 0, 0).getTime();
  const today = new Date(2026, 11, 25, 13, 27, 45).getTime();
  const yest = new Date(2026, 11, 24, 16, 5, 12).getTime();
  const earlier = new Date(2026, 11, 10, 9, 15, 59).getTime();

  assert.equal(formatHistoryGroup(today, now), "Today");
  assert.equal(formatHistoryGroup(yest, now), "Yesterday");
  assert.equal(formatHistoryGroup(earlier, now), "Earlier");

  const exactToday = formatHistoryExactTime(today, now);
  assert.ok(exactToday.startsWith("Today, "));
  assert.ok(!exactToday.includes(":45"));
});
