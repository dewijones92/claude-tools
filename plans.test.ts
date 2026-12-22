/**
 * Reconstructing the plan a session finished with.
 *
 * ExitPlanMode only snapshots the plan file at the moment plan mode ends, and
 * sessions keep editing that file afterwards - one real session rewrote it from
 * 13,770 to 6,793 characters later on, so the snapshot was a stale plan. These
 * cover the fold: writes replace, edits patch, failures are ignored, and the
 * full body is anchored to the last call that touched the plan so it prints
 * below every earlier mention rather than above them.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { findSessionPlans } from "./src/plans.ts";

const root = mkdtempSync(join(tmpdir(), "plans-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const PLAN = "/home/user/.claude/plans/jazzy-juggling-lemon.md";

type Row = Readonly<Record<string, unknown>>;

let file = 0;
function transcript(rows: readonly Row[]): string {
  mkdirSync(root, { recursive: true });
  const path = join(root, `t${file++}.jsonl`);
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  return path;
}

function call(id: string, name: string, input: Row): Row {
  return {
    type: "assistant",
    message: { id: `msg_${id}`, content: [{ type: "tool_use", id, name, input }] },
  };
}

function result(id: string, content: string, isError = false): Row {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
  };
}

test("a later write to the plan file supersedes the ExitPlanMode snapshot", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "first plan" }),
    result("t1", "written"),
    call("t2", "ExitPlanMode", { plan: "first plan", planFilePath: PLAN }),
    result("t2", "approved"),
    call("t3", "Write", { file_path: PLAN, content: "REVISED plan with the real detail" }),
    result("t3", "written"),
  ]);
  const plans = await findSessionPlans(path);

  assert.equal(plans.length, 1);
  const plan = plans[0];
  assert.ok(plan !== undefined);
  assert.equal(plan.content, "REVISED plan with the real detail");
  assert.equal(plan.file, PLAN);
  assert.equal(plan.revisions, 2);
  // anchored to the last call that changed it, so it prints after the snapshot
  assert.equal(plan.anchorToolUseId, "t3");
  assert.equal(plan.unappliedEdits, 0);
});

test("edits after the last write are replayed onto it", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "step one\nstep two\nstep three" }),
    result("t1", "written"),
    call("t2", "Edit", { file_path: PLAN, old_string: "step two", new_string: "step two (revised)" }),
    result("t2", "updated"),
    call("t3", "Edit", { file_path: PLAN, old_string: "step three", new_string: "step three (done)" }),
    result("t3", "updated"),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.content, "step one\nstep two (revised)\nstep three (done)");
  assert.equal(plan.revisions, 3);
  assert.equal(plan.anchorToolUseId, "t3");
});

test("a MultiEdit applies every one of its edits", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "alpha beta gamma" }),
    result("t1", "written"),
    call("t2", "MultiEdit", {
      file_path: PLAN,
      edits: [
        { old_string: "alpha", new_string: "ALPHA" },
        { old_string: "gamma", new_string: "GAMMA" },
      ],
    }),
    result("t2", "updated"),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.content, "ALPHA beta GAMMA");
});

test("a rejected or failed call never changed the plan", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "the good plan" }),
    result("t1", "written"),
    call("t2", "Write", { file_path: PLAN, content: "the plan the user rejected" }),
    result("t2", "The user doesn't want to proceed with this tool use", true),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.content, "the good plan");
  assert.equal(plan.revisions, 1);
  assert.equal(plan.anchorToolUseId, "t1");
});

test("an edit whose target text is absent is reported, not silently dropped", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "content as written" }),
    result("t1", "written"),
    call("t2", "Edit", { file_path: PLAN, old_string: "text that is not there", new_string: "x" }),
    result("t2", "updated"),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.content, "content as written");
  assert.equal(plan.unappliedEdits, 1);
  // the anchor stays put: nothing actually changed at t2
  assert.equal(plan.anchorToolUseId, "t1");
});

test("an identical later snapshot moves the anchor without counting as a revision", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "settled plan" }),
    result("t1", "written"),
    call("t2", "ExitPlanMode", { plan: "settled plan", planFilePath: PLAN }),
    result("t2", "approved"),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.revisions, 1);
  assert.equal(plan.anchorToolUseId, "t2", "the body belongs at the last mention, not the first");
});

test("reading the plan file is not a revision", async () => {
  const path = transcript([
    call("t1", "Read", { file_path: PLAN }),
    result("t1", "1\tsome plan text"),
  ]);
  assert.deepEqual(await findSessionPlans(path), []);
});

test("a plan written with no ExitPlanMode at all is still found", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "a plan nobody exited plan mode for" }),
    result("t1", "written"),
  ]);
  const plan = (await findSessionPlans(path))[0];

  assert.ok(plan !== undefined);
  assert.equal(plan.content, "a plan nobody exited plan mode for");
});

test("two separate plan files are tracked independently", async () => {
  const other = "/home/user/.claude/plans/quizzical-sprouting-waffle.md";
  const path = transcript([
    call("t1", "Write", { file_path: PLAN, content: "plan A" }),
    result("t1", "written"),
    call("t2", "Write", { file_path: other, content: "plan B" }),
    result("t2", "written"),
    call("t3", "Edit", { file_path: PLAN, old_string: "plan A", new_string: "plan A v2" }),
    result("t3", "updated"),
  ]);
  const plans = await findSessionPlans(path);

  assert.equal(plans.length, 2);
  assert.equal(plans.find((plan) => plan.file === PLAN)?.content, "plan A v2");
  assert.equal(plans.find((plan) => plan.file === other)?.content, "plan B");
});

test("a file outside the plans directory is not a plan", async () => {
  const path = transcript([
    call("t1", "Write", { file_path: "/home/user/code/thing/README.md", content: "not a plan" }),
    result("t1", "written"),
  ]);
  assert.deepEqual(await findSessionPlans(path), []);
});
