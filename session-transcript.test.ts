/**
 * Session indexing and transcript rendering, against synthetic transcripts.
 *
 * The fixtures reproduce the transcript shapes that actually caused trouble:
 * one row per streamed content block, tool results as separate user rows,
 * slash-command echoes that must not count as prompts, subagent conversations
 * in sidecar files, and captured binary output whose NUL bytes used to
 * truncate the clipboard. HOME and XDG_CACHE_HOME are set before importing the
 * modules, which resolve both paths at load time.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "session-transcript-test-"));
process.env["HOME"] = root;
process.env["XDG_CACHE_HOME"] = join(root, "cache");
after(() => rmSync(root, { recursive: true, force: true }));

const PROJECTS = join(root, "projects");
const PROJECT = "-home-user-code-thing";

const { listSessions, sessionAt } = await import("./src/session-index.ts");
const { renderTranscript, DEFAULT_RENDER, transcriptFilename } = await import(
  "./src/session-render.ts"
);

type Row = Readonly<Record<string, unknown>>;

function row(extra: Row): Row {
  return {
    cwd: "/home/user/code/thing",
    gitBranch: "feature/x",
    version: "2.1.220",
    timestamp: "2026-07-28T06:30:00.000Z",
    ...extra,
  };
}

function userPrompt(text: string): Row {
  return row({ type: "user", message: { role: "user", content: text } });
}

/** Real assistant rows carry usage on every streamed copy, so fixtures do too. */
function assistant(id: string, block: unknown): Row {
  return row({
    type: "assistant",
    requestId: `req_${id}`,
    message: {
      id,
      model: "claude-opus-5",
      content: [block],
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 1000,
      },
    },
  });
}

function toolResult(id: string, content: string): Row {
  return row({
    type: "user",
    toolUseResult: { stdout: content },
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
  });
}

/** Write a transcript and return its path, pinning mtime so cache keys are predictable. */
function writeTranscript(sessionId: string, rows: readonly Row[], mtime = 1_700_000_000): string {
  mkdirSync(join(PROJECTS, PROJECT), { recursive: true });
  const path = join(PROJECTS, PROJECT, `${sessionId}.jsonl`);
  writeFileSync(path, `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  utimesSync(path, mtime, mtime);
  return path;
}

function writeSubagent(
  sessionId: string,
  agentId: string,
  meta: Row,
  rows: readonly Row[],
): void {
  const dir = join(PROJECTS, PROJECT, sessionId, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `agent-${agentId}.jsonl`),
    `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  writeFileSync(join(dir, `agent-${agentId}.meta.json`), JSON.stringify(meta));
}

const BASIC = [
  { type: "mode", mode: "normal", sessionId: "s1" },
  userPrompt("<command-name>/model</command-name><command-args>opus</command-args>"),
  row({ type: "user", isMeta: true, message: { role: "user", content: "injected context" } }),
  userPrompt("first real prompt"),
  assistant("msg_1", { type: "text", text: "thinking about it" }),
  assistant("msg_1", { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls", description: "list" } }),
  toolResult("toolu_1", "a\nb\nc\nd\ne"),
  userPrompt("second real prompt"),
  { type: "ai-title", aiTitle: "Generated session title", sessionId: "s1" },
] as const;

test("the index counts real prompts only, and prefers Claude Code's own title", async () => {
  writeTranscript("s1", BASIC);
  const sessions = await listSessions({ projectsDir: PROJECTS, useCache: false });

  assert.equal(sessions.length, 1);
  const session = sessions[0];
  assert.ok(session !== undefined);
  assert.equal(session.sessionId, "s1");
  assert.equal(session.title, "Generated session title");
  assert.equal(session.titleIsGenerated, true);
  // the slash-command echo and the isMeta row are not user turns
  assert.equal(session.prompts, 2);
  assert.equal(session.toolCalls, 1);
  assert.equal(session.cwd, "/home/user/code/thing");
  assert.equal(session.gitBranch, "feature/x");
  assert.equal(session.version, "2.1.220");
  assert.equal(session.model, "claude-opus-5");
  assert.equal(session.subagents, 0);
  assert.equal(session.hasPlan, false);
});

test("the index summarises what happened: tools, edits, errors, interrupts, compactions", async () => {
  writeTranscript("summary", [
    ...BASIC,
    assistant("msg_e", { type: "tool_use", id: "toolu_e", name: "Edit", input: { file_path: "a.ts" } }),
    assistant("msg_w", { type: "tool_use", id: "toolu_w", name: "Write", input: { file_path: "b.ts" } }),
    row({
      type: "user",
      toolUseResult: { stdout: "" },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_e", content: "nope", is_error: true }],
      },
    }),
    userPrompt("[Request interrupted by user]"),
    row({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" }),
  ]);
  const sessions = await listSessions({ projectsDir: PROJECTS, useCache: false });
  const session = sessions.find((candidate) => candidate.sessionId === "summary");

  assert.ok(session !== undefined);
  assert.equal(session.edits, 2);
  assert.equal(session.errors, 1);
  assert.equal(session.interrupts, 1);
  assert.equal(session.compactions, 1);
  assert.deepEqual(session.toolCounts, { Bash: 1, Edit: 1, Write: 1 });
  assert.deepEqual(session.models, ["opus-5"]);
  assert.equal(session.firstAt, "2026-07-28T06:30:00.000Z");
  assert.ok(session.durationMinutes !== null && session.durationMinutes >= 0);
  assert.ok(session.totalTokens > 0, "usage rows should contribute tokens");
  assert.equal(session.costIsPartial, true);
  // opus-5 has no pricing entry, so a cost would be a fiction rather than a zero
  assert.equal(session.costUsd, null);
  assert.equal(session.lastPrompt, "[Request interrupted by user]");
});

test("without an ai-title row the first real prompt becomes the title", async () => {
  writeTranscript("s2", BASIC.filter((entry) => entry.type !== "ai-title"));
  const sessions = await listSessions({ projectsDir: PROJECTS, useCache: false });
  const session = sessions.find((candidate) => candidate.sessionId === "s2");

  assert.ok(session !== undefined);
  assert.equal(session.title, "first real prompt");
  assert.equal(session.titleIsGenerated, false);
});

test("sessions come back newest-chatted-to first", async () => {
  writeTranscript("older", BASIC, 1_700_000_000);
  writeTranscript("newer", BASIC, 1_800_000_000);
  const sessions = await listSessions({ projectsDir: PROJECTS, useCache: false });
  const order = sessions.map((session) => session.sessionId);

  assert.ok(order.indexOf("newer") < order.indexOf("older"));
});

test("an unchanged transcript is served from the cache; a changed one is rescanned", async () => {
  const path = writeTranscript("cached", BASIC, 1_700_000_100);
  const first = await listSessions({ projectsDir: PROJECTS });
  assert.equal(
    first.find((session) => session.sessionId === "cached")?.title,
    "Generated session title",
  );

  // rewrite the title but restore size and mtime: the cache must not notice
  const sameSize = [...BASIC.slice(0, -1), { type: "ai-title", aiTitle: "Generated session titlz", sessionId: "s1" }];
  writeTranscript("cached", sameSize, 1_700_000_100);
  const stale = await listSessions({ projectsDir: PROJECTS });
  assert.equal(
    stale.find((session) => session.sessionId === "cached")?.title,
    "Generated session title",
    "same size and mtime must reuse the cached entry",
  );

  // a different mtime invalidates it
  utimesSync(path, 1_800_000_200, 1_800_000_200);
  const fresh = await listSessions({ projectsDir: PROJECTS });
  assert.equal(
    fresh.find((session) => session.sessionId === "cached")?.title,
    "Generated session titlz",
  );
});

test("a rendered transcript is /export-shaped: one line per call, collapsed results", async () => {
  const rows = [
    ...BASIC,
    assistant("msg_2", {
      type: "tool_use",
      id: "toolu_plan",
      name: "ExitPlanMode",
      input: { plan: "# The plan\n\n1. do it" },
    }),
    assistant("msg_3", { type: "tool_use", id: "toolu_big", name: "Bash", input: { command: "seq 100" } }),
    toolResult("toolu_big", Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n")),
  ];
  writeTranscript("render", rows);
  const meta = await sessionAt(join(PROJECTS, PROJECT, "render.jsonl"));
  const markdown = await renderTranscript(meta, { ...DEFAULT_RENDER, toolLines: 10 });

  assert.match(markdown, /# Generated session title/);
  // prompts are quoted, replies and calls are bulleted, results hang off them
  assert.match(markdown, /^> first real prompt$/m);
  assert.match(markdown, /^⏺ thinking about it$/m);
  assert.match(markdown, /^⏺ Bash\(ls\)$/m);
  assert.match(markdown, /^  ⎿ {2}line 0$/m);
  // slash commands render as the command that was typed
  assert.match(markdown, /^> \/model opus$/m);
  // a tool call is one line: no pretty-printed JSON input, which was the bulk
  assert.doesNotMatch(markdown, /"command":/);
  // the result collapses and says how much it dropped
  assert.doesNotMatch(markdown, /line 50/);
  assert.match(markdown, /… \+90 lines/);
  // the plan is the exception: never collapsed
  assert.match(markdown, /^⏺ PLAN$/m);
  assert.match(markdown, /^ {2}# The plan$/m);
  assert.match(markdown, /^ {2}1\. do it$/m);
});

test("control characters are stripped, so a NUL in captured output cannot truncate the clipboard", async () => {
  writeTranscript("binary", [
    ...BASIC,
    assistant("msg_b", { type: "tool_use", id: "toolu_bin", name: "Bash", input: { command: "cat /bin/ls" } }),
    toolResult("toolu_bin", "before\u0000\u0001after\u001b[1mbold\u001b[0m"),
  ]);
  const meta = await sessionAt(join(PROJECTS, PROJECT, "binary.jsonl"));
  const markdown = await renderTranscript(meta);

  assert.doesNotMatch(markdown, /\u0000/);
  assert.doesNotMatch(markdown, /\u001b/);
  assert.match(markdown, /beforeafter/);
  assert.match(markdown, /bold/);
});

test("subagent conversations are inlined at the call that spawned them", async () => {
  writeTranscript("withagent", [
    ...BASIC,
    assistant("msg_a", {
      type: "tool_use",
      id: "toolu_agent",
      name: "Agent",
      input: { description: "go and look", prompt: "look at the thing" },
    }),
    toolResult("toolu_agent", "the subagent reported back"),
  ]);
  writeSubagent(
    "withagent",
    "aaa111",
    { agentType: "general-purpose", description: "go and look", toolUseId: "toolu_agent", spawnDepth: 1 },
    [userPrompt("you are a subagent"), assistant("msg_sub", { type: "text", text: "subagent finding" })],
  );

  const meta = await sessionAt(join(PROJECTS, PROJECT, "withagent.jsonl"));
  assert.equal(meta.subagents, 1);
  // off by default, matching /export
  assert.doesNotMatch(await renderTranscript(meta), /subagent finding/);
  const markdown = await renderTranscript(meta, { ...DEFAULT_RENDER, includeSubagents: true });

  assert.match(markdown, /⏺ subagent: general-purpose - go and look/);
  assert.match(markdown, /subagent finding/);
  assert.match(markdown, /⏺ end of subagent/);
  // nested, i.e. after its spawning call and before the result that followed
  assert.ok(markdown.indexOf("go and look") < markdown.indexOf("subagent finding"));
  assert.ok(
    markdown.indexOf("subagent finding") < markdown.indexOf("the subagent reported back"),
  );
});

test("a sidecar with no matching tool call is still rendered rather than dropped", async () => {
  writeTranscript("orphan", BASIC);
  writeSubagent(
    "orphan",
    "bbb222",
    { agentType: "Explore", description: "orphaned", toolUseId: "toolu_missing", spawnDepth: 1 },
    [assistant("msg_orphan", { type: "text", text: "orphan finding" })],
  );

  const meta = await sessionAt(join(PROJECTS, PROJECT, "orphan.jsonl"));
  const markdown = await renderTranscript(meta, { ...DEFAULT_RENDER, includeSubagents: true });

  assert.match(markdown, /Subagents not matched to a tool call/);
  assert.match(markdown, /orphan finding/);
});

test("the line budget stops rendering early and says so", async () => {
  writeTranscript(
    "long",
    Array.from({ length: 200 }, (_, index) => userPrompt(`prompt number ${index}`)),
  );
  const meta = await sessionAt(join(PROJECTS, PROJECT, "long.jsonl"));
  const markdown = await renderTranscript(meta, { ...DEFAULT_RENDER, maxOutputLines: 40 });

  assert.match(markdown, /transcript continues/);
  assert.ok(markdown.split("\n").length < 60);
  // the meta block legitimately names the last prompt, so check the body only
  const body = markdown.slice(markdown.indexOf("─".repeat(60)));
  assert.doesNotMatch(body, /prompt number 199/);
});

test("the export filename follows /export's stamp-and-slug shape", async () => {
  writeTranscript("named", BASIC, 1_800_000_300);
  const meta = await sessionAt(join(PROJECTS, PROJECT, "named.jsonl"));

  assert.match(transcriptFilename(meta), /^\d{4}-\d{2}-\d{2}-\d{6}-generated-session-title\.md$/);
  // the tool saves .txt, matching what /export writes
  assert.match(
    transcriptFilename(meta, "txt"),
    /^\d{4}-\d{2}-\d{2}-\d{6}-generated-session-title\.txt$/,
  );
});
