/**
 * Cache and backoff policy for the usage endpoint.
 *
 * The fixture HOME holds an already-expired fake OAuth token, so every
 * "fetch" fails in readAccessToken before any socket is opened - the tests
 * are offline and deterministic. HOME and XDG_CACHE_HOME are set before the
 * module is imported because it resolves both paths at load time.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

const root = mkdtempSync(join(tmpdir(), "plan-limits-test-"));
process.env["HOME"] = root;
process.env["XDG_CACHE_HOME"] = join(root, "cache");
after(() => rmSync(root, { recursive: true, force: true }));

mkdirSync(join(root, ".claude"), { recursive: true });
writeFileSync(
  join(root, ".claude", ".credentials.json"),
  JSON.stringify({ claudeAiOauth: { accessToken: "fake-test-token", expiresAt: 1 } }),
);

const CACHE_PATH = join(root, "cache", "claude-usage", "plan-limits.json");
mkdirSync(join(root, "cache", "claude-usage"), { recursive: true });

const EXPIRED_TOKEN_ERROR = "OAuth token expired - run any Claude Code session to refresh it";
const RATE_LIMITED = "https://api.anthropic.com/api/oauth/usage returned HTTP 429";

const { fetchPlanLimits } = await import("./src/plan-limits.ts");

function data(ageMs: number): unknown {
  return {
    as_of: new Date(Date.now() - ageMs).toISOString(),
    plan: null,
    limits: [{ kind: "weekly_all", scope: null, percent_used: 86, severity: "warning", resets_at: null, is_active: true }],
    extra_usage_credits: null,
  };
}

function writeCache(envelope: Record<string, unknown>): void {
  writeFileSync(CACHE_PATH, JSON.stringify(envelope));
}

test("a recent failure backs off and reports the recorded reason", async () => {
  writeCache({
    last_attempt_at: new Date().toISOString(),
    data: data(120_000),
    last_error: RATE_LIMITED,
  });
  const limits = await fetchPlanLimits();
  assert.ok(!("error" in limits));
  assert.match(limits.fetch_error ?? "", /backing off/);
  assert.match(limits.fetch_error ?? "", /HTTP 429/);
  assert.equal(limits.limits[0]?.percent_used, 86); // last good data still served
});

test("an envelope written before last_error existed still parses", async () => {
  writeCache({ last_attempt_at: new Date().toISOString(), data: data(120_000) });
  const limits = await fetchPlanLimits();
  assert.ok(!("error" in limits));
  assert.equal(limits.fetch_error, "usage endpoint failing - backing off before retrying");
});

test("ignoreBackoff attempts anyway, and serves stale data when that fails", async () => {
  writeCache({
    last_attempt_at: new Date().toISOString(),
    data: data(120_000),
    last_error: RATE_LIMITED,
  });
  const limits = await fetchPlanLimits({ ignoreBackoff: true });
  assert.ok(!("error" in limits));
  // the real attempt happened: the failure is now this call's, not the cache's
  assert.equal(limits.fetch_error, EXPIRED_TOKEN_ERROR);
  assert.equal(limits.limits[0]?.percent_used, 86);
});

test("a failed attempt records its reason and keeps the last good data", async () => {
  writeCache({ last_attempt_at: new Date(Date.now() - 600_000).toISOString(), data: data(600_000) });
  await fetchPlanLimits();
  const envelope: unknown = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
  assert.ok(envelope !== null && typeof envelope === "object");
  const record = envelope as Record<string, unknown>;
  assert.equal(record["last_error"], EXPIRED_TOKEN_ERROR);
  assert.notEqual(record["data"], null);
});

test("data inside the fresh window is served without any attempt", async () => {
  writeCache({ last_attempt_at: new Date().toISOString(), data: data(1_000), last_error: RATE_LIMITED });
  const limits = await fetchPlanLimits({ ignoreBackoff: true });
  assert.ok(!("error" in limits));
  assert.equal(limits.fetch_error, undefined);
});

test("backoff with nothing cached is an error, not empty data", async () => {
  writeCache({ last_attempt_at: new Date().toISOString(), data: null, last_error: RATE_LIMITED });
  const limits = await fetchPlanLimits();
  assert.ok("error" in limits);
  assert.match(limits.error, /HTTP 429/);
});

const UNREADABLE_BODIES: Record<string, unknown> = {
  "the limits list is renamed": { windows: [{ kind: "session", percent: 99 }] },
  "every percent is null": { limits: [{ kind: "session", percent: null }] },
  "the limits list is empty": { limits: [] },
};
function answerWith(t: TestContext, body: unknown): void {
  const credentials = join(root, ".claude", ".credentials.json");
  const expired = readFileSync(credentials, "utf8");
  t.after(() => writeFileSync(credentials, expired));
  writeFileSync(
    credentials,
    JSON.stringify({ claudeAiOauth: { accessToken: "fake-test-token", expiresAt: Date.now() + 3_600_000 } }),
  );
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(body)));
  writeCache({ last_attempt_at: new Date(Date.now() - 600_000).toISOString(), data: data(600_000) });
}

test("a reply's percentages, kinds and reset times are read as they are", async (t) => {
  const resetsAt = "2030-01-01T00:00:00Z";
  answerWith(t, {
    limits: [
      { kind: "session", percent: 98, resets_at: resetsAt, is_active: true },
      { kind: "weekly_all", percent: 41.5, resets_at: resetsAt, is_active: false },
    ],
  });
  const limits = await fetchPlanLimits();
  assert.ok(!("error" in limits));
  assert.equal(limits.fetch_error, undefined);
  assert.deepEqual(
    limits.limits.map((limit) => [limit.kind, limit.percent_used, limit.resets_at]),
    [
      ["session", 98, resetsAt],
      ["weekly_all", 41.5, resetsAt],
    ],
  );
});

for (const [name, body] of Object.entries(UNREADABLE_BODIES)) {
  test(`a reply is an error, not an empty reading, when ${name}`, async (t) => {
    answerWith(t, body);

    const limits = await fetchPlanLimits();
    assert.ok(!("error" in limits));
    assert.match(limits.fetch_error ?? "", /no readable limits/);
    assert.equal(limits.limits[0]?.percent_used, 86);
  });
}

test("a cached reading dated in the future is fetched again, not trusted", async () => {
  writeCache({ last_attempt_at: new Date(0).toISOString(), data: data(-3_600_000), last_error: null });
  const limits = await fetchPlanLimits();
  assert.ok(!("error" in limits));
  assert.equal(limits.fetch_error, EXPIRED_TOKEN_ERROR);
});
