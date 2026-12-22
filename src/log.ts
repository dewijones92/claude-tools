/**
 * One structured log for every tool in this folder.
 *
 * These tools mostly run unattended - a systemd oneshot every five minutes, a
 * one-shot armed at a reset boundary - so an unlogged decision is an
 * unanswerable question after the fact. Every notable branch records what it
 * decided AND why, including the decisions to do nothing, because a silent
 * tick and a broken tick look identical from the outside.
 *
 * Two sinks, always both:
 *  - a rolling JSONL file (machine-readable history, survives the process);
 *  - a human line on STDERR - never stdout, because claude-usage.ts emits JSON
 *    on stdout and a stray log line would corrupt it for any consumer.
 *
 * Writes are synchronous and best-effort: logging must never throw into, or
 * reorder, the caller's control flow.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { cachePath } from "./paths.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Structured detail attached to an entry; kept JSON-serializable by construction. */
export type LogFields = Record<string, unknown>;

export interface LogEntry {
  readonly ts: string;
  readonly level: LogLevel;
  readonly tool: string;
  readonly event: string;
  readonly msg: string;
  readonly data: LogFields;
}

/** Rotate at this size so an unattended loop cannot fill the disk. */
const MAX_BYTES = 4 * 1024 * 1024;

function logPath(): string {
  return process.env["CLAUDE_TOOLS_LOG_PATH"] ?? cachePath("tools-log.jsonl");
}

function minLevel(): number {
  const configured = process.env["CLAUDE_TOOLS_LOG_LEVEL"]?.toLowerCase();
  if (configured !== undefined && configured in LEVEL_ORDER) {
    return LEVEL_ORDER[configured as LogLevel];
  }
  return LEVEL_ORDER.debug;
}

/** Keep exactly one previous generation - enough to span a rotation boundary. */
function rotateIfNeeded(path: string): void {
  try {
    if (statSync(path).size < MAX_BYTES) return;
    renameSync(path, `${path}.1`);
  } catch {
    // no file yet, or rotation lost a race with another tool - either is fine
  }
}

function writeEntry(entry: LogEntry): void {
  const path = logPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    rotateIfNeeded(path);
    appendFileSync(path, `${JSON.stringify(entry)}\n`);
  } catch {
    // a full disk or a read-only cache must not take the tool down with it
  }
}

/** "06:41:31 info  monitor kill.armed limit breached weekly_all=96 pid=560148" */
function humanLine(entry: LogEntry): string {
  const clock = entry.ts.slice(11, 19);
  const pairs = Object.entries(entry.data)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ");
  const level = entry.level.padEnd(5);
  return `${clock} ${level} ${entry.tool} ${entry.event} ${entry.msg}${pairs === "" ? "" : ` ${pairs}`}`;
}

export interface Logger {
  debug(event: string, msg: string, data?: LogFields): void;
  info(event: string, msg: string, data?: LogFields): void;
  warn(event: string, msg: string, data?: LogFields): void;
  error(event: string, msg: string, data?: LogFields): void;
  /** A logger with extra fields merged into every entry (e.g. one agent's ids). */
  child(fields: LogFields): Logger;
}

function emit(
  tool: string,
  bound: LogFields,
  level: LogLevel,
  event: string,
  msg: string,
  data: LogFields | undefined,
): void {
  if (LEVEL_ORDER[level] < minLevel()) return;
  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    tool,
    event,
    msg,
    data: { ...bound, ...data },
  };
  writeEntry(entry);
  process.stderr.write(`${humanLine(entry)}\n`);
}

function build(tool: string, bound: LogFields): Logger {
  return {
    debug: (event, msg, data) => emit(tool, bound, "debug", event, msg, data),
    info: (event, msg, data) => emit(tool, bound, "info", event, msg, data),
    warn: (event, msg, data) => emit(tool, bound, "warn", event, msg, data),
    error: (event, msg, data) => emit(tool, bound, "error", event, msg, data),
    child: (fields) => build(tool, { ...bound, ...fields }),
  };
}

export function createLogger(tool: string, fields: LogFields = {}): Logger {
  return build(tool, fields);
}

/** Most recent entries, newest last; used by the --status view. */
export function readRecentLog(limit: number): LogEntry[] {
  const path = logPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const entries: LogEntry[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      entries.push(JSON.parse(line) as LogEntry);
    } catch {
      // a torn final line from a concurrent append - skip it, don't fail the view
    }
  }
  return entries.slice(-limit);
}

export { humanLine as formatLogLine };
