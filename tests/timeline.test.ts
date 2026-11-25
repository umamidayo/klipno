import { test } from "node:test";
import assert from "node:assert/strict";
import * as T from "../src/lib/timeline.ts";

test("split + remove produces the right kept ranges", () => {
  let c = T.initCuts(30);
  c = T.split(c, 10);
  c = T.split(c, 20);
  assert.deepEqual(c.bounds, [0, 10, 20, 30]);
  c = T.toggle(c, 1);
  assert.deepEqual(T.keptRanges(c), [{ start: 0, end: 10 }, { start: 20, end: 30 }]);
  assert.equal(T.keptDuration(c), 20);
  assert.equal(T.nextKeptStart(c, 12), 20);
  assert.equal(T.nextKeptStart(c, 29.995), null);
});

test("splitting near an existing bound is a no-op", () => {
  const c = T.split(T.initCuts(10), 5);
  assert.equal(T.split(c, 5.05), c);
  assert.equal(T.split(c, 0.01), c);
});

test("mark in/out trims both ends", () => {
  let c = T.markIn(T.initCuts(30), 4);
  c = T.markOut(c, 25);
  assert.deepEqual(T.keptRanges(c), [{ start: 4, end: 25 }]);
});

test("adjacent kept pieces merge, bounds clamp, merge removes bound", () => {
  let c = T.split(T.split(T.initCuts(30), 10), 20);
  assert.deepEqual(T.keptRanges(c), [{ start: 0, end: 30 }]);
  c = T.moveBound(c, 1, 25);
  assert.ok(Math.abs(c.bounds[1] - (20 - T.MIN_PIECE)) < 1e-9);
  c = T.removeBound(c, 1);
  assert.deepEqual(c.bounds, [0, 20, 30]);
  assert.equal(c.removed.length, 2);
});
