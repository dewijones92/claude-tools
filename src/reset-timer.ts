/**
 * A one-shot systemd timer armed at the moment the breached limit resets.
 *
 * The monitor already ticks every five minutes, and deliberately not faster:
 * the usage endpoint 429s under three existing pollers sharing one OAuth
 * budget, and a 429 storm is the failure that once blinded the tripwire
 * entirely. So instead of polling harder to notice a reset, we read
 * `resets_at` - which the payload already tells us - and schedule a single
 * extra tick just after it. Recovery is caught within about a minute for the
 * cost of zero additional API calls.
 *
 * The five-minute tick remains the safety net: if arming fails for any reason
 * the loop still recovers, just up to five minutes later.
 */

import { fileURLToPath } from "node:url";
import { join } from "node:path";

import type { Logger } from "./log.ts";
import { failureDetail, runCommand } from "./process.ts";

export const RESET_UNIT = "claude-usage-monitor-reset";
/** Land after the reset, never a second before it, or the tick sees stale numbers. */
const GRACE_SECONDS = 60;
/** Do not arm further out than this; a weekly reset is days away and the
 *  five-minute tick covers that span perfectly well on its own. */
const MAX_HORIZON_SECONDS = 6 * 60 * 60;

function monitorPath(): string {
  return join(fileURLToPath(new URL(".", import.meta.url)), "..", "claude-usage-monitor.ts");
}

/**
 * The soonest of a set of reset timestamps, as both the original string and
 * epoch ms. Ordering is by parsed time, never by string comparison: the API's
 * ISO representations are not guaranteed to be uniform (offset vs Z, with or
 * without milliseconds) and sorting those as text puts them in the wrong order.
 */
export function earliestReset(
  resetTimes: readonly (string | null)[],
  options: { readonly after?: number } = {},
): { readonly iso: string; readonly ms: number } | null {
  let best: { iso: string; ms: number } | null = null;
  for (const iso of resetTimes) {
    if (iso === null) continue;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) continue;
    if (options.after !== undefined && ms <= options.after) continue;
    if (best === null || ms < best.ms) best = { iso, ms };
  }
  return best;
}

/** Seconds until the earliest reset among the breached limits, or null. */
export function secondsUntilReset(
  resetTimes: readonly (string | null)[],
  now: number = Date.now(),
): number | null {
  const earliest = earliestReset(resetTimes, { after: now });
  if (earliest === null) return null;
  return Math.ceil((earliest.ms - now) / 1000) + GRACE_SECONDS;
}

/**
 * Arm (or re-arm) the one-shot. Re-arming is normal: every tick while the
 * limit is breached recomputes the delay, so a corrected reset time from the
 * API is picked up rather than being frozen at whatever the first tick saw.
 */
export async function armResetTick(
  log: Logger,
  resetTimes: readonly (string | null)[],
): Promise<boolean> {
  const seconds = secondsUntilReset(resetTimes);
  if (seconds === null) {
    log.info("reset-timer.skipped", "no future reset time to arm against", {
      candidates: resetTimes.length,
    });
    return false;
  }
  if (seconds > MAX_HORIZON_SECONDS) {
    log.info("reset-timer.skipped", "reset too far out; five-minute tick covers it", {
      seconds,
      horizon: MAX_HORIZON_SECONDS,
    });
    return false;
  }

  // systemd-run refuses a unit name that already exists, and a previously
  // failed run lingers in the failed state, so clear both before arming
  await runCommand("systemctl", ["--user", "stop", `${RESET_UNIT}.timer`]);
  await runCommand("systemctl", ["--user", "reset-failed", `${RESET_UNIT}.service`]);

  const node = process.execPath;
  const outcome = await runCommand("systemd-run", [
    "--user",
    `--unit=${RESET_UNIT}`,
    `--on-active=${String(seconds)}`,
    "--description=Claude usage monitor - tick at limit reset",
    node,
    monitorPath(),
  ]);
  if (!outcome.ok) {
    log.warn("reset-timer.arm-failed", "could not arm one-shot; 5-minute tick still covers it", {
      seconds,
      code: outcome.code,
      detail: failureDetail(outcome),
    });
    return false;
  }
  log.info("reset-timer.armed", "one-shot tick armed for limit reset", {
    seconds,
    at: new Date(Date.now() + seconds * 1000).toISOString(),
    unit: RESET_UNIT,
  });
  return true;
}

/** Whether the one-shot is currently waiting; surfaced by --status. */
export async function resetTickArmed(): Promise<boolean> {
  const outcome = await runCommand("systemctl", [
    "--user",
    "is-active",
    "--quiet",
    `${RESET_UNIT}.timer`,
  ]);
  return outcome.ok;
}
