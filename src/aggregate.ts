/**
 * Aggregation: folds UsageEvents into totals / by-model / by-day / by-project
 * buckets. The cost model is injected, so this module has no knowledge of
 * actual prices.
 */

import { add, isoDay, tokenCount, usd } from "./brands.ts";
import type { IsoDay, TokenCount, Usd } from "./brands.ts";
import type { CostModel } from "./pricing.ts";
import type {
  Activity,
  Bucket,
  ReportSections,
  SessionSummary,
  Totals,
  UsageEvent,
} from "./types.ts";

type DayKey = IsoDay | "unknown";

interface SessionStats {
  readonly project: string;
  first: Date | null;
  last: Date | null;
  messages: number;
  tokens: TokenCount;
  cost: Usd;
}

const TOP_SESSIONS = 10;

const round2 = (value: Usd): Usd => usd(Math.round(value * 100) / 100);

function newBucket(): Bucket {
  return {
    input_tokens: tokenCount(0),
    output_tokens: tokenCount(0),
    cache_write_tokens: tokenCount(0),
    cache_read_tokens: tokenCount(0),
    messages: 0,
    estimated_cost_usd: usd(0),
    total_tokens: tokenCount(0),
  };
}

function addTo(bucket: Bucket, event: UsageEvent, cost: Usd): void {
  bucket.input_tokens = add(bucket.input_tokens, event.input);
  bucket.output_tokens = add(bucket.output_tokens, event.output);
  bucket.cache_write_tokens = add(bucket.cache_write_tokens, event.cacheWrite);
  bucket.cache_read_tokens = add(bucket.cache_read_tokens, event.cacheRead);
  bucket.messages += 1;
  bucket.estimated_cost_usd = add(bucket.estimated_cost_usd, cost);
}

/** Copy of a bucket with the derived total filled in and cost rounded. */
function finalized(bucket: Bucket): Bucket {
  return {
    ...bucket,
    total_tokens: tokenCount(
      bucket.input_tokens +
        bucket.output_tokens +
        bucket.cache_write_tokens +
        bucket.cache_read_tokens,
    ),
    estimated_cost_usd: round2(bucket.estimated_cost_usd),
  };
}

function eventTokens(event: UsageEvent): TokenCount {
  return tokenCount(
    event.input + event.output + event.cacheWrite + event.cacheRead,
  );
}

function getOrCreate<K>(map: Map<K, Bucket>, key: K): Bucket {
  let bucket = map.get(key);
  if (bucket === undefined) {
    bucket = newBucket();
    map.set(key, bucket);
  }
  return bucket;
}

function byCostDesc(map: ReadonlyMap<string, Bucket>): Record<string, Bucket> {
  return Object.fromEntries(
    [...map.entries()]
      .map(([key, bucket]) => [key, finalized(bucket)] as const)
      .sort((a, b) => b[1].estimated_cost_usd - a[1].estimated_cost_usd),
  );
}

function byKeyAsc(map: ReadonlyMap<string, Bucket>): Record<string, Bucket> {
  return Object.fromEntries(
    [...map.entries()]
      .map(([key, bucket]) => [key, finalized(bucket)] as const)
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
}

export class UsageAggregator {
  readonly #costModel: CostModel;
  readonly #totals = newBucket();
  readonly #byModel = new Map<string, Bucket>();
  readonly #byDay = new Map<DayKey, Bucket>();
  readonly #byProject = new Map<string, Bucket>();
  readonly #sessions = new Map<string, SessionStats>();
  readonly #toolCounts = new Map<string, number>();
  readonly #unpriced = new Set<string>();
  #costWithoutCache = usd(0);

  constructor(costModel: CostModel) {
    this.#costModel = costModel;
  }

  add(project: string, event: UsageEvent): void {
    const cost = this.#costModel.costOf(event);
    if (cost === null) this.#unpriced.add(event.model);
    const charge = cost ?? usd(0);
    this.#costWithoutCache = add(
      this.#costWithoutCache,
      this.#costModel.uncachedCostOf(event) ?? usd(0),
    );
    this.#trackSession(project, event, charge);

    const day: DayKey =
      event.timestamp === null ? "unknown" : isoDay(event.timestamp);
    addTo(this.#totals, event, charge);
    addTo(getOrCreate(this.#byModel, event.model), event, charge);
    addTo(getOrCreate(this.#byDay, day), event, charge);
    addTo(getOrCreate(this.#byProject, project), event, charge);
  }

  addToolCall(name: string): void {
    this.#toolCounts.set(name, (this.#toolCounts.get(name) ?? 0) + 1);
  }

  #trackSession(project: string, event: UsageEvent, charge: Usd): void {
    if (event.sessionId === null) return;
    let stats = this.#sessions.get(event.sessionId);
    if (stats === undefined) {
      stats = { project, first: null, last: null, messages: 0, tokens: tokenCount(0), cost: usd(0) };
      this.#sessions.set(event.sessionId, stats);
    }
    stats.messages += 1;
    stats.tokens = add(stats.tokens, eventTokens(event));
    stats.cost = add(stats.cost, charge);
    if (event.timestamp !== null) {
      if (stats.first === null || event.timestamp < stats.first) stats.first = event.timestamp;
      if (stats.last === null || event.timestamp > stats.last) stats.last = event.timestamp;
    }
  }

  #topSessions(): SessionSummary[] {
    return [...this.#sessions.entries()]
      .sort((a, b) => b[1].cost - a[1].cost)
      .slice(0, TOP_SESSIONS)
      .map(([id, s]) => ({
        session_id: id,
        project: s.project,
        first_at: s.first === null ? null : s.first.toISOString(),
        last_at: s.last === null ? null : s.last.toISOString(),
        duration_minutes:
          s.first === null || s.last === null
            ? null
            : Math.round((s.last.getTime() - s.first.getTime()) / 60_000),
        messages: s.messages,
        total_tokens: s.tokens,
        estimated_cost_usd: round2(s.cost),
      }));
  }

  #activity(): Activity | null {
    const days = [...this.#byDay.entries()].filter(
      (entry): entry is [IsoDay, Bucket] => entry[0] !== "unknown",
    );
    if (days.length === 0) return null;
    days.sort((a, b) => a[0].localeCompare(b[0]));
    const firstEntry = days[0];
    const lastEntry = days[days.length - 1];
    if (firstEntry === undefined || lastEntry === undefined) return null;
    let busiest = firstEntry;
    for (const entry of days) {
      if (entry[1].estimated_cost_usd > busiest[1].estimated_cost_usd) busiest = entry;
    }
    return {
      active_days: days.length,
      first_day: firstEntry[0],
      last_day: lastEntry[0],
      avg_cost_per_active_day_usd: round2(
        usd(this.#totals.estimated_cost_usd / days.length),
      ),
      busiest_day: busiest[0],
      busiest_day_cost_usd: round2(busiest[1].estimated_cost_usd),
    };
  }

  sections(): ReportSections {
    const withoutCache = round2(this.#costWithoutCache);
    const totals: Totals = {
      ...finalized(this.#totals),
      sessions: this.#sessions.size,
      estimated_cost_usd_without_cache: withoutCache,
      cache_savings_usd: round2(
        usd(this.#costWithoutCache - this.#totals.estimated_cost_usd),
      ),
    };
    return {
      totals,
      activity: this.#activity(),
      tools_used: Object.fromEntries(
        [...this.#toolCounts.entries()].sort((a, b) => b[1] - a[1]),
      ),
      by_model: byCostDesc(this.#byModel),
      by_day: byKeyAsc(this.#byDay),
      by_project: byCostDesc(this.#byProject),
      top_sessions: this.#topSessions(),
      ...(this.#unpriced.size > 0
        ? { unpriced_models: [...this.#unpriced].sort() }
        : {}),
    };
  }
}
