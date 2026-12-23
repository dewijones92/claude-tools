/**
 * Find and terminate every running Claude Code process (WSL side). Used by
 * the monitor's kill-at-threshold tripwire.
 *
 * Claude processes come in two shapes, so matching by name alone misses half
 * of them:
 *  - comm "claude": interactive sessions, the daemon, `claude attach`, and
 *    pty hosts launched via ~/.local/bin/claude;
 *  - comm "<version>" (e.g. "2.1.207"): the engine binaries under
 *    ~/.local/share/claude/versions/.
 * Matching is by comm plus argv[0], never by substring of the whole command
 * line, so bystanders like `watch claude-usage.ts` or an editor with
 * "claude" in an argument are untouched. The current process and its
 * ancestors are always excluded, so a manual run cannot kill the shell or
 * session that invoked it (the systemd-run monitor has no Claude ancestors,
 * so in production nothing is spared).
 */

import { readdir, readFile, readlink } from "node:fs/promises";
import { basename } from "node:path";

/** SIGTERM grace before survivors are SIGKILLed. */
const TERM_GRACE_MS = 5_000;
const POLL_MS = 250;

export interface ClaudeProcess {
  readonly pid: number;
  readonly command: string;
}

export interface KillOutcome {
  /** Every process that was sent SIGTERM. */
  readonly killed: readonly ClaudeProcess[];
  /** The subset that ignored SIGTERM and needed SIGKILL. */
  readonly forcedPids: readonly number[];
}

async function readProcFile(pid: number, name: string): Promise<string | null> {
  try {
    return await readFile(`/proc/${pid}/${name}`, "utf8");
  } catch {
    return null; // exited between listing and reading, or not ours to see
  }
}

const PROGRAM_NAMES = new Set(["claude", "claude.exe"]);

async function programPath(pid: number): Promise<string> {
  try {
    return await readlink(`/proc/${pid}/exe`);
  } catch {
    return "";
  }
}

function isClaudeProcess(comm: string, argv0: string, exe: string): boolean {
  if (PROGRAM_NAMES.has(comm) || PROGRAM_NAMES.has(basename(exe.replace(/ \(deleted\)$/, "")))) return true;
  if (argv0.includes("/.local/share/claude/versions/")) return true;
  // the daemon rewrites children's argv0 to display strings like
  // "claude bg-pty-host" (one argv element, space inside), so compare only
  // the first word
  const head = argv0.split(" ", 1)[0] ?? "";
  return PROGRAM_NAMES.has(head) || head.endsWith("/bin/claude") || head.endsWith("/claude.exe");
}

const ADMINISTRATIVE = new Set([
  "plugin",
  "plugins",
  "mcp",
  "auth",
  "agents",
  "doctor",
  "update",
  "install",
  "uninstall",
  "--version",
  "-v",
  "--help",
  "-h",
]);

export function isClaudeSession(comm: string, argv: readonly string[], exe = ""): boolean {
  if (!isClaudeProcess(comm, argv[0] ?? "", exe)) return false;
  const evaluatesPlugin = /^plugins?$/.test(argv[1] ?? "") && argv[2] === "eval";
  return evaluatesPlugin || !ADMINISTRATIVE.has(argv[1] ?? "");
}

/** This process and everything above it in the parent chain. */
export async function ancestorPids(): Promise<Set<number>> {
  const ancestors = new Set<number>();
  let pid = process.pid;
  while (pid > 1 && !ancestors.has(pid)) {
    ancestors.add(pid);
    const status = await readProcFile(pid, "status");
    const ppid = status === null ? null : /^PPid:\t(\d+)$/m.exec(status);
    if (ppid?.[1] === undefined) break;
    pid = Number(ppid[1]);
  }
  return ancestors;
}

/** Every running Claude process this one is allowed to kill. */
export async function listClaudeProcesses(includeAdministrative = false): Promise<ClaudeProcess[]> {
  const excluded = await ancestorPids();
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return [];
  }
  const found: ClaudeProcess[] = [];
  for (const entry of entries) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || excluded.has(pid)) continue;
    const comm = await readProcFile(pid, "comm");
    const cmdline = await readProcFile(pid, "cmdline");
    if (comm === null || cmdline === null) continue;
    const argv = cmdline.split("\0").filter((part) => part !== "");
    if (argv.length === 0) continue;
    const exe = await programPath(pid);
    const wanted = includeAdministrative
      ? isClaudeProcess(comm.trim(), argv[0] ?? "", exe)
      : isClaudeSession(comm.trim(), argv, exe);
    if (!wanted) continue;
    found.push({ pid, command: argv.join(" ") });
  }
  return found;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * SIGTERM every Claude process, give them TERM_GRACE_MS to exit cleanly
 * (Claude Code saves session state on SIGTERM), then SIGKILL survivors.
 * Never throws; a process that exits mid-sequence just drops out.
 */
export async function killAllClaudeProcesses(): Promise<KillOutcome> {
  const killed: ClaudeProcess[] = [];
  for (const target of await listClaudeProcesses()) {
    try {
      // SIGCONT first: a process the freeze path stopped is not running, so it
      // would never handle the SIGTERM below and would never get the chance to
      // save its session. Harmless for anything already running.
      process.kill(target.pid, "SIGCONT");
      process.kill(target.pid, "SIGTERM");
      killed.push(target);
    } catch {
      // already gone
    }
  }
  if (killed.length === 0) return { killed, forcedPids: [] };

  const deadline = Date.now() + TERM_GRACE_MS;
  let survivors = killed.map((target) => target.pid);
  while (Date.now() < deadline) {
    survivors = survivors.filter(isAlive);
    if (survivors.length === 0) break;
    await sleep(POLL_MS);
  }

  const forcedPids: number[] = [];
  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
      forcedPids.push(pid);
    } catch {
      // exited during the grace window
    }
  }
  return { killed, forcedPids };
}
