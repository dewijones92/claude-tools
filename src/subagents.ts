/**
 * Subagent sidecars. A session's subagent conversations are not in its main
 * transcript - Claude Code writes each one to
 * <project>/<sessionId>/subagents/agent-<id>.jsonl, alongside a .meta.json
 * naming the agent type, its task, and the toolUseId of the call that spawned
 * it. That id is the join key: it lets a renderer drop each subagent's
 * conversation in at exactly the tool call that started it.
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { asString, isRecord } from "./json-values.ts";

export interface Subagent {
  readonly path: string;
  /** tool_use id of the Agent call that spawned it, when the sidecar records one. */
  readonly toolUseId: string | null;
  readonly agentType: string | null;
  readonly description: string | null;
  readonly stoppedByUser: boolean;
}

/** Where a session's subagent sidecars live, given its transcript path. */
function subagentDir(transcriptPath: string): string {
  return join(dirname(transcriptPath), basename(transcriptPath, ".jsonl"), "subagents");
}

function readMeta(jsonlPath: string): Omit<Subagent, "path"> {
  const empty = {
    toolUseId: null,
    agentType: null,
    description: null,
    stoppedByUser: false,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(`${jsonlPath.slice(0, -".jsonl".length)}.meta.json`, "utf8"));
  } catch {
    return empty; // sidecar without metadata: still renderable, just unattributed
  }
  if (!isRecord(parsed)) return empty;
  return {
    toolUseId: asString(parsed["toolUseId"]),
    agentType: asString(parsed["agentType"]),
    description: asString(parsed["description"]),
    stoppedByUser: parsed["stoppedByUser"] === true,
  };
}

/** Every subagent conversation belonging to the session at transcriptPath. */
export function findSubagents(transcriptPath: string): Subagent[] {
  const dir = subagentDir(transcriptPath);
  let files: readonly string[];
  try {
    files = readdirSync(dir);
  } catch {
    return []; // the usual case: the session ran no subagents
  }
  return files
    .filter((file) => file.endsWith(".jsonl"))
    .sort()
    .map((file) => {
      const path = join(dir, file);
      return { path, ...readMeta(path) };
    });
}
