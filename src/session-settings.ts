/**
 * The settings a session was running with, recovered from its own transcript.
 *
 * `claude --bg --resume <id>` starts the forked session from your defaults, not
 * from the settings the original died with. For this loop that is a real
 * defect, verified on 2026-08-08: an agent spawned with `--model haiku
 * --dangerously-skip-permissions` came back as claude-opus-5 with
 * permissionMode "auto". Two consequences, both bad:
 *
 *  - an unattended agent that had bypassPermissions returns able to block on a
 *    permission prompt with nobody there to answer it;
 *  - an agent deliberately on a cheap model returns on the most expensive one,
 *    on the very code path that runs BECAUSE usage limits were just hit.
 *
 * So the settings are read back out of the transcript at kill time and passed
 * explicitly on resume. Anything we cannot determine is simply not passed, and
 * the session falls back to the default exactly as it does today.
 *
 * NOT recoverable: ultracode. It has no CLI flag and is recorded nowhere in the
 * transcript or the config, so a resumed session always comes back with it off.
 */

import { existsSync, statSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

import { parseRecord, readLines } from "./jsonl.ts";
import { asString } from "./json-values.ts";
import { PROJECTS_DIR } from "./paths.ts";

/** Marker rows repeat per prompt, so the tail almost always carries them. */
const TAIL_BYTES = 512 * 1024;

export interface SessionSettings {
  readonly model: string | null;
  readonly permissionMode: string | null;
  readonly effort: string | null;
}

export const NO_SETTINGS: SessionSettings = { model: null, permissionMode: null, effort: null };

/** The transcript for a session id, wherever its project directory is. */
export async function findSessionFile(sessionId: string): Promise<string | null> {
  let projects: string[];
  try {
    projects = await readdir(PROJECTS_DIR);
  } catch {
    return null;
  }
  for (const project of projects) {
    const candidate = join(PROJECTS_DIR, project, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface Collected {
  model: string | null;
  permissionMode: string | null;
  effort: string | null;
}

/** Later rows win: the settings a session ended with are the ones to restore. */
function collect(into: Collected, line: string): void {
  const record = parseRecord(line);
  if (record === null) return;

  const effort = asString(record["effort"]);
  if (effort !== null) into.effort = effort;

  if (record["type"] === "permission-mode") {
    const mode = asString(record["permissionMode"]);
    if (mode !== null) into.permissionMode = mode;
  }

  const message = record["message"];
  if (typeof message === "object" && message !== null && "model" in message) {
    const model = asString((message as { model?: unknown }).model);
    // "<synthetic>" is Claude Code's own placeholder, not a model you can pass
    if (model !== null && model !== "<synthetic>") into.model = model;
  }
}

/** Read the last chunk of a file as text, discarding a partial leading line. */
async function readTail(path: string, bytes: number): Promise<string | null> {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return null;
  }
  if (size === 0) return null;
  const start = Math.max(0, size - bytes);
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
}

/**
 * Settings for a session, or nulls when they cannot be determined.
 *
 * The tail is tried first because these marker rows are written per prompt and
 * a transcript can be hundreds of megabytes - a full scan at kill time, with a
 * limit already at 99%, is exactly the wrong moment to be slow. A full scan
 * only happens when the tail came up short.
 */
export async function readSessionSettings(sessionId: string): Promise<SessionSettings> {
  const path = await findSessionFile(sessionId);
  if (path === null) return NO_SETTINGS;

  const found: Collected = { model: null, permissionMode: null, effort: null };
  const tail = await readTail(path, TAIL_BYTES);
  if (tail !== null) {
    for (const line of tail.split("\n")) if (line !== "") collect(found, line);
  }
  if (found.model !== null && found.permissionMode !== null) return found;

  try {
    for await (const line of readLines(path)) if (line !== "") collect(found, line);
  } catch {
    // the transcript vanished mid-read; whatever the tail gave us still stands
  }
  return found;
}

/**
 * Flags that reproduce those settings on a resumed session. Unknown values are
 * omitted rather than guessed, so the session falls back to the default.
 */
export function resumeArgs(settings: SessionSettings): string[] {
  const args: string[] = [];
  if (settings.model !== null) args.push("--model", settings.model);
  if (settings.effort !== null) args.push("--effort", settings.effort);
  if (settings.permissionMode !== null) {
    args.push("--permission-mode", settings.permissionMode);
  }
  return args;
}
