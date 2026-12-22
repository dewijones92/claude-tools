/**
 * Claude Code's own view of what is running, via `claude agents --json`.
 *
 * This is the authoritative source for the kill/restore loop and it replaces
 * every guess we would otherwise make from /proc: it reports `kind`
 * ("background" | "interactive"), the `sessionId` needed to resume, the `cwd`
 * to resume in, and the originating prompt as `name`. It needs no TTY, so it
 * works from a systemd oneshot.
 *
 * Two behaviours found by experiment (2026-08-08) that the design depends on:
 *
 *  - A killed background agent's record DISAPPEARS from this listing once the
 *    daemon dies, so the manifest must be captured BEFORE the tripwire fires.
 *    There is no reconstructing it afterwards.
 *  - `claude --bg --resume <sessionId> <prompt>` does not reuse the session id;
 *    it forks to a NEW one that carries the original context and then runs the
 *    prompt. So a restore must record old -> new lineage, or the next round
 *    tries to resume a session that nothing will ever attach to again.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isRecord } from "./json-values.ts";
import type { Logger } from "./log.ts";
import { failureDetail, runCommand } from "./process.ts";
import type { CommandResult } from "./process.ts";

/**
 * The CLI to drive. Overridable so the integration tests can substitute a stub
 * that returns fixture agents - the capture-before-kill path is the one piece
 * that cannot be exercised against the real CLI without spending real tokens
 * and killing real sessions.
 */
function claudeBin(): string {
  const override = process.env["CLAUDE_CLI_BIN"];
  if (override !== undefined) return override;
  const installed = join(homedir(), ".local", "bin", "claude");
  return existsSync(installed) ? installed : "claude";
}

/** How long `claude agents --json` may take before we give up on the tick. */
const LIST_TIMEOUT_MS = 60_000;
/** A resume is fire-and-forget, but the CLI still has to hand back an id. */
const RESUME_TIMEOUT_MS = 120_000;

export interface AgentRecord {
  /** Short display id ("b4708de2"); absent for interactive sessions. */
  readonly id: string | null;
  readonly sessionId: string;
  readonly cwd: string;
  readonly kind: "background" | "interactive";
  /** The originating prompt, truncated by the CLI - context for the toast only. */
  readonly name: string;
  readonly pid: number | null;
}

function toAgent(value: unknown): AgentRecord | null {
  if (!isRecord(value)) return null;
  const { sessionId, cwd, kind } = value;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  if (typeof cwd !== "string" || cwd === "") return null;
  if (kind !== "background" && kind !== "interactive") return null;
  return {
    id: typeof value["id"] === "string" ? value["id"] : null,
    sessionId,
    cwd,
    kind,
    name: typeof value["name"] === "string" ? value["name"] : "",
    pid: typeof value["pid"] === "number" ? value["pid"] : null,
  };
}

function runClaude(
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeoutMs: number },
): Promise<CommandResult> {
  return runCommand(claudeBin(), args, {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Every session Claude Code currently knows about. Returns null - not an empty
 * array - when the listing itself failed, because "nothing is running" and "I
 * could not ask" must lead to different decisions: the first is safe to act
 * on, the second must never be read as "there was nothing worth saving".
 */
export async function listAgents(log: Logger): Promise<AgentRecord[] | null> {
  const outcome = await runClaude(["agents", "--json"], { timeoutMs: LIST_TIMEOUT_MS });
  if (!outcome.ok) {
    log.error("agents.list.failed", "could not list agents", { detail: failureDetail(outcome) });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch (error) {
    log.error("agents.list.unparsable", "agents --json was not JSON", {
      error: String(error),
      head: outcome.stdout.slice(0, 200),
    });
    return null;
  }
  if (!Array.isArray(parsed)) {
    log.error("agents.list.unexpected", "agents --json was not an array", {
      type: typeof parsed,
    });
    return null;
  }
  const agents: AgentRecord[] = [];
  let skipped = 0;
  for (const item of parsed) {
    const agent = toAgent(item);
    if (agent === null) skipped += 1;
    else agents.push(agent);
  }
  log.debug("agents.list", "listed sessions", {
    total: agents.length,
    background: agents.filter((a) => a.kind === "background").length,
    interactive: agents.filter((a) => a.kind === "interactive").length,
    // a skipped entry is a shape we did not expect; never silently ignored
    skipped,
  });
  return agents;
}

export interface ResumeOutcome {
  readonly ok: boolean;
  /** The forked session's short id, when the CLI reported one. */
  readonly newId: string | null;
  readonly detail: string;
}

/** `backgrounded · 8c044e50` is how the CLI reports the forked agent's id. */
function parseBackgroundedId(stdout: string): string | null {
  const match = /backgrounded[^\S\n]*[·|-]?\s*([0-9a-f]{6,})/i.exec(stdout);
  return match?.[1] ?? null;
}

/**
 * Bring one killed background agent back: resume its session in its original
 * cwd and hand it a prompt so it actually carries on rather than idling at an
 * empty turn. Never throws - a failed restore is reported and retried on a
 * later tick, it does not abort the rest of the loop.
 */
export async function resumeBackgroundAgent(
  log: Logger,
  agent: { readonly sessionId: string; readonly cwd: string },
  prompt: string,
  extraArgs: readonly string[] = [],
): Promise<ResumeOutcome> {
  const args = ["--bg", "--resume", agent.sessionId, ...extraArgs, prompt];
  log.info("restore.spawn", "resuming background agent", {
    sessionId: agent.sessionId,
    cwd: agent.cwd,
  });
  const outcome = await runClaude(args, { cwd: agent.cwd, timeoutMs: RESUME_TIMEOUT_MS });
  if (!outcome.ok) {
    const detail = failureDetail(outcome);
    log.error("restore.failed", "resume command failed", {
      sessionId: agent.sessionId,
      detail,
    });
    return { ok: false, newId: null, detail };
  }
  const newId = parseBackgroundedId(outcome.stdout);
  log.info("restore.ok", "background agent resumed", {
    sessionId: agent.sessionId,
    newId: newId ?? "unreported",
  });
  return { ok: true, newId, detail: outcome.stdout.trim().slice(0, 300) };
}

export { parseBackgroundedId as parseResumedAgentId };
