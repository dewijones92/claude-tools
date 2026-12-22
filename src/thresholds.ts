/**
 * The two percentages the whole loop turns on. They are a matched pair - the
 * gap between them is what stops a restored agent being killed again on the
 * next tick - so they live together and are imported, never re-declared.
 */

/** Every watched limit must be below this before anything is restored. */
export const RESUME_THRESHOLD_PERCENT = 90;

const DEFAULT_KILL_THRESHOLD_PERCENT = 99;

export function killThreshold(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_KILL_THRESHOLD_PERCENT;
  const value = Number(raw);
  const usable = Number.isFinite(value) && value > RESUME_THRESHOLD_PERCENT && value <= 100;
  return usable ? value : DEFAULT_KILL_THRESHOLD_PERCENT;
}

/** At or above this on any watched limit, all Claude processes are paused. */
export const KILL_THRESHOLD_PERCENT = killThreshold(process.env["CLAUDE_USAGE_MONITOR_PAUSE_PERCENT"]);
