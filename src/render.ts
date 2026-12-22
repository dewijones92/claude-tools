/**
 * Output rendering. Renderers are pure Report -> string functions selected by
 * a discriminated OutputFormat key; adding a format means adding a member
 * here and nowhere else (the `satisfies` check keeps the map exhaustive).
 */

import { renderPretty } from "./render-pretty.ts";
import type { Report } from "./types.ts";

export type OutputFormat = "json" | "json-compact" | "pretty";

export type Renderer = (report: Report) => string;

export const RENDERERS = {
  json: (report) => JSON.stringify(report, null, 2),
  "json-compact": (report) => JSON.stringify(report),
  pretty: renderPretty,
} satisfies Record<OutputFormat, Renderer>;
