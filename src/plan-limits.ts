/**
 * Plan limits: the /usage view (5-hour session %, weekly %, extra usage
 * credits), fetched from Anthropic's OAuth usage endpoint with the token
 * Claude Code keeps in ~/.claude/.credentials.json. Every failure mode
 * returns an error value instead of throwing, so the local report always
 * prints.
 *
 * The endpoint rate-limits aggressively (rapid calls 429), which would make
 * `watch claude-usage.ts` useless - so successful responses are cached on
 * disk for a minute, and the last good value is served when a fetch fails.
 * The cache also carries the failure reason and the last attempt time, which
 * every consumer shares: a `watch` loop's 429 backs the monitor off too, so
 * the monitor opts out (FetchPolicy.ignoreBackoff) and judges staleness itself.
 */

import { readFile } from "node:fs/promises";

import { percent } from "./brands.ts";
import { writeJsonAtomic } from "./fs.ts";
import { asNumber, asString, isRecord } from "./json-values.ts";
import { cachePath, CREDENTIALS_PATH } from "./paths.ts";
import type {
  CreditSpend,
  PlanInfo,
  PlanLimit,
  PlanLimits,
  PlanLimitsData,
} from "./types.ts";

const USAGE_ENDPOINT = "https://api.anthropic.com/api/oauth/usage";
const PROFILE_ENDPOINT = "https://api.anthropic.com/api/oauth/profile";

const CACHE_PATH = cachePath("plan-limits.json");
/** Serve cached data without attempting a fetch for this long after a success. */
const CACHE_FRESH_MS = 60_000;
/** Don't retry the endpoint for this long after a failed attempt. */
const ATTEMPT_BACKOFF_MS = 30_000;
const CLOCK_SKEW_MS = 2 * 60_000;

/** Cache envelope: the last good data plus when a fetch was last attempted. */
interface CacheEnvelope {
  readonly last_attempt_at: string;
  readonly data: PlanLimitsData | null;
  /**
   * Why the last attempt failed, null after a success. Persisted because the
   * consumer that hits the backoff window is usually not the one whose fetch
   * failed, and without this a 429 storm and a dead token are indistinguishable.
   */
  readonly last_error: string | null;
}

/**
 * Fetch policy for one call. Consumers share the cache file, so they also
 * share the backoff - which is right for a `watch` loop and wrong for the
 * monitor, whose tick is both rare and safety-critical.
 */
export interface FetchPolicy {
  /** Attempt a fetch even if another consumer's attempt failed inside ATTEMPT_BACKOFF_MS. */
  readonly ignoreBackoff?: boolean;
}

/** Shallow shape checks for the cache file - it is our own serialization. */
function isCachedData(value: unknown): value is PlanLimitsData {
  return (
    isRecord(value) &&
    typeof value["as_of"] === "string" &&
    Array.isArray(value["limits"])
  );
}

async function readCache(): Promise<CacheEnvelope | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(CACHE_PATH, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const attemptedAt = asString(parsed["last_attempt_at"]);
  const data = parsed["data"];
  if (attemptedAt === null || !(data === null || isCachedData(data))) return null;
  return {
    last_attempt_at: attemptedAt,
    data,
    last_error: asString(parsed["last_error"]), // absent in envelopes written before this field existed
  };
}

async function writeCache(envelope: CacheEnvelope): Promise<void> {
  try {
    await writeJsonAtomic(CACHE_PATH, envelope);
  } catch {
    // cache is best-effort; the fresh data is still returned
  }
}

export function readingAgeMs(asOf: string, now: number): number {
  const age = now - Date.parse(asOf);
  if (Number.isNaN(age) || age < -CLOCK_SKEW_MS) return Number.POSITIVE_INFINITY;
  return Math.max(0, age);
}

export function isFreshReading(asOf: string, now: number): boolean {
  const age = now - Date.parse(asOf);
  return age >= 0 && age < CACHE_FRESH_MS;
}

const NO_CREDENTIALS_ERROR = `could not read ${CREDENTIALS_PATH}`;
const NO_OAUTH_ERROR = "no claudeAiOauth entry in credentials file";
const NO_TOKEN_ERROR = "no access token in credentials file";
const NO_READABLE_LIMITS_ERROR = "usage endpoint returned no readable limits - its format may have changed";
export const TOKEN_EXPIRED_ERROR = "OAuth token expired - run any Claude Code session to refresh it";
export const TOKEN_MISSING_ERRORS: ReadonlySet<string> = new Set([
  NO_CREDENTIALS_ERROR,
  NO_OAUTH_ERROR,
  NO_TOKEN_ERROR,
]);

async function readAccessToken(): Promise<string | { readonly error: string }> {
  let creds: unknown;
  try {
    creds = JSON.parse(await readFile(CREDENTIALS_PATH, "utf8"));
  } catch {
    return { error: NO_CREDENTIALS_ERROR };
  }
  if (!isRecord(creds) || !isRecord(creds["claudeAiOauth"])) {
    return { error: NO_OAUTH_ERROR };
  }
  const oauth = creds["claudeAiOauth"];
  const token = asString(oauth["accessToken"]);
  if (token === null) return { error: NO_TOKEN_ERROR };
  const expiresAt = asNumber(oauth["expiresAt"]);
  if (expiresAt > 0 && expiresAt < Date.now()) {
    return { error: TOKEN_EXPIRED_ERROR };
  }
  return token;
}

function parseLimits(body: Record<string, unknown>): PlanLimit[] {
  const limits: PlanLimit[] = [];
  const rawLimits = body["limits"];
  if (!Array.isArray(rawLimits)) return limits;
  for (const item of rawLimits as unknown[]) {
    if (!isRecord(item)) continue;
    let scope: string | null = null;
    const rawScope = item["scope"];
    if (isRecord(rawScope) && isRecord(rawScope["model"])) {
      scope = asString(rawScope["model"]["display_name"]);
    }
    limits.push({
      kind: asString(item["kind"]) ?? "unknown",
      scope,
      percent_used:
        typeof item["percent"] === "number" ? percent(item["percent"]) : null,
      severity: asString(item["severity"]),
      resets_at: asString(item["resets_at"]),
      is_active: typeof item["is_active"] === "boolean" ? item["is_active"] : null,
    });
  }
  return limits;
}

function parseCredits(body: Record<string, unknown>): CreditSpend | null {
  const spend = body["spend"];
  if (!isRecord(spend)) return null;
  const asMoney = (value: unknown): number | null => {
    if (!isRecord(value)) return null;
    return asNumber(value["amount_minor"]) / 10 ** asNumber(value["exponent"]);
  };
  const used = spend["used"];
  const extraUsage = body["extra_usage"];
  const monthly =
    isRecord(extraUsage) && typeof extraUsage["monthly_limit"] === "number";
  return {
    enabled: spend["enabled"] === true,
    used: asMoney(used) ?? 0,
    limit: asMoney(spend["limit"]),
    currency: isRecord(used) ? asString(used["currency"]) : null,
    percent_used:
      typeof spend["percent"] === "number" ? percent(spend["percent"]) : null,
    cadence: monthly ? "monthly" : null,
    can_purchase_credits:
      typeof spend["can_purchase_credits"] === "boolean"
        ? spend["can_purchase_credits"]
        : null,
    severity: asString(spend["severity"]),
    disabled_reason: asString(spend["disabled_reason"]),
  };
}

function parsePlan(body: Record<string, unknown>): PlanInfo | null {
  const org = body["organization"];
  if (!isRecord(org)) return null;
  return {
    organization: asString(org["name"]),
    plan: asString(org["organization_type"]),
    seat_tier: asString(org["seat_tier"]),
    rate_limit_tier: asString(org["rate_limit_tier"]),
    subscription_status: asString(org["subscription_status"]),
    subscription_since: asString(org["subscription_created_at"]),
  };
}

type FetchResult =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

async function authedGet(url: string, token: string): Promise<FetchResult> {
  let body: unknown;
  try {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return { ok: false, error: `${url} returned HTTP ${response.status}` };
    body = await response.json();
  } catch {
    return { ok: false, error: "could not reach api.anthropic.com (offline?)" };
  }
  if (!isRecord(body)) return { ok: false, error: `unexpected response shape from ${url}` };
  return { ok: true, body };
}

async function fetchFresh(): Promise<PlanLimits> {
  const token = await readAccessToken();
  if (typeof token !== "string") return token;

  const [usage, profile] = await Promise.all([
    authedGet(USAGE_ENDPOINT, token),
    authedGet(PROFILE_ENDPOINT, token),
  ]);
  if (!usage.ok) return { error: usage.error };
  const limits = parseLimits(usage.body);
  if (!limits.some((limit) => limit.percent_used !== null)) return { error: NO_READABLE_LIMITS_ERROR };

  return {
    as_of: new Date().toISOString(),
    plan: profile.ok ? parsePlan(profile.body) : null,
    limits,
    extra_usage_credits: parseCredits(usage.body),
  };
}

function backoffNotice(lastError: string | null): string {
  const reason = lastError === null ? "" : ` (${lastError})`;
  return `usage endpoint failing${reason} - backing off before retrying`;
}

/**
 * Fetch plan limits / credits / subscription context from the endpoints
 * Claude Code's /usage uses. Fetch policy:
 *  - data fresher than CACHE_FRESH_MS: serve it, no network attempt;
 *  - a fetch failed within ATTEMPT_BACKOFF_MS: don't retry yet (unless the
 *    caller passes ignoreBackoff), serve the last good data (or the backoff
 *    notice when there is none);
 *  - otherwise attempt a fetch; on failure serve the last good data.
 * Stale data served after a failure carries `fetch_error` so callers can
 * tell "fresh" from "last known good" - and `as_of` says how stale, which is
 * what lets the monitor keep working through a 429 episode instead of going
 * blind on it.
 */
export async function fetchPlanLimits(policy: FetchPolicy = {}): Promise<PlanLimits> {
  const envelope = await readCache();
  const data = envelope?.data ?? null;
  if (data !== null && isFreshReading(data.as_of, Date.now())) {
    return data;
  }

  const lastAttempt = envelope === null ? Number.NaN : Date.parse(envelope.last_attempt_at);
  const backingOff =
    policy.ignoreBackoff !== true &&
    !Number.isNaN(lastAttempt) &&
    Date.now() - lastAttempt < ATTEMPT_BACKOFF_MS;
  if (backingOff) {
    // reaching here means the last attempt failed: a success this recent
    // would have produced data still inside the fresh window above
    const notice = backoffNotice(envelope?.last_error ?? null);
    return data === null ? { error: notice } : { ...data, fetch_error: notice };
  }

  const fresh = await fetchFresh();
  const failed = "error" in fresh;
  await writeCache({
    last_attempt_at: new Date().toISOString(),
    data: failed ? data : fresh,
    last_error: failed ? fresh.error : null,
  });
  if (!failed) return fresh;
  return data === null ? fresh : { ...data, fetch_error: fresh.error };
}
