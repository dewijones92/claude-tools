/**
 * The shared utilities the tools were each reimplementing, plus regressions for
 * the bugs that duplication was hiding.
 *
 * Each of these had four to six copies before, and only one copy of the
 * subprocess runner decoded its output correctly - which is exactly how a
 * corrupted-unicode bug survives review.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonFile, readJsonOrReason, writeJsonAtomic } from "./src/fs.ts";
import { previewCommandFor } from "./src/fzf.ts";
import { failureDetail, runCommand } from "./src/process.ts";
import { earliestReset, secondsUntilReset } from "./src/reset-timer.ts";

const root = mkdtempSync(join(tmpdir(), "shared-test-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

test("a command's output is decoded by the stream, not per chunk", async () => {
  // a multi-byte character landing on a 64KiB chunk boundary is corrupted by
  // Buffer.toString() per chunk; enough repetitions guarantee we cross one
  const unit = "café ☕ 日本語 ";
  const payload = unit.repeat(20_000);
  const result = await runCommand(process.execPath, [
    "-e",
    `process.stdout.write(${JSON.stringify(unit)}.repeat(20000))`,
  ]);
  assert.equal(result.ok, true, result.stderr);
  assert.ok(!result.stdout.includes("�"), "no replacement characters");
  assert.equal(result.stdout, payload);
});

test("a command that cannot start is a result, not a throw", async () => {
  const result = await runCommand("definitely-not-a-real-binary-xyz", []);
  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.match(result.error ?? "", /ENOENT/);
  assert.match(failureDetail(result), /ENOENT/);
});

test("a non-zero exit is not ok, and reports its status", async () => {
  const result = await runCommand("/bin/false", []);
  assert.equal(result.ok, false);
  assert.equal(result.code, 1);
  assert.equal(result.error, null);
  assert.match(failureDetail(result), /exit 1/);
});

test("a hanging command is killed at the timeout rather than waited on forever", async () => {
  const started = Date.now();
  const result = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    timeoutMs: 1_000,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /timed out/);
  assert.ok(Date.now() - started < 20_000, "returned promptly");
});

test("stdin is delivered and closed", async () => {
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { stdin: "hello ☕" },
  );
  assert.equal(result.stdout, "hello ☕");
});

test("a JSON file is replaced atomically and reads back", async () => {
  const path = join(root, "nested", "state.json");
  await writeJsonAtomic(path, { a: 1, b: "two" });
  assert.deepEqual(await readJsonFile(path), { a: 1, b: "two" });
  await writeJsonAtomic(path, { a: 2 });
  assert.deepEqual(await readJsonFile(path), { a: 2 });
  assert.ok(!readFileSync(path, "utf8").includes("\n"), "compact by default");
});

test("pretty writing is opt-in, for files a human reads", async () => {
  const path = join(root, "pretty.json");
  await writeJsonAtomic(path, { a: 1 }, { pretty: true });
  assert.ok(readFileSync(path, "utf8").includes("\n"));
});

test("missing and corrupt are distinguishable, which the manifest depends on", async () => {
  const missing = await readJsonOrReason(join(root, "nope.json"));
  assert.equal(missing.reason, "missing");

  const corrupt = join(root, "corrupt.json");
  writeFileSync(corrupt, "{not json");
  const read = await readJsonOrReason(corrupt);
  assert.equal(read.reason, "corrupt");
  assert.notEqual(read.error, null);

  // the convenience wrapper flattens both to null on purpose
  assert.equal(await readJsonFile(corrupt), null);
});

test("reset times are ordered by parsed time, never as strings", () => {
  // the same instant in three ISO spellings the API might use; sorted as text
  // the offset form would come last despite being earliest
  const earliest = earliestReset([
    "2026-08-08T12:00:00.000Z",
    "2026-08-08T06:00:00Z",
    "2026-08-08T09:00:00.000+00:00",
  ]);
  assert.equal(earliest?.iso, "2026-08-08T06:00:00Z");
});

test("an unparsable or absent reset time is skipped, not treated as zero", () => {
  const earliest = earliestReset([null, "not a date", "2026-08-08T06:00:00Z"]);
  assert.equal(earliest?.iso, "2026-08-08T06:00:00Z");
  assert.equal(earliestReset([null, "not a date"]), null);
});

test("the reset one-shot still lands after the reset", () => {
  const now = Date.parse("2026-08-08T06:00:00.000Z");
  assert.equal(secondsUntilReset(["2026-08-08T06:10:00.000Z"], now), 660);
});

test("fzf's preview field is quoted, so a path with a space survives sh -c", () => {
  const command = previewCommandFor("/usr/bin/node", "/home/user/tool.ts");
  assert.match(command, /--preview "\{1\}"/);
  // the shape sh -c receives for a spaced path must stay one argument
  assert.ok(!command.includes('--preview {1}'), "bare {1} would word-split");
});


test("JSONL history appends without rewriting, and survives a torn line", async () => {
  const { appendJsonl, readJsonl } = await import("./src/fs.ts");
  const path = join(root, "history", "events.jsonl");
  await appendJsonl(path, { a: 1 });
  await appendJsonl(path, { a: 2 });
  assert.deepEqual(await readJsonl(path), [{ a: 1 }, { a: 2 }]);

  // a crash mid-append leaves a partial final line; earlier records must survive
  writeFileSync(path, `${readFileSync(path, "utf8")}{"a":3`, { flag: "w" });
  assert.deepEqual(await readJsonl(path), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(await readJsonl(join(root, "nothing-here.jsonl")), []);
});

test("an episode reads back as a verdict, not raw records", async () => {
  const { summariseEpisodes } = await import("./src/pause-episode.ts");
  const lines = summariseEpisodes([
    {
      at: "2026-08-08T11:08:21.000Z",
      event: "paused",
      episode: "ep-1",
      breached: ["weekly all models at 96%"],
      sessions: [
        {
          pid: 42,
          cgroup: "/scope",
          kind: "interactive",
          sessionId: "abc",
          name: "thing-ed",
          cwd: "/home/user/code/thing",
        },
      ],
      verification: [
        { cgroup: "/scope", readBack: "1", ok: true, detail: "freeze=1, no CPU used over 400ms" },
      ],
    },
    { at: "2026-08-08T11:09:21.000Z", event: "released", episode: "ep-1", heldMs: 60_000 },
  ]).join("\n");

  assert.match(lines, /VERIFIED paused/);
  assert.match(lines, /released, held 1m/);
  assert.match(lines, /thing-ed/, "names the session, not just a pid");
  assert.match(lines, /no CPU used/, "carries the evidence");
});

test("an unverified pause is called out, not glossed over", async () => {
  const { summariseEpisodes } = await import("./src/pause-episode.ts");
  const lines = summariseEpisodes([
    {
      at: "2026-08-08T11:08:21.000Z",
      event: "paused",
      episode: "ep-2",
      sessions: [],
      // the write returned but the cgroup kept burning CPU: the exact failure
      // a "wrote 1, logged success" implementation would report as fine
      verification: [
        { cgroup: "/scope", readBack: "1", ok: false, detail: "freeze=1, STILL BURNING CPU" },
      ],
    },
  ]).join("\n");
  assert.match(lines, /NOT VERIFIED/);
  assert.match(lines, /FAIL freeze=1, STILL BURNING CPU/);
});

test("an episode with no release yet says so", async () => {
  const { summariseEpisodes } = await import("./src/pause-episode.ts");
  const lines = summariseEpisodes([
    { at: "2026-08-08T11:08:21.000Z", event: "paused", episode: "ep-3", sessions: [] },
  ]).join("\n");
  assert.match(lines, /not yet released/);
});
