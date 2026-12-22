/**
 * The queue of background agents the tripwire killed, waiting for the plan
 * limits to recover.
 *
 * It exists because the information needed to bring an agent back is gone the
 * moment it dies: `claude agents --json` stops listing a killed background
 * agent once its daemon exits, so session id, cwd and prompt have to be
 * written down before the SIGTERM, not looked up afterwards.
 *
 * This is a loop, not a one-shot: kill at 99% -> wait for the window to reset
 * -> restore -> work -> kill again. The cycle is bounded for free by the plan
 * windows themselves (nothing restores while any limit is still near the
 * threshold), but two deliberate brakes sit on top of it - a per-window
 * restore cap and a kill-switch file - because an automatic loop that nobody
 * can stop from outside is a worse failure than a stalled one.
 */

import { existsSync } from "node:fs";

import { readJsonOrReason, writeJsonAtomic } from "./fs.ts";
import { isRecord } from "./json-values.ts";
import type { Logger } from "./log.ts";
import { cachePath } from "./paths.ts";
import { NO_SETTINGS } from "./session-settings.ts";
import type { SessionSettings } from "./session-settings.ts";

/** Touch this file to stop the loop restoring anything, without uninstalling. */
export const RESTORE_DISABLED_PATH = cachePath("restore-disabled");

export function manifestPath(): string {
  return cachePath("killed-agents.json");
}

export interface KilledAgent {
  readonly sessionId: string;
  readonly cwd: string;
  /** Short id at the time of death; only useful for reading logs afterwards. */
  readonly id: string | null;
  readonly name: string;
  readonly killedAt: string;
  /** Which limits were over the threshold when it died - shown in the toast. */
  readonly breached: readonly string[];
  /** Failed restore attempts so far; a poisoned entry is eventually dropped. */
  readonly attempts: number;
  readonly lastError: string | null;
  /**
   * What the session was running with when it died. Resuming without these
   * silently returns the agent on default model/permissions - see
   * session-settings.ts for why that is worse than it sounds.
   */
  readonly settings: SessionSettings;
}

export interface RestoreRecord {
  readonly at: string;
  readonly sessionId: string;
  readonly newId: string | null;
  readonly ok: boolean;
  readonly detail: string;
}

export interface RestoreManifest {
  /** Agents awaiting restore. */
  readonly pending: readonly KilledAgent[];
  /** Newest-last history, capped; the audit trail for an unattended loop. */
  readonly history: readonly RestoreRecord[];
  /** Completed kill -> restore rounds, for the status view. */
  readonly cycles: number;
  /** Restores performed inside the current limit window, against RESTORE_CAP. */
  readonly restoresThisWindow: number;
  /** resets_at of the window restoresThisWindow is counted against. */
  readonly windowKey: string | null;
}

/** Restores allowed per limit window before the loop pauses and says so. */
export const RESTORE_CAP = 20;
/** Failed resume attempts before an entry is dropped as unrecoverable. */
export const MAX_ATTEMPTS = 5;
const HISTORY_LIMIT = 200;

export const EMPTY_MANIFEST: RestoreManifest = {
  pending: [],
  history: [],
  cycles: 0,
  restoresThisWindow: 0,
  windowKey: null,
};

function toKilledAgent(value: unknown): KilledAgent | null {
  if (!isRecord(value)) return null;
  const { sessionId, cwd } = value;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  if (typeof cwd !== "string" || cwd === "") return null;
  return {
    sessionId,
    cwd,
    id: typeof value["id"] === "string" ? value["id"] : null,
    name: typeof value["name"] === "string" ? value["name"] : "",
    killedAt: typeof value["killedAt"] === "string" ? value["killedAt"] : new Date().toISOString(),
    breached: Array.isArray(value["breached"])
      ? value["breached"].filter((item): item is string => typeof item === "string")
      : [],
    attempts: typeof value["attempts"] === "number" ? value["attempts"] : 0,
    lastError: typeof value["lastError"] === "string" ? value["lastError"] : null,
    settings: toSettings(value["settings"]),
  };
}

/** A manifest written before settings were captured still reads, with nulls. */
function toSettings(value: unknown): SessionSettings {
  if (!isRecord(value)) return NO_SETTINGS;
  return {
    model: typeof value["model"] === "string" ? value["model"] : null,
    permissionMode: typeof value["permissionMode"] === "string" ? value["permissionMode"] : null,
    effort: typeof value["effort"] === "string" ? value["effort"] : null,
  };
}

function toRestoreRecord(value: unknown): RestoreRecord | null {
  if (!isRecord(value)) return null;
  const { sessionId } = value;
  if (typeof sessionId !== "string") return null;
  return {
    at: typeof value["at"] === "string" ? value["at"] : "",
    sessionId,
    newId: typeof value["newId"] === "string" ? value["newId"] : null,
    ok: value["ok"] === true,
    detail: typeof value["detail"] === "string" ? value["detail"] : "",
  };
}

export async function readManifest(log: Logger): Promise<RestoreManifest> {
  const read = await readJsonOrReason(manifestPath());
  if (read.reason === "missing") return EMPTY_MANIFEST; // no kill has happened yet
  if (read.reason === "corrupt") {
    // worth shouting about: it means a queued agent was silently forgotten,
    // which is exactly the failure this file exists to prevent
    log.error("manifest.corrupt", "manifest unreadable, starting empty", { error: read.error });
    return EMPTY_MANIFEST;
  }
  const parsed = read.value;
  if (!isRecord(parsed)) return EMPTY_MANIFEST;
  const pending = Array.isArray(parsed["pending"])
    ? parsed["pending"].map(toKilledAgent).filter((item): item is KilledAgent => item !== null)
    : [];
  const history = Array.isArray(parsed["history"])
    ? parsed["history"].map(toRestoreRecord).filter((item): item is RestoreRecord => item !== null)
    : [];
  return {
    pending,
    history,
    cycles: typeof parsed["cycles"] === "number" ? parsed["cycles"] : 0,
    restoresThisWindow:
      typeof parsed["restoresThisWindow"] === "number" ? parsed["restoresThisWindow"] : 0,
    windowKey: typeof parsed["windowKey"] === "string" ? parsed["windowKey"] : null,
  };
}

export async function writeManifest(manifest: RestoreManifest): Promise<void> {
  const trimmed: RestoreManifest = {
    ...manifest,
    history: manifest.history.slice(-HISTORY_LIMIT),
  };
  await writeJsonAtomic(manifestPath(), trimmed, { pretty: true });
}

/**
 * Merge newly killed agents into the queue. Re-killed agents are matched on
 * session id so a repeated kill inside one episode does not enqueue an agent
 * twice, and an entry already carrying failed attempts keeps its count.
 */
export function enqueueKilled(
  manifest: RestoreManifest,
  killed: readonly Omit<KilledAgent, "attempts" | "lastError" | "killedAt">[],
  killedAt: string,
): RestoreManifest {
  const byId = new Map(manifest.pending.map((entry) => [entry.sessionId, entry]));
  for (const agent of killed) {
    const existing = byId.get(agent.sessionId);
    byId.set(agent.sessionId, {
      ...agent,
      killedAt,
      attempts: existing?.attempts ?? 0,
      lastError: existing?.lastError ?? null,
    });
  }
  return { ...manifest, pending: [...byId.values()] };
}

/** True when the kill-switch file exists; checked immediately before restoring. */
export function restoreDisabled(): boolean {
  return existsSync(RESTORE_DISABLED_PATH);
}

/**
 * Reset the per-window counter when the window it was counted against has
 * rolled over, so the cap limits restores per reset cycle rather than for all
 * time - otherwise the loop would stop permanently after RESTORE_CAP.
 */
export function rollWindow(manifest: RestoreManifest, windowKey: string | null): RestoreManifest {
  if (manifest.windowKey === windowKey) return manifest;
  return { ...manifest, windowKey, restoresThisWindow: 0 };
}
