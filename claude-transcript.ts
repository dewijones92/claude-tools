#!/usr/bin/env node
/**
 * claude-transcript: pick a Claude Code session with fzf, get /export's output
 * for it on the clipboard - plus the plans, which /export leaves out.
 *
 * Sessions are listed newest-chatted-to first as two-line rows (title, then
 * metadata: last chat, span, size, tokens, cost, prompt/tool counts, model,
 * directory, branch), with a live preview of the transcript in fzf's pane.
 * Selecting one renders the conversation the way /export does - prompts,
 * replies, one line per tool call, results collapsed to a few lines - copies
 * it, and also leaves it in a file in case the clipboard chokes on the size.
 *
 * Plans are the exception to the collapsing and are always printed in full.
 * Results collapse to --cap lines (4); --full prints everything, which on a
 * busy session means megabytes. Unlike /export this works on any past session,
 * and --subagents can inline the subagent conversations it never sees.
 *
 * Requirements:
 *   - Node >= 23.6 (runs directly via native type stripping, no ts-node/tsx)
 *   - fzf >= 0.53 for the picker, which renders each session as a two-line
 *     item; multi-line list items do not exist before 0.53, and Debian ships
 *     0.44, so the version is checked at startup rather than degrading badly.
 *     --session and --list do not need fzf at all.
 * Type-check with: npm run typecheck
 *
 * Usage:
 *   ./claude-transcript.ts                  # pick with fzf, copy to clipboard
 *   ./claude-transcript.ts --cap 20         # keep 20 lines per tool result
 *   ./claude-transcript.ts --full           # collapse nothing (can be enormous)
 *   ./claude-transcript.ts --subagents      # inline subagent conversations too
 *   ./claude-transcript.ts --session <id>   # skip the picker
 *   ./claude-transcript.ts --print          # write markdown to stdout instead
 *   ./claude-transcript.ts --out FILE       # also save a copy here
 *   ./claude-transcript.ts --all            # include sessions with no prompts
 *   ./claude-transcript.ts --refresh        # rebuild the index cache
 *   ./claude-transcript.ts --list           # print the rows instead of picking
 *   ./claude-transcript.ts --pane down      # preview underneath, full-width list
 */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { copyToClipboard } from "./src/clipboard.ts";
import { pick, previewCommandFor, requireFzf } from "./src/fzf.ts";
import {
  humanBytes,
  padToWidth,
  relativeTime,
  tildePath,
  truncateToWidth,
} from "./src/format.ts";
import { cachePath } from "./src/paths.ts";
import { listSessions, sessionAt } from "./src/session-index.ts";
import {
  compactCount,
  DEFAULT_RENDER,
  PREVIEW_RENDER,
  renderTranscript,
  transcriptFilename,
} from "./src/session-render.ts";
import type { RenderOptions } from "./src/session-render.ts";
import type { SessionMeta } from "./src/types.ts";

const USAGE =
  "usage: claude-transcript.ts [--cap N | --full] [--session ID] [--print] " +
  "[--out FILE] [--all] [--refresh] [--subagents] [--list] " +
  "[--pane right|down|off] [--pane-size N]";

const DIM = "\u001b[2m";
const CYAN = "\u001b[36m";
const YELLOW = "\u001b[33m";
const GREEN = "\u001b[32m";
const MAGENTA = "\u001b[35m";
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";

/**
 * List columns, widest-to-narrowest in usefulness. When the list pane is too
 * narrow for all of them, the highest `dropAt` values go first - so a cramped
 * pane still shows when/size/directory/title rather than crushing the title to
 * nothing, which is what a fixed layout did. fzf 0.44 has no multi-line rows
 * (0.53+), so the only lever here is which columns survive.
 */
interface Column {
  readonly key: string;
  readonly heading: string;
  readonly width: number;
  /** Drop order when space runs short: higher goes first. Title is never dropped. */
  readonly dropAt: number;
  readonly colour: string;
  readonly align: "start" | "end";
  readonly value: (meta: SessionMeta, now: Date) => string;
}

const MIN_TITLE = 24;
const GAP = "  ";

/** Strips our own colouring when the rows are going somewhere that isn't a terminal. */
const ANSI_SEQUENCE = new RegExp("\\u001b\\[[0-9;]*m", "g");

const COLUMNS: readonly Column[] = [
  {
    key: "when",
    heading: "last chat",
    width: 9,
    dropAt: 0,
    colour: CYAN,
    align: "start",
    value: (meta, now) => relativeTime(meta.lastAt, now),
  },
  {
    key: "for",
    heading: "span",
    width: 6,
    dropAt: 5,
    colour: DIM,
    align: "start",
    value: (meta) => shortDuration(meta.durationMinutes),
  },
  {
    key: "size",
    heading: "size",
    width: 8,
    dropAt: 1,
    colour: DIM,
    align: "end",
    value: (meta) => humanBytes(meta.bytes),
  },
  {
    key: "tokens",
    heading: "tokens",
    width: 6,
    dropAt: 6,
    colour: DIM,
    align: "end",
    value: (meta) => compactCount(meta.totalTokens),
  },
  {
    key: "cost",
    heading: "cost",
    width: 8,
    dropAt: 4,
    colour: DIM,
    align: "end",
    // "+" means at least this much: an unpriced model contributed tokens too
    value: (meta) => shortMoney(meta.costUsd, meta.costIsPartial),
  },
  {
    key: "counts",
    heading: "p/tool",
    width: 10,
    dropAt: 3,
    colour: DIM,
    align: "start",
    value: (meta) => `${meta.prompts}p ${meta.toolCalls}t`,
  },
  {
    key: "model",
    heading: "model",
    width: 8,
    dropAt: 7,
    colour: MAGENTA,
    align: "start",
    value: (meta) => meta.models[0] ?? "-",
  },
  {
    key: "directory",
    heading: "directory",
    width: 26,
    dropAt: 0,
    colour: GREEN,
    align: "start",
    value: (meta) => tildePath(meta.cwd ?? meta.project, homedir()),
  },
  {
    key: "branch",
    heading: "branch",
    width: 12,
    dropAt: 8,
    colour: YELLOW,
    align: "start",
    value: (meta) => meta.gitBranch ?? "-",
  },
];

/** "$1.4k+" / "$138.40" / "$0.12" / "-" - never wider than its column. */
function shortMoney(amount: number | null, partial: boolean): string {
  if (amount === null) return "-";
  const suffix = partial ? "+" : "";
  if (amount >= 1000) return `$${(amount / 1000).toFixed(1)}k${suffix}`;
  return `$${amount.toFixed(2)}${suffix}`;
}

/**
 * Compact flags for the things worth spotting at a glance. An absent flag is
 * two spaces, not one, because emoji are double-width - so each flag keeps a
 * fixed slot and you can scan a column for it.
 */
function marksFor(meta: SessionMeta): string {
  return [
    meta.hasPlan ? "📋" : "  ",
    meta.subagents > 0 ? "🤖" : "  ",
    meta.compactions > 0 ? "🗜\ufe0f" : "  ",
    meta.errors > 0 ? "❗\ufe0f" : "  ",
  ].join("");
}

/** "16d11" / "2h14" / "45m" - narrower than the meta block's version, for a column. */
function shortDuration(minutes: number | null): string {
  if (minutes === null) return "-";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}`;
  return `${Math.floor(hours / 24)}d${hours % 24}`;
}

/** Pad to width, or truncate keeping the tail - the informative end of a path. */
function fitEnd(text: string, width: number): string {
  if (text.length <= width) return padToWidth(text, width);
  return `…${text.slice(text.length - width + 1)}`;
}

/**
 * How wide the list pane actually is. stdout is a pipe into fzf, so the
 * terminal size comes from stderr (inherited), with $COLUMNS as the fallback
 * for when neither stream is a terminal.
 */
function listWidth(previewPercent: number): number {
  const env = Number(process.env["COLUMNS"]);
  // @typescript-eslint/no-unnecessary-condition is wrong here: @types/node
  // declares `columns` as number, but it is undefined whenever the stream is
  // not a TTY - which is every piped or systemd-run invocation. Dropping the
  // ?? chain would make the width NaN there.
  /* eslint-disable @typescript-eslint/no-unnecessary-condition */
  const total =
    process.stderr.columns ??
    process.stdout.columns ??
    (Number.isInteger(env) && env > 0 ? env : 120);
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
  const preview = previewPercent <= 0 ? 0 : Math.round((total * previewPercent) / 100);
  return Math.max(MIN_TITLE + 8, total - preview - 6); // 6 = fzf's pointer, gutter and borders
}

/**
 * Keep dropping the least useful column until the metadata line fits. With the
 * title on its own line this rarely drops anything: the whole set needs ~120
 * cells, which a 40%-preview pane on a wide terminal already gives.
 */
function fitColumns(width: number): readonly Column[] {
  const chosen = [...COLUMNS];
  const used = (): number =>
    chosen.reduce((total, column) => total + column.width + GAP.length, 0) + 2; // 2 = indent
  while (chosen.length > 0 && used() > width) {
    const worst = Math.max(...chosen.map((column) => column.dropAt));
    if (worst === 0) break; // only the essentials are left
    const index = chosen.findIndex((column) => column.dropAt === worst);
    chosen.splice(index, 1);
  }
  return chosen;
}

/** How fzf re-invokes this script to render the preview pane for an item. */
function previewCommand(): string {
  return previewCommandFor(
    process.execPath,
    resolve(process.argv[1] ?? "claude-transcript.ts"),
  );
}

/**
 * One fzf item, two lines: the title (with its flags) on the first, the
 * metadata beneath it in dim columns. Multi-line items need fzf >= 0.53 - see
 * src/fzf.ts - and are what let the title have the pane's full width instead of
 * competing with a dozen columns for it.
 *
 * Field 1 is the transcript path, hidden from display by --with-nth=2.. and
 * read back as {1} for the preview and the final selection.
 */
function pickerItem(
  meta: SessionMeta,
  now: Date,
  columns: readonly Column[],
  width: number,
): string {
  // flags lead the line in a fixed-width gutter so every title starts in the
  // same column, which is what makes a long list scannable
  const flags = padToWidth(marksFor(meta), 9);
  const title = truncateToWidth(meta.title, Math.max(MIN_TITLE, width - 11));
  const cells = columns.map((column) => {
    const text = column.value(meta, now);
    const fitted =
      column.key === "directory"
        ? fitEnd(text, column.width)
        : padToWidth(text, column.width, column.align);
    return column.colour === "" ? fitted : `${column.colour}${fitted}${RESET}`;
  });
  return [
    `${meta.path}\t${flags}${BOLD}${title}${RESET}`,
    `  ${cells.join(GAP)}`,
  ].join("\n");
}

function pickerHeader(count: number, columns: readonly Column[]): string {
  const legend = columns
    .map((column) => padToWidth(column.heading, column.width, column.align))
    .join(GAP);
  return [
    `${count} sessions · enter copies the transcript · ctrl-p preview · ctrl-/ wrap`,
    "📋 plan · 🤖 subagents · 🗜 compacted · ❗ errors",
    `  ${legend}`,
  ].join("\n");
}

interface Args {
  readonly render: RenderOptions;
  readonly sessionId: string | null;
  readonly previewPath: string | null;
  readonly print: boolean;
  readonly out: string | null;
  readonly all: boolean;
  readonly refresh: boolean;
  /** Print the rows the picker would show, instead of launching fzf. */
  readonly list: boolean;
  /** Preview pane placement, and how much of the terminal it takes. */
  readonly pane: "right" | "down" | "off";
  readonly paneSize: number;
}

function parseCliArgs(): Args {
  const { values } = parseArgs({
    options: {
      cap: { type: "string" },
      full: { type: "boolean", default: false },
      session: { type: "string" },
      preview: { type: "string" },
      print: { type: "boolean", default: false },
      out: { type: "string" },
      all: { type: "boolean", default: false },
      refresh: { type: "boolean", default: false },
      subagents: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      pane: { type: "string" },
      "pane-size": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  let toolLines = DEFAULT_RENDER.toolLines;
  if (values.cap !== undefined) {
    toolLines = Number(values.cap);
    if (!Number.isInteger(toolLines) || toolLines <= 0) {
      console.error(`--cap must be a positive integer, got: ${values.cap}`);
      process.exit(2);
    }
  }
  if (values.full) {
    toolLines = Number.MAX_SAFE_INTEGER;
  }

  const pane = values.pane ?? "right";
  if (pane !== "right" && pane !== "down" && pane !== "off") {
    console.error(`--pane must be right, down or off, got: ${values.pane}`);
    process.exit(2);
  }
  let paneSize = pane === "down" ? 55 : 40;
  if (values["pane-size"] !== undefined) {
    paneSize = Number(values["pane-size"]);
    if (!Number.isInteger(paneSize) || paneSize < 10 || paneSize > 90) {
      console.error(`--pane-size must be a percentage between 10 and 90, got: ${values["pane-size"]}`);
      process.exit(2);
    }
  }

  return {
    render: {
      toolLines,
      lineChars: values.full ? Number.MAX_SAFE_INTEGER : DEFAULT_RENDER.lineChars,
      maxOutputLines: null,
      includeSubagents: values.subagents,
    },
    sessionId: values.session ?? null,
    previewPath: values.preview ?? null,
    print: values.print,
    out: values.out ?? null,
    all: values.all,
    refresh: values.refresh,
    list: values.list,
    pane,
    paneSize,
  };
}

async function save(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

async function main(): Promise<void> {
  const args = parseCliArgs();

  // fzf calls us back for each preview pane; render a budgeted slice and exit
  if (args.previewPath !== null) {
    const meta = await sessionAt(args.previewPath);
    process.stdout.write(await renderTranscript(meta, PREVIEW_RENDER));
    return;
  }

  // fail before the indexing work rather than after it
  const usesPicker = args.sessionId === null && !args.list;
  if (usesPicker) {
    try {
      await requireFzf();
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(3);
    }
  }

  const sessions = await listSessions({
    useCache: !args.refresh,
    includeEmpty: args.all,
    onScanStart: (files, bytes) => {
      process.stderr.write(
        `indexing ${files} new/changed transcript${files === 1 ? "" : "s"} (${humanBytes(bytes)})…\n`,
      );
    },
  });

  if (sessions.length === 0) {
    console.error("no session transcripts found under ~/.claude/projects");
    process.exit(1);
  }

  let chosen: SessionMeta | undefined;
  if (args.sessionId !== null) {
    chosen = sessions.find(
      (session) =>
        session.sessionId === args.sessionId ||
        session.sessionId.startsWith(args.sessionId ?? ""),
    );
    if (chosen === undefined) {
      console.error(`no session matching: ${args.sessionId}`);
      process.exit(1);
    }
  } else {
    const now = new Date();
    const width = listWidth(args.pane === "right" && !args.list ? args.paneSize : 0);
    const columns = fitColumns(width);
    const items = sessions.map((session) => pickerItem(session, now, columns, width));

    if (args.list) {
      const plain = !process.stdout.isTTY;
      console.log(pickerHeader(sessions.length, columns));
      for (const row of items) {
        const display = row.slice(row.indexOf("\t") + 1);
        console.log(plain ? display.replaceAll(ANSI_SEQUENCE, "") : display);
      }
      return;
    }

    const path = await pick(items, {
      header: pickerHeader(sessions.length, columns),
      pane: args.pane,
      paneSize: args.paneSize,
      previewCommand: previewCommand(),
    });
    if (path === null) return; // cancelled - say nothing, change nothing
    chosen = sessions.find((session) => session.path === path);
    if (chosen === undefined) {
      console.error(`selection did not match a known session: ${path}`);
      process.exit(1);
    }
  }

  const transcript = await renderTranscript(chosen, args.render);

  if (args.print) {
    process.stdout.write(transcript);
    return;
  }

  // always land it on disk too: a clipboard tool can refuse a huge payload,
  // and having the file means the render is never thrown away
  const fallback = join(tmpdir(), transcriptFilename(chosen, "txt"));
  const outPath = args.out ?? fallback;
  await save(outPath, transcript);
  // the cache copy is most useful when there is NO --out, since the render
  // otherwise lands on a per-run tmp path nothing else can predict
  await save(cachePath("last-transcript.md"), transcript);

  const size = humanBytes(Buffer.byteLength(transcript));
  const tool = await copyToClipboard(transcript);
  const where = tool === null ? "could NOT copy (no clip.exe/wl-copy/xclip)" : `copied via ${tool}`;
  console.error(
    [
      chosen.title,
      `  ${chosen.cwd ?? chosen.project} · ${chosen.prompts} prompts · ${chosen.toolCalls} tool calls`,
      `  ${size} of transcript · ${where}`,
      `  saved: ${outPath}`,
    ].join("\n"),
  );
  if (tool === null) process.exit(1);
}

await main();
