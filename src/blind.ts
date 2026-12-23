import { TOKEN_EXPIRED_ERROR, TOKEN_MISSING_ERRORS } from "./plan-limits.ts";

export interface LastKnownLimit {
  readonly percent: number;
  readonly resetsAt: string | null;
}

export interface BlindDecision {
  readonly action: "none" | "pause" | "release";
  readonly reason: string;
}

export function pausesWhenBlind(env: NodeJS.ProcessEnv): boolean {
  return env["CLAUDE_USAGE_MONITOR_PAUSE_WHEN_BLIND"] === "1";
}

const BLIND_AFTER_MS = 10 * 60_000;
const BLIND_AFTER_NEAR_LIMIT_MS = 2 * 60_000;
const NEAR_LIMIT_PERCENT = 90;

export function blindAfterMs(enabled: boolean, highestPercent: number, error?: string): number {
  if (enabled && error !== undefined && TOKEN_MISSING_ERRORS.has(error)) return 0;
  return enabled && highestPercent >= NEAR_LIMIT_PERCENT ? BLIND_AFTER_NEAR_LIMIT_MS : BLIND_AFTER_MS;
}

export function decideBlind(input: {
  readonly enabled: boolean;
  readonly error: string;
  readonly lastKnown: readonly LastKnownLimit[];
  readonly threshold: number;
  readonly now: number;
}): BlindDecision {
  if (!input.enabled) return { action: "none", reason: "pausing when blind is not enabled" };
  if (TOKEN_MISSING_ERRORS.has(input.error)) {
    return { action: "pause", reason: "no subscription login, so a running Claude would be spending some other way" };
  }
  if (input.error !== TOKEN_EXPIRED_ERROR) {
    return { action: "pause", reason: "usage cannot be read and Claude may be spending" };
  }
  const stillBreached = input.lastKnown.some((limit) => {
    if (limit.percent < input.threshold) return false;
    const resetsAt = limit.resetsAt === null ? Number.NaN : Date.parse(limit.resetsAt);
    return Number.isNaN(resetsAt) || resetsAt > input.now;
  });
  return stillBreached
    ? { action: "pause", reason: "token expired inside a breached window; staying paused until it resets" }
    : { action: "release", reason: "token expired and only a running Claude can renew it" };
}
