#!/usr/bin/env node
/**
 * wsl-memory-watchdog: Windows toast before the WSL2 VM thrashes itself dead.
 *
 * On 2026-07-31 the VM filled its 32GB cap, then took ~30h to consume all 8GB of
 * swap, hit zero, and wedged for 9 minutes with no warning at all. Swap depletion
 * is monotonic and slow, which is exactly what makes a cheap deterministic check
 * worth having: at 5-minute ticks there were hours of lead time going begging.
 *
 * Plain Node on a systemd user timer - no LLM, so a 5-minute cadence is free.
 *
 * Usage:
 *   ./wsl-memory-watchdog.ts              # one tick
 *   ./wsl-memory-watchdog.ts --test       # send a test toast and exit
 *   ./wsl-memory-watchdog.ts --dry-run    # full tick, toast/state only logged
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { sendWindowsToast } from "./src/notify.ts";

const STATE_PATH =
  process.env["WATCHDOG_STATE_PATH"] ??
  `${process.env["HOME"]}/.local/state/wsl-memory-watchdog.json`;

/** Overridable so the threshold logic can be tested against crafted readings. */
const MEMINFO_PATH = process.env["WATCHDOG_MEMINFO_PATH"] ?? "/proc/meminfo";

/** Swap-used percentages that earn a toast. Ascending. */
const SWAP_BUCKETS = [50, 75, 90, 97] as const;

/**
 * Below this much available RAM we toast regardless of swap, because a sudden
 * allocation spike can wedge the VM without touching swap first.
 */
const MEM_AVAILABLE_FLOOR_PCT = 8;

/** Drop back below the last-fired bucket by this much before re-arming it. */
const REARM_HYSTERESIS_PCT = 10;

interface Meminfo {
  memTotalKb: number;
  memAvailableKb: number;
  swapTotalKb: number;
  swapFreeKb: number;
}

interface State {
  lastSwapBucket: number | null;
  lastMemFloorFired: boolean;
  allocFailureCount: number;
}

/**
 * Kernel page-allocation failures are the EARLIEST warning and swap-blind: on
 * 2026-07-30 the first one fired with swap only 10% used, ~25h before the VM
 * wedged. They mean high-order contiguous memory is exhausted through
 * fragmentation, which total-free counters cannot see.
 */
function allocFailureCount(): number | null {
  try {
    const out = execFileSync("dmesg", [], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return (out.match(/page allocation failure/g) ?? []).length;
  } catch {
    // dmesg_restrict, or dmesg missing - degrade to the swap/RAM checks
    return null;
  }
}

function readMeminfo(): Meminfo {
  const fields = new Map<string, number>();
  for (const line of readFileSync(MEMINFO_PATH, "utf8").split("\n")) {
    const match = /^(\w+):\s+(\d+) kB$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      fields.set(match[1], Number(match[2]));
    }
  }
  return {
    memTotalKb: fields.get("MemTotal") ?? 0,
    memAvailableKb: fields.get("MemAvailable") ?? 0,
    swapTotalKb: fields.get("SwapTotal") ?? 0,
    swapFreeKb: fields.get("SwapFree") ?? 0,
  };
}

function readState(): State {
  try {
    const parsed: unknown = JSON.parse(readFileSync(STATE_PATH, "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const raw = parsed as Partial<State>;
      return {
        lastSwapBucket: typeof raw.lastSwapBucket === "number" ? raw.lastSwapBucket : null,
        lastMemFloorFired: raw.lastMemFloorFired === true,
        allocFailureCount:
          typeof raw.allocFailureCount === "number" ? raw.allocFailureCount : 0,
      };
    }
  } catch {
    // first run, or a corrupt file - a fresh baseline is the safe default
  }
  return { lastSwapBucket: null, lastMemFloorFired: false, allocFailureCount: 0 };
}

function writeState(state: State): void {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

/** Top memory holders, so the toast says what to actually go and kill. */
function topProcesses(count: number): string {
  try {
    const out = execFileSync("ps", ["-eo", "rss=,comm=", "--sort=-rss"], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return out
      .split("\n")
      .slice(0, count)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2)
      .map(([rss, comm]) => `${comm} ${(Number(rss) / 1024 / 1024).toFixed(1)}GB`)
      .join(", ");
  } catch {
    return "(process list unavailable)";
  }
}

function highestBucketReached(swapUsedPct: number): number | null {
  let reached: number | null = null;
  for (const bucket of SWAP_BUCKETS) {
    if (swapUsedPct >= bucket) reached = bucket;
  }
  return reached;
}

const gb = (kb: number): string => `${(kb / 1024 / 1024).toFixed(1)}GB`;

async function tick(dryRun: boolean): Promise<void> {
  const info = readMeminfo();
  const state = readState();

  const swapUsedPct =
    info.swapTotalKb > 0
      ? ((info.swapTotalKb - info.swapFreeKb) / info.swapTotalKb) * 100
      : 0;
  const memAvailPct =
    info.memTotalKb > 0 ? (info.memAvailableKb / info.memTotalKb) * 100 : 100;

  // Log the numbers, not just the verdict: "swap 91%" and "swap 12%" are
  // different incidents that look identical in a bare "no action" line.
  const readings =
    `swapUsed=${swapUsedPct.toFixed(1)}% (${gb(info.swapTotalKb - info.swapFreeKb)}` +
    `/${gb(info.swapTotalKb)}) memAvail=${memAvailPct.toFixed(1)}% ` +
    `(${gb(info.memAvailableKb)}/${gb(info.memTotalKb)})`;

  const bucket = highestBucketReached(swapUsedPct);
  const next = { ...state };
  const toasts: { title: string; body: string }[] = [];

  if (bucket !== null && (state.lastSwapBucket === null || bucket > state.lastSwapBucket)) {
    next.lastSwapBucket = bucket;
    toasts.push({
      title: `WSL memory warning - swap ${swapUsedPct.toFixed(0)}% used`,
      body:
        `${gb(info.swapFreeKb)} swap left, ${gb(info.memAvailableKb)} RAM available. ` +
        `At 100% the VM wedges. Top: ${topProcesses(3)}`,
    });
  } else if (
    state.lastSwapBucket !== null &&
    swapUsedPct < state.lastSwapBucket - REARM_HYSTERESIS_PCT
  ) {
    // Re-arm only after a clear recovery, so a value hovering on a boundary
    // cannot toast every single tick.
    const rearmed = highestBucketReached(swapUsedPct);
    console.log(`re-arming: swap fell to ${swapUsedPct.toFixed(1)}%, bucket ${state.lastSwapBucket} -> ${rearmed ?? "none"}`);
    next.lastSwapBucket = rearmed;
  }

  const allocFailures = allocFailureCount();
  if (allocFailures !== null) {
    if (allocFailures < state.allocFailureCount) {
      // Ring buffer rotated; re-baseline rather than report a negative delta.
      console.log(`alloc-failure count fell ${state.allocFailureCount} -> ${allocFailures} (dmesg rotated); re-baselining`);
      next.allocFailureCount = allocFailures;
    } else if (allocFailures > state.allocFailureCount) {
      const added = allocFailures - state.allocFailureCount;
      next.allocFailureCount = allocFailures;
      toasts.push({
        title: `WSL memory fragmentation - ${added} new kernel allocation failure${added === 1 ? "" : "s"}`,
        body:
          `The kernel could not find contiguous memory. This preceded the ` +
          `2026-07-31 freeze by ~25h. ${gb(info.memAvailableKb)} RAM available, ` +
          `swap ${swapUsedPct.toFixed(0)}% used. Top: ${topProcesses(3)}`,
      });
    }
  }

  if (memAvailPct < MEM_AVAILABLE_FLOOR_PCT) {
    if (!state.lastMemFloorFired) {
      next.lastMemFloorFired = true;
      toasts.push({
        title: `WSL memory critical - only ${gb(info.memAvailableKb)} RAM available`,
        body: `${memAvailPct.toFixed(1)}% of ${gb(info.memTotalKb)} free. Top: ${topProcesses(3)}`,
      });
    }
  } else if (state.lastMemFloorFired && memAvailPct > MEM_AVAILABLE_FLOOR_PCT * 2) {
    console.log(`re-arming RAM floor: memAvail back to ${memAvailPct.toFixed(1)}%`);
    next.lastMemFloorFired = false;
  }

  if (toasts.length === 0) {
    console.log(
      `no action: ${readings} allocFailures=${allocFailures ?? "unreadable"} ` +
        `(bucket=${state.lastSwapBucket ?? "none"})`,
    );
  }

  for (const { title, body } of toasts) {
    if (dryRun) {
      console.log(`[dry-run] toast: ${title}\n${body}`);
      continue;
    }
    const delivered = await sendWindowsToast(title, body);
    console.log(`toast ${delivered ? "delivered" : "FAILED (will retry next tick)"}: ${title}`);
    // A failed toast must not advance state, or the warning is lost for good.
    if (!delivered) return;
  }

  if (dryRun) {
    console.log(`[dry-run] state would become ${JSON.stringify(next)}`);
    return;
  }
  writeState(next);
}

const args = new Set(process.argv.slice(2));

if (args.has("--test")) {
  const ok = await sendWindowsToast(
    "WSL memory watchdog",
    "Test toast - the notification pipeline works.",
  );
  console.log(ok ? "test toast sent" : "test toast FAILED");
  process.exit(ok ? 0 : 1);
}

await tick(args.has("--dry-run"));
