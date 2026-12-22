/**
 * Domain model. Quantities carry nominal brands (see brands.ts) so token
 * counts, dollar amounts and percentages cannot be mixed up; brands erase at
 * runtime, so JSON serialization is unaffected.
 */

import type { Percent, TokenCount, Usd } from "./brands.ts";

/** One assistant message's usage, normalized from an untyped transcript line. */
export interface UsageEvent {
  readonly model: string;
  readonly input: TokenCount;
  readonly output: TokenCount;
  readonly cacheWrite: TokenCount;
  readonly cacheWrite5m: TokenCount;
  readonly cacheWrite1h: TokenCount;
  readonly cacheRead: TokenCount;
  readonly dedupKey: string | null;
  readonly sessionId: string | null;
  readonly timestamp: Date | null;
}

/** Aggregated usage for one grouping key (a model, a day, a project). */
export interface Bucket {
  input_tokens: TokenCount;
  output_tokens: TokenCount;
  cache_write_tokens: TokenCount;
  cache_read_tokens: TokenCount;
  messages: number;
  estimated_cost_usd: Usd;
  total_tokens: TokenCount;
}

export interface Totals extends Bucket {
  readonly sessions: number;
  /** What the same usage would cost with no prompt caching at all. */
  readonly estimated_cost_usd_without_cache: Usd;
  readonly cache_savings_usd: Usd;
}

/** One session, for the top-sessions-by-cost table. */
export interface SessionSummary {
  readonly session_id: string;
  readonly project: string;
  readonly first_at: string | null;
  readonly last_at: string | null;
  readonly duration_minutes: number | null;
  readonly messages: number;
  readonly total_tokens: TokenCount;
  readonly estimated_cost_usd: Usd;
}

/**
 * One session as the transcript picker lists it. Every field is a plain JSON
 * value so the whole record round-trips through the on-disk index cache.
 */
export interface SessionMeta {
  /** The session UUID, which is also the transcript's filename. */
  readonly sessionId: string;
  readonly path: string;
  /** The mangled directory name Claude Code derives from the working directory. */
  readonly project: string;
  /** The real working directory, read from the transcript; null on transcripts that never recorded one. */
  readonly cwd: string | null;
  readonly gitBranch: string | null;
  /** Claude Code version that wrote the session. */
  readonly version: string | null;
  /** Claude Code's own generated title, falling back to the first user prompt. */
  readonly title: string;
  /** Whether `title` came from Claude Code (an ai-title row) or was derived from the first prompt. */
  readonly titleIsGenerated: boolean;
  /** The last model to answer, which is the one the session ended on. */
  readonly model: string | null;
  /** Every model that answered, shortened (e.g. "opus-5"), in first-seen order. */
  readonly models: readonly string[];
  readonly firstAt: string | null;
  /** Last write to the transcript - i.e. when the session was last chatted to. */
  readonly lastAt: string;
  /** Wall-clock span of the conversation; null when the transcript records no start. */
  readonly durationMinutes: number | null;
  readonly bytes: number;
  /** Real user turns: excludes tool results, meta rows and slash-command echoes. */
  readonly prompts: number;
  readonly assistantRows: number;
  readonly toolCalls: number;
  /** Calls per tool name, for the "what happened here" summary. */
  readonly toolCounts: Record<string, number>;
  /** Calls that changed a file (Edit/Write/MultiEdit/NotebookEdit). */
  readonly edits: number;
  /** Tool results flagged is_error - failed commands, rejected edits. */
  readonly errors: number;
  /** Times the user hit Esc mid-turn. A high count usually means a session that went wrong. */
  readonly interrupts: number;
  /** Context compactions, which is where earlier turns stop being recoverable in full. */
  readonly compactions: number;
  readonly totalTokens: number;
  /**
   * API-equivalent cost at standard per-token prices; subscription usage is not
   * billed per token. Null when no message could be priced - pricing.ts has no
   * entry for the model - which is honest where a 0 would read as "free".
   */
  readonly costUsd: number | null;
  /**
   * Some messages used a model with no pricing entry, so costUsd is a floor
   * rather than a total. True for every Opus 5 session until pricing.ts gains
   * an "opus-5" row.
   */
  readonly costIsPartial: boolean;
  /** The final user turn - what the session was doing when it stopped. */
  readonly lastPrompt: string | null;
  /** The session contains at least one ExitPlanMode call, so a plan is in the transcript. */
  readonly hasPlan: boolean;
  /**
   * Subagent conversations belonging to this session. Claude Code keeps them
   * in sidecar files under <sessionId>/subagents/, not in the main transcript.
   */
  readonly subagents: number;
}

/** Derived calendar facts about the usage in range. */
export interface Activity {
  readonly active_days: number;
  readonly first_day: string;
  readonly last_day: string;
  readonly avg_cost_per_active_day_usd: Usd;
  readonly busiest_day: string;
  readonly busiest_day_cost_usd: Usd;
}

/** One rate limit from the plan (session window, weekly, per-model weekly). */
export interface PlanLimit {
  readonly kind: string;
  readonly scope: string | null;
  /** Null when the endpoint reports no figure (e.g. mid window-rollover) - distinct from 0%. */
  readonly percent_used: Percent | null;
  readonly severity: string | null;
  readonly resets_at: string | null;
  readonly is_active: boolean | null;
}

/** Extra-usage credit spend beyond the plan's included limits. */
export interface CreditSpend {
  readonly enabled: boolean;
  readonly used: number;
  readonly limit: number | null;
  readonly currency: string | null;
  readonly percent_used: Percent | null;
  /** "monthly" when the endpoint reports a monthly allowance; the exact reset day is not exposed. */
  readonly cadence: "monthly" | null;
  readonly can_purchase_credits: boolean | null;
  /** "normal" until spend approaches the cap. */
  readonly severity: string | null;
  /** Why extra usage is disabled, when it is. */
  readonly disabled_reason: string | null;
}

/** Subscription context from the profile endpoint - explains what the limits are. */
export interface PlanInfo {
  readonly organization: string | null;
  readonly plan: string | null;
  readonly seat_tier: string | null;
  readonly rate_limit_tier: string | null;
  readonly subscription_status: string | null;
  readonly subscription_since: string | null;
}

export interface PlanLimitsData {
  /** When this data was actually fetched - may predate the report when served from cache. */
  readonly as_of: string;
  readonly plan: PlanInfo | null;
  readonly limits: readonly PlanLimit[];
  readonly extra_usage_credits: CreditSpend | null;
  /**
   * Why the fetch that should have refreshed this data failed - set only when
   * stale cached data is being served in place of a fresh result, so callers
   * can tell "fresh" from "last known good". Never persisted to the cache.
   */
  readonly fetch_error?: string;
}

export type PlanLimits = PlanLimitsData | { readonly error: string };

export function isPlanLimitsError(
  value: PlanLimits,
): value is { readonly error: string } {
  return "error" in value;
}

/** The aggregated portion of the report (everything derived from transcripts). */
export interface ReportSections {
  readonly totals: Totals;
  readonly activity: Activity | null;
  readonly tools_used: Record<string, number>;
  readonly by_model: Record<string, Bucket>;
  readonly by_day: Record<string, Bucket>;
  readonly by_project: Record<string, Bucket>;
  readonly top_sessions: readonly SessionSummary[];
  readonly unpriced_models?: readonly string[];
}

/** Per-model lifetime usage from Claude Code's stats cache. */
export interface LifetimeModelUsage {
  readonly input_tokens: TokenCount;
  readonly output_tokens: TokenCount;
  readonly cache_write_tokens: TokenCount;
  readonly cache_read_tokens: TokenCount;
  readonly total_tokens: TokenCount;
  readonly estimated_cost_usd: Usd;
}

/**
 * Lifetime stats from ~/.claude/stats-cache.json - Claude Code's own rolling
 * cache, which reaches further back than the transcripts (those get pruned).
 */
export interface LifetimeStats {
  readonly since_day: string | null;
  readonly computed_at: string | null;
  readonly sessions: number | null;
  readonly messages: number | null;
  readonly total_tokens: TokenCount;
  readonly estimated_cost_usd: Usd;
  readonly longest_session_minutes: number | null;
  readonly by_model: Record<string, LifetimeModelUsage>;
  readonly note: string;
}

export interface Report extends ReportSections {
  readonly generated_at: string;
  readonly source: string;
  readonly days: number | null;
  readonly note: string;
  readonly plan_limits?: PlanLimits;
  readonly lifetime?: LifetimeStats;
}
