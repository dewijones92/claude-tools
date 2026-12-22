/**
 * Filesystem locations shared by the tools in this folder - the single source
 * of truth for where Claude Code keeps its data and where we keep our caches.
 * Resolved at load time, so tests must set HOME/XDG_CACHE_HOME before import.
 */

import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code's session transcripts: one directory per project, one JSONL file per session. */
export const PROJECTS_DIR = join(homedir(), ".claude", "projects");

/** Claude Code's OAuth credentials, used for the plan-limits endpoint. */
export const CREDENTIALS_PATH = join(homedir(), ".claude", ".credentials.json");

/** Claude Code's own rolling lifetime stats cache - reaches further back than the transcripts. */
export const STATS_CACHE_PATH = join(homedir(), ".claude", "stats-cache.json");

const CACHE_ROOT = join(
  process.env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"),
  "claude-usage",
);

/** Path to one of our own cache files (the directory may not exist yet). */
export function cachePath(name: string): string {
  return join(CACHE_ROOT, name);
}
