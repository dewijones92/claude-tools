/**
 * Lifetime stats from ~/.claude/stats-cache.json - Claude Code's own rolling
 * stats cache. Transcripts get pruned after a few weeks, but this cache keeps
 * lifetime per-model token totals, so it sees usage (and whole models) the
 * transcript scan cannot. Costs go through the same injected CostModel; the
 * cache has no 5m/1h cache-write split, so writes are priced at the cheaper
 * 5-minute tier.
 */

import { readFile } from "node:fs/promises";

import { add, tokenCount, usd } from "./brands.ts";
import type { TokenCount, Usd } from "./brands.ts";
import { asNumber, asString, isRecord } from "./json-values.ts";
import { STATS_CACHE_PATH } from "./paths.ts";
import type { CostModel } from "./pricing.ts";
import type { LifetimeModelUsage, LifetimeStats, UsageEvent } from "./types.ts";

const LIFETIME_NOTE =
  "from Claude Code's local stats cache, which outlives transcript pruning; " +
  "cache writes priced at the 5-minute tier (split not recorded)";

/** Wrap the cache's per-model totals as a UsageEvent so the CostModel can price them. */
function asEvent(model: string, usage: Record<string, unknown>): UsageEvent {
  const cacheWrite = tokenCount(asNumber(usage["cacheCreationInputTokens"]));
  return {
    model,
    input: tokenCount(asNumber(usage["inputTokens"])),
    output: tokenCount(asNumber(usage["outputTokens"])),
    cacheWrite,
    cacheWrite5m: cacheWrite,
    cacheWrite1h: tokenCount(0),
    cacheRead: tokenCount(asNumber(usage["cacheReadInputTokens"])),
    dedupKey: null,
    sessionId: null,
    timestamp: null,
  };
}

function earliestDay(parsed: Record<string, unknown>): string | null {
  const daily = parsed["dailyActivity"];
  if (!Array.isArray(daily)) return null;
  let earliest: string | null = null;
  for (const entry of daily as unknown[]) {
    if (!isRecord(entry)) continue;
    const date = asString(entry["date"]);
    if (date !== null && (earliest === null || date < earliest)) earliest = date;
  }
  return earliest;
}

function longestSessionMinutes(parsed: Record<string, unknown>): number | null {
  const longest = parsed["longestSession"];
  if (!isRecord(longest)) return null;
  const durationMs = asNumber(longest["duration"]);
  return durationMs > 0 ? Math.round(durationMs / 60_000) : null;
}

/** Read lifetime stats; null when the cache is missing or unreadable. */
export async function readLifetimeStats(
  costModel: CostModel,
): Promise<LifetimeStats | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(STATS_CACHE_PATH, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const modelUsage = parsed["modelUsage"];
  if (!isRecord(modelUsage)) return null;

  const byModel: Record<string, LifetimeModelUsage> = {};
  let totalTokens: TokenCount = tokenCount(0);
  let totalCost: Usd = usd(0);
  for (const [model, rawUsage] of Object.entries(modelUsage)) {
    if (!isRecord(rawUsage)) continue;
    const event = asEvent(model, rawUsage);
    const tokens = tokenCount(
      event.input + event.output + event.cacheWrite + event.cacheRead,
    );
    const cost = costModel.costOf(event) ?? usd(0);
    byModel[model] = {
      input_tokens: event.input,
      output_tokens: event.output,
      cache_write_tokens: event.cacheWrite,
      cache_read_tokens: event.cacheRead,
      total_tokens: tokens,
      estimated_cost_usd: usd(Math.round(cost * 100) / 100),
    };
    totalTokens = add(totalTokens, tokens);
    totalCost = add(totalCost, cost);
  }

  const sessions = asNumber(parsed["totalSessions"]);
  const messages = asNumber(parsed["totalMessages"]);
  return {
    since_day: earliestDay(parsed),
    computed_at: asString(parsed["lastComputedDate"]),
    sessions: sessions > 0 ? sessions : null,
    messages: messages > 0 ? messages : null,
    total_tokens: totalTokens,
    estimated_cost_usd: usd(Math.round(totalCost * 100) / 100),
    longest_session_minutes: longestSessionMinutes(parsed),
    by_model: byModel,
    note: LIFETIME_NOTE,
  };
}
