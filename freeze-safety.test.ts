import assert from "node:assert/strict";
import test from "node:test";

import { scopeBlockers, scopeIsSafe } from "./src/freeze.ts";
import { isClaudeSession } from "./src/kill-claude.ts";

test("administrative Claude commands are not session targets", () => {
  assert.equal(isClaudeSession("claude", ["claude", "plugin", "marketplace", "update"]), false);
  assert.equal(isClaudeSession("claude", ["claude", "agents", "--json"]), false);
  assert.equal(isClaudeSession("claude", ["claude", "plugin", "eval", "."]), true);
  assert.equal(isClaudeSession("claude", ["claude", "--resume", "123"]), true);
  assert.equal(isClaudeSession("2.1.207", ["/home/user/.local/share/claude/versions/2.1.207", "-p", "hello"]), true);
});

test("Claude is recognised by the program it runs, whatever it is called", () => {
  assert.equal(isClaudeSession("claude.exe", ["claude.exe", "-p", "hello"]), true);
  assert.equal(isClaudeSession("renamed", ["renamed", "-p"], "/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"), true);
  assert.equal(isClaudeSession("renamed", ["renamed"], "/usr/local/bin/claude (deleted)"), true);
  assert.equal(isClaudeSession("vim", ["vim", "claude.exe"], "/usr/bin/vim"), false);
  assert.equal(isClaudeSession("claude", ["claude", "--version"], "/usr/local/bin/claude"), false);
});

test("a scope shared with Codex is never safe to freeze", () => {
  const processes = [
    { pid: 1, ppid: 0, comm: "bash" },
    { pid: 2, ppid: 1, comm: "codex" },
    { pid: 3, ppid: 2, comm: "claude" },
  ];
  assert.equal(scopeIsSafe(processes, [3]), false);
});

test("an isolated Claude session and its children are safe to freeze", () => {
  const processes = [
    { pid: 1, ppid: 0, comm: "bash" },
    { pid: 2, ppid: 1, comm: "claude" },
    { pid: 3, ppid: 2, comm: "bash" },
    { pid: 4, ppid: 3, comm: "node" },
  ];
  assert.equal(scopeIsSafe(processes, [2]), true);
  assert.equal(scopeIsSafe([], []), false);
  assert.equal(scopeIsSafe(processes, [99]), false);
});

test("a session's own reparented tool processes do not block freezing", () => {
  const processes = [
    { pid: 1, ppid: 0, comm: "bash" },
    { pid: 2, ppid: 1, comm: "claude" },
    { pid: 5, ppid: 1, comm: "python3" },
    { pid: 6, ppid: 77, comm: "ng serve" },
    { pid: 7, ppid: 77, comm: "brave" },
    { pid: 8, ppid: 77, comm: "dotnet" },
  ];
  assert.equal(scopeIsSafe(processes, [2]), true);
  assert.deepEqual(scopeBlockers(processes, [2]), []);
});

test("another agent CLI that is not the session's own child blocks freezing", () => {
  const sibling = [
    { pid: 1, ppid: 0, comm: "bash" },
    { pid: 2, ppid: 1, comm: "claude" },
    { pid: 5, ppid: 1, comm: "codex" },
  ];
  assert.equal(scopeIsSafe(sibling, [2]), false);
  assert.deepEqual(scopeBlockers(sibling, [2]).map((entry) => entry.pid), [5]);
});

test("an agent CLI the session itself launched does not block freezing", () => {
  const child = [
    { pid: 1, ppid: 0, comm: "bash" },
    { pid: 2, ppid: 1, comm: "claude" },
    { pid: 3, ppid: 2, comm: "bash" },
    { pid: 4, ppid: 3, comm: "codex" },
  ];
  assert.equal(scopeIsSafe(child, [2]), true);
});

test("a target that has already exited leaves nothing to freeze", () => {
  assert.equal(scopeIsSafe([{ pid: 1, ppid: 0, comm: "bash" }], [2]), false);
});
