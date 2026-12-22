/**
 * Human-readable renderer: aligned tables, human-scale numbers, percent bars.
 * Pure Report -> string, same as the JSON renderers.
 */

import { creditsStatus, formatReset, limitLabel } from "./format.ts";
import { isPlanLimitsError } from "./types.ts";
import type { Bucket, Report } from "./types.ts";

function humanCount(n: number): string {
  if (n >= 999.5e6) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 999.5e3) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function usdFmt(amount: number): string {
  return `$${amount.toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function percentBar(percentUsed: number): string {
  const filled = Math.max(0, Math.min(10, Math.round(percentUsed / 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

type Align = "left" | "right";

/** Render rows as aligned columns; the first row is the header. */
function table(
  rows: readonly (readonly string[])[],
  aligns: readonly Align[],
): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, col) => {
      widths[col] = Math.max(widths[col] ?? 0, cell.length);
    });
  }
  return rows.map((row) =>
    row
      .map((cell, col) => {
        const width = widths[col] ?? 0;
        return (aligns[col] ?? "left") === "right"
          ? cell.padStart(width)
          : cell.padEnd(width);
      })
      .join("  ")
      .trimEnd(),
  );
}

function bucketRows(
  entries: readonly (readonly [string, Bucket])[],
): string[][] {
  return entries.map(([name, bucket]) => [
    `  ${name}`,
    humanCount(bucket.total_tokens),
    bucket.messages.toLocaleString("en-GB"),
    usdFmt(bucket.estimated_cost_usd),
  ]);
}

const BUCKET_HEADER: readonly string[] = ["", "tokens", "messages", "est. cost"];
const BUCKET_ALIGNS: readonly Align[] = ["left", "right", "right", "right"];

function bucketSection(
  title: string,
  entries: readonly (readonly [string, Bucket])[],
): string[] {
  return [title, ...table([BUCKET_HEADER, ...bucketRows(entries)], BUCKET_ALIGNS), ""];
}

function planSection(report: Report): string[] {
  const planLimits = report.plan_limits;
  if (planLimits === undefined || isPlanLimitsError(planLimits)) return [];
  const plan = planLimits.plan;
  if (plan === null) return [];

  const summary = [
    plan.organization,
    plan.plan,
    plan.seat_tier === null ? null : `seat ${plan.seat_tier}`,
    plan.rate_limit_tier === null ? null : `limits tier ${plan.rate_limit_tier}`,
  ].filter((part): part is string => part !== null);

  const lines = ["Plan", `  ${summary.join(" · ")}`];
  if (plan.subscription_status !== null && plan.subscription_since !== null) {
    const since = new Date(plan.subscription_since);
    const sinceText = Number.isNaN(since.getTime())
      ? plan.subscription_since
      : since.toLocaleDateString("en-GB", { dateStyle: "medium" });
    lines.push(`  subscription ${plan.subscription_status} since ${sinceText}`);
  }
  lines.push("");
  return lines;
}

function planLimitsSection(report: Report): string[] {
  const planLimits = report.plan_limits;
  if (planLimits === undefined) return [];
  if (isPlanLimitsError(planLimits)) {
    return [`Plan limits unavailable: ${planLimits.error}`, ""];
  }

  const rows: string[][] = planLimits.limits.map((limit) => {
    const warn =
      limit.severity !== null && limit.severity !== "normal"
        ? ` (${limit.severity}!)`
        : "";
    const [value, bar] =
      limit.percent_used === null
        ? ["–", "not reported"]
        : [`${limit.percent_used}%`, percentBar(limit.percent_used)];
    return [`  ${limitLabel(limit)}`, value, bar, formatReset(limit.resets_at) + warn];
  });

  const asOfMs = Date.parse(planLimits.as_of);
  const stale = !Number.isNaN(asOfMs) && Date.now() - asOfMs > 120_000;
  const header = stale
    ? `Plan limits (cached ${new Date(asOfMs).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })})`
    : "Plan limits";
  const lines = [header, ...table(rows, ["left", "right", "left", "left"])];

  const credits = planLimits.extra_usage_credits;
  if (credits !== null) {
    if (credits.enabled) {
      const cadence =
        credits.cadence === null
          ? ""
          : ` · ${credits.cadence} allowance (reset day not exposed by the API)`;
      const warn =
        credits.severity !== null && credits.severity !== "normal"
          ? ` (${credits.severity}!)`
          : "";
      lines.push(`  extra credits      ${creditsStatus(credits)}${warn}${cadence}`);
    } else {
      const reason =
        credits.disabled_reason === null ? "" : ` (${credits.disabled_reason})`;
      lines.push(`  extra credits      disabled${reason}`);
    }
  }
  lines.push("");
  return lines;
}

function shortDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function activityLine(report: Report): string[] {
  const a = report.activity;
  if (a === null) return [];
  return [
    `  ${a.active_days} active day${a.active_days === 1 ? "" : "s"} ` +
      `(${shortDay(a.first_day)} – ${shortDay(a.last_day)}) · ` +
      `avg ${usdFmt(a.avg_cost_per_active_day_usd)}/active day · ` +
      `busiest ${shortDay(a.busiest_day)} (${usdFmt(a.busiest_day_cost_usd)})`,
  ];
}

function lifetimeSection(report: Report): string[] {
  const lifetime = report.lifetime;
  if (lifetime === undefined) return [];
  const span = [
    lifetime.since_day === null ? null : `since ${shortDay(lifetime.since_day)}`,
    lifetime.computed_at === null ? null : `computed ${lifetime.computed_at}`,
  ].filter((part): part is string => part !== null);

  const counts = [
    `${humanCount(lifetime.total_tokens)} tokens`,
    lifetime.messages === null
      ? null
      : `${lifetime.messages.toLocaleString("en-GB")} messages`,
    lifetime.sessions === null ? null : `${lifetime.sessions} sessions`,
    `est. API cost ${usdFmt(lifetime.estimated_cost_usd)}`,
  ].filter((part): part is string => part !== null);

  const lines = [
    `Lifetime${span.length > 0 ? ` (${span.join(" · ")})` : ""}`,
    `  ${counts.join(" · ")}`,
  ];
  if (lifetime.longest_session_minutes !== null) {
    const hours = Math.floor(lifetime.longest_session_minutes / 60);
    const minutes = lifetime.longest_session_minutes % 60;
    lines.push(`  longest session ${hours}h${String(minutes).padStart(2, "0")}m`);
  }
  lines.push(`  (${lifetime.note})`, "");
  return lines;
}

const TOP_TOOLS = 8;

function toolsSection(report: Report): string[] {
  const entries = Object.entries(report.tools_used);
  if (entries.length === 0) return [];
  const shown = entries
    .slice(0, TOP_TOOLS)
    .map(([name, count]) => `${name} ${count.toLocaleString("en-GB")}`);
  const rest = entries.length - TOP_TOOLS;
  const suffix = rest > 0 ? ` · +${rest} more (see JSON output)` : "";
  return ["Tool calls", `  ${shown.join(" · ")}${suffix}`, ""];
}

function sessionsSection(report: Report): string[] {
  if (report.top_sessions.length === 0) return [];
  const rows = report.top_sessions.map((s) => [
    `  ${s.first_at === null ? "?" : shortDay(s.first_at)}`,
    s.session_id.slice(0, 8),
    s.project,
    s.duration_minutes === null ? "?" : `${s.duration_minutes}m`,
    s.messages.toLocaleString("en-GB"),
    humanCount(s.total_tokens),
    usdFmt(s.estimated_cost_usd),
  ]);
  const header = ["", "session", "project", "length", "msgs", "tokens", "est. cost"];
  return [
    `Top sessions (top ${report.top_sessions.length} by cost)`,
    ...table([header, ...rows], ["left", "left", "left", "right", "right", "right", "right"]),
    "",
  ];
}

const TOP_PROJECTS = 10;

export function renderPretty(report: Report): string {
  const period =
    report.days === null
      ? "all time"
      : `last ${report.days} day${report.days === 1 ? "" : "s"}`;
  const generated = new Date(report.generated_at).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
  });

  const t = report.totals;
  const lines: string[] = [
    `Claude Code usage — ${period}`,
    `${report.source} · generated ${generated}`,
    "",
    ...planSection(report),
    ...planLimitsSection(report),
    "Totals",
    `  ${humanCount(t.total_tokens)} tokens · ${t.messages.toLocaleString("en-GB")} messages · ` +
      `${t.sessions} sessions · est. API cost ${usdFmt(t.estimated_cost_usd)}`,
    `  in ${humanCount(t.input_tokens)} · out ${humanCount(t.output_tokens)} · ` +
      `cache write ${humanCount(t.cache_write_tokens)} · cache read ${humanCount(t.cache_read_tokens)}`,
    `  caching saved ~${usdFmt(t.cache_savings_usd)} ` +
      `(would be ${usdFmt(t.estimated_cost_usd_without_cache)} uncached)`,
    ...activityLine(report),
    "",
    ...lifetimeSection(report),
    ...toolsSection(report),
    ...bucketSection("By model", Object.entries(report.by_model)),
    ...bucketSection("By day", Object.entries(report.by_day)),
    ...sessionsSection(report),
  ];

  const projects = Object.entries(report.by_project);
  const shown = projects.slice(0, TOP_PROJECTS);
  const title =
    projects.length > shown.length
      ? `By project (top ${TOP_PROJECTS} of ${projects.length} by cost — use JSON output for all)`
      : "By project";
  lines.push(...bucketSection(title, shown));

  if (report.unpriced_models !== undefined) {
    lines.push(
      `Unpriced models (excluded from cost): ${report.unpriced_models.join(", ")}`,
      "",
    );
  }
  lines.push(`Note: ${report.note}`);
  return lines.join("\n");
}
