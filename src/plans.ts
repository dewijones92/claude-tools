/**
 * What the plan actually said, by the end of the session.
 *
 * A plan is a file under ~/.claude/plans/, and ExitPlanMode only captures a
 * snapshot of it at the moment plan mode was left. Sessions then keep editing
 * that file - one session here rewrote it from 13,770 to 6,793 characters long
 * after exiting plan mode, so the ExitPlanMode snapshot was a stale plan that
 * no longer matched what the session worked from.
 *
 * Reading the file from disk would be the obvious fix and is wrong: plan files
 * outlive and are shared between sessions (one is referenced by six of them,
 * another was modified two hours after its session ended, a third has been
 * deleted). Disk tells you what the plan says *now*, not what this session saw.
 *
 * So the final content is rebuilt from the transcript alone: start at the last
 * full write, replay the edits that followed, and report anything that could
 * not be applied rather than quietly showing a half-updated plan.
 */

import { parseRecord, readLines } from "./jsonl.ts";
import { asString, isRecord } from "./json-values.ts";

/** Plans live here; a write to this directory is a plan revision. */
const PLAN_DIR = "/.claude/plans/";

const WRITE_TOOLS = new Set(["Write", "NotebookEdit"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit"]);

export interface SessionPlan {
  /** The plan file this belongs to. */
  readonly file: string;
  /** Final content within this session, after replaying revisions. */
  readonly content: string;
  /** How many times the plan changed (the first write counts as one). */
  readonly revisions: number;
  /** Edits whose target text was not found, so the content may lag reality. */
  readonly unappliedEdits: number;
  /**
   * tool_use id of the last call that changed this plan. The full body is
   * printed there - chronologically where the plan reached its final form.
   */
  readonly anchorToolUseId: string | null;
}

interface Mutation {
  readonly toolUseId: string | null;
  readonly file: string;
  readonly kind: "write" | "edit" | "snapshot";
  /** Whole new content, for a write or an ExitPlanMode snapshot. */
  readonly content: string | null;
  readonly edits: readonly { readonly from: string; readonly to: string }[];
}

/** The plan file a tool call targets, or null when it targets something else. */
export function planFileOf(input: Record<string, unknown>): string | null {
  for (const key of ["file_path", "path", "planFilePath", "notebook_path"]) {
    const value = asString(input[key]);
    if (value?.includes(PLAN_DIR) === true) return value;
  }
  return null;
}

function editsOf(input: Record<string, unknown>): { from: string; to: string }[] {
  const single = asString(input["old_string"]);
  if (single !== null) {
    return [{ from: single, to: asString(input["new_string"]) ?? "" }];
  }
  const many = input["edits"];
  if (!Array.isArray(many)) return [];
  const collected: { from: string; to: string }[] = [];
  for (const edit of many as unknown[]) {
    if (!isRecord(edit)) continue;
    const from = asString(edit["old_string"]);
    if (from !== null) collected.push({ from, to: asString(edit["new_string"]) ?? "" });
  }
  return collected;
}

function mutationFrom(block: Record<string, unknown>): Mutation | null {
  const name = asString(block["name"]);
  const input = block["input"];
  if (name === null || !isRecord(input)) return null;
  const toolUseId = asString(block["id"]);

  if (name === "ExitPlanMode") {
    // the snapshot's own file, when it names one; otherwise a synthetic key so
    // a plan captured without a path still gets tracked
    const file = planFileOf(input) ?? "(plan)";
    return { toolUseId, file, kind: "snapshot", content: asString(input["plan"]) ?? "", edits: [] };
  }

  const file = planFileOf(input);
  if (file === null) return null;
  if (WRITE_TOOLS.has(name)) {
    const content = asString(input["content"]) ?? asString(input["new_source"]);
    if (content === null) return null;
    return { toolUseId, file, kind: "write", content, edits: [] };
  }
  if (EDIT_TOOLS.has(name)) {
    const edits = editsOf(input);
    if (edits.length === 0) return null;
    return { toolUseId, file, kind: "edit", content: null, edits };
  }
  return null; // a Read of the plan file changes nothing
}

/**
 * Every plan in the session, with its final content. Cheap despite reading the
 * whole transcript: only the handful of lines mentioning the plans directory or
 * ExitPlanMode are parsed.
 */
export async function findSessionPlans(path: string): Promise<SessionPlan[]> {
  const mutations: Mutation[] = [];
  const failed = new Set<string>();

  for await (const line of readLines(path)) {
    const mentionsPlan = line.includes(PLAN_DIR) || line.includes("ExitPlanMode");
    const mentionsFailure = line.includes('"is_error":true');
    if (!mentionsPlan && !mentionsFailure) continue;
    const record = parseRecord(line);
    if (record === null) continue;
    const message = record["message"];
    if (!isRecord(message)) continue;
    const content = message["content"];
    if (!Array.isArray(content)) continue;

    for (const block of content as unknown[]) {
      if (!isRecord(block)) continue;
      // a rejected or failed call never changed the plan
      if (block["type"] === "tool_result" && block["is_error"] === true) {
        const id = asString(block["tool_use_id"]);
        if (id !== null) failed.add(id);
        continue;
      }
      if (block["type"] !== "tool_use" || !mentionsPlan) continue;
      const mutation = mutationFrom(block);
      if (mutation !== null) mutations.push(mutation);
    }
  }

  const byFile = new Map<string, SessionPlan>();
  for (const mutation of mutations) {
    if (mutation.toolUseId !== null && failed.has(mutation.toolUseId)) continue;
    const current = byFile.get(mutation.file);

    if (mutation.kind === "edit") {
      if (current === undefined) continue; // an edit with nothing to edit yet
      let content = current.content;
      let unapplied = current.unappliedEdits;
      let applied = false;
      for (const edit of mutation.edits) {
        if (edit.from !== "" && content.includes(edit.from)) {
          content = content.replace(edit.from, edit.to);
          applied = true;
        } else {
          unapplied++;
        }
      }
      byFile.set(mutation.file, {
        file: current.file,
        content,
        revisions: current.revisions + (applied ? 1 : 0),
        unappliedEdits: unapplied,
        anchorToolUseId: applied ? mutation.toolUseId : current.anchorToolUseId,
      });
      continue;
    }

    // a snapshot that just restates what we already have is not a revision,
    // but it IS still the latest point the plan was in force - so the anchor
    // moves forward regardless, keeping the body below every earlier mention
    const content = mutation.content ?? "";
    const unchanged = current?.content === content;
    byFile.set(mutation.file, {
      file: mutation.file,
      content,
      revisions: (current?.revisions ?? 0) + (unchanged ? 0 : 1),
      unappliedEdits: current?.unappliedEdits ?? 0,
      anchorToolUseId: mutation.toolUseId,
    });
  }

  return [...byFile.values()].filter((plan) => plan.content.trim() !== "");
}
