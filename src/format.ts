/**
 * Shared presentation helpers - the single source of truth for how quantities
 * and times are worded, used by the CLI renderer (render-pretty.ts), the
 * notification monitor (claude-usage-monitor.ts) and the transcript picker.
 */

import type { CreditSpend, PlanLimit } from "./types.ts";

const CURRENCY_SYMBOLS: Record<string, string> = { GBP: "£", USD: "$", EUR: "€" };

/**
 * Terminal colour codes, and control characters that have no business in text.
 * NUL matters most: captured binary output (a dumped executable, say) puts NULs
 * in a tool result, and the Windows clipboard treats the payload as a C string
 * and silently truncates at the first one - losing the rest of the transcript.
 */
const ANSI = new RegExp(
  "\\u001b\\[[0-9;?]*[ -/]*[@-~]|\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
  "g",
);
const CONTROL = new RegExp("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]", "g");

/** Make one line safe to put in a document or on a clipboard. */
export function sanitiseLine(line: string): string {
  return line.replace(ANSI, "").replace(CONTROL, "");
}

/**
 * Display width in terminal cells. Emoji and CJK occupy two cells but count as
 * one or two JS code units, so padding by `.length` misaligns every column and
 * slicing can cut a surrogate pair in half (which renders as a replacement
 * character). Variation selectors and joiners take no space of their own.
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0xfe0f || code === 0x200d || (code >= 0x0300 && code <= 0x036f)) continue;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0x2600 && code <= 0x27bf) ||
      (code >= 0x1f300 && code <= 0x1faff);
    width += wide ? 2 : 1;
  }
  return width;
}

/** Truncate to a cell budget on code-point boundaries, marking the cut with an ellipsis. */
export function truncateToWidth(text: string, cells: number): string {
  if (displayWidth(text) <= cells) return text;
  let kept = "";
  let used = 0;
  for (const char of text) {
    const next = used + displayWidth(char);
    if (next > cells - 1) break;
    kept += char;
    used = next;
  }
  return `${kept}…`;
}

/** Pad (or truncate) to exactly `cells` terminal cells. */
export function padToWidth(text: string, cells: number, align: "start" | "end" = "start"): string {
  const fitted = truncateToWidth(text, cells);
  const padding = " ".repeat(Math.max(0, cells - displayWidth(fitted)));
  return align === "end" ? padding + fitted : fitted + padding;
}

/** "~/code/thing" - $HOME is noise in a column that has 24 cells. */
export function tildePath(path: string, home: string): string {
  return home !== "" && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

/** "934 KB", "1.2 MB" - sizes people can compare at a glance in a list. */
export function humanBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const decimals = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${BYTE_UNITS[unit]}`;
}

/**
 * How long ago, at the precision that's actually useful: minutes within the
 * hour, hours within the day, weekday-and-time within the week, then a date.
 */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return "unknown";
  const minutes = Math.round((now.getTime() - then.getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) {
    const weekday = then.toLocaleDateString("en-GB", { weekday: "short" });
    return `${weekday} ${then.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  }
  const sameYear = then.getFullYear() === now.getFullYear();
  return then.toLocaleDateString(
    "en-GB",
    sameYear
      ? { day: "numeric", month: "short" }
      : { day: "numeric", month: "short", year: "2-digit" },
  );
}

/** "28 Jul 06:29" - an absolute stamp for transcript headers. */
export function absoluteTime(iso: string | null): string {
  if (iso === null) return "unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "06:29" - the per-turn stamp down the left of a rendered transcript. */
export function clockTime(iso: string | null): string {
  if (iso === null) return "--:--";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export function money(amount: number, currency: string | null): string {
  const symbol =
    currency === null ? "" : (CURRENCY_SYMBOLS[currency] ?? `${currency} `);
  return `${symbol}${amount.toFixed(2)}`;
}

export function limitLabel(limit: PlanLimit): string {
  switch (limit.kind) {
    case "session":
      return "session (5h)";
    case "weekly_all":
      return "weekly all models";
    case "weekly_scoped":
      return `weekly ${limit.scope ?? "scoped"}`;
    default:
      return limit.scope === null ? limit.kind : `${limit.kind} ${limit.scope}`;
  }
}

/**
 * Parse a reset timestamp rounded to the minute - the endpoint jitters them
 * by <1s per call (22:59:59.8 vs 23:00:00.1), so truncation would flicker
 * between 22:59 and 23:00 across invocations.
 */
function resetDate(iso: string | null): Date | null {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(Math.round(parsed / 60_000) * 60_000);
}

function shortTime(date: Date): string {
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** "resets today 23:00" / "resets Sat 12 Jul 23:00" - day named whenever the reset is not today, so weekly limits don't read as same-day. */
export function formatReset(iso: string | null): string {
  const date = resetDate(iso);
  if (date === null) return "";
  const time = shortTime(date);
  if (date.toDateString() === new Date().toDateString()) return `resets today ${time}`;
  const day = date.toLocaleDateString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  return `resets ${day} ${time}`;
}

/** "£0.00 of £250.00 used (0%)" - callers add their own prefix/suffix. */
export function creditsStatus(credits: CreditSpend): string {
  const cap =
    credits.limit === null ? "no cap" : money(credits.limit, credits.currency);
  const pct = credits.percent_used === null ? "" : ` (${credits.percent_used}%)`;
  return `${money(credits.used, credits.currency)} of ${cap} used${pct}`;
}
