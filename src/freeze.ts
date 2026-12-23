/**
 * Pausing Claude without killing it.
 *
 * A killed session loses everything that is not a documented CLI flag - most
 * painfully ultracode, which is recorded nowhere and cannot be passed back (see
 * session-settings.ts). A paused one loses nothing: same process, same memory,
 * same session id, same mode. It simply stops running, which is the only thing
 * the tripwire actually needs.
 *
 * The mechanism is the cgroup v2 freezer, NOT SIGSTOP. That distinction is the
 * whole reason this file was rewritten, and it is not cosmetic:
 *
 *   SIGSTOP works fine for a background agent, which has no controlling
 *   terminal. On an INTERACTIVE session it is a trap. Stopping a foreground job
 *   makes its shell reclaim the terminal, so on SIGCONT the process reads the
 *   tty as a background job, is hit with SIGTTIN, and stops again immediately.
 *   The monitor cannot break that loop from outside - only `fg` in that
 *   terminal can. Measured 2026-08-08: a session sat wedged through 15
 *   consecutive ticks, each faithfully sending SIGCONT to no effect.
 *
 * Freezing a cgroup involves no signal and no job control, so the shell never
 * learns anything happened, `tpgid` never changes, and the process resumes
 * exactly where it was - including consuming input typed while it was frozen.
 * Verified against a foreground tty process: frozen (input echoed by the
 * terminal but not processed), thawed, then processed the buffered input and
 * carried on.
 *
 * It also fixes a second defect for free. SIGSTOP stopped only the Claude
 * process, orphaning any shell it had spawned - a file the agent was writing
 * kept growing after it stopped. A cgroup freeze catches every process in the
 * scope (13 of them for a typical session), so the whole tree really does stop.
 *
 * No root is needed: systemd delegates the user's cgroup subtree. A scope can
 * contain unrelated work, so it must be inspected before it can be frozen.
 * Where the freezer is unavailable the code falls back to SIGSTOP and logs it.
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";

import { ancestorPids, listClaudeProcesses } from "./kill-claude.ts";
import type { ClaudeProcess } from "./kill-claude.ts";
import type { Logger } from "./log.ts";
import { cachePath } from "./paths.ts";

const CGROUP_ROOT = "/sys/fs/cgroup";

const CONTAINER_ROOT_CGROUP = "/";

/**
 * Create this file to make the tripwire kill and restore instead of pausing.
 * Absent by default, which is the whole point: pausing is unconditional.
 */
export const PREFER_KILL_PATH = cachePath("prefer-kill");

/** Linux process states meaning "stopped by a signal" - only the fallback path. */
const STOPPED_STATES = new Set(["T", "t"]);

/** The single-letter state from /proc/<pid>/stat, or null if it is gone. */
export async function processState(pid: number): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(`/proc/${String(pid)}/stat`, "utf8");
  } catch {
    return null;
  }
  // the comm field is parenthesised and may itself contain spaces, so the
  // state is the first field AFTER the closing bracket - never split(" ")[2]
  const close = raw.lastIndexOf(")");
  return raw.slice(close + 2, close + 3) || null;
}

/** The cgroup v2 path a process belongs to ("/user.slice/..."), or null. */
export async function cgroupOf(pid: number): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(`/proc/${String(pid)}/cgroup`, "utf8");
  } catch {
    return null;
  }
  for (const line of raw.split("\n")) {
    // cgroup v2 is the single "0::<path>" entry
    if (line.startsWith("0::")) return line.slice(3).trim() || null;
  }
  return null;
}

function freezeFile(cgroup: string): string {
  return `${CGROUP_ROOT}${cgroup}/cgroup.freeze`;
}

/** Whether we can actually drive this cgroup's freezer. */
export function freezerUsable(cgroup: string): boolean {
  const path = freezeFile(cgroup);
  if (!existsSync(path)) return false;
  try {
    readFileSync(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

function isCgroupFrozen(cgroup: string): boolean {
  try {
    return readFileSync(freezeFile(cgroup), "utf8").trim() === "1";
  } catch {
    return false;
  }
}

/**
 * True when a process is paused by either mechanism. The SIGSTOP check stays
 * because the fallback path can still produce it, and because a session frozen
 * by an older version of this tool must still be recognised and released.
 */
export async function isFrozen(pid: number): Promise<boolean> {
  const cgroup = await cgroupOf(pid);
  if (cgroup !== null && isCgroupFrozen(cgroup)) return true;
  const state = await processState(pid);
  return state !== null && STOPPED_STATES.has(state);
}

/** MemAvailable in MiB, or null when it cannot be read. Informational only. */
export async function availableMemoryMb(): Promise<number | null> {
  try {
    const text = await readFile("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+) kB$/m.exec(text);
    if (match?.[1] === undefined) return null;
    return Math.round(Number(match[1]) / 1024);
  } catch {
    return null;
  }
}

export interface FreezeOutcome {
  readonly affected: readonly ClaudeProcess[];
  /** Cgroups actually written to, as opposed to processes covered by them. */
  readonly cgroups: readonly string[];
  /** Already in the target state, so this tick changed nothing for them. */
  readonly unchanged: number;
  /** Processes with no usable freezer, paused with SIGSTOP instead. */
  readonly fallback: number;
  readonly failed: number;
  /** Per-cgroup evidence that the write actually did what it claims. */
  readonly verification: readonly FreezeVerification[];
}

/**
 * Evidence, not assertion.
 *
 * Writing "1" to cgroup.freeze and logging success proves only that a write
 * returned. This re-reads the value and samples CPU time across a short gap,
 * because a paused process must burn no CPU at all - and that is the one
 * observation that cannot be faked by a write that silently did nothing. When
 * the tripwire finally fires for real, this is the record that answers whether
 * it worked.
 */
export interface FreezeVerification {
  readonly cgroup: string;
  /** Value read back from cgroup.freeze after the write. */
  readonly readBack: string;
  readonly pids: readonly number[];
  readonly states: readonly string[];
  /** Summed utime+stime across the cgroup's processes, sampled twice. */
  readonly cpuTicksBefore: number;
  readonly cpuTicksAfter: number;
  /** True when CPU advanced during the sample - proof it is still running. */
  readonly cpuProgressed: boolean;
  /** Did the observation match what we asked for? */
  readonly ok: boolean;
  readonly detail: string;
}

/** How long to watch for CPU movement when verifying. */
const VERIFY_SAMPLE_MS = 400;

/** Summed CPU ticks (utime+stime) for a set of pids. */
async function cpuTicks(pids: readonly number[]): Promise<number> {
  let total = 0;
  for (const pid of pids) {
    try {
      const raw = await readFile(`/proc/${String(pid)}/stat`, "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      total += Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
    } catch {
      // exited; contributes nothing
    }
  }
  return total;
}

function cgroupPids(cgroup: string): number[] {
  try {
    return readFileSync(`${CGROUP_ROOT}${cgroup}/cgroup.procs`, "utf8")
      .split("\n")
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

/**
 * Check a cgroup really is in the state we asked for, and say how we know.
 * Deliberately observational: read the value back, then watch whether anything
 * inside it still consumes CPU.
 */
export async function verifyCgroup(cgroup: string, frozen: boolean): Promise<FreezeVerification> {
  const readBack = (() => {
    try {
      return readFileSync(freezeFile(cgroup), "utf8").trim();
    } catch {
      return "unreadable";
    }
  })();
  const pids = cgroupPids(cgroup);
  const before = await cpuTicks(pids);
  await new Promise((resolve) => setTimeout(resolve, VERIFY_SAMPLE_MS));
  const after = await cpuTicks(pids);
  const states: string[] = [];
  for (const pid of pids) states.push((await processState(pid)) ?? "gone");

  const cpuProgressed = after > before;
  const wanted = frozen ? "1" : "0";
  const valueOk = readBack === wanted;
  // a paused cgroup must burn no CPU; a released one MAY be idle, so movement
  // confirms it but stillness proves nothing either way
  const ok = frozen ? valueOk && !cpuProgressed : valueOk;
  const detail = frozen
    ? `${valueOk ? "freeze=1" : `freeze=${readBack} (WANTED 1)`}, ` +
      `${cpuProgressed ? "STILL BURNING CPU" : "no CPU used"} over ${String(VERIFY_SAMPLE_MS)}ms`
    : `${valueOk ? "freeze=0" : `freeze=${readBack} (WANTED 0)`}, ` +
      (cpuProgressed ? "running again (CPU advancing)" : "idle - not proof either way");

  return {
    cgroup,
    readBack,
    pids,
    states,
    cpuTicksBefore: before,
    cpuTicksAfter: after,
    cpuProgressed,
    ok,
    detail,
  };
}

/**
 * Cgroups that must never be frozen: the monitor's own, and any containing a
 * process it descends from.
 *
 * Freezing a cgroup stops everything in it, so excluding pids is not enough
 * once cgroups are the unit of work. A background agent inherits the cgroup of
 * the session that spawned it (verified 2026-08-08), so freezing that agent
 * would freeze the session too - and if the monitor was started from that
 * session, it would freeze the very process that has to release it all later.
 * Production runs from a systemd unit with no Claude ancestors, so this
 * excludes nothing there; it is what keeps a hand-run tick from deadlocking.
 */
async function protectedCgroups(): Promise<Set<string>> {
  const protectedSet = new Set<string>();
  for (const pid of await ancestorPids()) {
    const cgroup = await cgroupOf(pid);
    if (cgroup !== null) protectedSet.add(cgroup);
  }
  return protectedSet;
}

export interface ScopeProcess {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
}

const FOREIGN_AGENTS = new Set(["codex", "gemini", "opencode", "aider"]);

export function scopeBlockers(processes: readonly ScopeProcess[], targets: readonly number[]): ScopeProcess[] {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const targetSet = new Set(targets);
  function descendsFromTarget(pid: number): boolean {
    const seen = new Set<number>();
    let current = pid;
    while (byPid.has(current) && !seen.has(current)) {
      if (targetSet.has(current)) return true;
      seen.add(current);
      current = byPid.get(current)?.ppid ?? 0;
    }
    return false;
  }
  return processes.filter((entry) => FOREIGN_AGENTS.has(entry.comm) && !descendsFromTarget(entry.pid));
}

export function scopeIsSafe(processes: readonly ScopeProcess[], targets: readonly number[]): boolean {
  const present = new Set(processes.map((entry) => entry.pid));
  return targets.some((pid) => present.has(pid)) && scopeBlockers(processes, targets).length === 0;
}

export async function scopeProcesses(cgroup: string): Promise<ScopeProcess[] | null> {
  try {
    const dirs = [`${CGROUP_ROOT}${cgroup}`];
    const pids = new Set<number>();
    for (const dir of dirs) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.push(`${dir}/${entry.name}`);
      }
      for (const value of (await readFile(`${dir}/cgroup.procs`, "utf8")).split("\n")) {
        const pid = Number(value);
        if (pid > 0) pids.add(pid);
      }
    }
    const entries: ScopeProcess[] = [];
    for (const pid of pids) {
      let status: string;
      try {
        status = await readFile(`/proc/${String(pid)}/status`, "utf8");
      } catch {
        continue;
      }
      const ppid = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
      const comm = /^Name:\s*(.+)$/m.exec(status)?.[1];
      if (ppid === undefined || comm === undefined) continue;
      entries.push({ pid, ppid: Number(ppid), comm });
    }
    return entries;
  } catch {
    return null;
  }
}

async function apply(freeze: boolean, log: Logger): Promise<FreezeOutcome> {
  const affected: ClaudeProcess[] = [];
  const written = new Set<string>();
  const self = await protectedCgroups();
  const verification: FreezeVerification[] = [];
  let unchanged = 0;
  let fallback = 0;
  let failed = 0;

  const targets = await listClaudeProcesses(!freeze);
  for (const target of targets) {
    const ownCgroup = await cgroupOf(target.pid);
    const cgroup = ownCgroup === CONTAINER_ROOT_CGROUP ? null : ownCgroup;

    if (cgroup !== null && self.has(cgroup)) {
      // freezing this scope would stop the monitor, or something it descends
      // from, and nothing would be left to release it
      const detail = { cgroup, pid: target.pid };
      if (freeze) log.warn("freeze.self-skipped", "NOT paused: it shares a cgroup with the monitor", detail);
      else log.debug("freeze.self-skipped", "not touching a cgroup the monitor lives in", detail);
      continue;
    }

    if (cgroup !== null && freezerUsable(cgroup)) {
      if (freeze) {
        const processes = await scopeProcesses(cgroup);
        const scopedTargets: number[] = [];
        for (const candidate of targets) {
          if (await cgroupOf(candidate.pid) === cgroup) scopedTargets.push(candidate.pid);
        }
        if (processes === null || !scopeIsSafe(processes, scopedTargets)) {
          failed += 1;
          const blockers = processes === null ? [] : scopeBlockers(processes, scopedTargets);
          log.warn("freeze.shared-skipped", "scope holds another agent or could not be inspected; not freezing", {
            cgroup,
            pid: target.pid,
            reason: processes === null ? "unreadable" : blockers.length > 0 ? "foreign-agent" : "no-target-present",
            scopeProcesses: processes?.length ?? 0,
            blockers: blockers.slice(0, 10).map((entry) => `${entry.comm}(pid ${String(entry.pid)}, ppid ${String(entry.ppid)})`),
          });
          continue;
        }
      }
      if (isCgroupFrozen(cgroup) === freeze) {
        unchanged += 1;
        continue;
      }
      if (!written.has(cgroup)) {
        try {
          await writeFile(freezeFile(cgroup), freeze ? "1" : "0");
          written.add(cgroup);
        } catch (error) {
          failed += 1;
          log.warn("freeze.write-failed", "could not drive the cgroup freezer", {
            cgroup,
            error: String(error),
          });
          continue;
        }
      }
      affected.push(target);
      continue;
    }

    // No usable freezer: SIGSTOP is worse (it wedges interactive sessions
    // behind SIGTTIN) but it beats letting the limit reach 100%.
    if ((await isFrozen(target.pid)) === freeze) {
      unchanged += 1;
      continue;
    }
    try {
      process.kill(target.pid, freeze ? "SIGSTOP" : "SIGCONT");
      affected.push(target);
      fallback += 1;
      log.warn("freeze.fallback", "no usable cgroup freezer; used a signal instead", {
        pid: target.pid,
        cgroup: ownCgroup ?? "unknown",
        consequence: freeze ? "an interactive session may need `fg` to resume" : "released",
      });
    } catch (error) {
      if ((await processState(target.pid)) === null) continue;
      failed += 1;
      log.error("freeze.signal-failed", "could not signal a Claude process", {
        pid: target.pid,
        error: String(error),
      });
    }
  }

  // verify AFTER every write, so one slow sample does not delay the pause
  for (const cgroup of written) {
    const check = await verifyCgroup(cgroup, freeze);
    verification.push(check);
    if (check.ok) {
      log.info("freeze.verified", `confirmed: ${check.detail}`, {
        cgroup,
        pids: check.pids,
        states: check.states,
      });
    } else {
      log.error("freeze.NOT-VERIFIED", `could not confirm: ${check.detail}`, {
        cgroup,
        pids: check.pids,
        states: check.states,
        cpuTicksBefore: check.cpuTicksBefore,
        cpuTicksAfter: check.cpuTicksAfter,
      });
    }
  }
  return { affected, cgroups: [...written], unchanged, fallback, failed, verification };
}

/** Pause every Claude process that is not already paused. */
export function freezeAllClaudeProcesses(log: Logger): Promise<FreezeOutcome> {
  return apply(true, log);
}

/**
 * Release every paused Claude process.
 *
 * Deliberately unconditional and idempotent: any tick that is not actively
 * breaching calls this. That makes releasing fail-open - there is no list of
 * frozen cgroups to lose, and no way for a crashed monitor to leave a session
 * paused for longer than one tick.
 */
export function thawAllClaudeProcesses(log: Logger): Promise<FreezeOutcome> {
  return apply(false, log);
}

export interface EscalationDecision {
  readonly escalate: boolean;
  readonly reason: string;
}

/**
 * Whether to kill instead of pause. The only answer that is ever yes is "you
 * explicitly asked for it", so the tripwire cannot decide to destroy a session
 * on its own. Both answers carry their reason, because a silent choice here is
 * indistinguishable from a broken one.
 */
export function decideEscalation(): EscalationDecision {
  if (existsSync(PREFER_KILL_PATH)) {
    return { escalate: true, reason: `kill requested by ${PREFER_KILL_PATH}` };
  }
  return { escalate: false, reason: "pausing unconditionally; nothing is ever killed by default" };
}

/** Which Claude processes are currently paused; surfaced by --status. */
export async function frozenProcesses(): Promise<ClaudeProcess[]> {
  const frozen: ClaudeProcess[] = [];
  for (const target of await listClaudeProcesses()) {
    if (await isFrozen(target.pid)) frozen.push(target);
  }
  return frozen;
}

export function summariseFreeze(outcome: FreezeOutcome, log: Logger, event: string): void {
  log.warn(
    event,
    event === "freeze.done" ? "Claude processes paused" : "Claude processes released",
    {
      affected: outcome.affected.length,
      cgroups: outcome.cgroups.length,
      unchanged: outcome.unchanged,
      fallback: outcome.fallback,
      failed: outcome.failed,
      pids: outcome.affected.map((target) => target.pid),
    },
  );
}
