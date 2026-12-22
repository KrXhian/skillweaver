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
  THEME_LABELS,
  THEME_STOPS,
  isLightTheme,
  normalizeTheme,
  themeToStopIndex,
  themeWindowBgColor,
} from "../../ui/app/theme.js";

test("theme helpers normalize legacy values and default to Morning", () => {
  assert.deepEqual(THEME_STOPS, ["morning", "afternoon", "night"]);
  assert.deepEqual(THEME_LABELS, ["Morning", "Afternoon", "Night"]);

  assert.equal(normalizeTheme(undefined), "morning");
  assert.equal(normalizeTheme(""), "morning");
  assert.equal(normalizeTheme("unknown"), "morning");
  assert.equal(normalizeTheme("light"), "morning");
  assert.equal(normalizeTheme("Morning"), "morning");
  assert.equal(normalizeTheme("afternoon"), "afternoon");
  assert.equal(normalizeTheme("AFTERNOON"), "afternoon");
  assert.equal(normalizeTheme("dark"), "night");
  assert.equal(normalizeTheme("night"), "night");

  assert.equal(themeToStopIndex("morning"), 0);
  assert.equal(themeToStopIndex("afternoon"), 1);
  assert.equal(themeToStopIndex("night"), 2);

  assert.equal(isLightTheme("morning"), true);
  assert.equal(isLightTheme("afternoon"), true);
  assert.equal(isLightTheme("night"), false);

  assert.equal(themeWindowBgColor("morning"), "#7eaec0");
  assert.equal(themeWindowBgColor("afternoon"), "#f2c9a2");
  assert.equal(themeWindowBgColor("night"), "#111b2b");
});
