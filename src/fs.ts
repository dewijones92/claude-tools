/**
 * Reading and writing the small JSON files these tools keep in the cache.
 *
 * Both halves existed in four to six copies. The write half matters most: a
 * tick can be killed at any moment (that is rather the point of this codebase),
 * and a half-written state file read back as garbage would silently rebaseline
 * the monitor or lose the restore queue. Writing to a pid-suffixed temporary
 * and renaming makes the replacement atomic, so a reader sees either the whole
 * old file or the whole new one.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Replace a JSON file atomically, creating its directory if needed. */
export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: { readonly pretty?: boolean } = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const text = options.pretty === true ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

/**
 * Parse a JSON file, or null when it is missing or unparsable.
 *
 * The two cases are deliberately merged: every caller here treats "no file
 * yet" and "the file is corrupt" the same way - fall back to a default. A
 * caller that needs to tell them apart (the restore manifest does, because a
 * corrupt one means a queued agent was silently forgotten) should use
 * readJsonOrReason instead.
 */
export async function readJsonFile(path: string): Promise<unknown> {
  const result = await readJsonOrReason(path);
  return result.value;
}

export interface JsonReadResult {
  readonly value: unknown;
  /** "missing" | "corrupt" | null when it parsed. */
  readonly reason: "missing" | "corrupt" | null;
  readonly error: string | null;
}

export async function readJsonOrReason(path: string): Promise<JsonReadResult> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { value: null, reason: "missing", error: null };
  }
  try {
    return { value: JSON.parse(raw), reason: null, error: null };
  } catch (error) {
    return { value: null, reason: "corrupt", error: String(error) };
  }
}

/**
 * Append one JSON record as a line. Used for append-only histories where the
 * whole point is that earlier entries are never rewritten - an episode record
 * you go back and read months later to answer "did it actually work?".
 */
export async function appendJsonl(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(value)}\n`);
}

/** Every parsable record in a JSONL file, oldest first. Missing file = []. */
export async function readJsonl(path: string): Promise<unknown[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const rows: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a torn final line from a concurrent append - skip, never fail the read
    }
  }
  return rows;
}
