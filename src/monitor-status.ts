/**
 * `claude-usage-monitor.ts --status` - one screen answering "is the loop
 * actually working, and if it is doing nothing, why?".
 *
 * Everything here is read from the same artefacts the loop itself writes, so
 * the view cannot drift from the behaviour: the manifest, the shared log, the
 * live limits, and systemd's own answer about the armed one-shot. It never
 * mutates anything, so it is safe to run at any moment.
 */

import { existsSync } from "node:fs";

import { limitLabel, formatReset } from "./format.ts";
import { PREFER_KILL_PATH, availableMemoryMb, frozenProcesses } from "./freeze.ts";
import { createLogger, readRecentLog } from "./log.ts";
import { fetchPlanLimits } from "./plan-limits.ts";
import { resetTickArmed, RESET_UNIT } from "./reset-timer.ts";
import {
  RESTORE_CAP,
  RESTORE_DISABLED_PATH,
  manifestPath,
  readManifest,
  restoreDisabled,
} from "./restore-manifest.ts";
import { episodesPath, readEpisodes, summariseEpisodes } from "./pause-episode.ts";
import { KILL_THRESHOLD_PERCENT, RESUME_THRESHOLD_PERCENT } from "./thresholds.ts";
import { isPlanLimitsError } from "./types.ts";

function heading(text: string): string {
  return `\n${text}\n${"-".repeat(text.length)}`;
}

function ago(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return "unknown";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${String(minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${String(hours)}h ago` : `${String(Math.round(hours / 24))}d ago`;
}

export async function printStatus(): Promise<void> {
  const log = createLogger("status");
  const out: string[] = [];

  out.push(heading("Limits"));
  const limits = await fetchPlanLimits({ ignoreBackoff: true });
  if (isPlanLimitsError(limits)) {
    out.push(`  UNAVAILABLE: ${limits.error}`);
    out.push("  The tripwire cannot act without a reading - this is a problem, not idleness.");
  } else {
    const staleNote =
      limits.fetch_error === undefined ? "" : `  (stale: ${limits.fetch_error})`;
    out.push(`  as of ${limits.as_of}${staleNote}`);
    for (const limit of limits.limits) {
      if (limit.percent_used === null) continue;
      const marker =
        limit.percent_used >= KILL_THRESHOLD_PERCENT
          ? "KILL"
          : limit.percent_used >= RESUME_THRESHOLD_PERCENT
            ? "HOLD"
            : "ok";
      const reset = formatReset(limit.resets_at);
      out.push(
        `  [${marker.padEnd(4)}] ${limitLabel(limit).padEnd(24)} ${String(limit.percent_used).padStart(3)}%` +
          (reset === "" ? "" : `  ${reset}`),
      );
    }
    out.push(
      `  thresholds: kill at ${String(KILL_THRESHOLD_PERCENT)}%, ` +
        `restore only under ${String(RESUME_THRESHOLD_PERCENT)}%`,
    );
  }

  out.push(heading("Restore queue"));
  const manifest = await readManifest(log);
  out.push(`  file: ${manifestPath()}`);
  if (manifest.pending.length === 0) {
    out.push("  empty - no killed background agents are waiting.");
  } else {
    for (const entry of manifest.pending) {
      out.push(
        `  ${entry.sessionId.slice(0, 8)}  killed ${ago(entry.killedAt)}  ` +
          `attempts=${String(entry.attempts)}`,
      );
      out.push(`      cwd:  ${entry.cwd}`);
      out.push(`      task: ${entry.name.slice(0, 90)}`);
      if (entry.lastError !== null) out.push(`      last error: ${entry.lastError.slice(0, 90)}`);
    }
  }
  out.push(
    `  completed kill->restore cycles: ${String(manifest.cycles)}; ` +
      `restores this window: ${String(manifest.restoresThisWindow)}/${String(RESTORE_CAP)}`,
  );
  out.push(
    restoreDisabled()
      ? `  LOOP DISABLED by kill-switch file: ${RESTORE_DISABLED_PATH} (delete it to re-enable)`
      : `  loop enabled (create ${RESTORE_DISABLED_PATH} to stop it restoring)`,
  );

  out.push(heading("Paused (frozen) processes"));
  const frozen = await frozenProcesses();
  if (frozen.length === 0) {
    out.push("  none - no Claude process is currently paused.");
  } else {
    for (const target of frozen) out.push(`  pid ${String(target.pid)}  ${target.command.slice(0, 80)}`);
    out.push("  these resume on the next tick that is not breaching.");
  }
  const availableMb = await availableMemoryMb();
  out.push(
    `  every breach freezes; nothing is ever killed unless ${PREFER_KILL_PATH} exists ` +
      `(it does ${existsSync(PREFER_KILL_PATH) ? "EXIST - killing is enabled" : "not"})`,
  );
  // informational only: frozen sessions hold their pages, and if this runs out
  // the kernel picks what dies rather than the monitor
  out.push(
    `  memory available: ${availableMb === null ? "unknown" : `${String(availableMb)}MB`} ` +
      `(frozen sessions keep theirs)`,
  );

  out.push(heading("Reset one-shot"));
  out.push(
    (await resetTickArmed())
      ? `  armed: ${RESET_UNIT}.timer is waiting for the limit reset`
      : `  not armed - the 5-minute timer is the only wake-up (this is normal when nothing is breached)`,
  );

  out.push(heading("Pause episodes - did the tripwire actually work?"));
  out.push(`  file: ${episodesPath()}  (append-only, never rotated)`);
  const episodes = await readEpisodes(6);
  if (episodes.length === 0) {
    out.push("  none yet - the tripwire has never fired.");
  } else {
    out.push(...summariseEpisodes(episodes));
  }

  out.push(heading("Recent restore history"));
  if (manifest.history.length === 0) {
    out.push("  nothing yet.");
  } else {
    for (const record of manifest.history.slice(-8)) {
      out.push(
        `  ${record.at.slice(0, 19)}  ${record.ok ? "OK  " : "FAIL"}  ` +
          `${record.sessionId.slice(0, 8)} -> ${record.newId ?? "?"}`,
      );
    }
  }

  out.push(heading("Recent log"));
  const entries = readRecentLog(15);
  if (entries.length === 0) {
    out.push("  no log entries - the monitor may never have run.");
  } else {
    for (const entry of entries) {
      out.push(`  ${entry.ts.slice(11, 19)} ${entry.level.padEnd(5)} ${entry.event} ${entry.msg}`);
    }
  }

  process.stdout.write(`${out.join("\n")}\n`);
}
