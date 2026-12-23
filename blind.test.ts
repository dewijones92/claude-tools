import assert from "node:assert/strict";
import { test } from "node:test";

import { blindAfterMs, decideBlind } from "./src/blind.ts";
import { isFreshReading, readingAgeMs, TOKEN_EXPIRED_ERROR } from "./src/plan-limits.ts";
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

test("no subscription login pauses, because a running Claude would be on a paid key", () => {
  assert.equal(decideBlind({ ...base, error: "no access token in credentials file" }).action, "pause");
});

test("the closer to the limit, the sooner an unreadable figure counts as blind", () => {
  assert.equal(blindAfterMs(true, 50), 600_000);
  assert.equal(blindAfterMs(true, 90), 120_000);
  assert.equal(blindAfterMs(false, 99), 600_000);
});

test("no login counts as blind at once, however fresh the last figure is", () => {
  const missing = "no access token in credentials file";
  assert.equal(blindAfterMs(true, 5, missing), 0);
  assert.equal(blindAfterMs(false, 5, missing), 600_000);
  assert.equal(blindAfterMs(true, 5, TOKEN_EXPIRED_ERROR), 600_000);
});

test("a reading from the future is never fresh", () => {
  assert.equal(readingAgeMs("2099-01-01T00:00:00Z", NOW), Number.POSITIVE_INFINITY);
  assert.equal(readingAgeMs("not a date", NOW), Number.POSITIVE_INFINITY);
  assert.equal(readingAgeMs(EARLIER, NOW), 3_600_000);
  assert.equal(isFreshReading("2026-12-22T11:59:30Z", NOW), true);
  assert.equal(isFreshReading("2026-12-22T12:00:03Z", NOW), false);
});

test("a clock that slipped a few seconds does not make the last reading useless", () => {
  assert.equal(readingAgeMs("2026-12-22T12:00:03Z", NOW), 0);
});

test("an expired token releases once the breached window has reset", () => {
  const lastKnown = [{ percent: 99, resetsAt: EARLIER }];
  assert.equal(decideBlind({ ...base, error: TOKEN_EXPIRED_ERROR, lastKnown }).action, "release");
});

test("an expired token inside a breached window keeps pausing, new sessions too", () => {
  for (const resetsAt of [LATER, null]) {
    const lastKnown = [{ percent: 99, resetsAt }];
    assert.equal(decideBlind({ ...base, error: TOKEN_EXPIRED_ERROR, lastKnown }).action, "pause");
  }
});

test("an unusable threshold falls back to 99 rather than disarming", () => {
  assert.equal(killThreshold("98"), 98);
  for (const raw of [undefined, "", "abc", "0", "90", "101"]) assert.equal(killThreshold(raw), 99);
});
