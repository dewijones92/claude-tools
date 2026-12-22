/**
 * Recovering the settings a session was running with.
 *
 * Its own file because paths.ts resolves the home directory at IMPORT time,
 * and src/log.ts pulls it in transitively - so HOME has to be set before any
 * of it loads, which means every import here is dynamic.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "session-settings-"));
process.env["HOME"] = root;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const { NO_SETTINGS, readSessionSettings, resumeArgs } = await import("./src/session-settings.ts");

function seedSession(sessionId: string, rows: readonly unknown[]): void {
  const project = join(root, ".claude", "projects", "-fake-project");
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, `${sessionId}.jsonl`),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
}

test("a resumed session is given back the settings it died with", async () => {
  // Without this, `claude --bg --resume` starts from your defaults: verified on
  // 2026-08-08, an agent on haiku + bypassPermissions came back as opus with
  // permissionMode "auto" - able to block on a prompt with nobody watching.
  const sessionId = "11111111-2222-3333-4444-555555555555";
  seedSession(sessionId, [
    { type: "permission-mode", permissionMode: "bypassPermissions" },
    { type: "assistant", effort: "low", message: { model: "claude-haiku-4-5" } },
    // a later synthetic row must not overwrite the real model
    { type: "assistant", message: { model: "<synthetic>" } },
  ]);

  const settings = await readSessionSettings(sessionId);
  assert.equal(settings.permissionMode, "bypassPermissions");
  assert.equal(settings.model, "claude-haiku-4-5");
  assert.equal(settings.effort, "low");
  assert.deepEqual(resumeArgs(settings), [
    "--model",
    "claude-haiku-4-5",
    "--effort",
    "low",
    "--permission-mode",
    "bypassPermissions",
  ]);
});

test("the settings a session ENDED with win over earlier ones", async () => {
  const sessionId = "22222222-2222-3333-4444-555555555555";
  seedSession(sessionId, [
    { type: "permission-mode", permissionMode: "auto" },
    { type: "assistant", effort: "low", message: { model: "claude-haiku-4-5" } },
    { type: "permission-mode", permissionMode: "bypassPermissions" },
    { type: "assistant", effort: "high", message: { model: "claude-opus-5" } },
  ]);
  const settings = await readSessionSettings(sessionId);
  assert.equal(settings.permissionMode, "bypassPermissions");
  assert.equal(settings.model, "claude-opus-5");
  assert.equal(settings.effort, "high");
});

test("settings that cannot be determined are omitted, never guessed", async () => {
  assert.deepEqual(resumeArgs(NO_SETTINGS), [], "no flags means inherit the default");
  assert.deepEqual(await readSessionSettings("no-such-session-id"), NO_SETTINGS);
  assert.deepEqual(resumeArgs({ model: "m", permissionMode: null, effort: null }), ["--model", "m"]);
});

test("a transcript with no settings rows yields nulls rather than junk", async () => {
  const sessionId = "33333333-2222-3333-4444-555555555555";
  seedSession(sessionId, [{ type: "user", message: { content: "hello" } }, "not json"]);
  assert.deepEqual(await readSessionSettings(sessionId), NO_SETTINGS);
});
