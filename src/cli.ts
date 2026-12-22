/**
 * CLI argument parsing - the only module that talks to process.argv and, on
 * bad input, process.exit.
 */

import { parseArgs } from "node:util";

import type { OutputFormat } from "./render.ts";

export interface CliArgs {
  readonly days: number | null;
  readonly format: OutputFormat;
  readonly local: boolean;
}

const USAGE = "usage: claude-usage.ts [--days N] [--pretty | --compact] [--local]";

export function parseCliArgs(): CliArgs {
  const { values } = parseArgs({
    options: {
      days: { type: "string" },
      pretty: { type: "boolean", default: false },
      compact: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (values.pretty && values.compact) {
    console.error(`--pretty and --compact are mutually exclusive\n${USAGE}`);
    process.exit(2);
  }

  let days: number | null = null;
  if (values.days !== undefined) {
    days = Number(values.days);
    if (!Number.isInteger(days) || days <= 0) {
      console.error(`--days must be a positive integer, got: ${values.days}`);
      process.exit(2);
    }
  }

  const format: OutputFormat = values.pretty
    ? "pretty"
    : values.compact
      ? "json-compact"
      : "json";
  return { days, format, local: values.local };
}
