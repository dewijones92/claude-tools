/**
 * Everything fzf: locating it, enforcing the version this tool requires, and
 * running the picker.
 *
 * The version floor is a hard requirement, not a preference. Sessions are
 * listed as two-line items (title on top, metadata beneath), which is the only
 * layout that fits a readable title next to a dozen metadata fields - and
 * multi-line list items arrived in fzf 0.53. Debian still ships 0.44, so the
 * check exists to fail with an instruction rather than to silently render
 * every row as one mangled line.
 */

import { spawn } from "node:child_process";

import { runCommand } from "./process.ts";
import type { CommandResult } from "./process.ts";

/** Multi-line list items (items containing newlines, fed with --read0). */
export const MINIMUM_FZF = [0, 53, 0] as const;

export type Version = readonly [number, number, number];

/** Parse "0.74.1 (eae8d9d2)" or "0.44.1 (debian)"; null when unrecognisable. */
export function parseFzfVersion(output: string): Version | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
  if (match === null) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number);
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return [major, minor, patch];
}

export function meetsMinimum(found: Version, minimum: Version = MINIMUM_FZF): boolean {
  for (let index = 0; index < 3; index++) {
    const a = found[index] ?? 0;
    const b = minimum[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function formatVersion(version: Version): string {
  return version.join(".");
}

function run(command: string, args: readonly string[]): Promise<CommandResult> {
  return runCommand(command, args);
}

const INSTALL_HINT = [
  "Install a current fzf without touching the system package:",
  "  curl -sL https://github.com/junegunn/fzf/releases/latest/download/fzf-linux_amd64.tar.gz \\",
  "    | tar xz -C ~/.local/bin fzf",
  "(~/.local/bin precedes /usr/bin on PATH, so it takes effect immediately.)",
].join("\n");

/**
 * Resolve fzf and check it against the floor. Returns the version, or throws
 * with something actionable: which requirement failed and how to fix it.
 */
export async function requireFzf(): Promise<Version> {
  const result = await run("fzf", ["--version"]);
  if (result.error !== null) {
    throw new Error(
      result.error.includes("ENOENT")
        ? `fzf is not installed. This tool requires fzf >= ${formatVersion(MINIMUM_FZF)}.\n${INSTALL_HINT}`
        : `could not run fzf: ${result.error}`,
    );
  }

  const found = parseFzfVersion(result.stdout);
  if (found === null) {
    throw new Error(`could not read fzf's version from: ${result.stdout.trim()}`);
  }
  if (!meetsMinimum(found)) {
    throw new Error(
      [
        `fzf ${formatVersion(found)} is too old - this tool requires >= ${formatVersion(MINIMUM_FZF)}`,
        "for multi-line list items (the two-line session rows).",
        INSTALL_HINT,
      ].join("\n"),
    );
  }
  return found;
}

/**
 * The command fzf runs to render a preview, re-invoking this tool with the
 * item's first field.
 *
 * `{1}` is quoted deliberately. fzf substitutes the field into a string it
 * hands to `sh -c`, so an unquoted path containing a space (a project under
 * "Program Files", say) would arrive as two arguments and the pane would
 * silently render nothing.
 */
export function previewCommandFor(execPath: string, scriptPath: string, flag = "--preview"): string {
  return `${JSON.stringify(execPath)} ${JSON.stringify(scriptPath)} ${flag} "{1}"`;
}

export interface PickerOptions {
  readonly header: string;
  readonly pane: "right" | "down" | "off";
  readonly paneSize: number;
  /** Command fzf runs to render the preview; {1} is the item's first field. */
  readonly previewCommand: string;
}

/**
 * Run fzf over multi-line items and return the chosen item's first field, or
 * null when the user cancelled. Items are NUL-separated (--read0) because each
 * one contains a newline of its own.
 */
export function pick(
  items: readonly string[],
  options: PickerOptions,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const fzf = spawn(
      "fzf",
      [
        "--read0",
        "--ansi",
        "--delimiter=\t",
        "--with-nth=2..",
        "--layout=reverse",
        "--info=inline",
        "--height=100%",
        "--highlight-line", // both lines of the current item, so a row reads as one
        "--pointer=▶",
        "--prompt=session> ",
        `--header=${options.header}`,
        ...(options.pane === "off"
          ? []
          : [
              `--preview=${options.previewCommand}`,
              `--preview-window=${options.pane},${options.paneSize}%,wrap`,
              "--preview-label= transcript ",
            ]),
        "--bind=ctrl-p:toggle-preview",
        "--bind=ctrl-/:toggle-wrap",
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );

    let selected = "";
    fzf.stdout.setEncoding("utf8");
    fzf.stdout.on("data", (chunk: string) => {
      selected += chunk;
    });
    fzf.on("error", reject);
    fzf.on("close", () => {
      const field = selected.split("\t")[0]?.trim() ?? "";
      resolve(field === "" ? null : field); // empty = cancelled (Esc/ctrl-c)
    });

    fzf.stdin.on("error", () => {
      /* fzf can exit before we finish writing; the close handler decides the outcome */
    });
    fzf.stdin.end(items.map((item) => `${item}\0`).join(""));
  });
}
