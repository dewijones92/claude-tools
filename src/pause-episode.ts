/**
 * An append-only record of every time the tripwire actually fired.
 *
 * The rolling log answers "what happened in the last few hours"; it rotates,
 * and the event we care about most may be weeks old by the time anyone asks.
 * This file never rotates and holds one record per pause episode: which limits
 * breached, which sessions were paused (by name and session id, not just pid),
 * the evidence that the pause took effect, when it was released, and how long
 * it was held.
 *
 * The point is to be able to answer, months later and without having watched
 * it happen: did it pause the right things, did the pause really take, and did
 * everything come back?
 */

import { appendJsonl, readJsonl } from "./fs.ts";
import { isRecord } from "./json-values.ts";
import { cachePath } from "./paths.ts";

export function episodesPath(): string {
  return cachePath("pause-episodes.jsonl");
}

/** One session as it was at the moment it was paused. */
export interface PausedSession {
  readonly pid: number;
  readonly cgroup: string | null;
  readonly kind: "background" | "interactive" | "unknown";
  readonly sessionId: string | null;
  readonly name: string;
  readonly cwd: string | null;
}

export interface EpisodeEvent {
  readonly at: string;
  readonly event: "paused" | "released" | "killed" | "restored";
  /** Groups the events of one episode together. */
  readonly episode: string;
  readonly breached?: readonly string[];
  readonly sessions?: readonly PausedSession[];
  /** Per-cgroup evidence; shape mirrors FreezeVerification. */
  readonly verification?: readonly {
    readonly cgroup: string;
    readonly readBack: string;
    readonly ok: boolean;
    readonly detail: string;
  }[];
  readonly heldMs?: number;
  readonly note?: string;
}

export async function recordEpisode(event: EpisodeEvent): Promise<void> {
  await appendJsonl(episodesPath(), event);
}

export async function readEpisodes(limit = 20): Promise<EpisodeEvent[]> {
  const rows = await readJsonl(episodesPath());
  const events: EpisodeEvent[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const at = row["at"];
    const event = row["event"];
    const episode = row["episode"];
    if (typeof at !== "string" || typeof event !== "string" || typeof episode !== "string") {
      continue;
    }
    events.push(row as unknown as EpisodeEvent);
  }
  return events.slice(-limit);
}

/**
 * A one-line human verdict per episode, newest last. This is what --status
 * prints, and what you read when the question is simply "did it work?".
 */
export function summariseEpisodes(events: readonly EpisodeEvent[]): string[] {
  const byEpisode = new Map<string, EpisodeEvent[]>();
  for (const event of events) {
    const list = byEpisode.get(event.episode) ?? [];
    list.push(event);
    byEpisode.set(event.episode, list);
  }

  const lines: string[] = [];
  for (const [episode, list] of byEpisode) {
    const paused = list.find((e) => e.event === "paused");
    const ended = list.find((e) => e.event === "released" || e.event === "killed");
    const sessions = paused?.sessions ?? [];
    const verified = (paused?.verification ?? []).every((v) => v.ok);
    const held =
      ended?.heldMs === undefined ? "still paused" : `held ${formatHeld(ended.heldMs)}`;
    lines.push(
      `  ${episode}  ${paused?.at.slice(0, 19) ?? "?"}  ` +
        `${String(sessions.length)} session(s)  ` +
        `${paused === undefined ? "" : verified ? "VERIFIED paused" : "NOT VERIFIED"}  ` +
        (ended === undefined ? "not yet released" : `${ended.event}, ${held}`),
    );
    for (const session of sessions) {
      lines.push(`      ${session.kind.padEnd(11)} ${session.name.slice(0, 52)}  ${session.cwd ?? ""}`);
    }
    for (const check of paused?.verification ?? []) {
      lines.push(`      ${check.ok ? "ok  " : "FAIL"} ${check.detail}`);
    }
  }
  return lines;
}

function formatHeld(ms: number): string {
  if (ms < 60_000) return `${String(Math.round(ms / 1000))}s`;
  if (ms < 3_600_000) return `${String(Math.round(ms / 60_000))}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}
