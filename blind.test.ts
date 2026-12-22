import assert from "node:assert/strict";
import { test } from "node:test";

import { decideBlind } from "./src/blind.ts";
import { TOKEN_EXPIRED_ERROR } from "./src/plan-limits.ts";
import { killThreshold } from "./src/thresholds.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const LATER = "2026-12-22T15:00:00Z";
const EARLIER = "2026-12-22T11:00:00Z";
const base = { enabled: true, error: "HTTP 429", lastKnown: [], threshold: 98, now: NOW };

test("nothing happens unless it is switched on", () => {
  assert.equal(decideBlind({ ...base, enabled: false }).action, "none");
});

test("an unreadable endpoint pauses, because Claude may be spending", () => {
  assert.equal(decideBlind(base).action, "pause");
});

test("signed out is not a reason to pause: signing in needs a running Claude", () => {
  assert.equal(decideBlind({ ...base, error: "no access token in credentials file" }).action, "none");
});

test("an expired token releases once the breached window has reset", () => {
  const lastKnown = [{ percent: 99, resetsAt: EARLIER }];
  assert.equal(decideBlind({ ...base, error: TOKEN_EXPIRED_ERROR, lastKnown }).action, "release");
});

test("an expired token inside a breached window stays paused", () => {
  for (const resetsAt of [LATER, null]) {
    const lastKnown = [{ percent: 99, resetsAt }];
    assert.equal(decideBlind({ ...base, error: TOKEN_EXPIRED_ERROR, lastKnown }).action, "none");
  }
});

test("an unusable threshold falls back to 99 rather than disarming", () => {
  assert.equal(killThreshold("98"), 98);
  for (const raw of [undefined, "", "abc", "0", "90", "101"]) assert.equal(killThreshold(raw), 99);
});
