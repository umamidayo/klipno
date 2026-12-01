import { test } from "node:test";
import assert from "node:assert/strict";
import { waveBars, blends, detachAudio, effectValues, emptyProject, fitAt, fits, frameAt, isStill, keyTimes, migrate, newEffect, newText, newTrack, removeKey, removeTrack, setValue, split, toggleAnim, total, trackGain, transitionStyles, valueAt, moveKeys, easeKeys, deleteKeys, isEased, moveTrack, rippleDelete, gainAt, PRESETS, effectDef, levelAt, len, srcAt, atSrc, partnerOf, splitLinked, copyEffects, EFFECTS, EFFECT_GROUPS, isLocked, type Effect, type Param, type Project, type VideoItem } from "../src/lib/project.ts";

const clip = (at: number, length: number, track = 0, transition = "fade"): VideoItem => ({ file: "x", at, start: 0, end: length, volume: 1, track, transition });
const proj = (video: VideoItem[], extra: Partial<Project> = {}): Project => ({ ...emptyProject(), videoTracks: [newTrack(), newTrack()], video, ...extra });
const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test("overlapping clips on one track make a transition as long as the overlap; gaps and other tracks don't", () => {
  const p = proj([clip(0, 4), clip(3, 4, 0, "slideleft"), clip(8, 2), clip(1, 2, 1)]);
  assert.deepEqual(blends(p), [{ i: 1, from: 0, at: 3, len: 1 }]);
  assert.equal(total(p), 10);
  const titled = proj([clip(2, 4)], { title: { text: "T", subtitle: "", duration: 2.5 } });
  assert.deepEqual(blends(titled), [{ i: 0, from: -1, at: 2, len: 0.5 }], "the title card blends like a clip");
});

test("clips overlap at most half the shorter one; a drag lands on the nearest spot that fits", () => {
  const p = proj([clip(0, 4), clip(10, 4)]);
  assert.ok(fits(p, 0, 3, 4), "overlap 1 of max 2");
  assert.ok(!fits(p, 0, 1, 4), "overlap 3");
  assert.equal(fitAt(p, 0, 4, 1), 2, "pushed out to the largest allowed overlap");
  assert.equal(fitAt(p, 0, 4, 5), 5, "gaps are fine: nothing snaps");
  assert.equal(fitAt(p, 1, 4, 1), 1, "other tracks don't matter");
  assert.ok(close(fitAt(p, 0, 2, 0.5, undefined), 3), "a 2s clip can't sit inside a 4s one: it goes to the nearest edge");
  assert.equal(fitAt(p, 0, 4, 0.5, 0), 0.5, "an item doesn't block itself");
});

test("the preview knows both pictures mid-transition, per track, and fades the title", () => {
  const p = proj([clip(0, 4), clip(3, 4, 0, "fade"), clip(1, 2, 1)], { title: null });
  const f = frameAt(p, 3.5);
  assert.equal(f.layers.length, 1);
  assert.deepEqual(f.layers[0], { track: 0, i: 1, source: 0.5, from: { i: 0, source: 3.5, progress: 0.5 } });
  assert.deepEqual(frameAt(p, 1.5).layers.map((l) => [l.track, l.i]), [[0, 0], [1, 2]]);
  assert.deepEqual(frameAt(p, 20).layers, []);
  const titled = proj([clip(2, 4)], { title: { text: "T", subtitle: "", duration: 3 } });
  assert.equal(frameAt(titled, 1).title, 1);
  assert.ok(close(frameAt(titled, 2.5).title, 0.5), "halfway through the blend out of the title");
  assert.equal(frameAt(titled, 2.5).layers[0].i, 0);
});

test("split and detach audio", () => {
  const p = proj([clip(2, 10)], { audio: [{ file: "a.mp3", at: 0, start: 0, end: 30, volume: 1, track: 0 }] });
  const s = split(p, "video", 0, 6)!;
  assert.deepEqual(s.video.map((v) => [v.at, v.start, v.end]), [[2, 0, 4], [6, 4, 10]]);
  assert.equal(split(p, "video", 0, 2.05), null, "too close to an edge");
  const d = detachAudio(p, 0);
  assert.equal(d.video[0].volume, 0, "the clip goes quiet");
  assert.equal(d.audioTracks.length, 2, "A1 is busy, so a new track is made");
  assert.deepEqual({ ...d.audio[1], link: undefined }, { file: "x", at: 2, start: 0, end: 10, volume: 1, track: 1, link: undefined });
  const free = detachAudio({ ...p, audio: [] }, 0);
  assert.equal(free.audioTracks.length, 1);
  assert.equal(free.audio[0].track, 0);
});

test("old projects load: back-to-back items become placed clips, the song an audio item", () => {
  const items = [
    { clip: "a", start: 0, end: 4, volume: 1, transition: "fade" },
    { clip: "b", start: 2, end: 6, volume: 1, transition: "slideleft", transitionDuration: 1 },
    { clip: "c", start: 0, end: 2, volume: 1, transition: "cut" },
  ];
  const p = migrate({ items, music: { id: "C:/song.mp3", volume: 0.8, offset: 30 }, title: null, transition: 0.4, fadeOut: true, accent: "", overlays: [{ file: "o", at: 1, start: 0, end: 1, volume: 1, track: 1 }] });
  assert.deepEqual(p.video.map((v) => [v.file, v.at, v.track, v.transition]), [["a", 0, 0, "fade"], ["b", 3, 0, "slideleft"], ["c", 7, 0, "fade"], ["o", 1, 1, "fade"]]);
  assert.deepEqual(blends(p), [{ i: 1, from: 0, at: 3, len: 1 }]);
  assert.deepEqual(p.audio, [{ file: "C:/song.mp3", at: 0, start: 30, end: 39, volume: 0.8, track: 0 }]);
  assert.deepEqual(migrate({ items: [], music: { id: "builtin:drift", volume: 1, offset: 0 } }).audio, []);
  assert.deepEqual(migrate(null), emptyProject());
});

test("preview transition styles start on the old picture and end on the new one", () => {
  for (const type of ["fade", "slideleft", "circleopen", "fadeblack", "zoomin"]) {
    const start = transitionStyles(type, 0);
    const end = transitionStyles(type, 1);
    assert.ok(start.in.opacity === 0 || start.in.transform?.toString().includes("100") || start.in.clipPath?.toString().includes("0.00%"), `${type} starts hidden`);
    assert.ok(end.in.opacity === undefined || end.in.opacity === 1, `${type} ends visible`);
  }
});

test("tracks: mute, solo and volume decide what plays; removing a track shifts the ones above", () => {
  const p = { ...emptyProject(), videoTracks: [newTrack(), newTrack()], audioTracks: [{ ...newTrack(), volume: 0.5 }, newTrack()] };
  assert.equal(trackGain(p, "audio", 0), 0.5);
  assert.equal(trackGain({ ...p, audioTracks: [{ ...newTrack(), mute: true }, newTrack()] }, "audio", 0), 0);
  const soloed = { ...p, audioTracks: [p.audioTracks[0], { ...newTrack(), solo: true }] };
  assert.equal(trackGain(soloed, "video", 0), 0, "a solo elsewhere silences the rest");
  assert.equal(trackGain(soloed, "audio", 1), 1);
  const a = (file: string, track: number) => ({ file, at: 0, start: 0, end: 1, volume: 1, track });
  const withItems = { ...p, audioTracks: [newTrack(), newTrack(), newTrack()], audio: [a("a", 0), a("b", 1), a("c", 2)] };
  const r = removeTrack(withItems, "audio", 1);
  assert.deepEqual(r.audio.map((x) => [x.file, x.track]), [["a", 0], ["c", 1]]);
  assert.equal(r.audioTracks.length, 2);
  assert.equal(removeTrack(withItems, "audio", 0), withItems, "A1 stays");
});

test("keyframes: linear between keys, held before and after; editing sets the key at the playhead", () => {
  const p: Param = { k: [[1, 0], [3, 10]] };
  assert.equal(valueAt(p, 0), 0);
  assert.equal(valueAt(p, 2), 5);
  assert.equal(valueAt(p, 9), 10);
  assert.equal(valueAt(4, 2), 4, "a fixed value");
  assert.deepEqual(setValue(p, 2, 7), { k: [[1, 0], [2, 7], [3, 10]] });
  assert.deepEqual(setValue(p, 3.001, 1), { k: [[1, 0], [3.001, 1]] }, "replaces the key at the same moment");
  assert.equal(setValue(4, 2, 6), 6, "not animated: the whole value changes");
  assert.deepEqual(toggleAnim(4, 1.5), { k: [[1.5, 4]] });
  assert.equal(toggleAnim(p, 2), 5, "turning it off keeps the value at the playhead");
  assert.deepEqual(removeKey(p, 1), { k: [[3, 10]] });
  const clip = { ...newText(0, 1), effects: [newEffect("text"), { type: "color", params: { brightness: { k: [[0.5, 0], [2, 0.2]] } } } as Effect] };
  assert.deepEqual(keyTimes(clip), [0.5, 2]);
  assert.deepEqual(effectValues(clip.effects[1], 2), { brightness: 0.2, contrast: 1, saturation: 1 }, "missing settings use defaults");
  assert.ok(isStill(clip) && clip.file === "");
});

test("eased keyframes start and stop smoothly; diamonds move, ease and delete together", () => {
  const p: Param = { k: [[0, 0, 1], [2, 10]] };
  assert.equal(valueAt(p, 1), 5, "halfway is still halfway");
  assert.ok(valueAt(p, 0.2) < 0.2 * 5, "slow start");
  assert.deepEqual(setValue(p, 0, 3), { k: [[0, 3, 1], [2, 10]] }, "editing keeps the easing");
  const fx: Effect[] = [{ type: "color", params: { brightness: { k: [[1, 0], [2, 0.5]] }, contrast: { k: [[1, 1]] } } }];
  assert.deepEqual(moveKeys(fx, 1, 1.5)[0].params, { brightness: { k: [[1.5, 0], [2, 0.5]] }, contrast: { k: [[1.5, 1]] } });
  assert.deepEqual(moveKeys(fx, 1, 2)[0].params.brightness, { k: [[2, 0]] }, "landing on another key replaces it");
  assert.ok(isEased(easeKeys(fx, 1, true), 1) && !isEased(easeKeys(easeKeys(fx, 1, true), 1, false), 1));
  assert.deepEqual(deleteKeys(fx, 1)[0].params.contrast, { k: [] });
});

test("tracks reorder with their items; ripple delete closes the gap", () => {
  const p = proj([clip(0, 4, 0), clip(1, 2, 1)], { videoTracks: [newTrack(), { ...newTrack(), mute: true }, newTrack()] });
  const m = moveTrack(p, "video", 1, 0);
  assert.deepEqual(m.video.map((v) => v.track), [1, 0]);
  assert.equal(m.videoTracks[0].mute, true, "the track's settings go with it");
  assert.deepEqual(moveTrack(p, "video", 0, 2).video.map((v) => v.track), [2, 0]);
  const r = rippleDelete(proj([clip(0, 4), clip(4, 3), clip(9, 2), clip(5, 2, 1)]), "video", [1]);
  assert.deepEqual(r.video.map((v) => [v.at, v.track]), [[0, 0], [6, 0], [5, 1]], "later clips on that track move left by 3; other tracks stay");
});

test("volume keyframes multiply a clip's volume; presets fit the clip", () => {
  const m = { file: "a", at: 10, start: 2, end: 6, volume: 0.5, track: 0, effects: [{ type: "volume", params: { level: { k: [[2, 0], [4, 1]] } } } as Effect] };
  assert.equal(gainAt(m, 10), 0, "silent at its first key");
  assert.equal(gainAt(m, 11), 0.25, "halfway up, times its volume");
  assert.equal(gainAt({ ...m, effects: [] }, 11), 0.5);
  const fade = PRESETS.volume.find((x) => x.label === "Fade out")!.make(2, 6);
  assert.deepEqual(fade, { level: { k: [[5, 1, 1], [6, 0]] } });
  for (const [type, list] of Object.entries(PRESETS)) for (const pr of list) for (const id of Object.keys(pr.make(0, 4))) assert.ok(effectDef(type)?.params.some((d) => d.id === id), `${type}: ${pr.label} sets ${id}`);
});

test("the meter adds up what's playing, with volume, keyframes and mutes", () => {
  const peaks = new Map([["a.mp4", Array(500).fill(0.4)], ["m.mp3", Array(500).fill(0.5)]]);
  const v = { file: "a.mp4", at: 0, start: 0, end: 4, volume: 1, track: 0, transition: "fade" };
  const p = { ...emptyProject(), video: [v], audio: [{ file: "m.mp3", at: 2, start: 0, end: 4, volume: 0.5, track: 0 }] };
  assert.equal(levelAt(p, 1, peaks), 0.4);
  assert.equal(levelAt(p, 3, peaks), 0.4 + 0.25);
  assert.equal(levelAt(p, 3, peaks, { kind: "audio", track: 0 }), 0.25);
  assert.equal(levelAt({ ...p, audioTracks: [{ ...newTrack(), mute: true }] }, 3, peaks), 0.4);
  assert.equal(levelAt(p, 9, peaks), 0, "nothing playing");
  assert.deepEqual(migrate({ video: [], markers: [1, 2] }).markers, [1, 2]);
});

test("speed: half speed lasts twice as long and maps time to source", () => {
  const m = { file: "a", at: 10, start: 4, end: 8, volume: 1, track: 0, speed: 0.5 };
  assert.equal(len(m), 8);
  assert.equal(srcAt(m, 12), 5);
  assert.equal(atSrc(m, 5), 12);
  const s = split({ ...emptyProject(), audio: [m] }, "audio", 0, 14)!;
  assert.deepEqual(s.audio.map((x) => [x.at, x.start, x.end]), [[10, 4, 6], [14, 6, 8]]);
});

test("detached audio is linked; linked items split together; effects copy relative to the clip", () => {
  const p = proj([{ ...clip(0, 6), start: 2, end: 8 }]);
  const d = detachAudio(p, 0);
  assert.ok(d.video[0].link && d.video[0].link === d.audio[0].link);
  assert.deepEqual(partnerOf(d, "video", 0), { list: "audio", i: 0 });
  const s = splitLinked(d, "video", 0, 3)!;
  assert.equal(s.video.length, 2);
  assert.equal(s.audio.length, 2);
  assert.equal(s.video[0].link, s.audio[0].link, "left halves stay linked");
  assert.equal(s.video[1].link, s.audio[1].link, "right halves are linked to each other");
  assert.notEqual(s.video[0].link, s.video[1].link);
  const from = { ...clip(0, 4), start: 2, effects: [{ type: "color", params: { brightness: { k: [[3, 0], [4, 1]] } } } as Effect, newEffect("volume")] };
  const to = { ...clip(0, 4), start: 10, effects: [{ type: "color", params: { brightness: 0.5 } } as Effect, newEffect("blur")] };
  const fx = copyEffects(from, to);
  assert.deepEqual(fx.map((e) => e.type), ["blur", "color"], "volume isn't copied; the copy replaces its own color");
  assert.deepEqual(fx[1].params.brightness, { k: [[11, 0], [12, 1]] });
});

test("every effect has an FX tab section; locked tracks", () => {
  for (const d of EFFECTS) assert.ok(d.group && EFFECT_GROUPS.includes(d.group), d.type);
  const p = { ...emptyProject(), audioTracks: [newTrack(), { ...newTrack(), locked: true }] };
  assert.equal(isLocked(p, "audio", 1), true);
  assert.equal(isLocked(p, "audio", 0), false);
});

test("waveBars shows the shape of a loud song instead of a solid block", () => {
  // Mastered song: peaks pinned near 1, a slightly quieter verse in the middle.
  const peaks = [...Array(100).fill(0.99), ...Array(100).fill(0.9), ...Array(100).fill(0.99)];
  const bars = waveBars(peaks, 3);
  assert.deepEqual(bars, [1, 0.15, 1]);
  assert.deepEqual(waveBars([0, 0, 0, 0], 2), [0, 0], "silence stays flat");
  assert.deepEqual(waveBars([0.5, 0.5], 2), [1, 1], "steady sound fills");
  assert.deepEqual(waveBars([], 40), []);
});
