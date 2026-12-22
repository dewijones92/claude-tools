/**
 * Unit layer for the kill/restore loop: the decisions, in isolation, with no
 * processes and no network.
 *
 * The loop's correctness is almost entirely in when it declines to act -
 * restoring into a limit that is still high, acting on a stale reading, or
 * retrying a poisoned entry forever are the failures that would matter - so
 * that is what these cover.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cacheRoot = mkdtempSync(join(tmpdir(), "restore-unit-"));
process.env["XDG_CACHE_HOME"] = cacheRoot;
process.env["CLAUDE_TOOLS_LOG_PATH"] = join(cacheRoot, "test-log.jsonl");
process.env["CLAUDE_TOOLS_LOG_LEVEL"] = "error";

// paths.ts resolves its cache root at import time, so the env above must be
// set before any of these imports run
const { createLogger } = await import("./src/log.ts");
const { decideRestore, runRestores } = await import("./src/restore.ts");
const { KILL_THRESHOLD_PERCENT, RESUME_THRESHOLD_PERCENT } = await import("./src/thresholds.ts");
const {
  EMPTY_MANIFEST,
  MAX_ATTEMPTS,
  RESTORE_CAP,
  RESTORE_DISABLED_PATH,
  enqueueKilled,
  readManifest,
  rollWindow,
  writeManifest,
} = await import("./src/restore-manifest.ts");
const { secondsUntilReset } = await import("./src/reset-timer.ts");
const { NO_SETTINGS } = await import("./src/session-settings.ts");
const { decideEscalation, PREFER_KILL_PATH } = await import("./src/freeze.ts");
const { parseResumedAgentId } = await import("./src/agents.ts");

const log = createLogger("test");

process.on("exit", () => rmSync(cacheRoot, { recursive: true, force: true }));

const base = {
  pending: 1,
  highestPercent: 10,
  stale: false,
  restoresThisWindow: 0,
};

test("nothing queued is a reason, not silence", () => {
  const decision = decideRestore({ ...base, pending: 0 });
  assert.equal(decision.act, false);
  assert.match(decision.reason, /nothing queued/);
});

test("a healthy tick with a queued agent restores", () => {
  assert.equal(decideRestore(base).act, true);
});

test("restoring waits for a margin below the kill line, not merely under it", () => {
  // 94% is under the 99% kill threshold but still above the resume line
  const decision = decideRestore({ ...base, highestPercent: 94 });
  assert.equal(decision.act, false);
  assert.match(decision.reason, /94% still >= 90%/);
  assert.equal(decideRestore({ ...base, highestPercent: RESUME_THRESHOLD_PERCENT - 1 }).act, true);
});

test("the resume threshold sits below the kill threshold", () => {
  // the whole point of the gap: restoring at the kill line would be undone on
  // the next tick, so the pair must stay ordered however either is retuned
  assert.ok(RESUME_THRESHOLD_PERCENT < KILL_THRESHOLD_PERCENT);
});

test("a stale reading never triggers a restore", () => {
  const decision = decideRestore({ ...base, stale: true });
  assert.equal(decision.act, false);
  assert.match(decision.reason, /stale/);
});

test("a missing percentage is not treated as zero", () => {
  const decision = decideRestore({ ...base, highestPercent: null });
  assert.equal(decision.act, false);
  assert.match(decision.reason, /no usable limit reading/);
});

test("the per-window cap stops a runaway loop", () => {
  const decision = decideRestore({ ...base, restoresThisWindow: RESTORE_CAP });
  assert.equal(decision.act, false);
  assert.match(decision.reason, /cap/);
});

test("the kill-switch file stops the loop without uninstalling anything", () => {
  mkdirSync(join(cacheRoot, "claude-usage"), { recursive: true });
  writeFileSync(RESTORE_DISABLED_PATH, "");
  try {
    const decision = decideRestore(base);
    assert.equal(decision.act, false);
    assert.match(decision.reason, /kill-switch/);
  } finally {
    rmSync(RESTORE_DISABLED_PATH, { force: true });
  }
  assert.equal(decideRestore(base).act, true, "deleting the file re-enables the loop");
});

test("the cap resets when the limit window rolls over, so the loop is not permanent", () => {
  const spent = { ...EMPTY_MANIFEST, windowKey: "window-a", restoresThisWindow: RESTORE_CAP };
  assert.equal(rollWindow(spent, "window-a").restoresThisWindow, RESTORE_CAP);
  assert.equal(rollWindow(spent, "window-b").restoresThisWindow, 0);
});

test("a re-killed agent is queued once and keeps its failure count", () => {
  const first = enqueueKilled(
    EMPTY_MANIFEST,
    [{ sessionId: "s1", cwd: "/tmp", id: "a", name: "task", breached: ["weekly"], settings: NO_SETTINGS }],
    "2026-08-08T00:00:00.000Z",
  );
  const withAttempts = {
    ...first,
    pending: first.pending.map((entry) => ({ ...entry, attempts: 2 })),
  };
  const second = enqueueKilled(
    withAttempts,
    [{ sessionId: "s1", cwd: "/tmp", id: "a", name: "task", breached: ["weekly"], settings: NO_SETTINGS }],
    "2026-08-08T01:00:00.000Z",
  );
  assert.equal(second.pending.length, 1);
  assert.equal(second.pending[0]?.attempts, 2);
  assert.equal(second.pending[0]?.killedAt, "2026-08-08T01:00:00.000Z");
});

test("the manifest survives a round-trip through disk", async () => {
  const manifest = enqueueKilled(
    EMPTY_MANIFEST,
    [{ sessionId: "abc", cwd: "/home/user/code", id: "ab", name: "long task", breached: ["w"], settings: NO_SETTINGS }],
    "2026-08-08T00:00:00.000Z",
  );
  await writeManifest(manifest);
  const read = await readManifest(log);
  assert.equal(read.pending.length, 1);
  assert.equal(read.pending[0]?.cwd, "/home/user/code");
  await writeManifest(EMPTY_MANIFEST);
});

test("a corrupt manifest reports itself rather than pretending to be empty", async () => {
  const { manifestPath } = await import("./src/restore-manifest.ts");
  writeFileSync(manifestPath(), "{not json");
  const errors: string[] = [];
  const capturing = {
    ...log,
    error: (event: string) => errors.push(event),
  };
  const read = await readManifest(capturing);
  assert.equal(read.pending.length, 0);
  assert.deepEqual(errors, ["manifest.corrupt"]);
  rmSync(manifestPath(), { force: true });
});

test("a persistently failing agent is dropped instead of blocking the queue forever", async () => {
  // CLAUDE_CLI_BIN points at a command that always fails, so every resume errors
  process.env["CLAUDE_CLI_BIN"] = "/bin/false";
  const queued = enqueueKilled(
    EMPTY_MANIFEST,
    [{ sessionId: "doomed", cwd: tmpdir(), id: null, name: "n", breached: [], settings: NO_SETTINGS }],
    new Date().toISOString(),
  );
  const manifest = { ...queued, pending: queued.pending.map((e) => ({ ...e, attempts: MAX_ATTEMPTS - 1 })) };
  const result = await runRestores(log, manifest, { dryRun: false });
  assert.equal(result.restored.length, 0);
  assert.equal(result.dropped.length, 1);
  assert.equal(result.manifest.pending.length, 0, "a dropped entry does not stay queued");
  delete process.env["CLAUDE_CLI_BIN"];
});

test("a first failure is retried rather than dropped", async () => {
  process.env["CLAUDE_CLI_BIN"] = "/bin/false";
  const queued = enqueueKilled(
    EMPTY_MANIFEST,
    [{ sessionId: "flaky", cwd: tmpdir(), id: null, name: "n", breached: [], settings: NO_SETTINGS }],
    new Date().toISOString(),
  );
  const result = await runRestores(log, queued, { dryRun: false });
  assert.equal(result.failed.length, 1);
  assert.equal(result.manifest.pending.length, 1);
  assert.equal(result.manifest.pending[0]?.attempts, 1);
  assert.equal(result.manifest.cycles, 0, "a failed round is not a completed cycle");
  delete process.env["CLAUDE_CLI_BIN"];
});

test("a dry run reports what it would do and changes nothing", async () => {
  const queued = enqueueKilled(
    EMPTY_MANIFEST,
    [{ sessionId: "s", cwd: tmpdir(), id: null, name: "n", breached: [], settings: NO_SETTINGS }],
    new Date().toISOString(),
  );
  const result = await runRestores(log, queued, { dryRun: true });
  assert.equal(result.restored.length, 1);
  assert.equal(result.manifest.history.length, 0, "a dry run writes no history");
});

test("the reset one-shot is scheduled after the reset, never before it", () => {
  const now = Date.parse("2026-08-08T06:00:00.000Z");
  const seconds = secondsUntilReset(["2026-08-08T06:10:00.000Z"], now);
  assert.equal(seconds, 600 + 60);
});

test("the earliest future reset wins, and past ones are ignored", () => {
  const now = Date.parse("2026-08-08T06:00:00.000Z");
  const seconds = secondsUntilReset(
    ["2026-08-09T06:00:00.000Z", "2026-08-08T05:00:00.000Z", "2026-08-08T06:05:00.000Z", null],
    now,
  );
  assert.equal(seconds, 300 + 60);
});

test("no future reset means nothing to arm", () => {
  const now = Date.parse("2026-08-08T06:00:00.000Z");
  assert.equal(secondsUntilReset([null, "2026-08-08T05:00:00.000Z"], now), null);
});

test("the forked agent id is read back out of the CLI's confirmation", () => {
  assert.equal(parseResumedAgentId("Starting background service…\nbackgrounded · 8c044e50\n"), "8c044e50");
  assert.equal(parseResumedAgentId("no id here"), null);
});

test("nothing is ever killed by default - every breach freezes", () => {
  const decision = decideEscalation();
  assert.equal(decision.escalate, false);
  assert.match(decision.reason, /pausing unconditionally/);
});

test("killing happens only when explicitly opted into on disk", () => {
  mkdirSync(join(cacheRoot, "claude-usage"), { recursive: true });
  writeFileSync(PREFER_KILL_PATH, "");
  try {
    const decision = decideEscalation();
    assert.equal(decision.escalate, true);
    assert.match(decision.reason, /kill requested by/);
  } finally {
    rmSync(PREFER_KILL_PATH, { force: true });
  }
  assert.equal(decideEscalation().escalate, false, "removing the file restores freeze-only");
});
