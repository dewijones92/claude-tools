import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "watchdog-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

function dryRun(availableKb: number, swapFreeKb: number): string {
  const meminfo = join(root, "meminfo");
  const state = join(root, "state.json");
  writeFileSync(
    meminfo,
    [
      "MemTotal: 1000000 kB",
      `MemAvailable: ${availableKb} kB`,
      "SwapTotal: 1000000 kB",
      `SwapFree: ${swapFreeKb} kB`,
    ].join("\n"),
  );
  const run = spawnSync(process.execPath, [join(import.meta.dirname, "wsl-memory-watchdog.ts"), "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, WATCHDOG_MEMINFO_PATH: meminfo, WATCHDOG_STATE_PATH: state },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(state), false);
  return run.stdout;
}

test("plenty of memory warns about neither swap nor RAM", () => {
  assert.doesNotMatch(dryRun(500_000, 900_000), /toast: WSL memory (warning|critical)/);
});

test("swap nearly full warns", () => {
  assert.match(dryRun(500_000, 90_000), /toast: WSL memory warning - swap 91% used/);
});

test("very little RAM warns even with swap free", () => {
  assert.match(dryRun(50_000, 900_000), /toast: WSL memory critical/);
});
