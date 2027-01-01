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

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function startOfLocalDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function formatMonthDay(d, includeYear) {
  try {
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(includeYear ? { year: "numeric" } : {}),
    });
  } catch {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return includeYear
      ? `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`
      : `${months[d.getMonth()]} ${d.getDate()}`;
  }
}

function formatClockNoSeconds(d) {
  try {
    return d.toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    const h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, "0");
    return `${h}:${m}`;
  }
}

/**
 * Local minute bucket key used to detect timestamps sharing the same clock minute.
 */
export function getHistoryMinuteKey(ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "";
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${d.getHours()}-${d.getMinutes()}`;
}

/**
 * Formats a Version History clock time (e.g. "4:21 PM"), including seconds when requested.
 */
export function formatHistoryClockTime(ms, { includeSeconds = false } = {}) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "Unknown time";
  const d = new Date(t);
  if (!includeSeconds) return formatClockNoSeconds(d);
  try {
    return d.toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    const h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, "0");
    const s = String(d.getSeconds()).padStart(2, "0");
    return `${h}:${m}:${s}`;
  }
}

/**
 * Formats an edit timestamp as human-friendly relative text.
 * Clamps future/negative clock skew to 0 so labels never show negative ages.
 */
export function formatRelativeTime(ms, nowMs = Date.now(), { short = false } = {}) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "";
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const diffMs = Math.max(0, now - t);

  if (diffMs < MINUTE_MS) {
    return short ? "now" : "just now";
  }
  if (diffMs < HOUR_MS) {
    const mins = Math.floor(diffMs / MINUTE_MS);
    return short ? `${mins}m` : `${mins} ${mins === 1 ? "minute" : "minutes"} ago`;
  }

  const targetDay = startOfLocalDay(t);
  const today = startOfLocalDay(now);
  const daysAgo = Math.round((today - targetDay) / DAY_MS);

  if (daysAgo <= 0) {
    const hrs = Math.max(1, Math.floor(diffMs / HOUR_MS));
    return short ? `${hrs}h` : `${hrs} ${hrs === 1 ? "hour" : "hours"} ago`;
  }
  if (daysAgo === 1) {
    return short ? "1d" : "yesterday";
  }
  if (daysAgo < 7) {
    return short ? `${daysAgo}d` : `${daysAgo} days ago`;
  }

  const d = new Date(t);
  const nowDate = new Date(now);
  const sameYear = d.getFullYear() === nowDate.getFullYear();
  return formatMonthDay(d, !sameYear);
}

/**
 * Full date and time for hover tooltips (no seconds clutter).
 */
export function formatFullDateTime(ms) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "";
  try {
    return new Date(t).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return String(t);
  }
}

/**
 * Groups Version History items into Today, Yesterday, or Earlier.
 */
export function formatHistoryGroup(ms, nowMs = Date.now()) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "Earlier";
  const clamped = Math.min(t, Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const daysAgo = Math.round((startOfLocalDay(nowMs) - startOfLocalDay(clamped)) / DAY_MS);
  if (daysAgo <= 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  return "Earlier";
}

/**
 * Formats the exact secondary time line inside Version History without seconds.
 */
export function formatHistoryExactTime(ms, nowMs = Date.now()) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return "Unknown time";
  const d = new Date(t);
  const clock = formatClockNoSeconds(d);
  const group = formatHistoryGroup(t, nowMs);
  if (group === "Today") return `Today, ${clock}`;
  if (group === "Yesterday") return `Yesterday, ${clock}`;
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  return `${formatMonthDay(d, !sameYear)}, ${clock}`;
}
