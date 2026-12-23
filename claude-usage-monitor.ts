#!/usr/bin/env node
/**
 * claude-usage-monitor: Windows toast on each 5% plan-limit increment.
 *
 * Designed to run every minute from a systemd user timer (see
 * install-monitor.sh). Fetches plan limits (through the shared cache and
 * backoff in src/plan-limits.ts), compares each limit's 5% bucket against
 * the last notified bucket in the state file, and toasts on upward
 * crossings. A percent drop (window reset) rebaselines silently. The first
 * ever run baselines without notifying. Ticks that keep failing (expired
 * OAuth token, endpoint down) toast once per episode after 30 minutes.
 *
 * Kill tripwire: when any watched limit reaches KILL_THRESHOLD_PERCENT,
 * every running Claude process is terminated (see src/kill-claude.ts) and a
 * toast explains what happened - the point is to stop plan limits hitting
 * 100% and spilling into paid extra-usage credits. While the limit stays
 * over the threshold, any Claude process started since the last tick is
 * killed again (with a toast); ticks that find nothing running stay quiet
 * after the first notification. The flag clears when the window resets.
 *
 * A failed fetch does not disable the tripwire. The endpoint 429s hardest
 * exactly when usage is heaviest, and its backoff is shared with every other
 * consumer of the cache (a `watch claude-usage.ts` in a terminal can swallow
 * the monitor's attempt for that tick), so a tick works from
 * the last good reading while it is younger than blindAfterMs() and only gives
 * up beyond that. Killing on a stale reading whose window has since rolled
 * over is the one thing that would be worse than not killing, so a breach
 * past its resets_at is ignored while stale.
 *
 * Freeze first, kill as fallback. A breach whose reset is close (within the
 * freeze horizon, and with memory to spare) SIGSTOPs every Claude process
 * instead of killing it, and SIGCONTs them when usage recovers. Nothing is
 * lost that way - not the context, the session id, the model, nor the
 * session-only state that has no CLI flag to restore it (ultracode). Killing
 * remains the answer when the wait is too long to hold processes open, or when
 * the machine cannot spare the memory frozen sessions keep. See src/freeze.ts.
 *
 * Restore loop: killing a background agent is only half the job. Before any
 * SIGTERM, every running background agent is written to a manifest (session
 * id, cwd, prompt) - it has to happen first, because a killed agent stops
 * being listed by `claude agents --json` once its daemon dies, so afterwards
 * there is nothing left to reconstruct it from. When a later tick sees every
 * limit back under RESUME_THRESHOLD_PERCENT, each queued agent is resumed in
 * its original directory and handed a prompt telling it to carry on. This
 * repeats indefinitely - kill, wait for the window, restore, kill again - and
 * is bounded by the plan windows themselves, plus a per-window restore cap and
 * a kill-switch file for the cases where that is not enough.
 *
 * Interactive sessions are killed but never restored: you can see one die and
 * decide for yourself. Background agents die unwatched, which is the point.
 *
 * Usage:
 *   ./claude-usage-monitor.ts                 # normal tick (what the timer runs)
 *   ./claude-usage-monitor.ts --status        # what the loop is doing and why
 *   ./claude-usage-monitor.ts --test          # send a test toast and exit
 *   ./claude-usage-monitor.ts --kill-dry-run  # list what the tripwire would kill
 *   ./claude-usage-monitor.ts --dry-run       # full tick, but kill/toast/state only logged
 *   ./claude-usage-monitor.ts --hold=55       # for 55s, pause any Claude that starts; reads no usage
 */

import { join } from "node:path";
import { homedir } from "node:os";

import { listAgents } from "./src/agents.ts";
import { blindAfterMs, decideBlind, pausesWhenBlind } from "./src/blind.ts";
import {
  cgroupOf,
  decideEscalation,
  freezeAllClaudeProcesses,
  summariseFreeze,
  thawAllClaudeProcesses,
} from "./src/freeze.ts";
import { readJsonFile, writeJsonAtomic } from "./src/fs.ts";
import { creditsStatus, formatReset, limitLabel, money } from "./src/format.ts";
import { isRecord } from "./src/json-values.ts";
import { killAllClaudeProcesses, listClaudeProcesses } from "./src/kill-claude.ts";
import { createLogger } from "./src/log.ts";
import type { Logger } from "./src/log.ts";
import { sendWindowsToast } from "./src/notify.ts";
import { fetchPlanLimits, readingAgeMs } from "./src/plan-limits.ts";
import { armResetTick, earliestReset } from "./src/reset-timer.ts";
import {
  enqueueKilled,
  readManifest,
  rollWindow,
  writeManifest,
} from "./src/restore-manifest.ts";
import { decideRestore, runRestores } from "./src/restore.ts";
import { KILL_THRESHOLD_PERCENT, RESUME_THRESHOLD_PERCENT } from "./src/thresholds.ts";
import { readSessionSettings } from "./src/session-settings.ts";
import { recordEpisode } from "./src/pause-episode.ts";
import type { PausedSession } from "./src/pause-episode.ts";
import { printStatus } from "./src/monitor-status.ts";
import { isPlanLimitsError } from "./src/types.ts";
import type { CreditSpend, PlanLimitsData } from "./src/types.ts";

const log: Logger = createLogger("monitor");

const STATE_PATH = join(
  process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"),
  "claude-usage",
  "monitor-state.json",
);
const STEP_PERCENT = 5;
const HOLD_INTERVAL_MS = 200;

/** One toast per failure episode, once ticks have been failing this long. */
const FAILURE_NOTICE_MS = 30 * 60_000;
/** Epoch ms of the first failing tick in the current episode. */
const FAILING_SINCE_KEY = "failing-since";
/** Set once the episode's failure toast has been delivered. */
const FAILURE_NOTIFIED_KEY = "failure-notified";
/** Set once the current over-threshold episode's kill toast has been delivered. */
const KILL_NOTIFIED_KEY = "kill-notified";
/** Epoch ms of the tick that first froze; absent whenever nothing is frozen. */
const FROZEN_SINCE_KEY = "frozen-since";
/**
 * Keys that are episode flags, not limit buckets: never carried forward like
 * buckets, so each clears as soon as its episode ends (failure keys on the
 * next successful tick, the kill key when no limit is over the threshold).
 */
const META_KEYS = new Set([
  FAILING_SINCE_KEY,
  FAILURE_NOTIFIED_KEY,
  KILL_NOTIFIED_KEY,
  FROZEN_SINCE_KEY,
]);

/**
 * Last notified bucket (floor(percent / STEP_PERCENT)) per limit key, plus
 * the META_KEYS entries above. Limit keys are "kind|scope" so they cannot
 * collide with the meta keys.
 */
type MonitorState = Record<string, number>;

async function readState(): Promise<MonitorState> {
  try {
    const parsed = await readJsonFile(STATE_PATH);
    if (!isRecord(parsed)) return {};
    const state: MonitorState = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value)) state[key] = value;
    }
    return state;
  } catch {
    return {};
  }
}

async function writeState(state: MonitorState): Promise<void> {
  await writeJsonAtomic(STATE_PATH, state);
}

/**
 * Whether this tick may act. --dry-run runs the real decision logic and logs
 * what it would have done, so the tripwire can be exercised without killing
 * the sessions under test.
 */
interface TickEffects {
  readonly dryRun: boolean;
}

async function notify(effects: TickEffects, title: string, body: string): Promise<boolean> {
  if (effects.dryRun) {
    log.info("toast.dry-run", title, { body });
    return true;
  }
  // logged either way: a toast that never reached Windows would otherwise be
  // an event with no record at all
  const delivered = await sendWindowsToast(title, body);
  log.info("toast", title, { body, delivered });
  return delivered;
}

async function commitState(effects: TickEffects, state: MonitorState): Promise<void> {
  if (effects.dryRun) {
    log.info("state.dry-run", "state not written", { state });
    return;
  }
  await writeState(state);
}

interface WatchedItem {
  readonly key: string;
  readonly label: string;
  readonly percent: number;
  readonly resetsAt: string | null;
}

/**
 * Test hook: pins every watched limit to a given percentage so the kill and
 * restore paths can be exercised end to end without waiting to actually be at
 * 99% of a real plan. Production ticks never set it.
 */
function forcedPercent(): number | null {
  const raw = process.env["CLAUDE_USAGE_MONITOR_FORCE_PERCENT"];
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  log.warn("tick.forced-percent", "limits overridden by env - this is a test run", { value });
  return value;
}

function watchedItems(data: PlanLimitsData): WatchedItem[] {
  const override = forcedPercent();
  if (override !== null) {
    return data.limits.map((limit) => ({
      key: `${limit.kind}|${limit.scope ?? ""}`,
      label: limitLabel(limit),
      percent: override,
      resetsAt: limit.resets_at,
    }));
  }
  const items: WatchedItem[] = [];
  for (const limit of data.limits) {
    if (limit.percent_used === null) continue;
    items.push({
      key: `${limit.kind}|${limit.scope ?? ""}`,
      label: limitLabel(limit),
      percent: limit.percent_used,
      resetsAt: limit.resets_at,
    });
  }
  const credits = data.extra_usage_credits;
  if (credits !== null && credits.enabled && credits.percent_used !== null) {
    items.push({
      key: "credits",
      label: "extra usage credits",
      percent: credits.percent_used,
      resetsAt: null,
    });
  }
  return items;
}

/** "credits £1.23 of £250.00 used (0%)" - appended to every toast for context. */
function creditsStatusLine(credits: CreditSpend | null): string | null {
  if (!credits?.enabled) return null;
  return `credits ${creditsStatus(credits)}`;
}

function resetText(iso: string | null): string {
  const text = formatReset(iso);
  return text === "" ? "" : ` (${text})`;
}

/**
 * A failed tick stays quiet - failures are transient by design (backoff,
 * offline). But an episode that persists past FAILURE_NOTICE_MS gets one
 * toast, so the monitor cannot die silently (e.g. expired OAuth token while
 * usage still accrues from claude.ai). Any successful tick clears the
 * tracking, so the next episode notifies again.
 */
async function reportFailingTick(
  state: MonitorState,
  error: string,
  effects: TickEffects,
): Promise<void> {
  log.error("tick.skipped", "usage reading unavailable; tripwire and restore both idle", {
    error,
  });
  const now = Date.now();
  const failingSince = state[FAILING_SINCE_KEY] ?? now;
  const next: MonitorState = { ...state, [FAILING_SINCE_KEY]: failingSince };
  if (state[FAILURE_NOTIFIED_KEY] === undefined && now - failingSince >= FAILURE_NOTICE_MS) {
    const minutes = Math.round((now - failingSince) / 60_000);
    const delivered = await notify(
      effects,
      "Claude usage monitor",
      `Usage checks have been failing for ${minutes} minutes: ${error}\n` +
        "No usage notifications until this recovers.",
    );
    if (delivered) next[FAILURE_NOTIFIED_KEY] = 1;
  }
  await commitState(effects, next);
}

async function actWhileBlind(
  error: string,
  lastReading: PlanLimitsData | null,
  effects: TickEffects,
): Promise<void> {
  const decision = decideBlind({
    enabled: pausesWhenBlind(process.env),
    error,
    lastKnown: lastReading === null ? [] : watchedItems(lastReading),
    threshold: KILL_THRESHOLD_PERCENT,
    now: Date.now(),
  });
  log.info("blind.decided", decision.reason, { action: decision.action, error, dryRun: effects.dryRun });
  if (effects.dryRun || decision.action === "none") return;
  if (decision.action === "pause") {
    summariseFreeze(await freezeAllClaudeProcesses(log), log, "freeze.done");
  } else {
    summariseFreeze(await thawAllClaudeProcesses(log), log, "thaw.done");
  }
}

/** A reading whose window has already reset says nothing about usage now. */
function windowElapsed(item: WatchedItem): boolean {
  if (item.resetsAt === null) return false;
  const resetsAt = Date.parse(item.resetsAt);
  return !Number.isNaN(resetsAt) && resetsAt <= Date.now();
}

/**
 * The kill tripwire. Kills every Claude process whenever a limit is over
 * the threshold, so restarts during the episode die too. Toast policy: the
 * first over-threshold tick always notifies (even with nothing to kill);
 * after that, only ticks that actually killed something do - a quiet tick
 * has nothing new to say. A failed toast leaves KILL_NOTIFIED_KEY unset so
 * the next tick retries.
 */
/**
 * Snapshot the background agents about to be killed into the restore queue.
 *
 * This MUST run before the SIGTERM. Verified 2026-08-08: once the daemon dies,
 * `claude agents --json` no longer lists the agent, so session id, cwd and
 * prompt are unrecoverable afterwards. A failed listing is therefore loud - it
 * means this round's agents will not come back - but it never blocks the kill,
 * because letting a limit hit 100% to protect a restore would be the worse
 * trade.
 */
async function captureRestoreQueue(
  breachedLabels: readonly string[],
  effects: TickEffects,
): Promise<number> {
  const agents = await listAgents(log);
  if (agents === null) {
    log.error("manifest.capture-failed", "cannot enumerate agents; nothing will be restored", {
      consequence: "kill proceeds regardless",
    });
    return 0;
  }
  // A background agent with no pid is a record, not a process: `claude agents`
  // keeps listing sessions that ended long ago (state "blocked", no pid), and
  // the tripwire is not killing those. Queueing them would resurrect agents
  // nobody stopped and spend the recovered budget on weeks-old work - the E2E
  // on 2026-08-08 restored four from the previous month before this filter.
  const listed = agents.filter((agent) => agent.kind === "background");
  const background = listed.filter((agent) => agent.pid !== null);
  const notRunning = listed.length - background.length;
  const interactive = agents.length - listed.length;
  if (notRunning > 0) {
    log.info("manifest.capture.skipped", "ignoring listed background agents with no process", {
      notRunning,
      sessions: listed.filter((agent) => agent.pid === null).map((agent) => agent.sessionId),
    });
  }
  if (background.length === 0) {
    log.info("manifest.capture", "no running background agents to queue", {
      interactive,
      notRunning,
    });
    return 0;
  }
  if (effects.dryRun) {
    log.info("manifest.capture.dry-run", "would queue background agents", {
      count: background.length,
      sessions: background.map((agent) => agent.sessionId),
    });
    return background.length;
  }

  // read each agent's settings BEFORE the kill too: the transcript survives,
  // but doing it here keeps everything the restore needs in one place
  const withSettings = await Promise.all(
    background.map(async (agent) => ({
      sessionId: agent.sessionId,
      cwd: agent.cwd,
      id: agent.id,
      name: agent.name,
      breached: breachedLabels,
      settings: await readSessionSettings(agent.sessionId),
    })),
  );
  for (const agent of withSettings) {
    log.info("manifest.settings", "captured session settings for restore", {
      sessionId: agent.sessionId,
      ...agent.settings,
    });
    // the model is only recorded once a session has produced an assistant
    // message, so an agent killed before its first reply has none. Say so:
    // it will come back on the default, and that must not be silent.
    if (agent.settings.model === null) {
      log.warn("manifest.settings.no-model", "model unknown; restore will use the default", {
        sessionId: agent.sessionId,
      });
    }
  }

  const manifest = await readManifest(log);
  const queued = enqueueKilled(manifest, withSettings, new Date().toISOString());
  await writeManifest(queued);
  log.info("manifest.capture", "queued background agents for restore", {
    queued: background.length,
    pendingTotal: queued.pending.length,
    interactiveNotQueued: interactive,
    notRunningNotQueued: notRunning,
  });
  return background.length;
}

/**
 * The recovery half. Runs on any tick that is not killing, so a restore
 * happens on whichever comes first: the one-shot armed at resets_at, or the
 * next five-minute tick.
 */
async function attemptRestore(
  highestPercent: number | null,
  stale: boolean,
  windowKey: string | null,
  effects: TickEffects,
): Promise<void> {
  const stored = await readManifest(log);
  const manifest = rollWindow(stored, windowKey);
  const decision = decideRestore({
    pending: manifest.pending.length,
    highestPercent,
    stale,
    restoresThisWindow: manifest.restoresThisWindow,
  });
  if (!decision.act) {
    // logged even when there is nothing queued: an absent line is
    // indistinguishable from the loop being broken
    log.info("restore.skipped", decision.reason, {
      pending: manifest.pending.length,
      highestPercent,
    });
    if (manifest !== stored) await writeManifest(manifest);
    return;
  }

  log.info("restore.start", decision.reason, {
    pending: manifest.pending.length,
    cycles: manifest.cycles,
  });
  const result = await runRestores(log, manifest, { dryRun: effects.dryRun });
  if (!effects.dryRun) await writeManifest(result.manifest);

  const lines: string[] = [];
  if (result.restored.length > 0) {
    lines.push(
      `${effects.dryRun ? "Would resume" : "Resumed"} ${String(result.restored.length)} background agent(s):`,
    );
    for (const entry of result.restored.slice(0, 5)) {
      lines.push(`  ${entry.name === "" ? entry.sessionId : entry.name.slice(0, 60)}`);
    }
  }
  if (result.failed.length > 0) lines.push(`${String(result.failed.length)} failed, will retry.`);
  if (result.dropped.length > 0) {
    lines.push(`${String(result.dropped.length)} given up on after repeated failures.`);
  }
  if (lines.length > 0) {
    await notify(effects, "Claude usage recovered - agents resumed", lines.join("\n"));
  }
  log.info("restore.done", "restore round complete", {
    restored: result.restored.length,
    failed: result.failed.length,
    dropped: result.dropped.length,
    cycles: result.manifest.cycles,
  });
}

async function enforceKillThreshold(
  items: readonly WatchedItem[],
  state: MonitorState,
  next: MonitorState,
  creditsLine: string | null,
  stale: boolean,
  effects: TickEffects,
): Promise<boolean> {
  const breached = items
    .filter((item) => item.percent >= KILL_THRESHOLD_PERCENT)
    .filter((item) => !(stale && windowElapsed(item)));
  if (breached.length === 0) return false;

  const alreadyNotified = state[KILL_NOTIFIED_KEY] === 1;
  if (alreadyNotified) next[KILL_NOTIFIED_KEY] = 1;

  const breachLines = breached.map(
    (item) => `${item.label} at ${item.percent}%${resetText(item.resetsAt)}`,
  );
  log.warn("kill.breach", "limit at or over kill threshold", {
    threshold: KILL_THRESHOLD_PERCENT,
    breached: breachLines,
    stale,
  });

  await armResetTick(
    log,
    breached.map((item) => item.resetsAt),
  );

  // Every breach freezes, unconditionally. Nothing is lost on this path - not
  // the context, the session id, nor session-only state like ultracode. Killing
  // happens only when explicitly opted into on disk.
  const frozenSince = state[FROZEN_SINCE_KEY] ?? null;
  const decision = decideEscalation();
  if (!decision.escalate) {
    log.warn("freeze.decided", decision.reason, { threshold: KILL_THRESHOLD_PERCENT });
    next[FROZEN_SINCE_KEY] = frozenSince ?? Date.now();
    let pausedNow: PausedSession[] = [];
    if (effects.dryRun) {
      log.info("freeze.dry-run", "would freeze all Claude processes", {
        targets: (await listClaudeProcesses()).length,
      });
    } else {
      const outcome = await freezeAllClaudeProcesses(log);
      summariseFreeze(outcome, log, "freeze.done");
      pausedNow = await describePaused(outcome.affected.map((target) => target.pid));
      for (const session of pausedNow) {
        log.warn("freeze.session", "paused a Claude session", { ...session });
      }
      // only on the tick that STARTS the episode, so a re-breach does not
      // append a second "paused" record for the same pause
      if (frozenSince === null && outcome.affected.length > 0) {
        await recordEpisode({
          at: new Date().toISOString(),
          event: "paused",
          episode: episodeIdFrom(next),
          breached: breachLines,
          sessions: pausedNow,
          verification: outcome.verification.map((check) => ({
            cgroup: check.cgroup,
            readBack: check.readBack,
            ok: check.ok,
            detail: check.detail,
          })),
        });
      }
    }
    const named = pausedNow
      .slice(0, 4)
      .map((session) => `  ${session.kind}: ${session.name.slice(0, 48)}`);
    const body = [
      ...breachLines,
      `Claude PAUSED (not killed): ${String(pausedNow.length)} session(s). Resumes when the limit resets.`,
      ...named,
      ...(creditsLine === null ? [] : [creditsLine]),
    ].join("\n");
    const delivered = await notify(effects, "Claude usage limit - Claude paused", body);
    if (delivered) next[KILL_NOTIFIED_KEY] = 1;
    return true;
  }
  log.warn("freeze.escalated", decision.reason, {
    fallback: "kill and restore",
    frozenForMs: frozenSince === null ? 0 : Date.now() - frozenSince,
  });

  // capture first: after the kill there is nothing left to reconstruct from
  const queued = await captureRestoreQueue(breachLines, effects);

  const outcome = effects.dryRun
    ? { killed: await listClaudeProcesses(), forcedPids: [] }
    : await killAllClaudeProcesses();
  log.warn("kill.done", "tripwire fired", {
    killed: outcome.killed.length,
    forced: outcome.forcedPids.length,
    queuedForRestore: queued,
    dryRun: effects.dryRun,
  });
  if (outcome.killed.length === 0 && alreadyNotified) return true;
  const killLine =
    outcome.killed.length === 0
      ? "No Claude processes were running."
      : `${effects.dryRun ? "Would kill" : "Killed"} ${outcome.killed.length} ` +
        "Claude process(es) to stop further usage.";
  const body = [...breachLines, killLine, ...(creditsLine === null ? [] : [creditsLine])].join(
    "\n",
  );
  const delivered = await notify(effects, "Claude usage limit - Claude stopped", body);
  if (delivered) next[KILL_NOTIFIED_KEY] = 1;
  if (!delivered) log.warn("kill.toast-failed", "toast delivery failed; will retry next tick");
  return true;
}

/**
 * Identify what was paused by name, not just pid.
 *
 * A pid means nothing a week later. Joining the paused processes against
 * `claude agents --json` records which SESSION each was - its id, its
 * directory, the prompt it was working on - so the episode record can be read
 * long after every one of those pids has been recycled.
 */
async function describePaused(pids: readonly number[]): Promise<PausedSession[]> {
  const agents = (await listAgents(log)) ?? [];
  const described: PausedSession[] = [];
  for (const pid of pids) {
    const agent = agents.find((candidate) => candidate.pid === pid);
    described.push({
      pid,
      cgroup: await cgroupOf(pid),
      kind: agent?.kind ?? "unknown",
      sessionId: agent?.sessionId ?? null,
      name: agent?.name ?? "(not listed by claude agents)",
      cwd: agent?.cwd ?? null,
    });
  }
  return described;
}

/** Stable id for one pause episode, so its events can be joined later. */
function episodeIdFrom(state: MonitorState): string {
  const since = state[FROZEN_SINCE_KEY];
  return `ep-${new Date(since ?? Date.now()).toISOString().replace(/[:.]/g, "-")}`;
}

/** The window the per-window restore cap is counted against. */
function windowKeyOf(items: readonly WatchedItem[]): string | null {
  return earliestReset(items.map((item) => item.resetsAt))?.iso ?? null;
}

async function holdPaused(seconds: number): Promise<void> {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("write --hold=SECONDS, for example --hold=55");
  log.info("hold.start", "pausing anything that starts until the next tick", { seconds, pid: process.pid });
  const until = Date.now() + seconds * 1_000;
  let paused = 0;
  let failed = 0;
  while (Date.now() < until) {
    const outcome = await freezeAllClaudeProcesses(log);
    paused += outcome.affected.length;
    failed += outcome.failed;
    if (outcome.affected.length > 0) summariseFreeze(outcome, log, "freeze.done");
    await new Promise((resolve) => setTimeout(resolve, HOLD_INTERVAL_MS));
  }
  log.info("hold.done", "hold finished", { paused, failed });
  if (failed > 0) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (process.argv.includes("--status")) {
    await printStatus();
    return;
  }

  if (process.argv.includes("--kill-dry-run")) {
    const targets = await listClaudeProcesses();
    if (targets.length === 0) {
      console.log("no Claude processes found (beyond this process's own ancestry)");
    } else {
      for (const target of targets) console.log(`${target.pid}\t${target.command}`);
      console.log(`${targets.length} process(es) would be killed`);
    }
    return;
  }

  if (process.argv.includes("--test")) {
    const ok = await sendWindowsToast(
      "Claude usage monitor",
      "Test toast - the notification pipeline works.",
    );
    console.log(ok ? "test toast sent" : "test toast FAILED");
    process.exit(ok ? 0 : 1);
  }

  const hold = process.argv.find((argument) => argument.startsWith("--hold"));
  if (hold !== undefined) {
    await holdPaused(Number(hold.replace(/^--hold=?/, "") || Number.NaN));
    return;
  }

  const effects: TickEffects = { dryRun: process.argv.includes("--dry-run") };
  log.info("tick.start", "monitor tick starting", {
    dryRun: effects.dryRun,
    pid: process.pid,
    pauseThreshold: KILL_THRESHOLD_PERCENT,
  });

  // ignoreBackoff: the shared backoff belongs to polling consumers, not to the
  // one tick that stands between a 99% limit and paid credits
  const limits = await fetchPlanLimits({ ignoreBackoff: true });
  const state = await readState();
  if (isPlanLimitsError(limits)) {
    await actWhileBlind(limits.error, null, effects);
    await reportFailingTick(state, limits.error, effects);
    return;
  }

  // stale data still drives the tick - see the staleness note at the top
  const fetchError = limits.fetch_error;
  const staleMs = readingAgeMs(limits.as_of, Date.now());
  const items = watchedItems(limits);
  const blindAfter = blindAfterMs(
    pausesWhenBlind(process.env),
    Math.max(0, ...items.map((item) => item.percent)),
    fetchError,
  );
  if (fetchError !== undefined && staleMs >= blindAfter) {
    const age = Number.isFinite(staleMs) ? `${Math.round(staleMs / 60_000)}m old` : "undated";
    await actWhileBlind(fetchError, limits, effects);
    await reportFailingTick(state, `${fetchError}; last good reading ${age}`, effects);
    return;
  }
  const stale = fetchError !== undefined;
  if (stale) {
    log.warn("tick.stale", "working from the last good reading", {
      ageSeconds: Math.round(staleMs / 1000),
      fetchError,
    });
  }

  const next: MonitorState = {};
  const crossings: string[] = [];
  const raisedKeys: string[] = [];

  for (const item of items) {
    const bucket = Math.floor(item.percent / STEP_PERCENT);
    const previous = state[item.key];
    next[item.key] = bucket;
    if (previous === undefined) continue; // first sighting - baseline silently
    if (bucket > previous) {
      crossings.push(`${item.label} now ${item.percent}%${resetText(item.resetsAt)}`);
      raisedKeys.push(item.key);
    }
  }

  // credits get an extra tripwire: the very first paid spend is worth a
  // notification on its own - the first 5% bucket would only fire at 5% of
  // the cap, which is real money
  const credits = limits.extra_usage_credits;
  if (credits?.enabled === true) {
    const previousUsed = state["credits-used"];
    next["credits-used"] = credits.used;
    if (previousUsed === 0 && credits.used > 0) {
      crossings.push(
        `extra usage credits now being spent: ${money(credits.used, credits.currency)}`,
      );
      raisedKeys.push("credits-used");
    }
  }

  // a limit the endpoint temporarily omits (or reports without a percent)
  // must not lose its bucket: carry it forward so its reappearance compares
  // against real history instead of silently rebaselining. Meta keys are
  // deliberately dropped - a successful tick ends any failure episode.
  for (const [key, value] of Object.entries(state)) {
    if (!(key in next) && !META_KEYS.has(key)) next[key] = value;
  }

  // a tick served from cache has not ended the failure episode, so keep its
  // flags alive - otherwise a long outage would never reach its 30-minute toast
  if (stale) {
    next[FAILING_SINCE_KEY] = state[FAILING_SINCE_KEY] ?? Date.now();
    const notified = state[FAILURE_NOTIFIED_KEY];
    if (notified !== undefined) next[FAILURE_NOTIFIED_KEY] = notified;
  }

  const statusLine = creditsStatusLine(credits);
  const killed = await enforceKillThreshold(items, state, next, statusLine, stale, effects);

  // one or the other, never both: a tick that just killed is by definition
  // still over the threshold, and restoring into it would be pointless churn
  const highestPercent = items.reduce<number | null>(
    (highest, item) => (highest === null || item.percent > highest ? item.percent : highest),
    null,
  );
  if (killed) {
    log.info("restore.skipped", "tripwire fired this tick; nothing restores while breached", {
      highestPercent,
    });
  } else {
    // Thawing is unconditional and idempotent on every non-breaching tick, so
    // a crashed or uninstalled monitor cannot leave a session frozen: the next
    // tick that runs at all releases it. There is no frozen-pid list to lose.
    if (effects.dryRun) {
      log.info("thaw.dry-run", "would thaw any frozen Claude processes");
    } else {
      const thawed = await thawAllClaudeProcesses(log);
      if (thawed.affected.length > 0) {
        summariseFreeze(thawed, log, "thaw.done");
        const released = await describePaused(thawed.affected.map((target) => target.pid));
        for (const session of released) {
          log.warn("thaw.session", "released a Claude session", { ...session });
        }
        const frozenSince = state[FROZEN_SINCE_KEY] ?? null;
        await recordEpisode({
          at: new Date().toISOString(),
          event: "released",
          episode: episodeIdFrom(state),
          sessions: released,
          verification: thawed.verification.map((check) => ({
            cgroup: check.cgroup,
            readBack: check.readBack,
            ok: check.ok,
            detail: check.detail,
          })),
          ...(frozenSince === null ? {} : { heldMs: Date.now() - frozenSince }),
        });
        await notify(
          effects,
          "Claude usage recovered - Claude resumed",
          `${String(released.length)} paused session(s) released; they carry on where they stopped.\n` +
            released
              .slice(0, 4)
              .map((session) => `  ${session.kind}: ${session.name.slice(0, 48)}`)
              .join("\n"),
        );
      }
    }
    await attemptRestore(highestPercent, stale, windowKeyOf(items), effects);
  }

  if (crossings.length > 0) {
    const body = [...crossings, ...(statusLine === null ? [] : [statusLine])].join("\n");
    const delivered = await notify(effects, "Claude usage", body);
    if (!delivered) {
      // don't swallow the crossing - restore previous buckets so the next
      // tick notifies again
      for (const key of raisedKeys) {
        const previous = state[key];
        if (previous !== undefined) next[key] = previous;
      }
      log.warn("crossing.toast-failed", "toast delivery failed; will retry next tick");
    } else {
      log.info("crossing.notified", "usage crossings notified", { crossings });
    }
  }

  await commitState(effects, next);
  log.info("tick.done", "monitor tick complete", {
    highestPercent,
    killed,
    resumeThreshold: RESUME_THRESHOLD_PERCENT,
  });
}

await main();
