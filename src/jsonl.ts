/**
 * Reading Claude Code's JSONL transcripts. Every consumer in this folder goes
 * through here, so the "stream a transcript line by line" mechanics exist in
 * exactly one place. Knows nothing about what the lines mean.
 */

import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

import { isRecord } from "./json-values.ts";

/** Stream a transcript's raw lines. Single lines can be megabytes, so callers filter before parsing. */
export async function* readLines(path: string): AsyncGenerator<string> {
  const lines = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) yield line;
}

/** Parse one transcript line; null when blank or malformed (a half-written last line is normal). */
export function parseRecord(line: string): Record<string, unknown> | null {
  if (line.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(parsed) ? parsed : null;
}
