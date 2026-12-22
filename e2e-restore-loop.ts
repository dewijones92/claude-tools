#!/usr/bin/env node
/**
 * End-to-end proof of the kill/restore loop against the real Claude CLI.
 *
 * The unit and integration layers cover the decisions and the ordering with
 * stubs; this covers the one claim neither can make - that a real background
 * agent, really killed by the tripwire, really comes back and really carries
 * on. It spends a small amount of real usage on a cheap model to do that.
 *
 * Safety:
 *  - refuses to run when any interactive session other than this one is alive,
 *    because the tripwire kills indiscriminately and would take it out;
 *  - runs the monitor against a scratch XDG_CACHE_HOME, so the live monitor
 *    state, manifest and log are untouched;
 *  - forces the limit percentages via CLAUDE_USAGE_MONITOR_FORCE_PERCENT
 *    rather than waiting to genuinely be at 99%;
 *  - stops the restored agent and disarms the one-shot on the way out.
 *
 * Liveness is asserted from the session transcript, never from side effects:
 * a killed agent's tool subprocesses are orphaned rather than killed, so a
 * file it was writing keeps growing after it dies.
 *
 *   node ./e2e-restore-loop.ts        # ~3 minutes
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

const MONITOR = join(import.meta.dirname, "claude-usage-monitor.ts");
const CHEAP_MODEL = "claude-haiku-4-5-20251001";
/** Echoed by the original task so the resumed session can be proved to carry it. */
const MARKER = "E2E-RESTORE-MARKER";

const scratch = mkdtempSync(join(tmpdir(), "e2e-restore-"));
const workdir = join(scratch, "work");
const started = Date.now();

function clock(): string {
  const seconds = Math.round((Date.now() - started) / 1000);
  return `${new Date().toTimeString().slice(0, 8)} (+${String(seconds)}s)`;
}

function say(message: string): void {
  process.stdout.write(`${clock()} ${message}\n`);
}

let step = 0;
function heading(title: string): void {
  step += 1;
  process.stdout.write(`\n=== step ${String(step)}: ${title} ===\n`);
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): boolean {
  process.stdout.write(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail === "" ? "" : ` - ${detail}`}\n`);
  if (!ok) failures.push(label);
  return ok;
}

interface Agent {
  readonly id?: string;
  readonly sessionId: string;
  readonly kind: string;
  readonly cwd: string;
  readonly name?: string;
  /** Present for a live process; absent for a listed record with nothing behind it. */
  readonly pid?: number;
}

function claude(args: readonly string[], cwd?: string, timeoutMs = 180_000): string {
  const run = spawnSync("claude", [...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    ...(cwd === undefined ? {} : { cwd }),
  });
  return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

/**
 * Spawn in a transient systemd scope. A background agent otherwise inherits the
 * cgroup of whatever launched it - here, this very session - and the freezer
 * deliberately refuses to freeze a cgroup the monitor descends from.
 */
function claudeInOwnScope(args: readonly string[], cwd: string): string {
  const run = spawnSync(
    "systemd-run",
    ["--user", "--scope", "--quiet", "--collect", "claude", ...args],
    { encoding: "utf8", timeout: 180_000, cwd },
  );
  return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

function listAgents(): Agent[] {
  const raw = spawnSync("claude", ["agents", "--json"], { encoding: "utf8", timeout: 90_000 });
  try {
    const parsed: unknown = JSON.parse(raw.stdout);
    return Array.isArray(parsed) ? (parsed as Agent[]) : [];
  } catch {
    return [];
  }
}

/** Run one monitor tick with the limits pinned to `percent`. */
function tick(percent: number, label: string): string {
  say(`running monitor tick with limits forced to ${String(percent)}% (${label})`);
  // Run the tick in its own transient scope, exactly as the systemd timer does
  // in production. Without this the tick inherits THIS session's cgroup, and
  // the freezer correctly refuses to freeze its own scope - which would make
  // the E2E prove the opposite of what it means to.
  const run = spawnSync(
    "systemd-run",
    ["--user", "--scope", "--quiet", "--collect", process.execPath, MONITOR],
    {
    encoding: "utf8",
    timeout: 300_000,
    env: {
      ...process.env,
      XDG_CACHE_HOME: join(scratch, "cache"),
      CLAUDE_USAGE_MONITOR_FORCE_PERCENT: String(percent),
    },
  },
  );
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  for (const line of output.split("\n")) if (line.trim() !== "") process.stdout.write(`    | ${line}\n`);
  return output;
}

/** The Linux state letter for a pid: "T" means SIGSTOPped. */
function stateOf(pid: number): string {
  try {
    const raw = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    return raw.slice(close + 2, close + 3);
  } catch {
    return "gone";
  }
}

/** The cgroup v2 path a pid lives in, or "" if unreadable. */
function cgroupOf(pid: number): string {
  try {
    for (const line of readFileSync(`/proc/${String(pid)}/cgroup`, "utf8").split("\n")) {
      if (line.startsWith("0::")) return line.slice(3).trim();
    }
  } catch {
    /* gone */
  }
  return "";
}

/** "1" when that pid's cgroup is frozen. */
function cgroupFrozen(pid: number): string {
  const cg = cgroupOf(pid);
  if (cg === "") return "unknown";
  try {
    return readFileSync(`/sys/fs/cgroup${cg}/cgroup.freeze`, "utf8").trim();
  } catch {
    return "unknown";
  }
}

/** The terminal's foreground process group - unchanged means job control never fired. */
function tpgidOf(pid: number): string {
  try {
    const raw = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    return fields[5] ?? "?";
  } catch {
    return "gone";
  }
}

function tmux(args: readonly string[]): string {
  const run = spawnSync("tmux", [...args], { encoding: "utf8", timeout: 60_000 });
  return `${run.stdout ?? ""}${run.stderr ?? ""}`;
}

function sessionFile(sessionId: string): string | null {
  const projects = join(homedir(), ".claude", "projects");
  let dirs: string[];
  try {
    dirs = readdirSync(projects);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const candidate = join(projects, dir, `${sessionId}.jsonl`);
    try {
      readFileSync(candidate, "utf8");
      return candidate;
    } catch {
      // not this project directory
    }
  }
  return null;
}

interface TranscriptFacts {
  readonly rows: number;
  readonly carriesMarker: boolean;
  readonly sawContinuePrompt: boolean;
  readonly assistantTurnsAfterResume: number;
  /** Settings the session actually ran with - proof they survived the restore. */
  readonly permissionMode: string | null;
  readonly models: readonly string[];
}

/** Read the transcript rather than trusting the CLI's word that it resumed. */
function transcriptFacts(path: string): TranscriptFacts {
  const text = readFileSync(path, "utf8");
  let rows = 0;
  let carriesMarker = false;
  let sawContinuePrompt = false;
  let assistantTurnsAfterResume = 0;
  let permissionMode: string | null = null;
  const models = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    rows += 1;
    let row: { type?: string; permissionMode?: string; message?: { content?: unknown; model?: string } };
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (row.type === "permission-mode" && typeof row.permissionMode === "string") {
      permissionMode = row.permissionMode;
    }
    const usedModel = row.message?.model;
    if (typeof usedModel === "string" && usedModel !== "<synthetic>") models.add(usedModel);
    const content = row.message?.content;
    const flat =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                typeof part === "object" && part !== null && "text" in part &&
                typeof (part as { text?: unknown }).text === "string"
                  ? (part as { text: string }).text
                  : "",
              )
              .join(" ")
          : "";
    if (flat.includes(MARKER)) carriesMarker = true;
    if (flat.includes("stopped partway through this task")) sawContinuePrompt = true;
    if (sawContinuePrompt && row.type === "assistant") assistantTurnsAfterResume += 1;
  }
  return {
    rows,
    carriesMarker,
    sawContinuePrompt,
    assistantTurnsAfterResume,
    permissionMode,
    models: [...models],
  };
}

async function waitFor(
  label: string,
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 3_000,
): Promise<boolean> {
  const ticks = Math.ceil(timeoutMs / intervalMs);
  for (let tickNumber = 1; tickNumber <= ticks; tickNumber += 1) {
    if (predicate()) {
      say(`${label}: satisfied on tick ${String(tickNumber)}/${String(ticks)}`);
      return true;
    }
    // heartbeat every tick, even when nothing changed: a silent wait is
    // indistinguishable from a hang
    say(`${label}: not yet (tick ${String(tickNumber)}/${String(ticks)})`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  say(`${label}: TIMED OUT after ${String(timeoutMs / 1000)}s`);
  return false;
}

async function main(): Promise<void> {
  process.stdout.write(
    [
      "E2E: Claude usage kill/restore loop",
      "Expected duration ~3 minutes. Spends a small amount of real usage on Haiku.",
      "It will kill every Claude process except this script's own ancestry.",
      `Scratch: ${scratch}`,
      "",
    ].join("\n"),
  );

  heading("safety guard");
  const before = listAgents();
  const interactive = before.filter((agent) => agent.kind === "interactive");
  say(`found ${String(before.length)} sessions (${String(interactive.length)} interactive)`);
  // --force is an explicit, per-run acknowledgement that the kill phase will
  // take out every other interactive session. Never the default.
  const forced = process.argv.includes("--force");
  if (forced && interactive.length > 1) {
    say(`--force given: ${String(interactive.length - 1)} other interactive session(s) WILL be killed`);
    for (const agent of interactive) {
      if (agent.pid !== undefined) say(`   ${agent.name ?? "?"}  cd ${agent.cwd} && claude --resume ${agent.sessionId}`);
    }
  }
  if (!forced && interactive.length > 1) {
    process.stdout.write(
      `\nREFUSING TO RUN: ${String(interactive.length)} interactive sessions are alive and the\n` +
        "tripwire would kill the ones that are not this script's ancestors. Close them first.\n",
    );
    process.exitCode = 2;
    return;
  }
  check("only this session is interactive", true);

  heading("PHASE 0 - an INTERACTIVE session must pause and resume without `fg`");
  // This is the case SIGSTOP could not do: stopping a foreground job makes its
  // shell reclaim the terminal, so SIGCONT trips SIGTTIN and it re-stops. A
  // cgroup freeze involves no signal and no job control at all.
  tmux(["kill-session", "-t", "e2eint"]);
  tmux(["new-session", "-d", "-s", "e2eint", "-x", "100", "-y", "30", "-c", scratch]);
  tmux(["send-keys", "-t", "e2eint", "claude --dangerously-skip-permissions", "Enter"]);
  // a fresh directory triggers "Do you trust this folder?", which otherwise
  // sits there forever and the session never registers
  await waitFor(
    "waiting for the trust prompt",
    () => tmux(["capture-pane", "-t", "e2eint", "-p"]).includes("trust this folder"),
    60_000,
    2_000,
  );
  if (tmux(["capture-pane", "-t", "e2eint", "-p"]).includes("trust this folder")) {
    tmux(["send-keys", "-t", "e2eint", "Enter"]);
    say("accepted the folder-trust prompt");
  }
  const tuiAppeared = await waitFor(
    "waiting for the interactive session to start",
    () => listAgents().some((a) => a.kind === "interactive" && a.cwd === scratch),
    120_000,
  );
  const tui = listAgents().find((a) => a.kind === "interactive" && a.cwd === scratch);
  const tuiPid = tui?.pid ?? 0;
  if (!check("an interactive session is running in tmux", tuiAppeared && tuiPid > 0)) return;
  const tpgidBefore = tpgidOf(tuiPid);
  say(`interactive pid=${String(tuiPid)} tpgid=${tpgidBefore} cgroup=${cgroupOf(tuiPid)}`);

  const tuiFreeze = tick(99, "breach - expect the TUI to pause");
  check("it paused rather than killed", tuiFreeze.includes('freeze.done Claude processes paused'));
  check("the interactive session's cgroup is frozen", cgroupFrozen(tuiPid) === "1",
    `freeze=${cgroupFrozen(tuiPid)}`);
  check("it was NOT SIGSTOPped", stateOf(tuiPid) !== "T", `state=${stateOf(tuiPid)}`);
  check(
    "the terminal's foreground group is unchanged - job control never fired",
    tpgidOf(tuiPid) === tpgidBefore,
    `${tpgidBefore} -> ${tpgidOf(tuiPid)}`,
  );

  const tuiThaw = tick(12, "recovered - expect the TUI to resume");
  check("it released the session", tuiThaw.includes('thaw.done Claude processes released'));
  check("its cgroup is no longer frozen", cgroupFrozen(tuiPid) === "0", `freeze=${cgroupFrozen(tuiPid)}`);
  check("still the same process - never restarted", stateOf(tuiPid) !== "gone");

  // the real proof: it takes new input and works, with no `fg` anywhere
  tmux(["send-keys", "-t", "e2eint", "reply with exactly RESUMED-CLEAN and stop", "Enter"]);
  const answered = await waitFor(
    "waiting for the resumed TUI to answer a new prompt",
    () => tmux(["capture-pane", "-t", "e2eint", "-p"]).includes("RESUMED-CLEAN"),
    150_000,
  );
  check("it got on with new work after resuming, with no `fg` needed", answered);
  tmux(["kill-session", "-t", "e2eint"]);
  say("interactive test session closed");

  heading("spawn a real background agent");
  rmSync(workdir, { recursive: true, force: true });
  spawnSync("mkdir", ["-p", workdir]);
  const spawnOutput = claudeInOwnScope(
    [
      "--bg",
      "--dangerously-skip-permissions",
      "--model",
      CHEAP_MODEL,
      `Say the word ${MARKER} and then wait. Do not run any commands.`,
    ],
    workdir,
  );
  process.stdout.write(`    | ${spawnOutput.trim().split("\n").join("\n    | ")}\n`);
  const spawnedId = /backgrounded[^\S\n]*[·|-]?\s*([0-9a-f]{6,})/i.exec(spawnOutput)?.[1] ?? null;
  if (!check("a background agent was spawned", spawnedId !== null)) return;

  const ready = await waitFor(
    "waiting for the agent to be listed",
    () => listAgents().some((agent) => agent.id === spawnedId && agent.kind === "background"),
    60_000,
  );
  if (!check("the agent is listed as background", ready)) return;
  const original = listAgents().find((agent) => agent.id === spawnedId);
  const originalSessionId = original?.sessionId ?? "";
  say(`agent session id: ${originalSessionId}`);

  heading("PHASE 1 - freeze: any breach must PAUSE, not kill");
  // this is the path that loses nothing at all: same process, same session id,
  // same context, and session-only state like ultracode survives because the
  // session never dies
  const originalPid = original?.pid ?? 0;
  check("the agent reports a pid we can watch", originalPid > 0, `pid=${String(originalPid)}`);
  const freezeOutput = tick(99, "breach - expect freeze");
  check("it chose to freeze", freezeOutput.includes('freeze.decided'));
  check("it paused rather than killed", freezeOutput.includes("freeze.done Claude processes paused"));
  check("nothing was killed", !freezeOutput.includes("kill.done tripwire fired"));
  check(
    "the agent's cgroup is frozen",
    cgroupFrozen(originalPid) === "1",
    `freeze=${cgroupFrozen(originalPid)} state=${stateOf(originalPid)}`,
  );
  check(
    "the agent is still listed - it was paused, not destroyed",
    listAgents().some((agent) => agent.sessionId === originalSessionId),
  );

  const thawOutput = tick(12, "recovered - expect thaw");
  check("it released on recovery", thawOutput.includes("thaw.done Claude processes released"));
  check(
    "the agent's cgroup is no longer frozen",
    cgroupFrozen(originalPid) === "0",
    `freeze=${cgroupFrozen(originalPid)} state=${stateOf(originalPid)}`,
  );
  check(
    "SAME session id - a freeze never forks",
    listAgents().some((agent) => agent.sessionId === originalSessionId),
  );

  // The model is only recoverable once a session has produced an assistant
  // message. Killing before that is a real (logged) limitation, not something
  // to assert against, so wait for it rather than race it.
  await waitFor(
    "waiting for the agent to record its model",
    () => {
      const path = sessionFile(originalSessionId);
      return path !== null && transcriptFacts(path).models.length > 0;
    },
    120_000,
  );

  heading("PHASE 2 - opt-in kill: only with the file present does it destroy anything");
  // the tripwire never kills on its own now, so the E2E asks for it exactly the
  // way a human would - by creating the file
  const preferKill = join(scratch, "cache", "claude-usage", "prefer-kill");
  mkdirSync(dirname(preferKill), { recursive: true });
  writeFileSync(preferKill, "");
  say(`opted into the kill path via ${preferKill}`);
  const killOutput = tick(99, "breach - kill opted in");
  check("the breach was detected", killOutput.includes('kill.breach'));
  check("the agent was queued BEFORE the kill", killOutput.includes('manifest.capture queued'));
  check(
    "capture is logged before the kill",
    killOutput.indexOf("manifest.capture queued") < killOutput.indexOf("kill.done"),
  );
  check("the tripwire fired", killOutput.includes('kill.done tripwire fired'));
  check("nothing was restored while breached", killOutput.includes('nothing restores while breached'));

  const manifestPath = join(scratch, "cache", "claude-usage", "killed-agents.json");
  let manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    pending: { sessionId: string; cwd: string }[];
    history: { sessionId: string; newId: string | null; ok: boolean }[];
    cycles: number;
  };
  check(
    "the manifest holds the killed agent",
    manifest.pending.some((entry) => entry.sessionId === originalSessionId),
    `pending=${String(manifest.pending.length)}`,
  );
  check(
    "the manifest recorded its working directory",
    manifest.pending.some((entry) => entry.cwd === workdir),
  );
  check(
    "only the live agent was queued, not long-dead listed records",
    manifest.pending.length === 1,
    `pending=${String(manifest.pending.length)}`,
  );

  const gone = await waitFor(
    "waiting for the agent to disappear",
    () => !listAgents().some((agent) => agent.id === spawnedId && agent.kind === "background"),
    45_000,
  );
  check("the agent is really dead", gone);

  heading("force recovery: the loop must resume it and tell it to carry on");
  const idsBefore = new Set(listAgents().map((agent) => agent.sessionId));
  const restoreOutput = tick(12, "recovered");
  check("the restore ran", restoreOutput.includes('restore.start all limits under 90%'));
  check("a background agent was resumed", restoreOutput.includes('restore.ok background agent resumed'));

  manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
  check("the queue was drained", manifest.pending.length === 0, `pending=${String(manifest.pending.length)}`);
  check("a cycle was recorded", manifest.cycles === 1, `cycles=${String(manifest.cycles)}`);
  check(
    "the restore is in the history as successful",
    manifest.history.some((record) => record.sessionId === originalSessionId && record.ok),
  );

  heading("verify from the transcript, not from the CLI's word");
  // follow this agent's own lineage: a tick can restore several agents at
  // once, and picking "some new session" verified the wrong one on the first
  // run of this test
  const lineage = manifest.history.find((record) => record.sessionId === originalSessionId);
  const restoredShortId = lineage?.newId ?? null;
  if (!check("the manifest recorded this agent's new id", restoredShortId !== null)) return;
  say(`lineage: ${originalSessionId.slice(0, 8)} -> ${String(restoredShortId)}`);

  const appeared = await waitFor(
    "waiting for the resumed session to appear",
    () => listAgents().some((agent) => agent.id === restoredShortId),
    90_000,
  );
  check("the resumed background session exists", appeared);
  const resumed = listAgents().find((agent) => agent.id === restoredShortId);
  const resumedSessionId = resumed?.sessionId ?? null;
  say(`resumed session id: ${resumedSessionId ?? "none"}`);
  check("the resumed session is a NEW id (resume forks)", resumedSessionId !== originalSessionId);
  check("the resumed agent kept the original working directory", resumed?.cwd === workdir);

  if (resumedSessionId !== null) {
    // the transcript file only appears once the session writes its first row,
    // which is a little after the CLI reports the agent
    await waitFor(
      "waiting for the resumed transcript to be created",
      () => sessionFile(resumedSessionId) !== null,
      60_000,
    );
    const path = sessionFile(resumedSessionId);
    if (check("the resumed transcript exists", path !== null) && path !== null) {
      const settled = await waitFor(
        "waiting for the resumed agent to answer",
        () => transcriptFacts(path).assistantTurnsAfterResume > 0,
        120_000,
      );
      const facts = transcriptFacts(path);
      say(`transcript: ${JSON.stringify(facts)}`);
      check("it carries the ORIGINAL task's context", facts.carriesMarker);
      check("it received the continue instruction", facts.sawContinuePrompt);
      check("it actually replied after being resumed", settled && facts.assistantTurnsAfterResume > 0);
      // the agent was spawned --dangerously-skip-permissions on a cheap model;
      // coming back on defaults would leave it able to block on a prompt with
      // nobody watching, and silently upgraded to the priciest model
      check(
        "it kept bypassPermissions, so it cannot stall on a prompt",
        facts.permissionMode === "bypassPermissions",
        `permissionMode=${facts.permissionMode ?? "none"}`,
      );
      check(
        "it came back on the SAME model, not the default",
        facts.models.every((used) => used.includes("haiku")),
        `models=${facts.models.join(",") || "none"}`,
      );
    }
  }

  heading("cleanup");
  for (const agent of listAgents()) {
    if (agent.kind === "background" && agent.id !== undefined && !idsBefore.has(agent.sessionId)) {
      say(`stopping ${agent.id}`);
      claude(["stop", agent.id], undefined, 60_000);
    }
  }
  spawnSync("systemctl", ["--user", "stop", "claude-usage-monitor-reset.timer"]);
  spawnSync("systemctl", ["--user", "reset-failed", "claude-usage-monitor-reset.service"]);
  rmSync(scratch, { recursive: true, force: true });
  say("scratch cache removed; live monitor state untouched");

  process.stdout.write(
    `\n${failures.length === 0 ? "E2E PASSED" : `E2E FAILED (${String(failures.length)})`}\n`,
  );
  for (const failure of failures) process.stdout.write(`  - ${failure}\n`);
  process.exitCode = failures.length === 0 ? 0 : 1;
}

await main();
