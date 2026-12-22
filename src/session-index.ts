/**
 * The session list behind the transcript picker: one SessionMeta per
 * transcript under ~/.claude/projects, newest conversation first.
 *
 * Scanning is the expensive part - the corpus runs to ~1GB across hundreds of
 * files, and a single row can be megabytes - so this module is built around
 * two rules. First, decide from the raw line text (substring tests) and only
 * pay for JSON.parse on small rows that actually carry what's still missing.
 * Second, cache each file's result against its size+mtime, so an unchanged
 * transcript is never read twice.
 *
 * "Last chatted to" is the file's mtime rather than a parsed timestamp: it is
 * exactly the last append, and it costs a stat instead of a full read.
 */

import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { sanitiseLine } from "./format.ts";
import { writeJsonAtomic } from "./fs.ts";
import { parseRecord, readLines } from "./jsonl.ts";
import { asNumber, asString, isRecord } from "./json-values.ts";
import { cachePath, PROJECTS_DIR } from "./paths.ts";
import { planFileOf } from "./plans.ts";
import { standardApiPricing } from "./pricing.ts";
import { findSubagents } from "./subagents.ts";
import { extractEvent } from "./transcript.ts";
import type { SessionMeta } from "./types.ts";

const INDEX_PATH = cachePath("session-index.json");
/** Bumped whenever a scan starts recording something new, to invalidate old entries. */
const INDEX_VERSION = 6;

/** Tools that change a file, counted together as "edits". */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);


/** "claude-opus-5" / "claude-3-5-sonnet-20241022" -> "opus-5" / "3-5-sonnet". */
function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/** Rows above this are never JSON.parsed during a scan - a tool result can be tens of MB. */
const PARSE_LIMIT_BYTES = 128 * 1024;
/** Concurrent file scans. Beyond this the disk, not the CPU, is the limit. */
const SCAN_CONCURRENCY = 8;
const TITLE_CHARS = 90;

interface IndexEntry {
  readonly bytes: number;
  readonly mtimeMs: number;
  readonly meta: SessionMeta;
}

/**
 * Pull a short string value out of a raw line without parsing it. Only safe
 * for values that cannot themselves contain a quote (model ids, versions).
 */
function rawValue(line: string, key: string): string | null {
  const needle = `"${key}":"`;
  const at = line.lastIndexOf(needle);
  if (at === -1) return null;
  const start = at + needle.length;
  const end = line.indexOf('"', start);
  return end === -1 || end === start ? null : line.slice(start, end);
}

/** The text of a user row, whether its content is a bare string or a block array. */
function userText(record: Record<string, unknown>): string | null {
  const message = record["message"];
  if (!isRecord(message)) return null;
  const content = message["content"];
  if (typeof content === "string") return asString(content);
  if (!Array.isArray(content)) return null;
  for (const block of content as unknown[]) {
    if (isRecord(block) && block["type"] === "text") {
      const text = asString(block["text"]);
      if (text !== null) return text;
    }
  }
  return null;
}

function firstLineOf(text: string, limit: number): string {
  const collapsed = sanitiseLine(text.replace(/\s+/g, " ")).trim();
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`;
}

/**
 * A row is a real user turn when it is not a tool result, not injected meta,
 * and not the echo of a slash command. `promptSource` would be the obvious
 * discriminator but older transcripts don't carry it.
 */
function isRealPrompt(line: string): boolean {
  return (
    !line.includes('"toolUseResult"') &&
    !line.includes('"isMeta":true') &&
    !line.includes("<command-name>") &&
    !line.includes("<local-command-stdout>") &&
    !line.includes("<command-message>")
  );
}

async function scanTranscript(
  path: string,
  project: string,
  bytes: number,
  mtimeMs: number,
): Promise<SessionMeta> {
  let cwd: string | null = null;
  let gitBranch: string | null = null;
  let version: string | null = null;
  let firstAt: string | null = null;
  let generatedTitle: string | null = null;
  let firstPrompt: string | null = null;
  let model: string | null = null;
  let lastPrompt: string | null = null;
  let prompts = 0;
  let assistantRows = 0;
  let toolCalls = 0;
  let edits = 0;
  let errors = 0;
  let interrupts = 0;
  let compactions = 0;
  let totalTokens = 0;
  let costUsd = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  let hasPlan = false;
  let needHeader = true;
  const models: string[] = [];
  const toolCounts: Record<string, number> = {};
  const seenMessages = new Set<string>();
  const seenToolIds = new Set<string>();

  for await (const line of readLines(path)) {
    if (line.length === 0) continue;

    if (line.includes('"type":"assistant"')) {
      assistantRows++;
      // parse rows that carry usage or a tool call - between them that is
      // essentially every assistant row, and one parse yields tokens, cost and
      // the row's tool_use blocks. Keyed on both, not just usage: a row with a
      // tool call but no usage would otherwise lose its tool name entirely.
      const record =
        line.includes('"usage"') || line.includes('"type":"tool_use"')
          ? parseRecord(line)
          : null;
      if (record === null) {
        if (line.includes('"type":"tool_use"')) {
          toolCalls++;
          if (line.includes('"name":"ExitPlanMode"')) hasPlan = true;
        }
        const seen = rawValue(line, "model");
        if (seen !== null && seen !== "<synthetic>") model = seen;
      } else {
        const event = extractEvent(record);
        // the same API message is written once per streamed block; usage repeats
        if (event !== null && (event.dedupKey === null || !seenMessages.has(event.dedupKey))) {
          if (event.dedupKey !== null) seenMessages.add(event.dedupKey);
          const tokens = event.input + event.output + event.cacheWrite + event.cacheRead;
          totalTokens += tokens;
          const cost = standardApiPricing.costOf(event);
          if (cost === null) {
            unpricedTokens += tokens;
          } else {
            costUsd += cost;
            pricedTokens += tokens;
          }
          const short = shortModel(event.model);
          if (!models.includes(short)) models.push(short);
          model = event.model;
        }
        const message = record["message"];
        const content = isRecord(message) ? message["content"] : null;
        if (Array.isArray(content)) {
          for (const block of content as unknown[]) {
            if (!isRecord(block) || block["type"] !== "tool_use") continue;
            const id = asString(block["id"]);
            if (id !== null) {
              if (seenToolIds.has(id)) continue;
              seenToolIds.add(id);
            }
            const name = asString(block["name"]) ?? "tool";
            toolCalls++;
            toolCounts[name] = (toolCounts[name] ?? 0) + 1;
            if (EDIT_TOOLS.has(name)) edits++;
            if (name === "ExitPlanMode") hasPlan = true;
            else if (EDIT_TOOLS.has(name)) {
              // writing a plan file is a plan even with no ExitPlanMode call,
              // and this flag gates the (whole-file) plan reconstruction
              const input = block["input"];
              if (isRecord(input) && planFileOf(input) !== null) hasPlan = true;
            }
          }
        }
      }
    } else if (line.includes('"type":"user"')) {
      if (line.includes('"is_error":true')) errors++;
      if (line.includes("Request interrupted by user")) interrupts++;
      if (isRealPrompt(line)) {
        prompts++;
        if (line.length < PARSE_LIMIT_BYTES) {
          const record = parseRecord(line);
          const text = record === null ? null : userText(record);
          if (text !== null) {
            const trimmed = firstLineOf(text, TITLE_CHARS);
            firstPrompt ??= trimmed;
            lastPrompt = trimmed;
          }
        }
      }
    } else if (line.includes('"subtype":"compact_boundary"')) {
      compactions++;
      continue;
    } else if (line.includes('"type":"ai-title"')) {
      const record = parseRecord(line);
      // later rows supersede earlier ones - Claude Code retitles on resume
      const title = record === null ? null : asString(record["aiTitle"]);
      if (title !== null) generatedTitle = firstLineOf(title, TITLE_CHARS);
      continue;
    }

    if (needHeader && line.includes('"cwd":"') && line.length < PARSE_LIMIT_BYTES) {
      const record = parseRecord(line);
      if (record !== null) {
        cwd = asString(record["cwd"]);
        gitBranch = asString(record["gitBranch"]);
        version = asString(record["version"]);
        firstAt = asString(record["timestamp"]);
        needHeader = false;
      }
    }
  }

  const startedAt = firstAt === null ? null : Date.parse(firstAt);
  const durationMinutes =
    startedAt === null || Number.isNaN(startedAt)
      ? null
      : Math.max(0, Math.round((mtimeMs - startedAt) / 60_000));

  return {
    sessionId: basename(path, ".jsonl"),
    path,
    project,
    cwd,
    gitBranch,
    version,
    title: generatedTitle ?? firstPrompt ?? "(no prompts)",
    titleIsGenerated: generatedTitle !== null,
    model,
    models,
    firstAt,
    lastAt: new Date(mtimeMs).toISOString(),
    durationMinutes,
    bytes,
    prompts,
    assistantRows,
    toolCalls,
    toolCounts,
    edits,
    errors,
    interrupts,
    compactions,
    totalTokens,
    // a floor is only worth showing when most of the tokens were priceable;
    // otherwise "$0.00" would read as free when it really means unknown
    costUsd: unpricedTokens > pricedTokens ? null : Math.round(costUsd * 100) / 100,
    costIsPartial: unpricedTokens > 0,
    lastPrompt,
    hasPlan,
    subagents: findSubagents(path).length,
  };
}

interface Candidate {
  readonly path: string;
  readonly project: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

/** Every transcript under projectsDir, with the stat data the cache is keyed on. */
function findTranscripts(projectsDir: string): Candidate[] {
  const found: Candidate[] = [];
  let projects: readonly string[];
  try {
    projects = readdirSync(projectsDir);
  } catch {
    return found;
  }
  for (const project of projects) {
    let files: readonly string[];
    try {
      files = readdirSync(join(projectsDir, project));
    } catch {
      continue; // not a directory, or unreadable
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(projectsDir, project, file);
      try {
        const stat = statSync(path);
        found.push({ path, project, bytes: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        continue; // vanished between readdir and stat
      }
    }
  }
  return found;
}

function isSessionMeta(value: unknown): value is SessionMeta {
  return (
    isRecord(value) &&
    typeof value["sessionId"] === "string" &&
    typeof value["path"] === "string" &&
    typeof value["title"] === "string" &&
    typeof value["lastAt"] === "string" &&
    typeof value["bytes"] === "number" &&
    typeof value["costIsPartial"] === "boolean" &&
    typeof value["toolCounts"] === "object"
  );
}

async function loadIndex(): Promise<Map<string, IndexEntry>> {
  const cached = new Map<string, IndexEntry>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(INDEX_PATH, "utf8"));
  } catch {
    return cached; // no cache yet, or unreadable/corrupt - rebuild
  }
  if (!isRecord(parsed) || asNumber(parsed["version"]) !== INDEX_VERSION) return cached;
  const entries = parsed["entries"];
  if (!isRecord(entries)) return cached;
  for (const [path, entry] of Object.entries(entries)) {
    if (!isRecord(entry) || !isSessionMeta(entry["meta"])) continue;
    cached.set(path, {
      bytes: asNumber(entry["bytes"]),
      mtimeMs: asNumber(entry["mtimeMs"]),
      meta: entry["meta"],
    });
  }
  return cached;
}

async function saveIndex(entries: Map<string, IndexEntry>): Promise<void> {
  try {
    await writeJsonAtomic(INDEX_PATH, {
      version: INDEX_VERSION,
      entries: Object.fromEntries(entries),
    });
  } catch {
    // an unwritable cache only costs time on the next run
  }
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface ListOptions {
  /** Reuse (and update) the on-disk index. False forces a full rescan. */
  readonly useCache?: boolean;
  /** Include sessions with no real conversation in them. */
  readonly includeEmpty?: boolean;
  /** Called once before scanning when files actually need reading, so callers can say so. */
  readonly onScanStart?: (files: number, bytes: number) => void;
  readonly projectsDir?: string;
}

/** Every session, most recently chatted to first. */
export async function listSessions(
  options: ListOptions = {},
): Promise<SessionMeta[]> {
  const projectsDir = options.projectsDir ?? PROJECTS_DIR;
  const useCache = options.useCache !== false;
  const candidates = findTranscripts(projectsDir);
  const cached = useCache ? await loadIndex() : new Map<string, IndexEntry>();

  const stale = candidates.filter((candidate) => {
    const hit = cached.get(candidate.path);
    return (
      hit?.bytes !== candidate.bytes ||
      hit.mtimeMs !== candidate.mtimeMs
    );
  });
  if (stale.length > 0 && options.onScanStart !== undefined) {
    options.onScanStart(
      stale.length,
      stale.reduce((total, candidate) => total + candidate.bytes, 0),
    );
  }

  const scanned = await mapLimit(stale, SCAN_CONCURRENCY, async (candidate) => ({
    candidate,
    // Claude Code prunes transcripts, and a scan of hundreds of files takes
    // long enough for one to vanish between the listing and the read. Losing
    // that session from the picker is fine; failing the whole listing is not.
    meta: await scanTranscript(
      candidate.path,
      candidate.project,
      candidate.bytes,
      candidate.mtimeMs,
    ).catch(() => null),
  }));
  for (const { candidate, meta } of scanned) {
    if (meta === null) continue;
    cached.set(candidate.path, {
      bytes: candidate.bytes,
      mtimeMs: candidate.mtimeMs,
      meta,
    });
  }

  // rebuilt from the current file list, so entries for deleted transcripts drop out
  const fresh = new Map<string, IndexEntry>();
  const sessions: SessionMeta[] = [];
  for (const candidate of candidates) {
    const entry = cached.get(candidate.path);
    if (entry === undefined) continue;
    fresh.set(candidate.path, entry);
    const { prompts, assistantRows } = entry.meta;
    if (options.includeEmpty === true || prompts > 0 || assistantRows > 0) {
      sessions.push(entry.meta);
    }
  }
  if (useCache && scanned.length > 0) await saveIndex(fresh);

  sessions.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  return sessions;
}

/** One session's metadata by transcript path - served from the index when it's current. */
export async function sessionAt(path: string): Promise<SessionMeta> {
  let bytes = 0;
  let mtimeMs = 0;
  try {
    const stat = statSync(path);
    bytes = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    // fall through to a scan, which will fail with a readable error
  }
  const hit = (await loadIndex()).get(path);
  if (hit?.bytes === bytes && hit.mtimeMs === mtimeMs) {
    return hit.meta;
  }
  return await scanTranscript(path, basename(dirname(path)), bytes, mtimeMs);
}
