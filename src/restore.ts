/**
 * The restore half of the loop: decide whether killed background agents may
 * come back yet, and bring them back if so.
 *
 * Only background agents are restored. An interactive session is one you are
 * sitting in front of - you can see it die and decide for yourself - whereas a
 * background agent dies with nobody watching, which is the whole reason this
 * exists.
 *
 * Restoring is gated well below the kill threshold. Coming back at 94% would
 * just be killed again on the next tick, burning a restore and an agent's
 * startup for nothing, so recovery means every watched limit is under
 * RESUME_THRESHOLD_PERCENT - not merely under the kill line.
 */

import type { Logger } from "./log.ts";
import { resumeBackgroundAgent } from "./agents.ts";
import { resumeArgs } from "./session-settings.ts";
import {
  MAX_ATTEMPTS,
  RESTORE_CAP,
  RESTORE_DISABLED_PATH,
  restoreDisabled,
} from "./restore-manifest.ts";
import type { KilledAgent, RestoreManifest, RestoreRecord } from "./restore-manifest.ts";
import { RESUME_THRESHOLD_PERCENT } from "./thresholds.ts";

/**
 * Handed to a resumed agent so it continues the work rather than sitting at an
 * idle turn. It names what happened, because the transcript otherwise just
 * stops mid-task with no explanation for the gap.
 */
export const CONTINUE_PROMPT =
  "You were stopped partway through this task because the Claude usage limit was reached. " +
  "The limit has now reset and you have been resumed automatically. " +
  "Review what you had already done, then carry on from exactly where you left off. " +
  "If the work turns out to be already complete, say so and stop rather than redoing it.";

export interface RestoreDecision {
  readonly act: boolean;
  readonly reason: string;
}

/**
 * Whether this tick may restore. Every negative answer carries its reason so
 * the log can say why nothing happened - the single hardest thing to debug in
 * an unattended loop is a decision that left no trace.
 */
export function decideRestore(input: {
  readonly pending: number;
  readonly highestPercent: number | null;
  readonly stale: boolean;
  readonly restoresThisWindow: number;
}): RestoreDecision {
  if (input.pending === 0) return { act: false, reason: "nothing queued" };
  if (restoreDisabled()) {
    return { act: false, reason: `kill-switch present at ${RESTORE_DISABLED_PATH}` };
  }
  // acting on a cached reading could restore into a limit that has since
  // climbed again; waiting costs at most one tick
  if (input.stale) return { act: false, reason: "reading is stale; waiting for a fresh one" };
  if (input.highestPercent === null) return { act: false, reason: "no usable limit reading" };
  if (input.highestPercent >= RESUME_THRESHOLD_PERCENT) {
    return {
      act: false,
      reason: `highest limit ${String(input.highestPercent)}% still >= ${String(RESUME_THRESHOLD_PERCENT)}%`,
    };
  }
  if (input.restoresThisWindow >= RESTORE_CAP) {
    return {
      act: false,
      reason: `restore cap ${String(RESTORE_CAP)} reached for this window`,
    };
  }
  return { act: true, reason: `all limits under ${String(RESUME_THRESHOLD_PERCENT)}%` };
}

export interface RestoreRunResult {
  readonly manifest: RestoreManifest;
  readonly restored: readonly KilledAgent[];
  readonly failed: readonly KilledAgent[];
  readonly dropped: readonly KilledAgent[];
}

/**
 * Resume every queued agent. A failure keeps the entry queued with its attempt
 * count raised so a transient problem retries next tick, but an entry that has
 * failed MAX_ATTEMPTS times is dropped: something about it is unrecoverable
 * and retrying it forever would block the queue and spam the log.
 */
export async function runRestores(
  log: Logger,
  manifest: RestoreManifest,
  options: { readonly dryRun: boolean; readonly extraArgs?: readonly string[] },
): Promise<RestoreRunResult> {
  const restored: KilledAgent[] = [];
  const failed: KilledAgent[] = [];
  const dropped: KilledAgent[] = [];
  const stillPending: KilledAgent[] = [];
  const history: RestoreRecord[] = [...manifest.history];
  let restoresThisWindow = manifest.restoresThisWindow;

  for (const entry of manifest.pending) {
    const scoped = log.child({ sessionId: entry.sessionId, cwd: entry.cwd });
    if (options.dryRun) {
      scoped.info("restore.dry-run", "would resume background agent", { name: entry.name });
      restored.push(entry);
      continue;
    }

    // the settings the agent died with, so it does not silently come back on a
    // different model or without the permissions it needs to run unattended
    const outcome = await resumeBackgroundAgent(scoped, entry, CONTINUE_PROMPT, [
      ...resumeArgs(entry.settings),
      ...(options.extraArgs ?? []),
    ]);
    history.push({
      at: new Date().toISOString(),
      sessionId: entry.sessionId,
      newId: outcome.newId,
      ok: outcome.ok,
      detail: outcome.detail,
    });

    if (outcome.ok) {
      restored.push(entry);
      restoresThisWindow += 1;
      continue;
    }

    const attempts = entry.attempts + 1;
    const updated: KilledAgent = { ...entry, attempts, lastError: outcome.detail };
    if (attempts >= MAX_ATTEMPTS) {
      scoped.error("restore.dropped", "giving up on agent after repeated failures", {
        attempts,
        lastError: outcome.detail,
      });
      dropped.push(updated);
    } else {
      scoped.warn("restore.retry", "resume failed; will retry next tick", {
        attempts,
        lastError: outcome.detail,
      });
      failed.push(updated);
      stillPending.push(updated);
    }
  }

  const completedCycle = restored.length > 0;
  return {
    manifest: {
      ...manifest,
      pending: stillPending,
      history,
      restoresThisWindow,
      cycles: manifest.cycles + (completedCycle ? 1 : 0),
    },
    restored,
    failed,
    dropped,
  };
}
