/**
 * Edit projects: clips, videos, images and sounds placed freely on video and audio tracks,
 * like any video editor. Where two clips on one video track overlap, the overlap is the
 * transition between them. Pure, so it's unit-testable.
 */
import type { CSSProperties } from "react";

/** Anything on a track. */
export interface Media {
  file: string;
  /** Where it starts on the timeline, seconds. */
  at: number;
  /** The part of the file that plays (images: 0 to their on-screen duration). */
  start: number;
  end: number;
  /** Its own sound, 0..2. */
  volume: number;
  /** Video track (V1 = 0) or audio track (A1 = 0). */
  track: number;
  /** Effects, applied in order (sounds only use "volume"). */
  effects?: Effect[];
  /** Playback speed: 0.5 = half speed (twice as long on the timeline). Missing = 1. */
  speed?: number;
  /** Items with the same link (a clip and its detached sound) move, trim and split together. */
  link?: string;
}

/** A clip, video, image or text on a video track. */
export interface VideoItem extends Media {
  /** Transition style where it overlaps the clip before it on its track (an FFmpeg xfade name). */
  transition: string;
  /** Makes this a text clip (then `file` is ""). Position and opacity are its "text" effect. */
  text?: TextSpec;
}

/** Text font: a family installed on this PC and the file FFmpeg draws it with. */
export interface FontChoice {
  family: string;
  style: string;
  file: string;
}

/**
 * A keyframe: [source time, value] eases linearly to the next one; [time, value, 1] eases in
 * and out (smooth start and stop).
 */
export type Key = [number, number] | [number, number, number];
/** An effect setting: a fixed value, or keyframes. */
export type Param = number | { k: Key[] };

export interface Effect {
  type: string;
  params: Record<string, Param>;
}

export interface TextSpec {
  content: string;
  /** Font size at 1080p; scales with the output. */
  size: number;
  color: string;
  /** Dark box behind the text. */
  box: boolean;
  /** Dark outline around the letters. */
  outline?: boolean;
  /** Soft drop shadow. */
  shadow?: boolean;
  /** Missing = Klipno's bold default. */
  font?: FontChoice;
}

export interface ParamDef {
  id: string;
  label: string;
  min: number;
  max: number;
  step: number;
  def: number;
  /** Can be keyframed (the export evaluates it per frame). */
  anim?: boolean;
  /** Shown as a percentage. */
  pct?: boolean;
}

export interface EffectDef {
  type: string;
  label: string;
  icon: string;
  params: ParamDef[];
  /** Section in the FX tab. */
  group?: string;
}
/** FX tab sections, in order. */
export const EFFECT_GROUPS = ["Frame", "Color", "Look", "Fade"];

/** Effects for clips; "text" is the built-in one of text clips. Must match `item_filters` in montage.rs. */
export const EFFECTS: EffectDef[] = [
  {
    type: "transform",
    group: "Frame",
    label: "Zoom & position",
    icon: "fullscreen",
    params: [
      { id: "zoom", label: "Zoom", min: 1, max: 4, step: 0.01, def: 1, anim: true, pct: true },
      { id: "x", label: "Left / right", min: -1, max: 1, step: 0.01, def: 0, anim: true },
      { id: "y", label: "Up / down", min: -1, max: 1, step: 0.01, def: 0, anim: true },
    ],
  },
  {
    type: "crop",
    group: "Frame",
    label: "Crop",
    icon: "winMax",
    params: ["left", "right", "top", "bottom"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1), min: 0, max: 0.45, step: 0.005, def: 0, anim: true, pct: true })),
  },
  {
    type: "color",
    group: "Color",
    label: "Color",
    icon: "palette",
    params: [
      { id: "brightness", label: "Brightness", min: -0.5, max: 0.5, step: 0.01, def: 0, anim: true },
      { id: "contrast", label: "Contrast", min: 0.3, max: 2, step: 0.01, def: 1, anim: true, pct: true },
      { id: "saturation", label: "Saturation", min: 0, max: 3, step: 0.01, def: 1, anim: true, pct: true },
    ],
  },
  { type: "bw", group: "Color", label: "Black & white", icon: "palette", params: [{ id: "amount", label: "Amount", min: 0, max: 1, step: 0.01, def: 1, anim: true, pct: true }] },
  { type: "blur", group: "Look", label: "Blur", icon: "palette", params: [{ id: "amount", label: "Amount", min: 0, max: 30, step: 0.5, def: 6, anim: true }] },
  { type: "vignette", group: "Look", label: "Vignette", icon: "palette", params: [{ id: "strength", label: "Strength", min: 0, max: 1, step: 0.01, def: 0.5, anim: true, pct: true }] },
  {
    type: "fade",
    group: "Fade",
    label: "Fade in & out",
    icon: "wand",
    params: [
      { id: "in", label: "Fade in", min: 0, max: 5, step: 0.05, def: 0.5 },
      { id: "out", label: "Fade out", min: 0, max: 5, step: 0.05, def: 0.5 },
    ],
  },
  { type: "opacity", group: "Fade", label: "Opacity", icon: "eye", params: [{ id: "amount", label: "Opacity", min: 0, max: 1, step: 0.01, def: 1, anim: true, pct: true }] },
  { type: "rotate", group: "Frame", label: "Rotate", icon: "restore", params: [{ id: "angle", label: "Angle", min: -180, max: 180, step: 0.5, def: 0, anim: true }] },
  { type: "hue", group: "Color", label: "Hue shift", icon: "palette", params: [{ id: "degrees", label: "Hue", min: -180, max: 180, step: 1, def: 0, anim: true }] },
  { type: "mirror", group: "Frame", label: "Mirror", icon: "winRestore", params: [] },
  { type: "sharpen", group: "Look", label: "Sharpen", icon: "palette", params: [{ id: "amount", label: "Amount", min: 0, max: 2, step: 0.05, def: 0.8, anim: true }] },
];
export const TEXT_EFFECT: EffectDef = {
  type: "text",
  label: "Text",
  icon: "edit",
  params: [
    { id: "x", label: "Left / right", min: 0, max: 1, step: 0.005, def: 0.5, anim: true, pct: true },
    { id: "y", label: "Up / down", min: 0, max: 1, step: 0.005, def: 0.85, anim: true, pct: true },
    { id: "opacity", label: "Opacity", min: 0, max: 1, step: 0.01, def: 1, anim: true, pct: true },
  ],
};
/** Keyframed volume (fades, ducking) on clips and sounds, on top of their volume. Must match montage.rs. */
export const VOLUME_EFFECT: EffectDef = {
  type: "volume",
  label: "Volume",
  icon: "volume",
  params: [{ id: "level", label: "Volume", min: 0, max: 2, step: 0.01, def: 1, anim: true, pct: true }],
};
export const effectDef = (type: string) => (type === "text" ? TEXT_EFFECT : type === "volume" ? VOLUME_EFFECT : EFFECTS.find((e) => e.type === type));
/** How loud an item is at timeline time `t`: its volume times its volume keyframes. */
export function gainAt(m: Media, t: number): number {
  const v = m.effects?.find((e) => e.type === "volume");
  return m.volume * (v ? valueAt(v.params.level ?? 1, srcAt(m, t)) : 1);
}

/** Peaks per second from `api.audioPeaks`. */
export const PEAK_RATE = 50;
/**
 * The sound's peak level at `t` (1 = 0 dBFS): every clip and sound playing then, with its volume,
 * volume keyframes, mute and solo, from each file's peaks. `only` limits it to one track.
 */

/**
 * `n` bar heights (0..1) for a small waveform from audio peaks. Each bar is its slice's average,
 * stretched between the file's quietest and loudest bar: loud, mastered songs peak near 1 almost
 * everywhere, so raw peaks would draw one solid block.
 */
export function waveBars(peaks: number[], n: number): number[] {
  if (!peaks.length) return [];
  const avg = Array.from({ length: n }, (_, k) => {
    const a = Math.floor((k * peaks.length) / n);
    const b = Math.max(a + 1, Math.floor(((k + 1) * peaks.length) / n));
    const s = peaks.slice(a, b);
    return s.reduce((x, y) => x + y, 0) / s.length;
  });
  const lo = Math.min(...avg);
  const hi = Math.max(...avg);
  if (hi <= 0) return avg.map(() => 0);
  // Silence stays flat; otherwise the quietest bar is still visible.
  return avg.map((v) => (v <= 0.001 ? 0 : hi - lo < 1e-6 ? 1 : 0.15 + (0.85 * (v - lo)) / (hi - lo)));
}
export function levelAt(p: Project, t: number, peaks: Map<string, number[]>, only?: { kind: "video" | "audio"; track: number }): number {
  let sum = 0;
  for (const kind of ["video", "audio"] as const) {
    for (const m of kind === "video" ? p.video : p.audio) {
      if ((only && (only.kind !== kind || only.track !== m.track)) || t < m.at || t >= endOf(m) || isStill(m)) continue;
      const pk = peaks.get(m.file);
      if (!pk?.length) continue;
      sum += (pk[Math.floor(srcAt(m, t) * PEAK_RATE)] ?? 0) * gainAt(m, t) * trackGain(p, kind, m.track);
    }
  }
  return sum;
}

/**
 * One-click keyframe animations, spread over the clip (`s`..`e` are its source start and end).
 * Each returns the settings to set on that effect.
 */
export const PRESETS: Record<string, { label: string; make: (s: number, e: number) => Record<string, Param> }[]> = {
  transform: [
    { label: "Slow zoom in", make: (s, e) => ({ zoom: { k: [[s, 1, 1], [e, 1.35]] } }) },
    { label: "Slow zoom out", make: (s, e) => ({ zoom: { k: [[s, 1.35, 1], [e, 1]] } }) },
    { label: "Punch in (fast zoom)", make: (s) => ({ zoom: { k: [[s, 1, 1], [s + 0.25, 1.4]] } }) },
    { label: "Pan left to right", make: (s, e) => ({ zoom: 1.3, x: { k: [[s, -1, 1], [e, 1]] } }) },
    { label: "Pan right to left", make: (s, e) => ({ zoom: 1.3, x: { k: [[s, 1, 1], [e, -1]] } }) },
  ],
  color: [
    { label: "Flash at the start", make: (s) => ({ brightness: { k: [[s, 0.45, 1], [s + 0.4, 0]] } }) },
    { label: "Fade to grey at the end", make: (s, e) => ({ saturation: { k: [[Math.max(s, e - 1), 1, 1], [e, 0]] } }) },
  ],
  vignette: [{ label: "Close in slowly", make: (s, e) => ({ strength: { k: [[s, 0, 1], [e, 0.9]] } }) }],
  rotate: [
    { label: "Tilt in", make: (s) => ({ angle: { k: [[s, -10, 1], [s + 0.5, 0]] } }) },
    { label: "Spin once", make: (s, e) => ({ angle: { k: [[s, 0, 1], [e, 360]] } }) },
  ],
  hue: [{ label: "Rainbow cycle", make: (s, e) => ({ degrees: { k: [[s, -180], [e, 180]] } }) }],
  opacity: [
    { label: "Fade in", make: (s, e) => ({ amount: { k: [[s, 0, 1], [Math.min(e, s + 0.6), 1]] } }) },
    { label: "Fade out", make: (s, e) => ({ amount: { k: [[Math.max(s, e - 0.6), 1, 1], [e, 0]] } }) },
    { label: "Blink", make: (s, e) => ({ amount: { k: Array.from({ length: Math.max(2, Math.floor((e - s) / 0.25)) }, (_, n) => [s + n * 0.25, n % 2 ? 0.15 : 1] as Key) } }) },
  ],
  blur: [
    { label: "Blur in (sharpens up)", make: (s, e) => ({ amount: { k: [[s, 20, 1], [Math.min(e, s + 0.8), 0]] } }) },
    { label: "Blur out at the end", make: (s, e) => ({ amount: { k: [[Math.max(s, e - 0.8), 0, 1], [e, 20]] } }) },
  ],
  crop: [{ label: "Reveal from the left", make: (s, e) => ({ right: { k: [[s, 0.45, 1], [Math.min(e, s + 0.8), 0]] } }) }],
  bw: [{ label: "Color drains away", make: (s, e) => ({ amount: { k: [[s, 0, 1], [e, 1]] } }) }],
  text: [
    { label: "Fade in and out", make: (s, e) => ({ opacity: { k: [[s, 0, 1], [s + 0.4, 1], [Math.max(s + 0.4, e - 0.4), 1, 1], [e, 0]] } }) },
    { label: "Slide up into place", make: (s) => ({ y: { k: [[s, 1.1, 1], [s + 0.5, 0.85]] }, opacity: { k: [[s, 0, 1], [s + 0.3, 1]] } }) },
    { label: "Slide in from the left", make: (s) => ({ x: { k: [[s, -0.3, 1], [s + 0.5, 0.5]] } }) },
  ],
  volume: [
    { label: "Fade in", make: (s, e) => ({ level: { k: [[s, 0, 1], [Math.min(e, s + 1), 1]] } }) },
    { label: "Fade out", make: (s, e) => ({ level: { k: [[Math.max(s, e - 1), 1, 1], [e, 0]] } }) },
    { label: "Fade in and out", make: (s, e) => ({ level: { k: [[s, 0, 1], [Math.min(e, s + 1), 1], [Math.max(s + 1, e - 1), 1, 1], [e, 0]] } }) },
    { label: "Duck in the middle (quieter)", make: (s, e) => ({ level: { k: [[s, 1, 1], [s + (e - s) * 0.25, 0.3], [s + (e - s) * 0.75, 0.3, 1], [e, 1]] } }) },
  ],
};
export const newEffect = (type: string): Effect => ({ type, params: Object.fromEntries((effectDef(type)?.params ?? []).map((d) => [d.id, d.def])) });
export const newText = (at: number, track: number): VideoItem => ({
  file: "",
  at,
  start: 0,
  end: 4,
  volume: 0,
  track,
  transition: "fade",
  text: { content: "Your text", size: 72, color: "#ffffff", box: false },
  effects: [newEffect("text")],
});
/** Images and text: no source length, stretch to any duration. */
export const isStill = (m: Media) => isImage(m.file) || !!(m as VideoItem).text;

/** A setting's value at source time `t`. */
export function valueAt(p: Param, t: number): number {
  if (typeof p === "number") return p;
  const k = p.k;
  if (!k.length) return 0;
  if (t <= k[0][0]) return k[0][1];
  for (let i = 1; i < k.length; i++) {
    const [t1, v1] = k[i];
    if (t === t1) return v1;
    if (t < t1) {
      const [t0, v0, ease] = k[i - 1];
      let u = (t - t0) / Math.max(1e-9, t1 - t0);
      if (ease) u = u * u * (3 - 2 * u);
      return v0 + (v1 - v0) * u;
    }
  }
  return k[k.length - 1][1];
}
const near = (a: number, b: number) => Math.abs(a - b) < 1 / 120;
/** Sets a value: the whole setting when it isn't animated, else the keyframe at `t` (added if needed, keeping its easing). */
export function setValue(p: Param, t: number, v: number): Param {
  if (typeof p === "number") return v;
  const old = p.k.find(([kt]) => near(kt, t));
  const k = p.k.filter(([kt]) => !near(kt, t));
  const key: Key = old?.[2] ? [t, v, 1] : [t, v];
  return { k: [...k, key].sort((a, b) => a[0] - b[0]) };
}
/** Applies `f` to every keyframed setting of every effect. */
const mapKeys = (effects: Effect[], f: (k: Key[]) => Key[]): Effect[] =>
  effects.map((e) => ({ ...e, params: Object.fromEntries(Object.entries(e.params).map(([id, p]) => [id, typeof p === "number" ? p : { k: f(p.k) }])) }));
/** Moves every keyframe at source time `from` to `to` (a diamond dragged on the timeline). */
export const moveKeys = (effects: Effect[], from: number, to: number) =>
  mapKeys(effects, (k) => (k.some(([t]) => near(t, from)) ? k.filter(([t]) => !near(t, to) || near(t, from)).map((x) => (near(x[0], from) ? ([to, ...x.slice(1)] as Key) : x)).sort((a, b) => a[0] - b[0]) : k));
/** Sets the easing of the keyframes at `t`: smooth (ease in and out) or linear. */
export const easeKeys = (effects: Effect[], t: number, smooth: boolean) => mapKeys(effects, (k) => k.map((x) => (near(x[0], t) ? (smooth ? [x[0], x[1], 1] : [x[0], x[1]]) : x)));
export const deleteKeys = (effects: Effect[], t: number) => mapKeys(effects, (k) => k.filter(([kt]) => !near(kt, t)));
/** Whether the keyframes at `t` ease in and out. */
export const isEased = (effects: Effect[], t: number) => effects.some((e) => Object.values(e.params).some((p) => typeof p !== "number" && p.k.some((x) => near(x[0], t) && x[2])));
/** Turns keyframing on (starting with a keyframe at `t`) or off (keeping the value at `t`). */
export const toggleAnim = (p: Param, t: number): Param => (typeof p === "number" ? { k: [[t, p]] } : valueAt(p, t));
export const removeKey = (p: Param, t: number): Param => (typeof p === "number" ? p : { k: p.k.filter(([kt]) => Math.abs(kt - t) > 1 / 120) });
/** Source times of every keyframe on a clip. */
export const keyTimes = (v: Media) => [...new Set((v.effects ?? []).flatMap((e) => Object.values(e.params).flatMap((p) => (typeof p === "number" ? [] : p.k.map(([t]) => t)))))].sort((a, b) => a - b);
/** A clip's effect settings at source time `t` (defaults for missing ones). */
export function effectValues(e: Effect, t: number): Record<string, number> {
  return Object.fromEntries((effectDef(e.type)?.params ?? []).map((d) => [d.id, valueAt(e.params[d.id] ?? d.def, t)]));
}

/** Output size and frame rate choices; 0 = match the first clip. */
export const RESOLUTIONS: { label: string; w: number; h: number }[] = [
  { label: "Match my clips", w: 0, h: 0 },
  { label: "720p (1280×720)", w: 1280, h: 720 },
  { label: "1080p (1920×1080)", w: 1920, h: 1080 },
  { label: "1440p (2560×1440)", w: 2560, h: 1440 },
  { label: "4K (3840×2160)", w: 3840, h: 2160 },
  { label: "Vertical: TikTok, Shorts (1080×1920)", w: 1080, h: 1920 },
  { label: "Square (1080×1080)", w: 1080, h: 1080 },
];
export const FRAME_RATES = [0, 24, 25, 30, 50, 60];

export type AudioItem = Media;

/** Track header settings. Video tracks: `volume`/`mute`/`solo` act on their clips' sound. */
export interface Track {
  volume: number;
  mute: boolean;
  solo: boolean;
  /** Video tracks only: don't show its picture. */
  hidden?: boolean;
  /** Locked: nothing on it can be moved, trimmed, cut or deleted until it's unlocked. */
  locked?: boolean;
}

export interface Title {
  text: string;
  subtitle: string;
  duration: number;
}

export interface Project {
  video: VideoItem[];
  audio: AudioItem[];
  /** V1 (the bottom track) first; higher tracks draw over lower ones. */
  videoTracks: Track[];
  audioTracks: Track[];
  /** A title card at the start of V1. */
  title: Title | null;
  fadeOut: boolean;
  accent: string;
  /** Timeline markers (seconds), for lining things up. */
  markers?: number[];
  /** In and out points: export just this part (seconds), or the whole edit when missing. */
  range?: [number, number] | null;
  /** Output size and frame rate; 0 = match the first clip. */
  width?: number;
  height?: number;
  fps?: number;
}

export const TRANSITIONS: { id: string; label: string }[] = [
  { id: "fade", label: "Crossfade" },
  { id: "fadeblack", label: "Dip to black" },
  { id: "slideleft", label: "Slide left" },
  { id: "slideright", label: "Slide right" },
  { id: "slideup", label: "Slide up" },
  { id: "wipeleft", label: "Wipe" },
  { id: "zoomin", label: "Zoom in" },
  { id: "circleopen", label: "Circle open" },
  { id: "circleclose", label: "Circle close" },
  { id: "smoothright", label: "Smooth" },
  { id: "radial", label: "Radial" },
  { id: "hblur", label: "Blur" },
  { id: "dissolve", label: "Dissolve" },
];
export const transitionLabel = (id: string) => TRANSITIONS.find((t) => t.id === id)?.label ?? id;

export const newTrack = (): Track => ({ volume: 1, mute: false, solo: false });
export const emptyProject = (): Project => ({ video: [], audio: [], videoTracks: [newTrack()], audioTracks: [newTrack()], title: null, fadeOut: true, accent: "", width: 0, height: 0, fps: 0, markers: [], range: null });

export const isImage = (path: string) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(path);
/** Images can be stretched to any length. */
export const IMAGE_SECONDS = 3;

export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
export const speedOf = (m: Media) => Math.max(0.1, Math.min(10, m.speed ?? 1));
/** How long it lasts on the timeline. */
export const len = (m: Media) => Math.max(0.05, (m.end - m.start) / speedOf(m));
/** The source time (seconds into the file) playing at timeline time `t`. */
export const srcAt = (m: Media, t: number) => m.start + (t - m.at) * speedOf(m);
/** The timeline time where source time `s` plays. */
export const atSrc = (m: Media, s: number) => m.at + (s - m.start) / speedOf(m);
export const endOf = (m: Media) => m.at + len(m);
export const titleLen = (p: Project) => (p.title ? Math.max(0.5, p.title.duration) : 0);
/** The video's length: where the last picture ends. */
export const total = (p: Project) => Math.max(titleLen(p), ...p.video.map(endOf));

/** How loud a track plays: 0 when muted or another track is soloed. Must match `track_gain` in montage.rs. */
export function trackGain(p: Project, kind: "video" | "audio", i: number): number {
  const solo = [...p.videoTracks, ...p.audioTracks].some((t) => t.solo);
  const t = (kind === "video" ? p.videoTracks : p.audioTracks)[i] ?? newTrack();
  return t.mute || (solo && !t.solo) ? 0 : t.volume;
}

/** Moves track `from` to position `to` (dragging a track header); items go with their track. */
export function moveTrack(p: Project, kind: "video" | "audio", from: number, to: number): Project {
  const tracks = kind === "video" ? p.videoTracks : p.audioTracks;
  to = Math.max(0, Math.min(tracks.length - 1, to));
  if (from === to) return p;
  const order = tracks.map((_, k) => k);
  order.splice(to, 0, ...order.splice(from, 1));
  const where = new Map(order.map((old, now) => [old, now]));
  const remap = <T extends Media>(list: T[]) => list.map((m) => ({ ...m, track: where.get(m.track) ?? m.track }));
  const moved = order.map((k) => tracks[k]);
  return kind === "video" ? { ...p, videoTracks: moved, video: remap(p.video) } : { ...p, audioTracks: moved, audio: remap(p.audio) };
}

/** Deletes items and closes the gaps they leave: later items on the same track move left. */
export function rippleDelete(p: Project, list: "video" | "audio", indices: number[]): Project {
  const gone = new Set(indices);
  const removed = indices.map((i) => p[list][i]).filter(Boolean);
  const items = (p[list] as Media[]).flatMap((m, i) => {
    if (gone.has(i)) return [];
    const shift = removed.filter((r) => r.track === m.track && m.at >= endOf(r) - 0.01).reduce((s, r) => s + len(r), 0);
    return [shift ? { ...m, at: Math.max(0, m.at - shift) } : m];
  });
  return { ...p, [list]: items };
}

/** Whether items on that track are locked against edits. */
export const isLocked = (p: Project, list: "video" | "audio", track: number) => !!(list === "video" ? p.videoTracks : p.audioTracks)[track]?.locked;

/** Removes track `i` (never the first) with its items; items above it move down one track. */
export function removeTrack(p: Project, kind: "video" | "audio", i: number): Project {
  if (i < 1) return p;
  const shift = <T extends Media>(list: T[]) => list.filter((a) => a.track !== i).map((a) => (a.track > i ? { ...a, track: a.track - 1 } : a));
  return kind === "video"
    ? { ...p, videoTracks: p.videoTracks.filter((_, k) => k !== i), video: shift(p.video) }
    : { ...p, audioTracks: p.audioTracks.filter((_, k) => k !== i), audio: shift(p.audio) };
}

/** Video track `track`'s pieces in time order; the title card counts as piece -1 on V1. */
function pieces(p: Project, track: number, skip?: number): { i: number; at: number; end: number }[] {
  const out = p.video.flatMap((v, i) => (v.track === track && i !== skip ? [{ i, at: v.at, end: endOf(v) }] : []));
  if (track === 0 && p.title) out.push({ i: -1, at: 0, end: titleLen(p) });
  return out.sort((a, b) => a.at - b.at || a.i - b.i);
}

/** A transition: clip `i` starts over the end of clip `from` (-1 = the title card) on the same track. */
export interface Blend {
  i: number;
  from: number;
  at: number;
  len: number;
}

/** Every transition, from where clips overlap. Must match `blends` in montage.rs. */
export function blends(p: Project): Blend[] {
  return p.videoTracks.flatMap((_, track) => {
    const ps = pieces(p, track);
    return ps.slice(1).flatMap((b, k) => {
      const a = ps[k];
      const ov = Math.min(a.end, b.end) - b.at;
      return ov > 0.01 ? [{ i: b.i, from: a.i, at: b.at, len: ov }] : [];
    });
  });
}

/** Clips on one track may overlap by up to half the shorter one, so two transitions never meet. */
const maxOverlap = (a: number, b: number) => Math.min(a, b) / 2;
const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/** Whether a video piece at `at` lasting `l` fits on `track` next to the others (ignoring item `skip`). */
export function fits(p: Project, track: number, at: number, l: number, skip?: number): boolean {
  return at >= -1e-9 && pieces(p, track, skip).every((o) => overlap(at, at + l, o.at, o.end) <= maxOverlap(l, o.end - o.at) + 1e-9);
}

/** The start time nearest `want` where a video piece lasting `l` fits on `track`. */
export function fitAt(p: Project, track: number, l: number, want: number, skip?: number): number {
  const others = pieces(p, track, skip);
  const edges = others.flatMap((o) => {
    const m = maxOverlap(l, o.end - o.at);
    return [o.at - l + m, o.end - m];
  });
  const cands = [want, ...edges, Math.max(0, ...others.map((o) => o.end))].map((x) => Math.max(0, x)).filter((x) => fits(p, track, x, l, skip));
  return cands.reduce((best, x) => (Math.abs(x - want) < Math.abs(best - want) ? x : best), cands[0]);
}

/** One video track's picture at a moment: a clip, and the one it's blending from. */
export interface Layer {
  track: number;
  i: number;
  source: number;
  from?: { i: number; source: number; progress: number };
}

/** What's on screen at `t`: per video track (bottom to top), and how visible the title card is. */
export function frameAt(p: Project, t: number): { layers: Layer[]; title: number } {
  const sourceOf = (i: number) => srcAt(p.video[i], t);
  let title = 0;
  const layers = p.videoTracks.flatMap((_, track) => {
    const here = pieces(p, track).filter((x) => t >= x.at && t < x.end);
    if (!here.length) return [];
    const b = here[here.length - 1];
    const a = here.length > 1 ? here[here.length - 2] : null;
    const progress = a ? (t - b.at) / Math.max(0.01, Math.min(a.end, b.end) - b.at) : 1;
    if (b.i === -1 || a?.i === -1) title = b.i === -1 ? 1 : 1 - progress;
    if (b.i === -1) return [];
    const layer: Layer = { track, i: b.i, source: sourceOf(b.i) };
    if (a && a.i >= 0) layer.from = { i: a.i, source: sourceOf(a.i), progress };
    return [layer];
  });
  return { layers, title };
}

/** Splits video item (or audio item, with `list` = "audio") `i` at timeline time `t`. */
export function split(p: Project, list: "video" | "audio", i: number, t: number): Project | null {
  const a = p[list][i];
  const at = srcAt(a, t);
  if (at <= a.start + 0.1 || at >= a.end - 0.1) return null;
  const items: Media[] = [...p[list]];
  items.splice(i, 1, { ...a, end: at }, { ...a, at: t, start: at });
  return { ...p, [list]: items };
}

/**
 * Moves a video clip's sound onto an audio track (the first one free for that stretch, or a
 * new one) and mutes the clip, so the sound can be moved, cut and mixed on its own.
 */
export function detachAudio(p: Project, i: number): Project {
  const v = p.video[i];
  const free = (k: number) => p.audio.every((a) => a.track !== k || endOf(a) <= v.at || a.at >= endOf(v));
  let track = p.audioTracks.findIndex((_, k) => free(k));
  let audioTracks = p.audioTracks;
  if (track < 0) {
    track = audioTracks.length;
    audioTracks = [...audioTracks, newTrack()];
  }
  const link = v.link ?? newLink();
  return {
    ...p,
    audioTracks,
    video: p.video.map((x, k) => (k === i ? { ...x, volume: 0, link } : x)),
    audio: [...p.audio, { file: v.file, at: v.at, start: v.start, end: v.end, volume: v.volume || 1, track, link, ...(v.speed && v.speed !== 1 ? { speed: v.speed } : {}) }],
  };
}

export const newLink = () => Math.random().toString(36).slice(2, 10);
/** The item linked to this one (a clip's detached sound, or the clip of a sound), if any. */
export function partnerOf(p: Project, list: "video" | "audio", i: number): { list: "video" | "audio"; i: number } | null {
  const link = p[list][i]?.link;
  if (!link) return null;
  for (const l of ["video", "audio"] as const) {
    const k = p[l].findIndex((m, j) => m.link === link && !(l === list && j === i));
    if (k >= 0) return { list: l, i: k };
  }
  return null;
}
/** Splits an item and its linked partner at `t`; the right-hand halves get a link of their own. */
export function splitLinked(p: Project, list: "video" | "audio", i: number, t: number): Project | null {
  const partner = partnerOf(p, list, i);
  let q = split(p, list, i, t);
  if (!q) return null;
  if (partner) q = split(q, partner.list, partner.list === list && partner.i > i ? partner.i + 1 : partner.i, t) ?? q;
  const link = p[list][i].link;
  if (!link) return q;
  const fresh = newLink();
  // The right-hand pieces are the ones starting at the cut.
  const relink = <T extends Media>(items: T[]) => items.map((m) => (m.link === link && Math.abs(m.at - t) < 1e-6 ? { ...m, link: fresh } : m));
  return { ...q, video: relink(q.video), audio: relink(q.audio) };
}
/**
 * Effects copied from one clip for another: keyframes keep their place relative to the clip's
 * start. Text and volume belong to the clip, so they aren't copied.
 */
export function copyEffects(from: Media, to: Media): Effect[] {
  const shift = (to.start - from.start);
  const copied = (from.effects ?? [])
    .filter((e) => e.type !== "text" && e.type !== "volume")
    .map((e) => ({ ...e, params: Object.fromEntries(Object.entries(e.params).map(([id, p]) => [id, typeof p === "number" ? p : { k: p.k.map((x) => [x[0] + shift, ...x.slice(1)] as Key) }])) }));
  const kept = (to.effects ?? []).filter((e) => !copied.some((c) => c.type === e.type));
  return [...kept, ...copied];
}

/**
 * Loads a saved project. Older ones (and auto montages, which the backend still plans as a
 * sequence) had one main track of back-to-back `items` with transition lengths: each item is
 * placed where it played, overlapping the one before by its transition.
 */
export function migrate(raw: unknown): Project {
  const e = emptyProject();
  const p = (raw ?? {}) as Record<string, unknown> & Partial<Project>;
  const tracks = (x: unknown) => (Array.isArray(x) && x.length ? (x as Track[]) : [newTrack()]);
  const base: Project = {
    ...e,
    title: (p.title as Title | null) ?? null,
    fadeOut: p.fadeOut ?? true,
    accent: (p.accent as string) ?? "",
    videoTracks: tracks(p.videoTracks),
    audioTracks: tracks(p.audioTracks),
    audio: (Array.isArray(p.audio) ? (p.audio as Media[]) : []).map((a) => ({ ...a, track: a.track ?? 0 })),
    video: Array.isArray(p.video) ? (p.video as VideoItem[]) : [],
    width: (p.width as number) ?? 0,
    height: (p.height as number) ?? 0,
    fps: (p.fps as number) ?? 0,
    markers: Array.isArray(p.markers) ? (p.markers as number[]) : [],
    range: Array.isArray(p.range) && p.range.length === 2 ? (p.range as [number, number]) : null,
  };
  if (!Array.isArray(p.items)) return base;

  type OldItem = { clip: string; start: number; end: number; volume: number; transition: string; transitionDuration?: number | null };
  const want = typeof p.transition === "number" ? p.transition : 0.5;
  let t = titleLen(base);
  let prevLen = t;
  base.video = (p.items as OldItem[]).map((it, k) => {
    const l = Math.max(0.1, it.end - it.start);
    const first = k === 0 && !base.title;
    const ov = first || it.transition === "cut" ? 0 : Math.min(Math.max(it.transitionDuration ?? want, 0.05), l / 2, prevLen / 2);
    const at = t - ov;
    t = at + l;
    prevLen = l;
    return { file: it.clip, at, start: it.start, end: it.end, volume: it.volume, track: 0, transition: it.transition === "cut" ? "fade" : it.transition };
  });
  const overlays = Array.isArray(p.overlays) ? (p.overlays as Media[]) : [];
  base.video.push(...overlays.map((o) => ({ ...o, transition: "fade" })));
  const music = p.music as { id: string; volume: number; offset: number } | null | undefined;
  if (music && !music.id.startsWith("builtin:")) base.audio.push({ file: music.id, at: 0, start: music.offset, end: music.offset + total(base), volume: music.volume, track: 0 });
  return base;
}

/**
 * How the outgoing (`out`) and incoming (`in`) pictures look `progress` (0..1) of the way
 * through a transition, for the live preview. Approximates FFmpeg's xfade, which the export uses.
 */
export function transitionStyles(type: string, progress: number): { out: CSSProperties; in: CSSProperties; black?: number } {
  const p = Math.max(0, Math.min(1, progress));
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  switch (type) {
    case "fadeblack":
      return { out: { opacity: Math.max(0, 1 - 2 * p) }, in: { opacity: Math.max(0, 2 * p - 1) }, black: 1 };
    case "slideleft":
      return { out: { transform: `translateX(-${pct(p)})` }, in: { transform: `translateX(${pct(1 - p)})` } };
    case "slideright":
      return { out: { transform: `translateX(${pct(p)})` }, in: { transform: `translateX(-${pct(1 - p)})` } };
    case "slideup":
      return { out: { transform: `translateY(-${pct(p)})` }, in: { transform: `translateY(${pct(1 - p)})` } };
    case "wipeleft":
      return { out: {}, in: { clipPath: `inset(0 0 0 ${pct(1 - p)})` } };
    case "smoothright":
      return { out: {}, in: { maskImage: `linear-gradient(to right, #000 ${pct(p * 1.2 - 0.2)}, transparent ${pct(p * 1.2)})` } };
    case "zoomin":
      return { out: { transform: `scale(${1 + p * 0.6})`, opacity: 1 - p }, in: { opacity: p } };
    case "circleopen":
      return { out: {}, in: { clipPath: `circle(${pct(p * 0.75)} at 50% 50%)` } };
    case "circleclose":
      return { out: { clipPath: `circle(${pct((1 - p) * 0.75)} at 50% 50%)` }, in: {}, black: 0 };
    case "radial":
      return { out: {}, in: { maskImage: `conic-gradient(#000 ${(p * 360).toFixed(1)}deg, transparent 0)` } };
    case "hblur":
      return { out: { filter: `blur(${(p * 24).toFixed(1)}px)`, opacity: 1 - p }, in: { filter: `blur(${((1 - p) * 24).toFixed(1)}px)`, opacity: p } };
    default:
      // fade, dissolve
      return { out: {}, in: { opacity: p } };
  }
}
