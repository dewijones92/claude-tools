/**
 * Rendering a session transcript the way Claude Code's /export does, plus the
 * one thing /export leaves out: plans, printed in full.
 *
 * /export renders the live transcript UI to plain text with verbose off, so a
 * tool call becomes one line - `Bash(ls -la)` - and its result collapses to a
 * few lines with a "+N lines" note. That compactness is the point: the same
 * session rendered with full tool inputs and 40-line results came to 1.4 MB,
 * versus ~400 KB here. Plans are the deliberate exception and are never cut,
 * because a truncated plan is worthless.
 *
 * Working from the JSONL on disk rather than the UI means three things have to
 * be handled that the live renderer gets for free. Claude Code writes one row
 * per streamed content block (all sharing a message id). Tool results arrive as
 * separate "user" rows keyed by tool_use id, so they are paired back to the call
 * that produced them. And a single result can be tens of megabytes.
 *
 * Subagent conversations live in sidecar files and are off by default, matching
 * /export; --subagents inlines them at the call that spawned them.
 *
 * Rendering can also stop after a line budget, which is what makes the fzf
 * preview instant on a 300MB transcript.
 */

import { absoluteTime, humanBytes, sanitiseLine } from "./format.ts";
import { parseRecord, readLines } from "./jsonl.ts";
import { asString, isRecord } from "./json-values.ts";
import { findSessionPlans } from "./plans.ts";
import type { SessionPlan } from "./plans.ts";
import { findSubagents } from "./subagents.ts";
import type { Subagent } from "./subagents.ts";
import type { SessionMeta } from "./types.ts";

/** The transcript UI's markers: a turn/call, and a result hanging off it. */
const BULLET = "\u23fa";
const HOOK = "\u23bf";

export interface RenderOptions {
  /** Lines kept from a tool result before collapsing the rest into "+N lines". */
  readonly toolLines: number;
  /** Characters kept from any single line - one minified line can be megabytes. */
  readonly lineChars: number;
  /** Stop after this many output lines (the preview budget); null renders it all. */
  readonly maxOutputLines: number | null;
  /** Inline subagent conversations at the call that spawned them. */
  readonly includeSubagents: boolean;
}

export const DEFAULT_RENDER: RenderOptions = {
  toolLines: 4,
  lineChars: 500,
  maxOutputLines: null,
  includeSubagents: false,
};

export const PREVIEW_RENDER: RenderOptions = {
  toolLines: 3,
  lineChars: 300,
  maxOutputLines: 500,
  includeSubagents: false,
};

/**
 * The argument worth showing next to a tool's name, in preference order - the
 * command, the file, the pattern. Mirrors how the UI labels a call.
 */
const SUMMARY_KEYS = [
  "command",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "description",
  "prompt",
  "skill",
  "subagent_type",
] as const;

/** Collects output lines and knows when the caller's budget is spent. */
class Output {
  readonly #lines: string[] = [];
  readonly #limit: number | null;
  #truncated = false;

  constructor(limit: number | null) {
    this.#limit = limit;
  }

  get full(): boolean {
    return this.#limit !== null && this.#lines.length >= this.#limit;
  }

  /**
   * Record that content was dropped. Needed because a render can stop by
   * *reaching* the budget rather than overshooting it, which would otherwise
   * leave a truncated transcript looking complete.
   */
  noteTruncated(): void {
    this.#truncated = true;
  }

  push(...lines: readonly string[]): void {
    for (const line of lines) {
      if (this.full) {
        this.#truncated = true;
        return;
      }
      this.#lines.push(line);
    }
  }

  toString(): string {
    const body = this.#lines.join("\n");
    return this.#truncated ? `${body}\n\n… transcript continues …\n` : `${body}\n`;
  }
}

interface Context {
  readonly out: Output;
  readonly options: RenderOptions;
  /** tool_use id -> the subagent conversation it spawned. */
  readonly subagents: Map<string, Subagent>;
  /** Subagent files already rendered, so the trailing sweep only picks up strays. */
  readonly rendered: Set<string>;
  /** tool_use id -> the plan whose final body prints at that call. */
  readonly plans: Map<string, SessionPlan>;
}

interface FileState {
  /** tool_use id -> tool name, so a result can name the call it belongs to. */
  readonly toolNames: Map<string, string>;
  /** tool_use ids already rendered - the same block can be written more than once. */
  readonly seenToolIds: Set<string>;
  /** Indent for nested subagent conversations. */
  readonly indent: string;
}

function clipLine(line: string, maxChars: number): string {
  const clean = sanitiseLine(line);
  return clean.length <= maxChars
    ? clean
    : `${clean.slice(0, maxChars)}… [+${clean.length - maxChars} chars]`;
}

/** Prefix the first line, align the rest under it. */
function block(
  text: string,
  first: string,
  rest: string,
  options: RenderOptions,
): string[] {
  const lines = text.split("\n").map((line) => clipLine(line, options.lineChars));
  return lines.map((line, index) => `${index === 0 ? first : rest}${line}`.trimEnd());
}

/** Flatten a content field that may be a string, a block array, or absent. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content as unknown[]) {
    if (!isRecord(item)) continue;
    if (item["type"] === "text") parts.push(asString(item["text"]) ?? "");
    else if (item["type"] === "image") parts.push("[image]");
  }
  return parts.join("\n");
}

/** `Bash(git status)` - the tool and the argument that says what it did. */
function callLabel(name: string, input: unknown): string {
  if (!isRecord(input)) return `${name}()`;
  for (const key of SUMMARY_KEYS) {
    const value = asString(input[key]);
    if (value === null) continue;
    const oneLine = sanitiseLine(value).replace(/\s+/g, " ").trim();
    const shown = oneLine.length <= 120 ? oneLine : `${oneLine.slice(0, 119)}…`;
    return `${name}(${shown})`;
  }
  return `${name}()`;
}

/** Slash-command rows are echoes of what was typed, not prose. */
function slashCommand(text: string): string | null {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (name === null) return null;
  const args = /<command-args>([^<]*)<\/command-args>/.exec(text);
  const argsText = args?.[1]?.trim() ?? "";
  const command = name[1]?.trim().replace(/^\//, "") ?? "";
  return `/${command}${argsText === "" ? "" : ` ${argsText}`}`;
}

function commandOutput(text: string): string | null {
  const stdout = /<local-command-stdout>([\s\S]*)<\/local-command-stdout>/.exec(text);
  return stdout === null ? null : sanitiseLine((stdout[1] ?? "").trim());
}

/** A result, collapsed to the first few lines with a count of what was dropped. */
function renderResult(
  text: string,
  failed: boolean,
  ctx: Context,
  state: FileState,
): void {
  const { options } = ctx;
  const lines = text.split("\n");
  const kept = lines
    .slice(0, options.toolLines)
    .map((line) => clipLine(line, options.lineChars));
  const label = failed ? "Error: " : "";
  const first = `${state.indent}  ${HOOK}  ${label}`;
  const rest = `${state.indent}     `;
  const body = kept.length === 0 ? [""] : kept;
  ctx.out.push(
    ...body.map((line, index) => `${index === 0 ? first : rest}${line}`.trimEnd()),
  );
  if (lines.length > kept.length) {
    ctx.out.push(`${rest}… +${lines.length - kept.length} lines`);
  }
}

function renderUserRow(record: Record<string, unknown>, ctx: Context, state: FileState): void {
  const { out, options } = ctx;
  const message = record["message"];
  const content = isRecord(message) ? message["content"] : null;

  if (Array.isArray(content)) {
    for (const item of content as unknown[]) {
      if (!isRecord(item) || item["type"] !== "tool_result") continue;
      renderResult(contentText(item["content"]), item["is_error"] === true, ctx, state);
      out.push("");
      if (out.full) return;
    }
  }

  const text = contentText(content);
  if (text.trim() === "") return;

  const command = slashCommand(text);
  if (command !== null) {
    out.push(`${state.indent}> ${command}`, "");
    return;
  }
  const stdout = commandOutput(text);
  if (stdout !== null) {
    if (stdout !== "") out.push(...block(stdout, `${state.indent}  ${HOOK}  `, `${state.indent}     `, options), "");
    return;
  }

  out.push(...block(text, `${state.indent}> `, `${state.indent}  `, options), "");
}

async function renderAssistantRow(
  record: Record<string, unknown>,
  ctx: Context,
  state: FileState,
): Promise<void> {
  const { out, options } = ctx;
  const message = record["message"];
  if (!isRecord(message)) return;
  const content = message["content"];
  if (!Array.isArray(content)) return;

  for (const item of content as unknown[]) {
    if (!isRecord(item) || out.full) return;
    const kind = item["type"];

    if (kind === "text" || kind === "thinking") {
      // thinking text is not persisted by current Claude Code versions (only a
      // signature); older transcripts do carry it, so render what's there
      const text = asString(item[kind === "text" ? "text" : "thinking"]);
      if (text === null) continue;
      const marker = kind === "thinking" ? `${state.indent}${BULLET} [thinking] ` : `${state.indent}${BULLET} `;
      out.push(...block(text, marker, `${state.indent}  `, options), "");
      continue;
    }

    if (kind !== "tool_use") continue;

    const id = asString(item["id"]);
    if (id !== null) {
      if (state.seenToolIds.has(id)) continue;
      state.seenToolIds.add(id);
    }
    const name = asString(item["name"]) ?? "tool";
    if (id !== null) state.toolNames.set(id, name);

    const plan = id === null ? undefined : ctx.plans.get(id);
    if (plan !== undefined) {
      ctx.rendered.add(`plan:${id}`);
      renderPlan(plan, ctx, state);
      continue;
    }

    if (name === "ExitPlanMode") {
      // an earlier state of a plan whose final body prints further down, at the
      // last call that touched it
      out.push(`${state.indent}${BULLET} PLAN (earlier revision - full plan below)`, "");
      continue;
    }

    out.push(`${state.indent}${BULLET} ${callLabel(name, item["input"])}`);

    const spawned = id === null ? undefined : ctx.subagents.get(id);
    if (spawned !== undefined) await renderSubagent(spawned, ctx, state.indent);
  }
}

/**
 * The plan, in full and never collapsed - a truncated plan is worse than none.
 * Says how it was arrived at, so a revised plan is not mistaken for the
 * snapshot ExitPlanMode captured.
 */
function renderPlan(plan: SessionPlan, ctx: Context, state: FileState): void {
  const provenance = [
    plan.revisions > 1 ? `final of ${plan.revisions} revisions` : null,
    plan.unappliedEdits > 0
      ? `${plan.unappliedEdits} edit${plan.unappliedEdits === 1 ? "" : "s"} could not be replayed`
      : null,
  ].filter((part): part is string => part !== null);

  ctx.out.push(
    `${state.indent}${BULLET} PLAN${provenance.length === 0 ? "" : ` (${provenance.join("; ")})`}`,
  );
  if (plan.file !== "(plan)") ctx.out.push(`${state.indent}  ${plan.file}`, "");
  ctx.out.push(
    ...plan.content.split("\n").map((line) => `${state.indent}  ${sanitiseLine(line)}`.trimEnd()),
    "",
  );
}

async function renderSubagent(
  subagent: Subagent,
  ctx: Context,
  indent: string,
): Promise<void> {
  if (ctx.rendered.has(subagent.path)) return;
  ctx.rendered.add(subagent.path);

  const label = [
    subagent.agentType ?? "subagent",
    subagent.description === null ? null : `- ${subagent.description}`,
    subagent.stoppedByUser ? "(stopped by user)" : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" ");

  const nested = `${indent}    `;
  ctx.out.push("", `${nested}${BULLET} subagent: ${label}`, "");
  await renderFile(subagent.path, ctx, nested);
  ctx.out.push(`${nested}${BULLET} end of subagent`, "");
}

async function renderFile(path: string, ctx: Context, indent: string): Promise<void> {
  const state: FileState = {
    toolNames: new Map<string, string>(),
    seenToolIds: new Set<string>(),
    indent,
  };

  for await (const line of readLines(path)) {
    if (ctx.out.full) {
      ctx.out.noteTruncated();
      return;
    }
    // metadata rows (mode, ai-title, snapshots, hooks) carry no conversation
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    const record = parseRecord(line);
    if (record === null) continue;
    if (record["type"] === "user") renderUserRow(record, ctx, state);
    else if (record["type"] === "assistant") await renderAssistantRow(record, ctx, state);
  }
}

/** Render one session's transcript in /export's shape. */
export async function renderTranscript(
  meta: SessionMeta,
  options: RenderOptions = DEFAULT_RENDER,
): Promise<string> {
  const out = new Output(options.maxOutputLines);
  out.push(...renderMeta(meta));

  const found = options.includeSubagents ? findSubagents(meta.path) : [];
  // gated on the flag: reconstruction reads the whole transcript again, which
  // on a 300MB session cost 3s per fzf preview for sessions with no plan at all
  const plans = meta.hasPlan ? await findSessionPlans(meta.path) : [];
  const ctx: Context = {
    out,
    options,
    plans: new Map(
      plans
        .filter((plan) => plan.anchorToolUseId !== null)
        .map((plan) => [plan.anchorToolUseId ?? "", plan]),
    ),
    subagents: new Map(
      found
        .filter((subagent) => subagent.toolUseId !== null)
        .map((subagent) => [subagent.toolUseId ?? "", subagent]),
    ),
    rendered: new Set<string>(),
  };

  await renderFile(meta.path, ctx, "");

  const missed = plans.filter(
    (plan) => plan.anchorToolUseId === null || !ctx.rendered.has(`plan:${plan.anchorToolUseId}`),
  );
  for (const plan of missed) {
    if (out.full) break;
    out.push("", "Plan not anchored to a tool call in the transcript", "");
    renderPlan(plan, ctx, { toolNames: new Map(), seenToolIds: new Set(), indent: "" });
  }

  // sidecars whose spawning call never made it into the transcript (or that
  // recorded no toolUseId) would otherwise be dropped silently
  const orphans = found.filter((subagent) => !ctx.rendered.has(subagent.path));
  if (orphans.length > 0 && !out.full) {
    out.push("", "Subagents not matched to a tool call", "");
    for (const orphan of orphans) {
      // `full` is a getter over the growing output, so it does flip mid-loop.
      // TypeScript narrows it from the enclosing `!out.full` and never widens
      // again, which is why the linter calls this dead - deleting it would
      // remove the line-budget guard from this branch entirely.
      /* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition */
      if (out.full) {
        out.noteTruncated();
        break;
      }
      await renderSubagent(orphan, ctx, "");
    }
  }

  return out.toString();
}

/**
 * "3d 4h" / "2h 14m" / "45m". This is the span from first to last message, so a
 * session resumed over several days honestly reads as days, not as hours spent.
 */
function duration(minutes: number | null): string {
  if (minutes === null) return "-";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "3.3B" / "1.2M" / "21k" - token counts are big enough that full digits just cost width. */
export function compactCount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

/** The busiest tools, as "Bash 42 · Read 21 · Edit 9". */
export function topTools(counts: Record<string, number>, limit = 6): string {
  return Object.entries(counts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, limit)
    .map(([name, count]) => `${name} ${count}`)
    .join(" · ");
}

/**
 * The metadata block. Deliberately the same in the exported markdown and the
 * fzf preview pane - it is the "what was this session" summary either way.
 */
export function renderMeta(meta: SessionMeta): string[] {
  const activity = [
    `${meta.prompts} prompt${meta.prompts === 1 ? "" : "s"}`,
    `${meta.toolCalls} tool call${meta.toolCalls === 1 ? "" : "s"}`,
    meta.edits === 0 ? null : `${meta.edits} edits`,
    meta.errors === 0 ? null : `${meta.errors} errors`,
    meta.interrupts === 0 ? null : `${meta.interrupts} interrupts`,
    meta.compactions === 0 ? null : `${meta.compactions} compactions`,
    meta.hasPlan ? "has a plan" : null,
    meta.subagents === 0 ? null : `${meta.subagents} subagents`,
  ].filter((fact): fact is string => fact !== null);

  const weight = [
    humanBytes(meta.bytes),
    `${compactCount(meta.totalTokens)} tokens (incl. cache reads)`,
    meta.costUsd === null
      ? `cost unknown (${meta.model ?? "model"} is not in the pricing table)`
      : meta.costIsPartial
        ? `at least $${meta.costUsd.toFixed(2)} API-equivalent (some messages used an unpriced model)`
        : `~$${meta.costUsd.toFixed(2)} API-equivalent`,
  ].join(" · ");

  const lines = [
    `# ${meta.title}`,
    "",
    `**When:** ${absoluteTime(meta.firstAt)} → ${absoluteTime(meta.lastAt)} · ${duration(meta.durationMinutes)}`,
    `**Directory:** ${meta.cwd ?? meta.project}${meta.gitBranch === null ? "" : ` · branch \`${meta.gitBranch}\``}`,
    `**Models:** ${meta.models.length === 0 ? (meta.model ?? "unknown") : meta.models.join(", ")}${meta.version === null ? "" : ` · Claude Code ${meta.version}`}`,
    `**Activity:** ${activity.join(" · ")}`,
    `**Weight:** ${weight}`,
  ];
  if (meta.toolCalls > 0) lines.push(`**Tools:** ${topTools(meta.toolCounts)}`);
  if (meta.lastPrompt !== null && meta.prompts > 1) {
    lines.push(`**Last prompt:** ${meta.lastPrompt}`);
  }
  lines.push(
    `**Session:** \`${meta.sessionId}\``,
    `**Transcript:** ${meta.path}`,
    "",
    "─".repeat(60),
    "",
  );
  return lines;
}

/**
 * Filename in the shape /export uses: a sortable stamp plus a slug of the
 * title, so exports of different sessions never collide.
 */
export function transcriptFilename(meta: SessionMeta, extension = "md"): string {
  const when = new Date(meta.lastAt);
  const stamp = Number.isNaN(when.getTime())
    ? "unknown"
    : [
        when.getFullYear(),
        `-${String(when.getMonth() + 1).padStart(2, "0")}`,
        `-${String(when.getDate()).padStart(2, "0")}`,
        `-${String(when.getHours()).padStart(2, "0")}`,
        String(when.getMinutes()).padStart(2, "0"),
        String(when.getSeconds()).padStart(2, "0"),
      ].join("");
  const slug = meta.title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
  return `${stamp}${slug === "" ? "-conversation" : `-${slug}`}.${extension}`;
}
