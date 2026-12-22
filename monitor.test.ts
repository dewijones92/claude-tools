/**
 * End-to-end monitor ticks, driven as subprocesses against a fixture HOME and
 * cache. Two safety measures make the kill tripwire testable at all:
 *
 *  - every tick runs inside a PID namespace (unshare --pid --mount-proc), so
 *    the only process it can see besides itself is a decoy named "claude" -
 *    the real Claude sessions running this test are outside the namespace and
 *    invisible to it;
 *  - an empty dir is bind-mounted over /mnt/c with PATH cleared, so
 *    sendWindowsToast finds no powershell.exe and a test kill cannot pop a
 *    real "Claude stopped" toast on the desktop.
 *
 * The fixture credentials are an expired fake token, so the fetch inside each
 * tick fails without a socket - which is the point: these tests are about what
 * a tick does when the endpoint gives it nothing.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const MONITOR = join(import.meta.dirname, "claude-usage-monitor.ts");
const RATE_LIMITED = "https://api.anthropic.com/api/oauth/usage returned HTTP 429";

const FAR_RESET_MS = 8 * 3_600_000;
const NEAR_RESET_MS = 30 * 60_000;
/**
 * Every breach freezes now, so a test that wants the KILL path has to opt in
 * the same way a human would: by creating the file.
 */
function killFixture(name: string, ageMs: number, limits: readonly LimitSpec[]): string {
  const home = fixture(name, ageMs, limits);
  writeFileSync(join(home, "cache", "claude-usage", "prefer-kill"), "");
  return home;
}

const root = mkdtempSync(join(tmpdir(), "monitor-test-"));
const emptyDir = join(root, "empty");
const fakeClaude = join(root, "bin", "claude");
after(() => rmSync(root, { recursive: true, force: true }));

let namespaceAvailable = false;

before(() => {
  mkdirSync(emptyDir, { recursive: true });
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync("/bin/sleep", fakeClaude); // comm becomes "claude", so the tripwire matches it
  namespaceAvailable =
    spawnSync("unshare", ["--user", "--map-root-user", "--fork", "--pid", "--mount-proc", "true"])
      .status === 0;
});

interface LimitSpec {
  readonly kind: string;
  readonly percent: number;
  readonly resetsInMs?: number;
}

/** A HOME + cache pair holding one cached reading of the given age. */
function fixture(name: string, ageMs: number, limits: readonly LimitSpec[]): string {
  const home = join(root, name);
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "fake-test-token", expiresAt: 1 } }),
  );
  mkdirSync(join(home, "cache", "claude-usage"), { recursive: true });
  fixtureLimits(home, limits, ageMs);
  return home;
}

/**
 * Replace only the cached reading, leaving the rest of the fixture home in
 * place - a restore test needs the manifest an earlier breaching tick wrote.
 */
function fixtureLimits(home: string, limits: readonly LimitSpec[], ageMs: number): void {
  writeFileSync(
    join(home, "cache", "claude-usage", "plan-limits.json"),
    JSON.stringify({
      // a failed attempt one second ago: without ignoreBackoff the tick would
      // never even reach the endpoint, which is the bug this file guards
      last_attempt_at: new Date(Date.now() - 1_000).toISOString(),
      last_error: RATE_LIMITED,
      data: {
        as_of: new Date(Date.now() - ageMs).toISOString(),
        plan: null,
        limits: limits.map((limit) => ({
          kind: limit.kind,
          scope: null,
          percent_used: limit.percent,
          severity: "warning",
          resets_at:
            limit.resetsInMs === undefined
              ? null
              : new Date(Date.now() + limit.resetsInMs).toISOString(),
          is_active: true,
        })),
        extra_usage_credits: null,
      },
    }),
  );
}

interface TickResult {
  readonly output: string;
  readonly decoySurvived: boolean;
  /** Linux state letter. "S" while cgroup-frozen; "T" only on the SIGSTOP fallback. */
  readonly decoyState: string;
  /** The decoy cgroup's freezer value after the tick: "1" means paused. */
  readonly decoyFrozen: string;
}

/**
 * A stand-in for the real CLI that answers `agents --json` with fixture
 * sessions. The capture-before-kill path cannot be reached any other way in a
 * sandbox: the real CLI would need a daemon, a network and real tokens.
 */
function stubClaudeCli(agents: readonly Record<string, unknown>[]): string {
  const path = join(root, "bin", `claude-stub-${String(agents.length)}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(
    path,
    ["#!/bin/sh", `if [ "$1" = "agents" ]; then echo '${JSON.stringify(agents)}'; exit 0; fi`, "exit 1", ""].join(
      "\n",
    ),
    { mode: 0o755 },
  );
  return path;
}

/**
 * The decoy needs its OWN cgroup. Inside the namespace it would otherwise
 * inherit the monitor's, which the freezer deliberately skips - freezing your
 * own scope stops the process that has to release everything later.
 */
const USER_CGROUP = `/sys/fs/cgroup/user.slice/user-${String(process.getuid?.() ?? 1000)}.slice/user@${String(process.getuid?.() ?? 1000)}.service`;

/** Marker: leave the decoy in the monitor's cgroup, to exercise the self-skip. */
const SHARE_CGROUP = new Set<string>();
function fixtureNoCgroup(name: string, ageMs: number, limits: readonly LimitSpec[]): string {
  const home = fixture(name, ageMs, limits);
  SHARE_CGROUP.add(home);
  return home;
}

const IN_CONTAINER = new Set<string>();
function fixtureInContainer(name: string, ageMs: number, limits: readonly LimitSpec[]): string {
  const home = fixtureNoCgroup(name, ageMs, limits);
  IN_CONTAINER.add(home);
  return home;
}

function tick(home: string, args: readonly string[], envPrefix = "", preStop = false): TickResult {
  const cg = `${USER_CGROUP}/monitortest-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`;
  const script = [
    // refuse to run a tick that can see the host's processes: a real kill here
    // would take out the very sessions running these tests
    "visible=$(ls /proc | grep -cE '^[0-9]+$')",
    'if [ "$visible" -gt 20 ]; then echo "NOT_ISOLATED visible=$visible"; exit 90; fi',
    `mount --bind ${emptyDir} /mnt/c 2>/dev/null || true`,
    `${fakeClaude} 60 &`,
    "decoy=$!",
    ...(SHARE_CGROUP.has(home)
      ? []
      : [`mkdir -p ${cg} 2>/dev/null && echo "$decoy" > ${cg}/cgroup.procs 2>/dev/null || true`]),
    // pre-freezing lets one tick prove it THAWS, rather than only that it froze.
    // Wait for the exec first: SIGSTOP delivered before execve leaves a stopped
    // *bash*, which is correctly not a Claude process and so is never thawed.
    ...(preStop
      ? [
          'for i in $(seq 1 100); do grep -q claude /proc/$decoy/comm 2>/dev/null && break; sleep 0.05; done',
          'echo "PRE_COMM=$(cat /proc/$decoy/comm)"',
          `echo 1 > ${cg}/cgroup.freeze 2>/dev/null || true`,
          `echo "PRE_FROZEN=$(cat ${cg}/cgroup.freeze 2>/dev/null || echo none)"`,
        ]
      : []),
    `PATH=/nonexistent ${envPrefix} ${process.execPath} ${MONITOR} ${args.join(" ")} 2>&1`,
    'if kill -0 "$decoy" 2>/dev/null; then echo DECOY_ALIVE; else echo DECOY_DEAD; fi',
    'echo "DECOY_STATE=$(awk \'{print $3}\' /proc/$decoy/stat 2>/dev/null || echo gone)"',
    `echo "DECOY_FROZEN=$(cat ${cg}/cgroup.freeze 2>/dev/null || echo none)"`,
    `echo 0 > ${cg}/cgroup.freeze 2>/dev/null || true`,
    'kill -CONT "$decoy" 2>/dev/null || true',
    'kill -9 "$decoy" 2>/dev/null || true',
    `sleep 0.2; rmdir ${cg} 2>/dev/null || true`,
  ].join("\n");
  const run = spawnSync(
    "unshare",
    [
      "--user", "--map-root-user", "--fork", "--pid", "--mount-proc",
      ...(IN_CONTAINER.has(home) ? ["--cgroup"] : []),
      "bash", "-c", script,
    ],
    {
      encoding: "utf8",
      env: { HOME: home, XDG_CACHE_HOME: join(home, "cache"), PATH: process.env["PATH"] ?? "" },
    },
  );
  const output = `${run.stdout}${run.stderr}`;
  assert.doesNotMatch(output, /NOT_ISOLATED/, "namespace isolation failed - refusing to judge");
  assert.ok(output.includes("DECOY_ALIVE") || output.includes("DECOY_DEAD"), output);
  return {
    output,
    decoySurvived: output.includes("DECOY_ALIVE"),
    decoyState: /DECOY_STATE=(\S+)/.exec(output)?.[1] ?? "unknown",
    decoyFrozen: /DECOY_FROZEN=(\S+)/.exec(output)?.[1] ?? "unknown",
  };
}

test("a 429 does not stop a tick: the last good reading still drives it", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output } = tick(fixture("usable", 120_000, [{ kind: "weekly_all", percent: 86 }]), [
    "--dry-run",
  ]);
  assert.doesNotMatch(output, /tick\.skipped/);
  assert.match(output, /working from the last good reading/);
  assert.doesNotMatch(output, /kill\.breach/); // 86% is below the tripwire
});

test("a reading too old to trust skips the tick and says how old", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output } = tick(fixture("ancient", 30 * 60_000, [{ kind: "weekly_all", percent: 99 }]), [
    "--dry-run",
  ]);
  assert.match(output, /tick\.skipped/);
  assert.match(output, /last good reading 30m old/);
  assert.doesNotMatch(output, /kill\.breach/); // not on data this stale, even at 99%
});

test("a breach on a stale-but-usable reading trips the wire", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output, decoySurvived } = tick(
    killFixture("breach", 120_000, [{ kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS }]),
    ["--dry-run"],
  );
  assert.match(output, /kill\.breach/);
  assert.match(output, /Would kill 1 Claude process/);
  assert.match(output, /toast\.dry-run Claude usage limit - Claude stopped/);
  assert.ok(decoySurvived, "--dry-run must not kill anything");
});

test("a breach whose window has already reset is ignored while stale", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output, decoySurvived } = tick(
    fixture("rolled-over", 120_000, [{ kind: "session", percent: 99, resetsInMs: -60_000 }]),
    ["--dry-run"],
  );
  assert.doesNotMatch(output, /kill\.breach/);
  assert.ok(decoySurvived);
});

test("a fresh breach is acted on even past its reset time", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // fresh data is the endpoint's own word on the current window - unlike a
  // stale reading, a resets_at in the past is no reason to doubt it
  const { output } = tick(
    killFixture("fresh", 1_000, [{ kind: "session", percent: 99, resetsInMs: -60_000 }]),
    ["--dry-run"],
  );
  assert.doesNotMatch(output, /working from the last good reading/);
  assert.match(output, /kill\.breach/);
});

test("without --dry-run the tripwire actually kills", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output, decoySurvived } = tick(
    killFixture("armed", 120_000, [{ kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS }]),
    [],
  );
  assert.match(output, /Killed 1 Claude process/);
  assert.equal(decoySurvived, false);
});

const BACKGROUND_AGENT = {
  pid: 560148, // a live agent reports its engine pid; a dead record has none
  id: "b4708de2",
  sessionId: "44444444-2222-3333-4444-555555555555",
  cwd: "/home/user/code/thing",
  kind: "background",
  name: "long running task",
};
const INTERACTIVE_SESSION = {
  pid: 492235,
  sessionId: "55555555-2222-3333-4444-555555555555",
  cwd: "/home/user/code/other",
  kind: "interactive",
  name: "claude-08",
};

test("background agents are queued for restore before the kill, interactive ones are not", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const home = killFixture("capture", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([BACKGROUND_AGENT, INTERACTIVE_SESSION]);
  const { output } = tick(home, [], `CLAUDE_CLI_BIN=${stub}`);

  assert.match(output, /manifest\.capture queued background agents for restore/);
  assert.match(output, /queued=1/);
  assert.match(output, /interactiveNotQueued=1/);

  const manifest = JSON.parse(
    readFileSync(join(home, "cache", "claude-usage", "killed-agents.json"), "utf8"),
  ) as { pending: { sessionId: string; cwd: string }[] };
  assert.equal(manifest.pending.length, 1);
  assert.equal(manifest.pending[0]?.sessionId, BACKGROUND_AGENT.sessionId);
  assert.equal(manifest.pending[0]?.cwd, BACKGROUND_AGENT.cwd);
});

test("long-dead background records are not resurrected", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // `claude agents` keeps listing sessions that ended weeks ago with no pid.
  // The tripwire did not kill those, so the loop must not bring them back -
  // the E2E on 2026-08-08 restored four from the previous month before this.
  const stale = {
    id: "2404e698",
    sessionId: "66666666-2222-3333-4444-555555555555",
    cwd: "/home/user",
    kind: "background",
    name: "abandoned last month",
    state: "blocked",
  };
  const home = killFixture("stale-records", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([stale, BACKGROUND_AGENT]);
  const { output } = tick(home, [], `CLAUDE_CLI_BIN=${stub}`);

  assert.match(output, /manifest\.capture\.skipped/);
  assert.match(output, /notRunning=1/);
  const manifest = JSON.parse(
    readFileSync(join(home, "cache", "claude-usage", "killed-agents.json"), "utf8"),
  ) as { pending: { sessionId: string }[] };
  assert.equal(manifest.pending.length, 1);
  assert.equal(manifest.pending[0]?.sessionId, BACKGROUND_AGENT.sessionId);
});

test("a listing of only dead records queues nothing at all", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const home = killFixture("all-stale", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([{ ...BACKGROUND_AGENT, pid: undefined }]);
  const { output } = tick(home, [], `CLAUDE_CLI_BIN=${stub}`);
  assert.match(output, /no running background agents to queue/);
  assert.doesNotMatch(output, /manifest\.capture queued/);
});

test("the queue is written before the processes die, not after", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // the whole design depends on this order: once the daemon is dead the agent
  // stops being listed, so a capture that ran afterwards would find nothing
  const home = killFixture("ordering", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([BACKGROUND_AGENT]);
  const { output } = tick(home, [], `CLAUDE_CLI_BIN=${stub}`);
  const capturedAt = output.indexOf("manifest.capture queued");
  const killedAt = output.indexOf("kill.done tripwire fired");
  assert.ok(capturedAt >= 0 && killedAt >= 0, output);
  assert.ok(capturedAt < killedAt, "capture must be logged before the kill");
});

test("a CLI that cannot be asked is loud, and never blocks the kill", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const home = killFixture("capture-fails", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const { output, decoySurvived } = tick(home, [], "CLAUDE_CLI_BIN=/bin/false");
  assert.match(output, /manifest\.capture-failed/);
  assert.match(output, /nothing will be restored/);
  assert.equal(decoySurvived, false, "the kill still happens - a limit at 100% is worse");
});

test("a tick below the threshold restores what an earlier tick queued", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const home = killFixture("recover", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([BACKGROUND_AGENT]);
  tick(home, [], `CLAUDE_CLI_BIN=${stub}`); // breach: queue it

  // rewrite the same fixture at a recovered percentage, keeping the manifest
  fixtureLimits(home, [{ kind: "weekly_all", percent: 12, resetsInMs: FAR_RESET_MS }], 1_000);
  const { output } = tick(home, ["--dry-run"], `CLAUDE_CLI_BIN=${stub}`);
  assert.match(output, /restore\.start all limits under 90%/);
  assert.match(output, /restore\.dry-run would resume background agent/);
});

test("a recovered tick with a queued agent still holds off while the limit is high", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const home = killFixture("hold", 120_000, [
    { kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS },
  ]);
  const stub = stubClaudeCli([BACKGROUND_AGENT]);
  tick(home, [], `CLAUDE_CLI_BIN=${stub}`);

  // 92% is below the 99% kill line but above the 90% resume line
  fixtureLimits(home, [{ kind: "weekly_all", percent: 92, resetsInMs: FAR_RESET_MS }], 1_000);
  const { output } = tick(home, ["--dry-run"], `CLAUDE_CLI_BIN=${stub}`);
  assert.match(output, /restore\.skipped highest limit 92% still >= 90%/);
  assert.doesNotMatch(output, /restore\.dry-run/);
});

test("a breach whose reset is close FREEZES rather than kills", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // freezing loses nothing - not the context, nor session-only state like
  // ultracode that no CLI flag can restore
  const { output, decoySurvived, decoyState, decoyFrozen } = tick(
    fixture("freeze-near", 1_000, [
      { kind: "session", percent: 99, resetsInMs: NEAR_RESET_MS },
    ]),
    [],
  );
  assert.match(output, /freeze\.decided/);
  assert.match(output, /pausing unconditionally/);
  assert.match(output, /freeze\.done Claude processes paused/);
  assert.equal(decoySurvived, true, "pausing must not kill it");
  assert.equal(decoyFrozen, "1", "its cgroup must be frozen");
  assert.equal(decoyState, "S", "cgroup-frozen, NOT SIGSTOPped - that is the whole point");
  assert.doesNotMatch(output, /kill\.done/);
});

test("a reset days away no longer forces a kill - it still freezes", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // the old design predicted from resets_at and killed whenever the wait looked
  // long, throwing sessions away before anything had actually gone wrong
  const { output, decoySurvived, decoyFrozen } = tick(
    fixture("freeze-far", 1_000, [{ kind: "weekly_all", percent: 99, resetsInMs: FAR_RESET_MS }]),
    [],
  );
  assert.match(output, /freeze\.done Claude processes paused/);
  assert.doesNotMatch(output, /kill\.done/);
  assert.equal(decoySurvived, true);
  assert.equal(decoyFrozen, "1");
});

test("a breach with no known reset time still freezes", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output, decoyFrozen } = tick(
    fixture("freeze-unknown", 1_000, [{ kind: "weekly_scoped", percent: 99 }]),
    [],
  );
  assert.match(output, /freeze\.done/);
  assert.equal(decoyFrozen, "1");
});

test("killing happens only when explicitly opted into, never by default", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const limits = [{ kind: "session", percent: 99, resetsInMs: NEAR_RESET_MS }];

  const optedIn = tick(killFixture("escalate", 1_000, limits), []);
  assert.match(optedIn.output, /freeze\.escalated/);
  assert.match(optedIn.output, /kill requested by/);
  assert.match(optedIn.output, /kill\.done tripwire fired/);
  assert.equal(optedIn.decoySurvived, false);

  // the identical breach without the opt-in file freezes instead
  const byDefault = tick(fixture("escalate-default", 1_000, limits), []);
  assert.match(byDefault.output, /freeze\.done/);
  assert.doesNotMatch(byDefault.output, /kill\.done/);
  assert.equal(byDefault.decoyFrozen, "1");
});

test("a recovered tick thaws whatever was frozen", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // the decoy is SIGSTOPped before the tick runs, so this proves the thaw
  // rather than merely that the tick completed
  const { output, decoyFrozen, decoySurvived } = tick(
    fixture("thaw", 1_000, [{ kind: "session", percent: 12, resetsInMs: NEAR_RESET_MS }]),
    [],
    "",
    true,
  );
  assert.match(output, /PRE_COMM=claude/, "precondition: the decoy really is a Claude process");
  assert.match(output, /PRE_FROZEN=1/, "precondition: the decoy started paused");
  assert.match(output, /thaw\.done Claude processes released/);
  assert.match(output, /affected=1/);
  assert.equal(decoySurvived, true);
  assert.equal(decoyFrozen, "0", "its cgroup must have been released");
});

test("thawing is idempotent: a tick with nothing frozen stays quiet", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output } = tick(
    fixture("thaw-noop", 1_000, [{ kind: "session", percent: 12, resetsInMs: NEAR_RESET_MS }]),
    [],
  );
  assert.doesNotMatch(output, /thaw\.done/, "nothing was frozen, so nothing is reported");
});

test("the monitor never freezes its own cgroup", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  // freezing the scope it lives in would stop the process that has to release
  // everything later - an unrecoverable state, since nothing else thaws
  const { output } = tick(
    fixtureNoCgroup("self-skip", 1_000, [
      { kind: "session", percent: 99, resetsInMs: NEAR_RESET_MS },
    ]),
    [],
  );
  assert.match(output, /freeze\.self-skipped/);
  assert.match(output, /freeze\.done Claude processes paused affected=0 cgroups=0/);
});

test("in a container, where everything shares one cgroup, Claude alone is paused", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const { output, decoyState, decoySurvived } = tick(
    fixtureInContainer("container", 1_000, [
      { kind: "session", percent: 99, resetsInMs: NEAR_RESET_MS },
    ]),
    [],
  );
  assert.match(output, /freeze\.fallback/);
  assert.match(output, /tick\.done/, "the monitor itself must keep running");
  assert.equal(decoyState, "T");
  assert.equal(decoySurvived, true);
});

test("the pause threshold can be lowered, and is 99 unless it is", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const limits = [{ kind: "session", percent: 98, resetsInMs: NEAR_RESET_MS }];
  assert.doesNotMatch(tick(fixture("at-98-default", 1_000, limits), []).output, /kill\.breach/);
  const lowered = tick(fixture("at-98-lowered", 1_000, limits), [], "CLAUDE_USAGE_MONITOR_PAUSE_PERCENT=98");
  assert.match(lowered.output, /kill\.breach/);
  assert.equal(lowered.decoyFrozen, "1");
});

test("an expired token releases a paused Claude, but only when asked to act blind", (t) => {
  if (!namespaceAvailable) { t.skip("no PID namespace available"); return; }
  const limits = [{ kind: "session", percent: 99, resetsInMs: -60_000 }];
  const untouched = tick(fixture("blind-default", 30 * 60_000, limits), [], "", true);
  assert.equal(untouched.decoyFrozen, "1");
  const released = tick(
    fixture("blind-release", 30 * 60_000, limits), [], "CLAUDE_USAGE_MONITOR_PAUSE_WHEN_BLIND=1", true,
  );
  assert.match(released.output, /PRE_FROZEN=1/);
  assert.equal(released.decoyFrozen, "0");
});
