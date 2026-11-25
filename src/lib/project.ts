/** Edit projects: the timeline the Edit tab works on. Pure, so it's unit-testable. */
import type { CSSProperties } from "react";

/** An item on the video track: a clip, an imported video, or an image/GIF. */
export interface Item {
  clip: string;
  /** Seconds into the file (images: 0 to their on-screen duration). */
  start: number;
  end: number;
  /** Its own sound, 0..2. */
  volume: number;
  /** Transition into this item: "cut" or an FFmpeg xfade name. */
  transition: string;
  /** This transition's length; null/undefined = the project default. */
  transitionDuration?: number | null;
}

/** A sound or song on the audio track. */
export interface AudioItem {
  file: string;
  /** Where it starts on the timeline. */
  at: number;
  /** The part of the file that plays. */
  start: number;
  end: number;
  volume: number;
}

export interface Project {
  items: Item[];
  audio: AudioItem[];
  title: { text: string; subtitle: string; duration: number } | null;
  /** Default transition length, seconds. */
  transition: number;
  fadeOut: boolean;
  accent: string;
}

export const TRANSITIONS: { id: string; label: string }[] = [
  { id: "cut", label: "Cut" },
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

export const emptyProject = (): Project => ({ items: [], audio: [], title: null, transition: 0.5, fadeOut: true, accent: "" });

export const isImage = (path: string) => /\.(png|jpe?g|webp|bmp|gif)$/i.test(path);
/** Images can be stretched to any length. */
export const IMAGE_SECONDS = 3;

/** Loads a saved project, upgrading older ones (a single `music` song becomes an audio item). */
export function migrate(raw: unknown): Project {
  const p = (raw ?? {}) as Partial<Project> & { music?: { id: string; volume: number; offset: number } | null };
  if (!Array.isArray(p.items)) return emptyProject();
  const base: Project = { ...emptyProject(), ...p, audio: Array.isArray(p.audio) ? p.audio : [] };
  delete (base as { music?: unknown }).music;
  if (p.music && !p.music.id.startsWith("builtin:")) {
    const { total } = layout(base);
    base.audio = [...base.audio, { file: p.music.id, at: 0, start: p.music.offset, end: p.music.offset + total, volume: p.music.volume }];
  }
  return base;
}

export interface Slot {
  offset: number;
  len: number;
  /** Overlap with what comes before (the transition). */
  overlap: number;
}

/** Where everything sits on the output timeline. Must match `layout` in montage.rs. */
export function layout(p: Project, fps = 60): { titleLen: number; slots: Slot[]; total: number } {
  const titleLen = p.title ? Math.max(0.5, p.title.duration) : 0;
  let t = titleLen;
  let prevLen = titleLen;
  const slots = p.items.map((it, k) => {
    const len = Math.max(0.1, it.end - it.start);
    const first = k === 0 && !p.title;
    const want = it.transitionDuration ?? p.transition;
    const overlap = first ? 0 : it.transition === "cut" ? 1 / fps : Math.min(Math.max(want, 1 / fps), len / 2, prevLen / 2);
    const offset = t - overlap;
    t = offset + len;
    prevLen = len;
    return { offset, len, overlap };
  });
  return { titleLen, slots, total: t };
}

/** What's on screen at timeline time `t`: the current item, and the one it's transitioning from. */
export function frameAt(p: Project, slots: Slot[], titleLen: number, t: number):
  | { kind: "title" }
  | { kind: "item"; index: number; source: number; from?: { index: number; source: number; progress: number } }
  | { kind: "none" } {
  for (let k = slots.length - 1; k >= 0; k--) {
    const s = slots[k];
    if (t >= s.offset && t < s.offset + s.len) {
      const source = p.items[k].start + (t - s.offset);
      const inTransition = s.overlap > 0.05 && t < s.offset + s.overlap && p.items[k].transition !== "cut";
      if (inTransition && k > 0) {
        const prev = slots[k - 1];
        return { kind: "item", index: k, source, from: { index: k - 1, source: p.items[k - 1].start + (t - prev.offset), progress: (t - s.offset) / s.overlap } };
      }
      return { kind: "item", index: k, source };
    }
  }
  if (p.title && t < titleLen) return { kind: "title" };
  if (slots.length && t >= slots[slots.length - 1].offset) {
    const k = slots.length - 1;
    return { kind: "item", index: k, source: p.items[k].end - 0.001 };
  }
  return { kind: "none" };
}

/** Splits item `index` at timeline time `t` into two back-to-back items (joined by a cut). */
export function split(p: Project, index: number, t: number, slots: Slot[]): Project | null {
  const it = p.items[index];
  const s = slots[index];
  const at = it.start + (t - s.offset);
  if (at <= it.start + 0.1 || at >= it.end - 0.1) return null;
  const items = [...p.items];
  items.splice(index, 1, { ...it, end: at }, { ...it, start: at, transition: "cut", transitionDuration: null });
  return { ...p, items };
}

/** Splits audio item `index` at timeline time `t`. */
export function splitAudio(p: Project, index: number, t: number): Project | null {
  const a = p.audio[index];
  const at = a.start + (t - a.at);
  if (at <= a.start + 0.1 || at >= a.end - 0.1) return null;
  const audio = [...p.audio];
  audio.splice(index, 1, { ...a, end: at }, { ...a, at: t, start: at });
  return { ...p, audio };
}

/** Moves item `from` to position `to`. */
export function move(p: Project, from: number, to: number): Project {
  const items = [...p.items];
  const [it] = items.splice(from, 1);
  items.splice(Math.max(0, Math.min(items.length, to)), 0, it);
  return { ...p, items };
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
