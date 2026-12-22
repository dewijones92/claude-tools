/**
 * The fzf version gate. Two-line session rows need multi-line list items,
 * which arrived in fzf 0.53 - and Debian still ships 0.44, so getting this
 * comparison wrong means either a false rejection or a mangled list.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  formatVersion,
  meetsMinimum,
  MINIMUM_FZF,
  parseFzfVersion,
} from "./src/fzf.ts";

test("the version is read out of whatever fzf prints", () => {
  assert.deepEqual(parseFzfVersion("0.74.1 (eae8d9d2)"), [0, 74, 1]);
  assert.deepEqual(parseFzfVersion("0.44.1 (debian)"), [0, 44, 1]);
  assert.deepEqual(parseFzfVersion("0.53.0"), [0, 53, 0]);
  assert.deepEqual(parseFzfVersion("fzf 1.0.2\n"), [1, 0, 2]);
  assert.equal(parseFzfVersion("not a version"), null);
  assert.equal(parseFzfVersion(""), null);
});

test("the minimum is enforced per component, not by string order", () => {
  assert.equal(meetsMinimum([0, 53, 0]), true, "exactly the minimum passes");
  assert.equal(meetsMinimum([0, 74, 1]), true);
  assert.equal(meetsMinimum([1, 0, 0]), true);
  assert.equal(meetsMinimum([0, 44, 1]), false, "Debian's build is too old");
  assert.equal(meetsMinimum([0, 52, 9]), false);
  // 0.9 > 0.53 as text, but not as a version
  assert.equal(meetsMinimum([0, 9, 0]), false);
  assert.equal(meetsMinimum([0, 100, 0]), true);
});

test("patch-level minimums compare correctly", () => {
  assert.equal(meetsMinimum([1, 2, 3], [1, 2, 4]), false);
  assert.equal(meetsMinimum([1, 2, 4], [1, 2, 4]), true);
  assert.equal(meetsMinimum([1, 3, 0], [1, 2, 4]), true);
});

test("the documented minimum is the one the code enforces", () => {
  assert.equal(formatVersion(MINIMUM_FZF), "0.53.0");
});
