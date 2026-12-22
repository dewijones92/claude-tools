/**
 * Transcript scanning: streams Claude Code's JSONL session transcripts and
 * yields normalized UsageEvents. Owns everything transcript-shaped - the
 * line format, deduplication of rewritten messages, and synthetic entries.
 * Knows nothing about pricing or aggregation.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";

import { tokenCount } from "./brands.ts";
import { parseRecord, readLines } from "./jsonl.ts";
import { asNumber, asString, isRecord } from "./json-values.ts";
import type { UsageEvent } from "./types.ts";

export type TranscriptItem =
  | { readonly kind: "usage"; readonly project: string; readonly event: UsageEvent }
  | { readonly kind: "tool-call"; readonly name: string; readonly timestamp: Date | null };

function parseTimestamp(parsed: Record<string, unknown>): Date | null {
  const raw = asString(parsed["timestamp"]);
  if (raw === null) return null;
  const candidate = new Date(raw);
  return Number.isNaN(candidate.getTime()) ? null : candidate;
}

/** Narrow one parsed JSONL line to a UsageEvent, or null if not an assistant usage entry. */
export function extractEvent(parsed: unknown): UsageEvent | null {
  if (!isRecord(parsed) || parsed["type"] !== "assistant") return null;
  const message = parsed["message"];
  if (!isRecord(message)) return null;
  const usage = message["usage"];
  if (!isRecord(usage)) return null;

  const model = asString(message["model"]) ?? "unknown";
  if (model === "<synthetic>") return null;

  const cacheWrite = asNumber(usage["cache_creation_input_tokens"]);
  const cacheCreation = usage["cache_creation"];
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  if (isRecord(cacheCreation)) {
    cacheWrite5m = asNumber(cacheCreation["ephemeral_5m_input_tokens"]);
    cacheWrite1h = asNumber(cacheCreation["ephemeral_1h_input_tokens"]);
  }
  if (cacheWrite5m + cacheWrite1h !== cacheWrite) {
    // breakdown missing or inconsistent; assume the cheaper 5m tier
    cacheWrite5m = cacheWrite;
    cacheWrite1h = 0;
  }

  const messageId = asString(message["id"]);
  const requestId = asString(parsed["requestId"]);
  const dedupKey =
    messageId !== null || requestId !== null
      ? `${messageId}|${requestId}`
      : null;

  return {
    model,
    input: tokenCount(asNumber(usage["input_tokens"])),
    output: tokenCount(asNumber(usage["output_tokens"])),
    cacheWrite: tokenCount(cacheWrite),
    cacheWrite5m: tokenCount(cacheWrite5m),
    cacheWrite1h: tokenCount(cacheWrite1h),
    cacheRead: tokenCount(asNumber(usage["cache_read_input_tokens"])),
    dedupKey,
    sessionId: asString(parsed["sessionId"]),
    timestamp: parseTimestamp(parsed),
  };
}

/**
 * Yield the row's tool_use blocks. The same message is written as several
 * rows (one per streamed content block, same message.id), so tool calls are
 * deduplicated by their own toolu_ block id - NOT by message id, which would
 * drop blocks that arrive on later rows of the same message.
 */
function* extractToolCalls(
  parsed: Record<string, unknown>,
  seenToolIds: Set<string>,
): Generator<TranscriptItem> {
  if (parsed["type"] !== "assistant") return;
  const message = parsed["message"];
  if (!isRecord(message)) return;
  const content = message["content"];
  if (!Array.isArray(content)) return;
  const timestamp = parseTimestamp(parsed);
  for (const block of content as unknown[]) {
    if (!isRecord(block) || block["type"] !== "tool_use") continue;
    const name = asString(block["name"]);
    if (name === null) continue;
    const blockId = asString(block["id"]);
    if (blockId !== null) {
      if (seenToolIds.has(blockId)) continue;
      seenToolIds.add(blockId);
    }
    yield { kind: "tool-call", name, timestamp };
  }
}

async function* itemsFromFile(
  path: string,
  project: string,
  seenMessages: Set<string>,
  seenToolIds: Set<string>,
): AsyncGenerator<TranscriptItem> {
  for await (const line of readLines(path)) {
    // cheap pre-filter before paying for JSON.parse on every line
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;

    const parsed = parseRecord(line);
    if (parsed === null) continue;

    yield* extractToolCalls(parsed, seenToolIds);

    const event = extractEvent(parsed);
    if (event === null) continue;

    // the same API message can be written to the transcript more than once
    // (streaming updates, resumed sessions); usage repeats on every copy
    if (event.dedupKey !== null) {
      if (seenMessages.has(event.dedupKey)) continue;
      seenMessages.add(event.dedupKey);
    }

    yield { kind: "usage", project, event };
  }
}

/** Stream deduplicated usage events and tool calls from every transcript under projectsDir. */
export async function* scanTranscripts(
  projectsDir: string,
): AsyncGenerator<TranscriptItem> {
  const seenMessages = new Set<string>();
  const seenToolIds = new Set<string>();
  for (const project of readdirSync(projectsDir)) {
    let files: readonly string[];
    try {
      files = readdirSync(join(projectsDir, project));
    } catch {
      continue; // not a directory, or unreadable
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      yield* itemsFromFile(join(projectsDir, project, file), project, seenMessages, seenToolIds);
    }
  }
}
