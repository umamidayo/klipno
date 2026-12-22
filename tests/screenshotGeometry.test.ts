import test from "node:test";
import assert from "node:assert/strict";
import { fitRatio, moveRect, opposite, selection, snapPoint } from "../src/lib/screenshotGeometry.ts";

const size = { w: 1920, h: 1080 };
test("crop supports reverse dragging and constrains ratios to image bounds", () => {
  assert.deepEqual(selection({ x: 640, y: 360 }, { x: 0, y: 0 }, size, 16 / 9), { x: 0, y: 0, w: 640, h: 360 });
  assert.deepEqual(selection({ x: 1800, y: 900 }, { x: 2200, y: 1300 }, size, 1), { x: 1800, y: 900, w: 120, h: 120 });
  assert.deepEqual(selection({ x: 5, y: 5 }, { x: 5, y: 5 }, size, 1), { x: 5, y: 5, w: 0, h: 0 });
});
test("crop aligns to center, thirds and image edges", () => {
  const rect = { x: 0, y: 0, w: 320, h: 180 };
  assert.deepEqual(moveRect(rect, { x: 803, y: 448 }, size, 5), { ...rect, x: 800, y: 450 });
  assert.deepEqual(moveRect(rect, { x: -5, y: 1200 }, size), { ...rect, x: 0, y: 900 });
  assert.deepEqual(snapPoint({ x: 638, y: 542 }, size, 4), { x: 640, y: 540 });
  assert.deepEqual(opposite(rect, "nw"), { x: 320, y: 180 });
  assert.deepEqual(fitRatio(rect, 1), { x: 70, y: 0, w: 180, h: 180 });
});
