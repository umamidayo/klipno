import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyProject, frameAt, layout, migrate, move, split, splitAudio, transitionStyles, type Item } from "../src/lib/project.ts";

const item = (start: number, end: number, transition = "fade", transitionDuration?: number): Item => ({ clip: "x", start, end, volume: 1, transition, transitionDuration });
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test("layout matches the backend's (same case as montage.rs)", () => {
  const p = { ...emptyProject(), items: [item(0, 4), item(2, 3, "cut"), item(0, 0.6, "slideleft")], transition: 0.5, fadeOut: false };
  const { titleLen, slots, total } = layout(p, 50);
  assert.equal(titleLen, 0);
  assert.deepEqual(slots[0], { offset: 0, len: 4, overlap: 0 });
  assert.ok(close(slots[1].overlap, 0.02), "a cut overlaps one frame");
  assert.ok(close(slots[2].overlap, 0.3), "a transition never takes more than half an item");
  assert.ok(close(total, 4 + 1 - 0.02 + 0.6 - 0.3));
});

test("each transition can have its own length", () => {
  const p = { ...emptyProject(), items: [item(0, 4), item(0, 4, "fade", 1.5), item(0, 4, "fade")], transition: 0.5 };
  const { slots } = layout(p);
  assert.ok(close(slots[1].overlap, 1.5));
  assert.ok(close(slots[2].overlap, 0.5));
});

test("title shifts everything and the preview knows what's on screen", () => {
  const p = { ...emptyProject(), title: { text: "T", subtitle: "", duration: 2 }, items: [item(1, 5), item(0, 3)], transition: 0.4 };
  const { titleLen, slots, total } = layout(p);
  assert.equal(titleLen, 2);
  assert.ok(close(total, 2 + 4 + 3 - 0.8));
  assert.deepEqual(frameAt(p, slots, titleLen, 0.5), { kind: "title" });
  // Halfway through the transition into item 1: both pictures, 50% of the way.
  const mid = frameAt(p, slots, titleLen, slots[1].offset + 0.2);
  assert.ok(mid.kind === "item" && mid.index === 1 && mid.from?.index === 0 && close(mid.from.progress, 0.5));
  const after = frameAt(p, slots, titleLen, slots[1].offset + 1);
  assert.ok(after.kind === "item" && after.index === 1 && !after.from && close(after.source, 1));
});

test("split, split audio and move", () => {
  const p = { ...emptyProject(), items: [item(0, 10), item(0, 5)], audio: [{ file: "a.mp3", at: 2, start: 10, end: 20, volume: 1 }] };
  const { slots } = layout(p);
  const s = split(p, 0, 4, slots)!;
  assert.deepEqual([s.items[0].end, s.items[1].start, s.items[1].transition], [4, 4, "cut"]);
  assert.equal(split(p, 0, 0.05, slots), null, "too close to an edge");
  assert.deepEqual(move(s, 2, 0).items.map((i) => i.end), [5, 4, 10]);
  const a = splitAudio(p, 0, 5)!;
  assert.deepEqual(a.audio.map((x) => [x.at, x.start, x.end]), [[2, 10, 13], [5, 13, 20]]);
});

test("old projects load: a single song becomes an audio item, built-in tracks are dropped", () => {
  const old = { items: [item(0, 4)], music: { id: "C:/song.mp3", volume: 0.8, offset: 30 }, title: null, transition: 0.4, fadeOut: true, accent: "" };
  const p = migrate(old);
  assert.deepEqual(p.audio, [{ file: "C:/song.mp3", at: 0, start: 30, end: 34, volume: 0.8 }]);
  assert.equal("music" in p, false);
  assert.deepEqual(migrate({ ...old, music: { id: "builtin:drift", volume: 1, offset: 0 } }).audio, []);
  assert.deepEqual(migrate(null).items, []);
});

test("preview transition styles start on the old picture and end on the new one", () => {
  for (const type of ["fade", "slideleft", "circleopen", "fadeblack", "zoomin"]) {
    const start = transitionStyles(type, 0);
    const end = transitionStyles(type, 1);
    assert.ok(start.in.opacity === 0 || start.in.transform?.toString().includes("100") || start.in.clipPath?.toString().includes("0.00%"), `${type} starts hidden`);
    assert.ok(end.in.opacity === undefined || end.in.opacity === 1, `${type} ends visible`);
  }
});
