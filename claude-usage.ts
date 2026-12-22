#!/usr/bin/env node
/**
 * claude-usage: print Claude Code token/cost usage and plan limits as JSON.
 *
 * Parses the session transcripts under ~/.claude/projects/ (every assistant
 * message records its token usage) and aggregates totals, per-model, per-day
 * and per-project, alongside live plan limits (5-hour session %, weekly %,
 * extra usage credits) from Anthropic's OAuth usage endpoint.
 *
 * Costs are API-equivalent estimates (what the tokens would cost at standard
 * API prices). On a Claude subscription you don't actually pay per token, so
 * treat cost as a relative usage measure.
 *
 * Runs directly on Node >= 23.6 via native type stripping - no ts-node/tsx.
 * Type-check with: npm run typecheck
 *
 * Usage:
 *   ./claude-usage.ts             # all time, JSON
 *   ./claude-usage.ts --days 7    # last 7 days only
 *   ./claude-usage.ts --pretty    # human-readable tables instead of JSON
 *   ./claude-usage.ts --compact   # single-line JSON
 *   ./claude-usage.ts --local     # skip the plan-limits API call
 */

import { UsageAggregator } from "./src/aggregate.ts";
import { parseCliArgs } from "./src/cli.ts";
import { readLifetimeStats } from "./src/lifetime.ts";
import { PROJECTS_DIR } from "./src/paths.ts";
import { fetchPlanLimits } from "./src/plan-limits.ts";
import { standardApiPricing } from "./src/pricing.ts";
import { RENDERERS } from "./src/render.ts";
import { scanTranscripts } from "./src/transcript.ts";
import type { Report } from "./src/types.ts";

async function main(): Promise<void> {
  const args = parseCliArgs();
  const planLimitsPromise = args.local ? null : fetchPlanLimits();
  const lifetimePromise = readLifetimeStats(standardApiPricing);
  const cutoff =
    args.days === null ? null : new Date(Date.now() - args.days * 86_400_000);

  const aggregator = new UsageAggregator(standardApiPricing);
  const inRange = (timestamp: Date | null): boolean =>
    cutoff === null || (timestamp !== null && timestamp >= cutoff);
  try {
    for await (const item of scanTranscripts(PROJECTS_DIR)) {
      if (item.kind === "tool-call") {
        if (inRange(item.timestamp)) aggregator.addToolCall(item.name);
      } else if (inRange(item.event.timestamp)) {
        aggregator.add(item.project, item.event);
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ error: `could not scan ${PROJECTS_DIR}: ${String(error)}` }));
    process.exit(1);
  }

  const report: Report = {
    generated_at: new Date().toISOString(),
    source: PROJECTS_DIR,
    days: args.days,
    note:
      "estimated_cost_usd is the API-equivalent cost at standard per-token " +
      "prices; subscription usage is not billed per token",
    ...(planLimitsPromise === null ? {} : { plan_limits: await planLimitsPromise }),
    ...aggregator.sections(),
  };
  const lifetime = await lifetimePromise;
  const enriched: Report = lifetime === null ? report : { ...report, lifetime };

  console.log(RENDERERS[args.format](enriched));
}

await main();
