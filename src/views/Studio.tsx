import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api, cachedClipMeta, Clip, ClipMeta, clipTitle, errText, fileUrl, fmtSize, fmtTime, LibraryFile, MONTAGE_FOLDER } from "../lib/api";
import {
  atSrc,
  AudioItem,
  blends,
  copyEffects,
  FontChoice,
  deleteKeys,
  detachAudio,
  easeKeys,
  Effect,
  effectDef,
  effectValues,
  EFFECT_GROUPS,
  EFFECTS,
  emptyProject,
  endOf,
  fitAt,
  fits,
  FRAME_RATES,
  frameAt,
  gainAt,
  IMAGE_SECONDS,
  isImage,
  isLocked,
  isEased,
  isStill,
  Key,
  keyTimes,
  len,
  levelAt,
  Media,
  migrate,
  moveKeys,
  moveTrack,
  newEffect,
  newText,
  newTrack,
  Param,
  ParamDef,
  partnerOf,
  PRESETS,
  Project,
  removeTrack,
  rippleDelete,
  RESOLUTIONS,
  setValue,
  SPEEDS,
  speedOf,
  split,
  splitLinked,
  srcAt,
  titleLen,
  total,
  Track,
  trackGain,
  transitionLabel,
  TRANSITIONS,
  transitionStyles,
  valueAt,
  VideoItem,
  VOLUME_EFFECT,
  waveBars,
  PEAK_RATE,
} from "../lib/project";
import { Icon } from "../components/Icon";
import { Select } from "../components/Select";
import { useConfirm } from "../components/Confirm";
import type { ToastApi } from "../components/Toasts";
import { lang, mark, t as tr } from "../lib/i18n";
import { usePaged } from "../lib/paging";
import Player from "./Player";
import ScreenshotEditor from "./ScreenshotEditor";
import type { Screenshot } from "../lib/api";
import "./Screenshots.css";

const STORE_KEY = "klipno.editProject";
const NAME_KEY = "klipno.editName";
const LAYOUT_KEY = "klipno.editLayout";
const SAVED_KEY = "klipno.editSaved";
const CLOSED_KEY = "klipno.editClosed";
const GUIDES_KEY = "klipno.editGuides";
const MAX_HISTORY = 120;
/** Drag payload from the side panel: JSON { kind, path } (`path` is the effect type for "fx"). */
const DRAG_MIME = "application/x-klipno-media";
const AUDIO_EXTS = ["mp3", "ogg", "opus", "wav", "flac", "m4a", "aac"];
const MEDIA_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "mp4", "mov", "webm", "mkv"];
const QUICK_TRANSITIONS = ["fade", "fadeblack", "slideleft", "zoomin", "circleopen", "wipeleft"];
const FRAME = 1 / 30;

type DragKind = "clip" | "media" | "sound" | "fx" | "text";
/** Which item list: clips/videos/images/text on video tracks, or sounds on audio tracks. */
type ListKey = "video" | "audio";
type TrackKind = "video" | "audio";
type Ref = { list: ListKey; i: number };
/** Selected items (shift/ctrl-click or a box drag adds more), or a transition (the clip that starts over the one before it). */
type Selection = { items: Ref[]; transition?: number };
const NONE: Selection = { items: [] };
const one = (list: ListKey, i: number): Selection => ({ items: [{ list, i }] });
const refKey = (r: Ref) => `${r.list}:${r.i}`;
/** A finished drag: items changed in place (`i`), or copies added (Alt+drag). */
type Change = { list: ListKey; i: number; m: Media };
type Copy = { list: ListKey; m: Media };
/** Select (V), track select forward (A), razor (C), slip (Y), hand (H). */
type Tool = "select" | "track" | "razor" | "slip" | "hand";
/** Overlays on the video frame; text snaps to the visible lines when `snap` is on. */
interface Guides {
  show: boolean;
  center: boolean;
  thirds: boolean;
  safe: boolean;
  /** Grid divisions across and down; 0 = no grid. */
  grid: number;
  snap: boolean;
}
const DEFAULT_GUIDES: Guides = { show: true, center: false, thirds: false, safe: false, grid: 0, snap: true };
/** Where text snaps (fractions of the frame), for the guides that are on. The middle always counts. */
function snapLines(g: Guides): number[] {
  if (!g.snap) return [];
  const out = [0.5];
  if (g.thirds) out.push(1 / 3, 2 / 3);
  if (g.safe) out.push(0.05, 0.1, 0.9, 0.95);
  for (let k = 1; k < g.grid; k++) out.push(k / g.grid);
  return out;
}
type PanelTab = "media" | "audio" | "fx";
/** Undo merging: edits with the same key within a moment (dragging a slider) are one step. */
type Commit = (next: Project | ((p: Project) => Project), mergeKey?: string) => void;

interface Props {
  /** Open "Auto-edit" with these clips (from Home or a Library selection). */
  autoClips?: string[];
  /** Put these clips at the end of the timeline on open (Library's "Add to edit"). */
  addClips?: string[];
  version: number;
  onExported: (path: string) => void;
  toasts: ToastApi;
}

function load<T>(key: string, fallback: T, parse: (s: string) => T): T {
  try {
    const s = localStorage.getItem(key);
    return s ? parse(s) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage full or unavailable: it just isn't remembered.
  }
}

const fileName = (p: string) => p.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? p;
const itemName = (m: Media, nameOf: (p: string) => string) => ((m as VideoItem).text ? (m as VideoItem).text!.content || tr("Text") : nameOf(m.file));

/** Length of a media file (cached per path; images have none). */
const durationCache = new Map<string, number>();
async function mediaDuration(path: string): Promise<number> {
  if (isImage(path)) return Infinity;
  const hit = durationCache.get(path);
  if (hit !== undefined) return hit;
  const d = (await api.clipMeta(path)).info.duration || 10;
  durationCache.set(path, d);
  return d;
}

/** Copies of `items`, keeping their spacing, the earliest starting at `at` (video clips nudged until they fit). */
function pasteItems(p: Project, items: Copy[], at: number): Project {
  if (!items.length) return p;
  const base = Math.min(...items.map((x) => x.m.at));
  let q = p;
  for (const { list, m } of items) {
    const want = Math.max(0, at + (m.at - base));
    const placed = { ...m, at: list === "video" ? fitAt(q, m.track, len(m), want) : want };
    q = { ...q, [list]: [...q[list], placed] };
  }
  return q;
}

/** Drag-to-resize: calls `onChange` with the new size while the handle is dragged. */
function Splitter({ dir, value, min, max, invert, onChange }: { dir: "x" | "y"; value: number; min: number; max: number; invert?: boolean; onChange: (v: number) => void }) {
  const start = useRef<{ p: number; v: number } | null>(null);
  return (
    <div
      className={`splitter ${dir}`}
      role="separator"
      aria-orientation={dir === "x" ? "vertical" : "horizontal"}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { p: dir === "x" ? e.clientX : e.clientY, v: value };
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const d = (dir === "x" ? e.clientX : e.clientY) - start.current.p;
        onChange(Math.max(min, Math.min(max, start.current.v + (invert ? -d : d))));
      }}
      onPointerUp={() => (start.current = null)}
      onDoubleClick={() => onChange(dir === "x" ? 320 : 300)}
    />
  );
}

/** The Edit tab: a multi-track video editor, with "Auto-edit" to build an edit for you. */
export default function Studio({ autoClips, addClips, version, onExported, toasts }: Props) {
  const confirm = useConfirm();

  // ---- project + undo history
  const [hist, setHist] = useState(() => ({ past: [] as Project[], present: load<Project>(STORE_KEY, emptyProject(), (s) => migrate(JSON.parse(s))), future: [] as Project[] }));
  const project = hist.present;
  const lastMerge = useRef<{ key: string; at: number } | null>(null);
  const commit: Commit = useCallback((next, mergeKey) => {
    const now = performance.now();
    const merge = !!mergeKey && lastMerge.current?.key === mergeKey && now - lastMerge.current.at < 1500;
    lastMerge.current = mergeKey ? { key: mergeKey, at: now } : null;
    setHist((h) => {
      const n = typeof next === "function" ? next(h.present) : next;
      if (n === h.present) return h;
      return merge ? { past: h.past, present: n, future: [] } : { past: [...h.past, h.present].slice(-MAX_HISTORY), present: n, future: [] };
    });
  }, []);
  const undo = () => setHist((h) => (h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] } : h));
  const redo = () => setHist((h) => (h.future.length ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) } : h));
  useEffect(() => save(STORE_KEY, JSON.stringify(project)), [project]);
  const [name, setName] = useState(() => load(NAME_KEY, tr("My edit"), (s) => s));
  useEffect(() => save(NAME_KEY, name), [name]);
  const [layoutSizes, setLayoutSizes] = useState(() => load<{ panel: number; timeline: number }>(LAYOUT_KEY, { panel: 320, timeline: 300 }, (s) => ({ panel: 320, timeline: 300, ...JSON.parse(s) })));
  useEffect(() => save(LAYOUT_KEY, JSON.stringify(layoutSizes)), [layoutSizes]);

  // ---- library
  const [clips, setClips] = useState<Clip[] | null>(null);
  useEffect(() => {
    api.listClips().then((all) => setClips(all.filter((c) => c.folder !== MONTAGE_FOLDER))).catch((e) => toasts.push({ kind: "error", title: tr("Couldn't list clips"), body: errText(e) }));
  }, [version, toasts]);
  const byPath = useMemo(() => new Map((clips ?? []).map((c) => [c.path, c])), [clips]);
  const reloadClips = useCallback(() => api.listClips().then((all) => setClips(all.filter((c) => c.folder !== MONTAGE_FOLDER))).catch(() => {}), []);
  const [media, setMedia] = useState<LibraryFile[] | null>(null);
  const loadMedia = useCallback(() => api.listMedia().then(setMedia).catch(() => setMedia([])), []);
  const [sounds, setSounds] = useState<LibraryFile[] | null>(null);
  const loadSounds = useCallback(() => api.soundLibrary().then(setSounds).catch(() => setSounds([])), []);
  const [folders, setFolders] = useState<string[]>([]);
  const loadFolders = useCallback(() => api.getSettings().then((s) => setFolders(s.soundFolders ?? [])), []);
  useEffect(() => {
    loadMedia();
    loadSounds();
    loadFolders();
  }, [loadMedia, loadSounds, loadFolders]);
  const nameOf = (path: string) => (byPath.get(path) ? clipTitle(byPath.get(path)!) : fileName(path));

  // ---- playback
  const tot = total(project);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sel, setSel] = useState<Selection>(NONE);
  const [clipboard, setClipboard] = useState<Copy[]>([]);
  const [tab, setTab] = useState<PanelTab>("media");
  const [tool, setTool] = useState<Tool>("select");
  const [snapping, setSnapping] = useState(true);
  /** Linked selection: a clip and its detached sound are selected, moved and trimmed together. */
  const [linked, setLinked] = useState(true);
  /** Effects copied from a clip (Ctrl+Alt+C), to paste onto others. */
  const [fxClip, setFxClip] = useState<Media | null>(null);
  /** The clip whose properties and effects are open (a floating panel). */
  const [props, setProps] = useState<{ list: ListKey; i: number; x: number; y: number } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [guides, setGuides] = useState<Guides>(() => load(GUIDES_KEY, DEFAULT_GUIDES, (s) => ({ ...DEFAULT_GUIDES, ...JSON.parse(s) })));
  useEffect(() => save(GUIDES_KEY, JSON.stringify(guides)), [guides]);
  /** Each file's audio peaks, for the meters (fetched once, cached on disk by the backend). */
  const [peaks, setPeaks] = useState<Map<string, number[]>>(new Map());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const m of [...project.video, ...project.audio]) {
      if (!m.file || isStill(m) || asked.current.has(m.file)) continue;
      asked.current.add(m.file);
      api.audioPeaks(m.file).then((pk) => setPeaks((old) => new Map(old).set(m.file, pk)), () => {});
    }
  }, [project]);
  const markers = project.markers ?? [];
  // ---- missing files: checked when things change, when the window gets focus, and every 15 s.
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const usedFiles = useMemo(() => new Set([...project.video, ...project.audio].map((m) => m.file).filter(Boolean)), [project]);
  const checkRef = useRef<() => void>(() => {});
  checkRef.current = () => {
    const paths = [...new Set([...usedFiles, ...(clips ?? []).map((c) => c.path), ...(media ?? []).map((m) => m.path), ...(sounds ?? []).map((s) => s.path)])];
    if (!paths.length) return setMissing(new Set());
    api.filesExist(paths).then((ok) => {
      const gone = new Set(paths.filter((_, k) => !ok[k]));
      setMissing((old) => (old.size === gone.size && [...gone].every((x) => old.has(x)) ? old : gone));
    }, () => {});
  };
  useEffect(() => {
    const id = window.setTimeout(() => checkRef.current(), 400);
    return () => window.clearTimeout(id);
  }, [usedFiles, clips, media, sounds]);
  useEffect(() => {
    const check = () => checkRef.current();
    window.addEventListener("focus", check);
    const id = window.setInterval(check, 15000);
    return () => {
      window.removeEventListener("focus", check);
      window.clearInterval(id);
    };
  }, []);
  /** Points everything that used a missing file at the file picked instead. */
  const relink = async (old: string) => {
    const f = await open({ title: tr("Find {name}", { name: old.split(/[\\/]/).pop()! }), filters: [{ name: tr("Media"), extensions: [...MEDIA_EXTS, ...AUDIO_EXTS] }] });
    if (typeof f !== "string") return;
    commit((p) => ({ ...p, video: p.video.map((m) => (m.file === old ? { ...m, file: f } : m)), audio: p.audio.map((m) => (m.file === old ? { ...m, file: f } : m)) }));
    toasts.push({ kind: "success", title: tr("Found it"), body: tr("Everything that used the missing file now uses this one.") });
    window.setTimeout(() => checkRef.current(), 200);
  };
  /** Right-click "Add at the playhead" from the side panel: the lowest unlocked track there's room on. */
  const addAtPlayhead = (kind: "video" | "audio", path: string) => {
    if (kind === "video") {
      const k = project.videoTracks.findIndex((tr, k) => !tr.locked && !project.video.some((m) => m.track === k && m.at < t + 0.5 && endOf(m) > t));
      return insertVideo(path, t, k < 0 ? project.videoTracks.findIndex((tr) => !tr.locked) : k);
    }
    const k = project.audioTracks.findIndex((tr, k) => !tr.locked && !project.audio.some((m) => m.track === k && m.at < t + 0.5 && endOf(m) > t));
    insertSound(path, t, k < 0 ? Math.max(0, project.audioTracks.findIndex((tr) => !tr.locked)) : k);
  };
  const setMarkers = (next: number[], mergeKey?: string) => commit((p) => ({ ...p, markers: [...next].sort((a, b) => a - b) }), mergeKey);
  const toggleMarker = () => {
    const near = markers.find((m) => Math.abs(m - t) < 0.05);
    setMarkers(near !== undefined ? markers.filter((m) => m !== near) : [...markers, t]);
  };
  /** What the pointer is over on the timeline, or the drag in progress: drives the hint bar. */
  const [hover, setHover] = useState<string | null>(null);
  const tRef = useRef(0);
  tRef.current = t;
  useEffect(() => {
    if (t > tot) setT(tot);
  }, [tot, t]);
  useEffect(() => {
    // Drop selected items (or an open panel) that no longer exist.
    const items = sel.items.filter((r) => r.i < project[r.list].length);
    const transition = sel.transition !== undefined && sel.transition < project.video.length ? sel.transition : undefined;
    if (items.length !== sel.items.length || transition !== sel.transition) setSel({ items, transition });
    if (props && props.i >= project[props.list].length) setProps(null);
  }, [project, sel, props]);
  // The open properties panel follows the selection, so you can click from clip to clip.
  useEffect(() => {
    const r = sel.items.length === 1 ? sel.items[0] : null;
    if (props && r && (r.list !== props.list || r.i !== props.i)) setProps({ ...props, list: r.list, i: r.i });
  }, [sel]);
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const next = tRef.current + (now - last) / 1000;
      last = now;
      if (next >= tot) {
        setT(tot);
        setPlaying(false);
        return;
      }
      setT(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, tot]);
  const togglePlay = () => {
    if (!project.video.length) return;
    if (!playing && t >= tot - 0.05) setT(0);
    setPlaying(!playing);
  };
  const seek = (x: number) => {
    setPlaying(false);
    setT(Math.max(0, Math.min(tot, x)));
  };
  /** Where things start or end: the transport's previous/next edit buttons jump between them. */
  const editPoints = useMemo(() => [...new Set([0, tot, titleLen(project), ...(project.markers ?? []), ...[...project.video, ...project.audio].flatMap((m) => [m.at, endOf(m)])])].sort((a, b) => a - b), [project, tot]);
  const jumpEdit = (dir: 1 | -1) => {
    const next = dir > 0 ? editPoints.find((p) => p > t + 0.001) : [...editPoints].reverse().find((p) => p < t - 0.001);
    seek(next ?? (dir > 0 ? tot : 0));
  };
  /** While a clip edge is pulled, the preview shows that frame. */
  const [scrubFrame, setScrubFrame] = useState<{ i: number; source: number } | null>(null);

  // ---- editing
  const updateList = (list: ListKey, i: number, patch: Partial<VideoItem>, mergeKey?: string) =>
    commit((p) => ({ ...p, [list]: (p[list] as Media[]).map((a, k) => (k === i ? { ...a, ...patch } : a)) }), mergeKey);
  const updateTrack = (kind: TrackKind, i: number, patch: Partial<Track>, mergeKey?: string) =>
    commit((p) => (kind === "video" ? { ...p, videoTracks: p.videoTracks.map((x, k) => (k === i ? { ...x, ...patch } : x)) } : { ...p, audioTracks: p.audioTracks.map((x, k) => (k === i ? { ...x, ...patch } : x)) }), mergeKey);
  const addTrack = (kind: TrackKind) => commit((p) => (kind === "video" ? { ...p, videoTracks: [...p.videoTracks, newTrack()] } : { ...p, audioTracks: [...p.audioTracks, newTrack()] }));
  const dropTrack = async (kind: TrackKind, i: number) => {
    const n = (kind === "video" ? project.video : project.audio).filter((m) => m.track === i).length;
    const label = `${kind === "video" ? "V" : "A"}${i + 1}`;
    if (n && !(await confirm({ title: tr("Remove track {label}?", { label }), body: n === 1 ? tr("Its 1 item goes with it. You can undo this (Ctrl+Z).") : tr("Its {n} items go with it. You can undo this (Ctrl+Z).", { n }), confirmLabel: tr("Remove track"), danger: true }))) return;
    commit((p) => removeTrack(p, kind, i));
    setSel(NONE);
  };
  const moveTrackTo = (kind: TrackKind, from: number, to: number) => commit((p) => moveTrack(p, kind, from, to));
  const clearTrack = (kind: TrackKind, k: number) => {
    const list = kind === "video" ? "video" : "audio";
    commit((p) => ({ ...p, [list]: (p[list] as Media[]).filter((m) => m.track !== k) }));
    setSel(NONE);
  };
  /** A drag on the timeline finished: moved/trimmed items, or Alt+drag copies. */
  const applyItems = (changes0: Change[], copies0: Copy[]) => {
    // Never onto or off a locked track.
    const changes = changes0.filter((c) => !isLocked(project, c.list, c.m.track) && !isLocked(project, c.list, project[c.list][c.i]?.track ?? c.m.track));
    const copies = copies0.filter((c) => !isLocked(project, c.list, c.m.track));
    const start = { video: project.video.length, audio: project.audio.length };
    commit((p) => {
      let q = p;
      for (const c of changes) q = { ...q, [c.list]: (q[c.list] as Media[]).map((m, k) => (k === c.i ? c.m : m)) };
      for (const c of copies) q = { ...q, [c.list]: [...q[c.list], c.m] };
      return q;
    });
    if (copies.length) setSel({ items: copies.map((c) => ({ list: c.list, i: start[c.list]++ })) });
  };
  const removeEmptyTracks = () =>
    commit((p) => {
      let q = p;
      for (let k = q.videoTracks.length - 1; k > 0; k--) if (!q.video.some((m) => m.track === k)) q = removeTrack(q, "video", k);
      for (let k = q.audioTracks.length - 1; k > 0; k--) if (!q.audio.some((m) => m.track === k)) q = removeTrack(q, "audio", k);
      return q;
    });
  const lockedTrack = (list: ListKey, track: number) => {
    if (!isLocked(project, list, track)) return false;
    toasts.push({ kind: "info", title: tr("{track} is locked", { track: `${list === "video" ? "V" : "A"}${track + 1}` }), body: tr("Unlock it (the padlock on the track) to change what's on it.") });
    return true;
  };
  const insertVideo = async (path: string, at: number, track: number) => {
    if (lockedTrack("video", track)) return;
    try {
      const d = await mediaDuration(path);
      const end = d === Infinity ? IMAGE_SECONDS : d;
      const i = project.video.length;
      commit((p) => ({ ...p, video: [...p.video, { file: path, at: fitAt(p, track, end, Math.max(0, at)), start: 0, end, volume: 1, track, transition: "fade" }] }));
      setSel(one("video", i));
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't add that"), body: errText(e) });
    }
  };
  /** Clips one after another at the end of the first unlocked video track, as one undo step. */
  const appendVideos = async (paths: string[]) => {
    const k = project.videoTracks.findIndex((tr) => !tr.locked);
    if (k < 0) return toasts.push({ kind: "error", title: tr("Couldn't add that"), body: tr("Every video track is locked.") });
    const lens = await Promise.all(paths.map((p) => mediaDuration(p).then((d) => (d === Infinity ? IMAGE_SECONDS : d), () => null)));
    const ok = paths.filter((_, i) => lens[i] !== null);
    if (!ok.length) return toasts.push({ kind: "error", title: tr("Couldn't add that") });
    // Where the new clips start: shown at the playhead once they're in.
    const from = Math.max(0, ...project.video.filter((m) => m.track === k).map(endOf));
    commit((p) => {
      let q = p;
      paths.forEach((file, i) => {
        const end = lens[i];
        if (end === null) return;
        const at = fitAt(q, k, end, Math.max(0, ...q.video.filter((m) => m.track === k).map(endOf)));
        q = { ...q, video: [...q.video, { file, at, start: 0, end, volume: 1, track: k, transition: "fade" }] };
      });
      return q;
    });
    setSel(NONE);
    setT(from);
    toasts.push({ kind: "success", title: ok.length === 1 ? tr("Added 1 clip") : tr("Added {n} clips", { n: ok.length }), body: ok.length < paths.length ? tr("{n} couldn't be read.", { n: paths.length - ok.length }) : undefined });
  };
  // Once per open (a ref, so React's dev double-run doesn't add them twice).
  const added = useRef(false);
  useEffect(() => {
    if (added.current || !addClips?.length) return;
    added.current = true;
    appendVideos(addClips);
  }, []);
  const insertSound = async (path: string, at: number, track: number) => {
    if (lockedTrack("audio", track)) return;
    try {
      const d = await mediaDuration(path);
      const i = project.audio.length;
      commit((p) => ({ ...p, audio: [...p.audio, { file: path, at: Math.max(0, at), start: 0, end: d === Infinity ? IMAGE_SECONDS : d, volume: 1, track }] }));
      setSel(one("audio", i));
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't add that sound", body: errText(e) });
    }
  };
  /** A text clip at `at` on `track`; without a track, on the highest video track where it fits (or a new one). */
  const insertText = (at: number, track?: number) => {
    const i = project.video.length;
    commit((p) => {
      const text = newText(0, 0);
      let k = track ?? [...p.videoTracks.keys()].reverse().find((k) => k > 0 && fits(p, k, at, len(text)));
      let q = p;
      if (k === undefined) {
        k = p.videoTracks.length;
        q = { ...p, videoTracks: [...p.videoTracks, newTrack()] };
      }
      return { ...q, video: [...q.video, { ...text, track: k, at: fitAt(q, k, len(text), at) }] };
    });
    setSel(one("video", i));
    setProps({ list: "video", i, x: window.innerWidth / 2 - 170, y: 120 });
  };
  const addEffect = (i: number, type: string) => {
    const v = project.video[i];
    if (!v) return;
    if (v.effects?.some((e) => e.type === type)) return toasts.push({ kind: "info", title: tr("It already has {effect}", { effect: tr(effectDef(type)?.label ?? type) }) });
    updateList("video", i, { effects: [...(v.effects ?? []), newEffect(type)] });
    setSel(one("video", i));
  };
  /** Deletes items; `ripple` also closes the gaps (later items on those tracks move left). */
  const removeItems = (refs0: Ref[], ripple = false) => {
    const refs = expand({ items: refs0 }).items;
    if (!refs.length) return;
    commit((p) => {
      let q = p;
      for (const list of ["video", "audio"] as const) {
        const idx = refs.filter((r) => r.list === list).map((r) => r.i);
        if (idx.length) q = ripple ? rippleDelete(q, list, idx) : { ...q, [list]: (q[list] as Media[]).filter((_, k) => !idx.includes(k)) };
      }
      return q;
    });
    setSel(NONE);
  };
  const copyItems = (refs: Ref[]) => {
    const items = refs.map((r) => ({ list: r.list, m: project[r.list][r.i] })).filter((x) => x.m);
    if (items.length) setClipboard(items);
    return items;
  };
  const pasteAt = (at: number) => {
    if (!clipboard.length) return;
    const start = { video: project.video.length, audio: project.audio.length };
    if (clipboard.some((c) => lockedTrack(c.list, c.m.track))) return;
    commit((p) => pasteItems(p, clipboard, at));
    setSel({ items: clipboard.map((c) => ({ list: c.list, i: start[c.list]++ })) });
  };
  /** Ctrl+D: copies of the items right after them. */
  const duplicateItems = (refs: Ref[]) => {
    const items = refs.map((r) => ({ list: r.list, m: project[r.list][r.i] })).filter((x) => x.m);
    if (!items.length) return;
    const start = { video: project.video.length, audio: project.audio.length };
    const end = Math.max(...items.map((x) => endOf(x.m)));
    commit((p) => pasteItems(p, items, end));
    setSel({ items: items.map((c) => ({ list: c.list, i: start[c.list]++ })) });
  };
  /** Pulls a clip out from over the one before it, so they just cut. */
  const removeTransition = (i: number) => {
    const b = blends(project).find((x) => x.i === i);
    if (b) updateList("video", i, { at: b.at + b.len });
  };
  const removeSelected = (ripple = false) => {
    if (sel.items.length) return removeItems(sel.items, ripple);
    if (sel.transition !== undefined) removeTransition(sel.transition);
  };
  /** With linked selection on, items bring their linked partner along. */
  const expand = (s0: Selection): Selection => {
    // Nothing on a locked track can be selected (so nothing can change it).
    const s = { ...s0, items: s0.items.filter((r) => project[r.list][r.i] && !isLocked(project, r.list, project[r.list][r.i].track)) };
    if (!linked) return s;
    const items = [...s.items];
    for (const r of s.items) {
      const pr = partnerOf(project, r.list, r.i);
      if (pr && !items.some((x) => x.list === pr.list && x.i === pr.i) && !isLocked(project, pr.list, project[pr.list][pr.i].track)) items.push(pr);
    }
    return { ...s, items };
  };
  const setSpeed = (refs: Ref[], speed: number) => {
    let q = project;
    let blocked = 0;
    for (const r of expand({ items: refs }).items) {
      const m = q[r.list][r.i];
      if (!m || isStill(m)) continue;
      const next = { ...m, speed: speed === 1 ? undefined : speed };
      // Slower is longer: it needs room before the next clip on its track.
      if (r.list === "video" && !fits(q, m.track, next.at, len(next), r.i)) {
        blocked++;
        continue;
      }
      q = { ...q, [r.list]: (q[r.list] as Media[]).map((x, k) => (k === r.i ? next : x)) };
    }
    if (q !== project) commit(q);
    if (blocked) toasts.push({ kind: "info", title: tr("Not enough room"), body: tr("Slowing it down makes it longer than the space before the next clip on its track. Move that clip first.") });
  };
  const pasteEffects = (refs: Ref[]) => {
    if (!fxClip) return;
    const targets = refs.filter((r) => r.list === "video" && project.video[r.i]);
    if (!targets.length) return toasts.push({ kind: "info", title: tr("Select a clip to paste the effects onto") });
    commit((p) => ({ ...p, video: p.video.map((m, k) => (targets.some((r) => r.i === k) ? { ...m, effects: copyEffects(fxClip, m) } : m)) }));
    toasts.push({ kind: "success", title: targets.length === 1 ? tr("Effects pasted onto 1 clip") : tr("Effects pasted onto {n} clips", { n: targets.length }) });
  };
  const copyEffectsOf = (r: Ref) => {
    const m = project[r.list][r.i];
    if (!m?.effects?.some((e) => e.type !== "text" && e.type !== "volume")) return toasts.push({ kind: "info", title: tr("That clip has no effects to copy") });
    setFxClip(m);
    toasts.push({ kind: "success", title: tr("Effects copied"), body: tr("Right-click other clips (or Ctrl+Alt+V) to paste them.") });
  };
  const setLink = (refs: Ref[], on: boolean) => {
    const id = Math.random().toString(36).slice(2, 10);
    commit((p) => {
      let q = p;
      for (const r of refs) {
        const m = q[r.list][r.i];
        const link = on ? id : undefined;
        // Unlinking one also unlinks its partner.
        const pr = !on ? partnerOf(q, r.list, r.i) : null;
        q = { ...q, [r.list]: (q[r.list] as Media[]).map((x, k) => (k === r.i ? { ...m, link } : x)) };
        if (pr) q = { ...q, [pr.list]: (q[pr.list] as Media[]).map((x, k) => (k === pr.i ? { ...x, link: undefined } : x)) };
      }
      return q;
    });
  };
  const range = project.range ?? null;
  const setRange = (r: [number, number] | null) => commit((p) => ({ ...p, range: r && r[1] - r[0] > 0.05 ? r : null }));
  const setIn = () => setRange([t, range && range[1] > t ? range[1] : tot]);
  const setOut = () => setRange([range && range[0] < t ? range[0] : 0, t]);
  /** In/Out from the markers just before and after the playhead (or the start/end). */
  const rangeFromMarkers = () => {
    const ms = project.markers ?? [];
    setRange([Math.max(0, ...ms.filter((m) => m <= t)), Math.min(tot, ...ms.filter((m) => m > t))]);
  };
  const splitItem = (list: ListKey, i: number, at: number) => {
    const next = linked ? splitLinked(project, list, i, at) : split(project, list, i, at);
    if (!next) return toasts.push({ kind: "info", title: tr("Too close to the edge to split") });
    commit(next);
    setSel(one(list, i + 1));
  };
  /** S / the split button: the selected items the playhead is on, else the top clip there. */
  const splitAtPlayhead = () => {
    const on = (m?: Media) => !!m && t > m.at + 0.1 && t < endOf(m) - 0.1;
    let targets = sel.items.filter((r) => on(project[r.list][r.i]));
    if (!targets.length) {
      const top = project.video.map((m, i) => ({ m, i })).filter(({ m }) => on(m) && !isLocked(project, "video", m.track)).sort((a, b) => b.m.track - a.m.track)[0];
      targets = top ? [{ list: "video", i: top.i }] : [];
    }
    if (!targets.length) return toasts.push({ kind: "info", title: tr("Nothing to split at the playhead") });
    // Later items first, so earlier indices stay valid as pieces are inserted. A linked partner
    // splits along with its clip, so it's dropped from the list if both were picked.
    if (linked) targets = targets.filter((r) => !targets.some((o) => o !== r && project[o.list][o.i].link && project[o.list][o.i].link === project[r.list][r.i].link && (o.list === "video" ? 0 : 1) < (r.list === "video" ? 0 : 1)));
    commit((p) => [...targets].sort((a, b) => b.i - a.i).reduce((q, r) => (linked ? splitLinked(q, r.list, r.i, t) : split(q, r.list, r.i, t)) ?? q, p));
    setSel(NONE);
  };
  const detach = (i: number) => {
    const v = project.video[i];
    if (isStill(v)) return;
    commit((p) => detachAudio(p, i));
    setSel(one("audio", project.audio.length));
    toasts.push({ kind: "success", title: tr("Audio detached"), body: tr("It's on its own audio track now; the clip is muted.") });
  };
  /** The title card sits at the start of V1: turning it on or off moves everything along. */
  const setTitle = (title: Project["title"], mergeKey?: string) =>
    commit((p) => {
      const d = titleLen({ ...p, title }) - titleLen(p);
      const shift = <T extends Media>(list: T[]) => list.map((m) => ({ ...m, at: Math.max(0, m.at + d) }));
      return { ...p, title, video: d ? shift(p.video) : p.video, audio: d ? shift(p.audio) : p.audio };
    }, mergeKey);
  // ---- saved edits: the name field is the file name; a saved edit saves itself as you work.
  const [savedName, setSavedName] = useState<string | null>(() => load<string | null>(SAVED_KEY, null, (s) => s));
  useEffect(() => save(SAVED_KEY, savedName ?? ""), [savedName]);
  const savedRef = useRef<Project | null>(null);
  const [saving, setSaving] = useState(false);
  const hasContent = project.video.length + project.audio.length > 0;
  const unsaved = savedName ? project !== savedRef.current || name !== savedName : hasContent;
  const saveProject = async (copy = false, quiet = false) => {
    const target = (copy ? tr("{name} copy", { name }) : name).trim() || tr("My edit");
    try {
      if (!quiet && (copy || target !== savedName)) {
        const taken = (await api.listProjects()).some((x) => x.name.toLowerCase() === target.toLowerCase());
        if (taken && !(await confirm({ title: tr("Replace \"{name}\"?", { name: target }), body: tr("There's already a saved edit with that name."), confirmLabel: tr("Replace"), danger: true }))) return false;
      }
      setSaving(true);
      const saved = await api.saveProject(target, JSON.stringify({ app: "klipno", version: 1, project }));
      if (copy) {
        toasts.push({ kind: "success", title: tr("Saved a copy as \"{name}\"", { name: saved }) });
        return true;
      }
      // Saving under a new name renames the edit.
      if (savedName && savedName.toLowerCase() !== saved.toLowerCase()) await api.deleteProject(savedName).catch(() => {});
      savedRef.current = project;
      setSavedName(saved);
      setName(saved);
      if (!quiet) toasts.push({ kind: "success", title: tr("Saved \"{name}\"", { name: saved }), body: tr("It saves itself as you keep editing.") });
      return true;
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't save the edit"), body: errText(e) });
      return false;
    } finally {
      setSaving(false);
    }
  };
  useEffect(() => {
    if (!savedName || name !== savedName || project === savedRef.current) return;
    const id = window.setTimeout(() => saveProject(false, true), 1500);
    return () => window.clearTimeout(id);
  }, [project, savedName, name]);
  const [projectsOpen, setProjectsOpen] = useState(false);
  /** Edits you switched away from, newest first, for "Reopen last closed". */
  const [closed, setClosed] = useState<string[]>(() => load<string[]>(CLOSED_KEY, [], (s) => JSON.parse(s)));
  useEffect(() => save(CLOSED_KEY, JSON.stringify(closed)), [closed]);
  const remember = (n: string | null) => n && setClosed((c) => [n, ...c.filter((x) => x !== n)].slice(0, 10));
  const openProject = async (n: string) => {
    if (!savedName && hasContent && !(await confirm({ title: tr("Open \"{name}\"?", { name: n }), body: tr("This edit was never saved, so it will be replaced. You can undo this (Ctrl+Z)."), confirmLabel: tr("Open") }))) return;
    try {
      const data = JSON.parse(await api.loadProject(n));
      const p = migrate(data.project ?? data);
      if (savedName && unsaved) await saveProject(false, true);
      if (savedName !== n) remember(savedName);
      setClosed((c) => c.filter((x) => x !== n));
      commit(p);
      savedRef.current = p;
      setName(n);
      setSavedName(n);
      setT(0);
      setSel(NONE);
      setProps(null);
      setProjectsOpen(false);
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't open that edit"), body: errText(e) });
    }
  };
  const newProject = async () => {
    if (!savedName && hasContent && !(await confirm({ title: tr("Start a new edit?"), body: tr("This edit was never saved, so the timeline is cleared. You can undo this."), confirmLabel: tr("Start new") }))) return;
    if (savedName && unsaved) await saveProject(false, true);
    remember(savedName);
    commit(emptyProject());
    savedRef.current = null;
    setSavedName(null);
    setName(tr("My edit"));
    setT(0);
    setSel(NONE);
    setProps(null);
  };
  const [barMenu, setBarMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const projectsMenu = async (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const recent = await api.listProjects().catch(() => []);
    const lastClosed = closed.find((n) => n !== savedName && recent.some((x) => x.name === n));
    setBarMenu({
      x: r.left,
      y: r.bottom + 4,
      entries: [
        { label: tr("New edit"), icon: "plus", onClick: newProject },
        { label: tr("Open…"), icon: "folder", onClick: () => setProjectsOpen(true) },
        { label: tr("Open recent"), icon: "clock", disabled: !recent.some((x) => x.name !== savedName), sub: recent.filter((x) => x.name !== savedName).slice(0, 10).map((x) => ({ label: x.name, hint: new Date(x.modified).toLocaleDateString(lang(), { month: "short", day: "numeric" }), onClick: () => openProject(x.name) })) },
        ...(lastClosed ? [{ label: tr("Reopen \"{name}\"", { name: lastClosed }), icon: "restore", onClick: () => openProject(lastClosed) }] : []),
        { sep: true },
        { label: savedName ? tr("Save") : tr("Save…"), icon: "check", hint: "Ctrl+S", onClick: () => saveProject() },
        { label: tr("Save a copy"), icon: "plus", hint: "Ctrl+Shift+S", onClick: () => saveProject(true) },
      ],
    });
  };
  /** Text dragged on the video frame: sets its position (a keyframe at the playhead if it's animated). */
  const moveText = (i: number, x: number, y: number) => {
    const v = project.video[i];
    if (!v?.text) return;
    const src = Math.max(v.start, Math.min(v.end, srcAt(v, t)));
    const fx = v.effects?.some((e) => e.type === "text") ? v.effects! : [newEffect("text"), ...(v.effects ?? [])];
    const effects = fx.map((e) => (e.type !== "text" ? e : { ...e, params: { ...e.params, x: setValue(e.params.x ?? 0.5, src, x), y: setValue(e.params.y ?? 0.85, src, y) } }));
    updateList("video", i, { effects }, `textpos:${i}`);
  };
  const openProps = (list: ListKey, i: number, x: number, y: number) => {
    setSel(one(list, i));
    setProps({ list, i, x, y });
  };

  // ---- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".studio-shot-editor")) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && k === "z") e.shiftKey ? redo() : undo();
      else if (ctrl && k === "y") redo();
      else if (ctrl && k === "s") saveProject(e.shiftKey);
      else if (ctrl && k === "d") duplicateItems(sel.items);
      else if (ctrl && k === "a") setSel(expand({ items: [...project.video.map((_, i) => ({ list: "video" as const, i })), ...project.audio.map((_, i) => ({ list: "audio" as const, i }))] }));
      else if (ctrl && e.altKey && k === "c") sel.items[0] && copyEffectsOf(sel.items[0]);
      else if (ctrl && e.altKey && k === "v") pasteEffects(sel.items);
      else if (ctrl && e.shiftKey && k === "x") setRange(null);
      else if (ctrl && k === "c") copyItems(sel.items);
      else if (ctrl && k === "x") copyItems(sel.items).length && removeItems(sel.items);
      else if (ctrl && k === "v") pasteAt(t);
      else if (ctrl) return;
      else if (k === " ") togglePlay();
      else if (k === "s") splitAtPlayhead();
      else if (k === "c") setTool("razor");
      else if (k === "v") setTool("select");
      else if (k === "t") insertText(t);
      else if (k === "a") setTool("track");
      else if (k === "y") setTool("slip");
      else if (k === "h") setTool("hand");
      else if (k === "m") toggleMarker();
      else if (k === "i") setIn();
      else if (k === "o") setOut();
      else if (k === "g") setGuides((g) => ({ ...g, show: !g.show }));
      else if (k === "delete" || k === "backspace") removeSelected(e.shiftKey);
      else if (k === "arrowleft") seek(t - (e.shiftKey ? 1 : FRAME));
      else if (k === "arrowright") seek(t + (e.shiftKey ? 1 : FRAME));
      else if (k === "arrowup") jumpEdit(-1);
      else if (k === "arrowdown") jumpEdit(1);
      else if (k === "home") seek(0);
      else if (k === "end") seek(tot);
      else if (k === "escape") (props ? setProps(null) : tool !== "select" ? setTool("select") : setSel(NONE));
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---- auto montage + export
  const [auto, setAuto] = useState<string[] | null>(autoClips?.length ? autoClips : null);
  const [exporting, setExporting] = useState<{ pct: number; label: string } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportStart = useRef(0);
  const doExport = async (c: ExportChoice) => {
    setExportOpen(false);
    setPlaying(false);
    setExporting({ pct: 0, label: mark("Preparing…") });
    const started = performance.now();
    exportStart.current = started;
    const un = await listen<{ pct: number; label: string }>("edit-progress", (e) => setExporting(e.payload));
    try {
      const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
      const out = await api.exportProject({ ...project, accent, range: c.useRange ? project.range : null, width: c.width, height: c.height, fps: c.fps }, c.fileName, { quality: c.quality, codec: c.codec, audioKbps: c.audioKbps });
      toasts.push({ kind: "success", title: tr("Video exported"), body: out.split(/[\\/]/).pop(), action: { label: tr("Show"), run: () => api.showInFolder(out) } });
      learnRenderRate(estimateRender({ ...project, range: c.useRange ? project.range : null }, c.width || 1920, c.height || 1080, c.fps || 30, c.useRange && project.range ? project.range[1] - project.range[0] : tot).work, (performance.now() - started) / 1000);
      onExported(out);
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't export"), body: errText(e) });
    } finally {
      un();
      setExporting(null);
    }
  };

  return (
    <div className="studio2">
      <header className="studio-bar">
        <button className="btn ghost" onClick={projectsMenu} title={tr("New, open and save edits")}><Icon name="folder" /> {tr("Edits")} <Icon name="chevronDown" size={13} /></button>
        <input className="project-name" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && saveProject()} aria-label={tr("Edit name")} maxLength={80} />
        <span className={`save-state ${unsaved ? "unsaved" : ""}`} title={savedName ? tr("Saved edits save themselves as you work") : tr("Ctrl+S saves this edit so you can come back to it")}>
          {saving ? tr("Saving…") : !savedName ? (hasContent ? tr("Not saved") : "") : unsaved ? tr("Unsaved changes") : tr("Saved")}
        </span>
        <div className="spacer" />
        <button className="btn ghost" onClick={() => setSettingsOpen(true)}><Icon name="settings" /> {tr("Project settings")}</button>
        <button className="btn" onClick={() => setAuto(autoClips?.length ? autoClips : [])}><Icon name="wand" /> {tr("Auto-edit")}</button>
        {exporting ? (
          <div className="progress inline">
            <div style={{ width: `${Math.round(exporting.pct * 100)}%` }} />
            <span>
              {tr(exporting.label)} {Math.round(exporting.pct * 100)}%
              {exporting.pct > 0.04 && exporting.pct < 1 && tr(" · {time} left", { time: fmtTime(((performance.now() - exportStart.current) / 1000) * ((1 - exporting.pct) / exporting.pct)) })}
            </span>
          </div>
        ) : (
          <button className="btn primary" onClick={() => setExportOpen(true)} disabled={!project.video.length} title={tr("Choose what and how to export")}>
            <Icon name="export" /> {tr("Export…")}
          </button>
        )}
      </header>

      <div className="studio-main">
        <SidePanel
          width={layoutSizes.panel}
          tab={tab}
          onTab={setTab}
          clips={clips}
          media={media}
          sounds={sounds}
          folders={folders}
          onMediaChanged={loadMedia}
          onSoundsChanged={() => {
            loadSounds();
            loadFolders();
          }}
          onAddText={() => insertText(t)}
          lib={{ onAdd: addAtPlayhead, onClipsChanged: reloadClips, missing, used: usedFiles }}
          toasts={toasts}
        />
        <Splitter dir="x" value={layoutSizes.panel} min={220} max={620} onChange={(panel) => setLayoutSizes((s) => ({ ...s, panel }))} />
        <section className="studio-preview">
          <Preview project={project} t={t} total={tot} playing={playing} scrub={scrubFrame} selected={sel.items} guides={guides} onGuides={setGuides} onSelectText={(i) => setSel(one("video", i))} onMoveText={moveText} onTextHover={(on) => setHover(on ? "frame-text" : null)} />
          <AudioMeter level={levelAt(project, t, peaks)} playing={playing} />
        </section>
      </div>

      <Splitter dir="y" value={layoutSizes.timeline} min={170} max={Math.max(220, window.innerHeight - 260)} invert onChange={(timeline) => setLayoutSizes((s) => ({ ...s, timeline }))} />
      <Timeline
        height={layoutSizes.timeline}
        project={project}
        total={tot}
        t={t}
        playing={playing}
        sel={sel}
        tool={tool}
        snapping={snapping}
        canUndo={hist.past.length > 0}
        canRedo={hist.future.length > 0}
        byPath={byPath}
        nameOf={nameOf}
        onUndo={undo}
        onRedo={redo}
        onTool={setTool}
        onSnapping={setSnapping}
        onSeek={seek}
        onPlay={togglePlay}
        onJumpEdit={jumpEdit}
        onSelect={(s) => setSel(expand(s))}
        expand={expand}
        linked={linked}
        onLinked={setLinked}
        onSpeed={setSpeed}
        onLink={setLink}
        onCopyEffects={copyEffectsOf}
        onPasteEffects={pasteEffects}
        canPasteEffects={!!fxClip}
        range={range}
        onRange={setRange}
        onSetIn={setIn}
        onSetOut={setOut}
        onRangeFromMarkers={rangeFromMarkers}
        onScrubFrame={setScrubFrame}
        onList={updateList}
        onApply={applyItems}
        onTrack={updateTrack}
        onAddTrack={addTrack}
        onRemoveTrack={dropTrack}
        onMoveTrack={moveTrackTo}
        onClearTrack={clearTrack}
        onRemoveEmptyTracks={removeEmptyTracks}
        onDropVideo={insertVideo}
        onDropSound={insertSound}
        onDropText={insertText}
        onAddEffect={addEffect}
        onSplit={splitItem}
        onSplitAtPlayhead={splitAtPlayhead}
        onDuplicate={duplicateItems}
        onCopy={copyItems}
        onPaste={pasteAt}
        canPaste={clipboard.length > 0}
        onRemove={removeItems}
        onRemoveSelected={() => removeSelected()}
        onDetach={detach}
        onRemoveTransition={removeTransition}
        onOpenProps={openProps}
        onOpenSettings={() => setSettingsOpen(true)}
        onHover={setHover}
        missing={missing}
        onRelink={relink}
        peaks={peaks}
        onMarkers={setMarkers}
        onToggleMarker={toggleMarker}
      />
      <HintBar hover={hover} tool={tool} sel={sel} project={project} />

      {props && project[props.list][props.i] && (
        <ClipPanel
          key={`${props.list}${props.i}`}
          x={props.x}
          y={props.y}
          list={props.list}
          i={props.i}
          project={project}
          t={t}
          nameOf={nameOf}
          onList={updateList}
          onSeek={seek}
          onDetach={detach}
          onClose={() => setProps(null)}
        />
      )}
      {exportOpen && <ExportDialog project={project} name={name} total={tot} missing={missing} onExport={doExport} onClose={() => setExportOpen(false)} />}
      {barMenu && <ContextMenu x={barMenu.x} y={barMenu.y} entries={barMenu.entries} onClose={() => setBarMenu(null)} />}
      {projectsOpen && <ProjectsDialog current={savedName} onOpen={openProject} onClose={() => setProjectsOpen(false)} />}
      {settingsOpen && <ProjectSettings project={project} onTitle={setTitle} commit={commit} onClose={() => setSettingsOpen(false)} />}
      {auto !== null && (
        <AutoMontage
          initial={auto}
          clips={clips}
          sounds={sounds}
          hasEdit={hasContent}
          onSoundsChanged={() => {
            loadSounds();
            loadFolders();
          }}
          onClose={() => setAuto(null)}
          onCreated={async (p, mode) => {
            if (mode === "new") {
              // Keep the current edit: save it (quietly if it already has a name), then start fresh.
              if (unsaved && !(await saveProject(false, !!savedName))) return false;
              remember(savedName);
              savedRef.current = null;
              setSavedName(null);
              setName(tr("My edit"));
            }
            commit(migrate(p));
            setAuto(null);
            setT(0);
            setSel(NONE);
            setProps(null);
            return true;
          }}
          toasts={toasts}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- preview

/** Combines a transition's look with a clip's effects (opacity multiplies, transforms and filters stack). */
function mergeStyle(a: CSSProperties, b: CSSProperties): CSSProperties {
  const out: CSSProperties = { ...a, ...b };
  if (a.opacity !== undefined || b.opacity !== undefined) out.opacity = (a.opacity === undefined ? 1 : +a.opacity) * (b.opacity === undefined ? 1 : +b.opacity);
  if (a.transform && b.transform) out.transform = `${a.transform} ${b.transform}`;
  if (a.filter && b.filter) out.filter = `${a.filter} ${b.filter}`;
  if (a.clipPath) out.clipPath = a.clipPath;
  return out;
}

/**
 * How a clip's effects look at timeline time `t`, approximating the FFmpeg filters the export
 * uses (`item_chain` in montage.rs). `frameH` is the preview frame's height in pixels.
 */
function effectStyle(m: VideoItem, t: number, frameH: number): { style: CSSProperties; vignette: number } {
  const src = srcAt(m, t);
  const style: CSSProperties = {};
  const filters: string[] = [];
  // Outermost first, the reverse of the export's order: rotate, then zoom, then mirror.
  let rotate = "";
  let zoom = "";
  let mirror = "";
  let opacity = 1;
  let vignette = 0;
  for (const e of m.effects ?? []) {
    const v = effectValues(e, src);
    if (e.type === "transform") {
      const z = Math.max(1, v.zoom);
      zoom = `scale(${z}) translate(${(-v.x * (1 - 1 / z) * 50).toFixed(3)}%, ${(-v.y * (1 - 1 / z) * 50).toFixed(3)}%)`;
    } else if (e.type === "rotate") rotate = `rotate(${v.angle}deg)`;
    else if (e.type === "mirror") mirror = "scaleX(-1)";
    else if (e.type === "hue") filters.push(`hue-rotate(${v.degrees}deg)`);
    // The browser has no sharpen; a touch of contrast hints at it.
    else if (e.type === "sharpen") filters.push(`contrast(${1 + v.amount * 0.08})`);
    else if (e.type === "crop") {
      style.clipPath = `inset(${v.top * 100}% ${v.right * 100}% ${v.bottom * 100}% ${v.left * 100}%)`;
    } else if (e.type === "color") {
      filters.push(`brightness(${1 + 2 * v.brightness}) contrast(${v.contrast}) saturate(${v.saturation})`);
    } else if (e.type === "bw") filters.push(`grayscale(${Math.max(0, Math.min(1, v.amount))})`);
    else if (e.type === "blur") filters.push(`blur(${((v.amount * frameH) / 1080).toFixed(2)}px)`);
    else if (e.type === "vignette") vignette = v.strength;
    else if (e.type === "fade") {
      const local = t - m.at;
      const l = len(m);
      if (v.in > 0.01) opacity *= Math.min(1, local / v.in);
      if (v.out > 0.01) opacity *= Math.min(1, (l - local) / v.out);
    } else if (e.type === "opacity") opacity *= v.amount;
  }
  const transform = [rotate, zoom, mirror].filter(Boolean).join(" ");
  if (transform) style.transform = transform;
  if (filters.length) style.filter = filters.join(" ");
  if (opacity < 1) style.opacity = Math.max(0, opacity);
  return { style, vignette };
}

type LayerSpec = { key: string; item: VideoItem; source: number; style: CSSProperties; active: boolean; volume: number; vignette: number; t: number };

/**
 * Each video track has two picture layers that take turns (its clips alternate between them),
 * so the next clip is already loaded at a cut and both show during a transition. The frame has
 * the export's shape, so zoom, crop and text land where they will in the video.
 */
function Preview({ project, t, total, playing, scrub, selected, guides, onGuides, onSelectText, onMoveText, onTextHover }: {
  project: Project;
  t: number;
  total: number;
  playing: boolean;
  scrub: { i: number; source: number } | null;
  selected: Ref[];
  guides: Guides;
  onGuides: (g: Guides) => void;
  onSelectText: (i: number) => void;
  onMoveText: (i: number, x: number, y: number) => void;
  onTextHover: (on: boolean) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  /** A text clip being dragged on the frame; it snaps to the middle lines. */
  const drag = useRef<{ i: number; dx: number; dy: number } | null>(null);
  /** The guide lines the dragged text is snapped to right now (highlighted). */
  const [snapped, setSnapped] = useState<{ x: number | null; y: number | null } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const onTextDown = (e: React.PointerEvent, i: number, x: number, y: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const el = frameRef.current!;
    const r = el.getBoundingClientRect();
    onSelectText(i);
    el.setPointerCapture(e.pointerId);
    drag.current = { i, dx: (e.clientX - r.left) / r.width - x, dy: (e.clientY - r.top) / r.height - y };
  };
  const onFrameMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const r = frameRef.current!.getBoundingClientRect();
    let nx = Math.max(-0.2, Math.min(1.2, (e.clientX - r.left) / r.width - d.dx));
    let ny = Math.max(-0.2, Math.min(1.2, (e.clientY - r.top) / r.height - d.dy));
    // Snap to the nearest guide within 1.5% (Alt: place freely).
    const lines = e.altKey ? [] : snapLines(guides);
    const near = (v: number) => lines.reduce<number | null>((best, l) => (Math.abs(l - v) < 0.015 && (best === null || Math.abs(l - v) < Math.abs(best - v)) ? l : best), null);
    const sx = near(nx);
    const sy = near(ny);
    if (sx !== null) nx = sx;
    if (sy !== null) ny = sy;
    setSnapped({ x: sx, y: sy });
    onMoveText(d.i, +nx.toFixed(4), +ny.toFixed(4));
  };
  const onFrameUp = () => {
    drag.current = null;
    setSnapped(null);
  };
  const g = guides;
  const toggle = (patch: Partial<Guides>) => onGuides({ ...g, show: true, ...patch });
  const [frameH, setFrameH] = useState(360);
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setFrameH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const ar = project.width && project.height ? project.width / project.height : 16 / 9;
  const shown = Math.min(t, Math.max(0, total - 0.001));
  const frame = frameAt(project, shown);
  const layers: LayerSpec[] = [];
  let black = 0;
  if (scrub && project.video[scrub.i]) {
    layers.push({ key: "scrub", item: project.video[scrub.i], source: scrub.source, style: { zIndex: 50 }, active: false, volume: 0, vignette: 0, t: shown });
  } else {
    project.videoTracks.forEach((track, k) => {
      if (track.hidden) return;
      const order = project.video.map((v, i) => ({ v, i })).filter((x) => x.v.track === k).sort((a, b) => a.v.at - b.v.at).map((x) => x.i);
      const slot = (i: number) => `${k}-${order.indexOf(i) % 2}`;
      const gain = trackGain(project, "video", k);
      const z = 10 + k * 4;
      const l = frame.layers.find((x) => x.track === k);
      const used = new Set<string>();
      const add = (i: number, source: number, look: CSSProperties, zi: number, volume: number) => {
        const fx = effectStyle(project.video[i], shown, frameH);
        // Volume keyframes ride on top of the clip's (and transition's) volume.
        const keyed = project.video[i].volume ? gainAt(project.video[i], shown) / project.video[i].volume : 0;
        layers.push({ key: slot(i), item: project.video[i], source, style: { ...mergeStyle(look, fx.style), zIndex: zi }, active: true, volume: volume * keyed, vignette: fx.vignette, t: shown });
        used.add(slot(i));
      };
      if (l) {
        const cur = project.video[l.i];
        if (l.from) {
          const st = transitionStyles(cur.transition, l.from.progress);
          if (k === 0) black = st.black ?? 0;
          const prev = project.video[l.from.i];
          add(l.from.i, l.from.source, st.out, z + 1, prev.volume * gain * (1 - l.from.progress));
          add(l.i, l.source, st.in, z + 2, cur.volume * gain * l.from.progress);
        } else add(l.i, l.source, {}, z + 2, cur.volume * gain);
      }
      // Preload the next clip on this track on the free layer, so it starts instantly.
      const next = order.find((i) => project.video[i].at > shown && (!l || i !== l.i));
      if (next !== undefined && !used.has(slot(next))) layers.push({ key: slot(next), item: project.video[next], source: project.video[next].start, style: { opacity: 0 }, active: false, volume: 0, vignette: 0, t: shown });
    });
  }
  const fadeLen = project.fadeOut ? Math.min(1.2, total / 4) : 0;
  const endFade = fadeLen > 0 && t > total - fadeLen ? (t - (total - fadeLen)) / fadeLen : 0;

  return (
    <div className="preview-stage">
      <button className={`preview-tool ${g.show && (g.center || g.thirds || g.safe || g.grid) ? "on" : ""}`} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.right - 230, y: r.bottom + 4 }); }} title={tr("Guides and snapping (G shows or hides them)")}>
        <Icon name="grid" size={14} /> {tr("Guides")}
      </button>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          entries={[
            { sep: true, label: tr("Show on the video") },
            { label: tr("Center lines"), checked: g.center, onClick: () => toggle({ center: !g.center }) },
            { label: tr("Rule of thirds"), checked: g.thirds, onClick: () => toggle({ thirds: !g.thirds }) },
            { label: tr("Safe margins (5% and 10%)"), checked: g.safe, onClick: () => toggle({ safe: !g.safe }) },
            { label: tr("Grid"), icon: "grid", sub: [0, 2, 4, 6, 8, 12].map((n) => ({ label: n ? `${n} × ${n}` : tr("No grid"), checked: g.grid === n, onClick: () => toggle({ grid: n }) })) },
            { sep: true },
            { label: tr("Snap text to these lines"), checked: g.snap, onClick: () => onGuides({ ...g, snap: !g.snap }) },
            { label: g.show ? tr("Hide guides") : tr("Show guides"), hint: "G", onClick: () => onGuides({ ...g, show: !g.show }) },
          ]}
        />
      )}
      <div className="preview-frame" ref={frameRef} style={{ "--ar": ar } as CSSProperties} onPointerMove={onFrameMove} onPointerUp={onFrameUp} onPointerCancel={onFrameUp}>
        {layers.map(({ key, ...l }) => (
          <PreviewLayer
            key={key}
            {...l}
            index={project.video.indexOf(l.item)}
            selected={selected.some((r) => r.list === "video" && project.video[r.i] === l.item)}
            playing={playing && l.active}
            frameH={frameH}
            onTextDown={onTextDown}
            onTextHover={onTextHover}
          />
        ))}
        {g.show && (
          <svg className="frame-guides" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
            {g.center && <path d="M50 0V100M0 50H100" />}
            {g.thirds && <path d="M33.333 0V100M66.667 0V100M0 33.333H100M0 66.667H100" />}
            {g.grid > 1 && <path className="grid" d={Array.from({ length: g.grid - 1 }, (_, k) => { const v = ((k + 1) * 100) / g.grid; return `M${v} 0V100M0 ${v}H100`; }).join("")} />}
            {g.safe && <path className="safe" d="M5 5H95V95H5ZM10 10H90V90H10Z" />}
          </svg>
        )}
        {snapped?.x != null && <i className="frame-guide v" style={{ left: `${snapped.x * 100}%` }} />}
        {snapped?.y != null && <i className="frame-guide h" style={{ top: `${snapped.y * 100}%` }} />}
        {black > 0 && <div className="preview-black" style={{ opacity: black, zIndex: 9 }} />}
        {project.title && frame.title > 0 && !scrub && (
          <div className="preview-title" style={{ opacity: frame.title, zIndex: 11 }}>
            <strong>{project.title.text}</strong>
            <i />
            <span>{project.title.subtitle}</span>
          </div>
        )}
        {endFade > 0 && <div className="preview-black" style={{ opacity: endFade, zIndex: 90 }} />}
      </div>
      {project.audio.map((a, i) => (
        <AudioVoice key={i} item={a} t={t} playing={playing} gain={trackGain(project, "audio", a.track)} />
      ))}
      {!project.video.length && (
        <div className="preview-empty" onClick={(e) => e.stopPropagation()}>
          <Icon name="clip" size={30} />
          <strong>{tr("Drag clips onto the timeline")}</strong>
          <span>{tr("Clips, your own images and videos, sounds, text and effects: drag them from the panel on the left onto the tracks below.")}</span>
        </div>
      )}
    </div>
  );
}

function PreviewLayer({ item, index, selected, source, style, playing, volume, vignette, frameH, t, onTextDown, onTextHover }: Omit<LayerSpec, "key" | "active"> & {
  index: number;
  selected: boolean;
  playing: boolean;
  frameH: number;
  onTextDown: (e: React.PointerEvent, i: number, x: number, y: number) => void;
  onTextHover: (on: boolean) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const image = isImage(item.file);
  useEffect(() => {
    const v = ref.current;
    if (!v || image || item.text) return;
    const src = fileUrl(item.file);
    if (v.dataset.src !== src) {
      v.dataset.src = src;
      v.src = src;
      v.currentTime = source;
    } else if (!playing || Math.abs(v.currentTime - source) > 0.25) {
      v.currentTime = source;
    }
    v.volume = Math.max(0, Math.min(1, volume));
    v.playbackRate = speedOf(item);
    if (playing && v.paused) v.play().catch(() => {});
    if (!playing && !v.paused) v.pause();
  });
  const vig = vignette > 0 && <div className="preview-vignette" style={{ zIndex: style.zIndex, opacity: Math.min(1, vignette * 1.4) }} />;
  if (item.text) {
    const tx = item.effects?.find((e) => e.type === "text");
    const v = tx ? effectValues(tx, srcAt(item, t)) : { x: 0.5, y: 0.85, opacity: 1 };
    const s = item.text;
    return (
      <div className="preview-layer text-layer" style={{ ...style, background: "transparent" }}>
        <span
          className={`frame-text ${selected ? "sel" : ""}`}
          onPointerDown={(e) => onTextDown(e, index, v.x, v.y)}
          onPointerEnter={() => onTextHover(true)}
          onPointerLeave={() => onTextHover(false)}
          title={tr("Drag to move · double-click the clip on the timeline to edit")}
          style={{
            left: `${v.x * 100}%`,
            top: `${v.y * 100}%`,
            opacity: Math.max(0, Math.min(1, v.opacity)),
            fontSize: (s.size * frameH) / 1080,
            color: s.color,
            background: s.box ? "rgba(0,0,0,.55)" : undefined,
            padding: s.box ? `0 ${(s.size * frameH) / 1080 / 3}px` : undefined,
            ...fontCss(s.font),
            WebkitTextStroke: s.outline ? `${Math.max(1, (s.size * frameH) / 1080 / 18)}px rgba(0,0,0,.9)` : undefined,
            paintOrder: "stroke fill",
            textShadow: s.shadow ? `${(s.size * frameH) / 1080 / 16}px ${(s.size * frameH) / 1080 / 16}px ${(s.size * frameH) / 1080 / 10}px rgba(0,0,0,.6)` : undefined,
          }}
        >
          {s.content}
        </span>
      </div>
    );
  }
  return (
    <>
      {image ? <img className="preview-layer" src={fileUrl(item.file)} style={style} alt="" draggable={false} /> : <video ref={ref} className="preview-layer" style={style} playsInline />}
      {vig}
    </>
  );
}

function AudioVoice({ item, t, playing, gain }: { item: AudioItem; t: number; playing: boolean; gain: number }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const src = fileUrl(item.file);
    if (a.dataset.src !== src) {
      a.dataset.src = src;
      a.src = src;
    }
    const inside = t >= item.at && t < endOf(item);
    const target = srcAt(item, t);
    a.playbackRate = speedOf(item);
    a.volume = Math.max(0, Math.min(1, gainAt(item, t) * gain));
    if (inside) {
      if (!playing || Math.abs(a.currentTime - target) > 0.25) a.currentTime = target;
      if (playing && a.paused) a.play().catch(() => {});
      if (!playing && !a.paused) a.pause();
    } else if (!a.paused) a.pause();
  });
  return <audio ref={ref} preload="auto" />;
}

/**
 * Peak meter for the mix at the playhead, -60 to +6 dB. It falls back smoothly, holds the
 * highest peak for a moment, and the top light stays red after anything goes over 0 dB
 * (click it to reset).
 */
function AudioMeter({ level, playing }: { level: number; playing: boolean }) {
  const st = useRef({ shown: 0, hold: 0, holdAt: 0, last: performance.now() });
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    if (level > 1.0001) setClipped(true);
  }, [level]);
  const now = performance.now();
  const s = st.current;
  const dt = Math.min(0.5, (now - s.last) / 1000);
  s.last = now;
  // Falls 24 dB a second while playing; shows the playhead's level as is when paused.
  s.shown = playing ? Math.max(level, s.shown * Math.pow(10, (-24 * dt) / 20)) : level;
  if (level >= s.hold || now - s.holdAt > 1500) [s.hold, s.holdAt] = [level, now];
  const db = (v: number) => (v > 1e-5 ? 20 * Math.log10(v) : -Infinity);
  const pos = (v: number) => Math.max(0, Math.min(1, (db(v) + 60) / 66));
  const holdDb = db(s.hold);
  return (
    <div className="audio-meter" title={tr("Audio level at the playhead (peak, dB). Over 0 dB clips: turn something down.")}>
      <button className={`meter-clip ${clipped ? "on" : ""}`} onClick={() => setClipped(false)} title={clipped ? tr("Something went over 0 dB (clipping). Click to reset.") : tr("Lights up if the sound clips")} />
      <div className="meter-bar">
        <div className="meter-cover" style={{ height: `${(1 - pos(s.shown)) * 100}%` }} />
        <i className="meter-hold" style={{ bottom: `${pos(s.hold) * 100}%`, opacity: s.hold > 1e-4 ? 1 : 0 }} />
        {[0, -6, -12, -24, -48].map((d) => (
          <span key={d} className="meter-tick" style={{ bottom: `${((d + 60) / 66) * 100}%` }}>{d}</span>
        ))}
      </div>
      <span className={`meter-read ${holdDb > 0 ? "hot" : ""}`}>{Number.isFinite(holdDb) ? holdDb.toFixed(1) : "-∞"}</span>
    </div>
  );
}

// ---------------------------------------------------------------- fonts

type InstalledFont = { family: string; style: string; file: string };
let fontList: Promise<InstalledFont[]> | null = null;
/** Installed fonts, read once (the backend reads the font files' names). */
const installedFonts = () => (fontList ??= api.listFonts().catch(() => []));

/** CSS weight for a style name like "Semibold Italic". */
function weightOf(style: string): number {
  const s = style.toLowerCase().replace(/[\s-]/g, "");
  if (/thin|hairline/.test(s)) return 100;
  if (/(extra|ultra)light/.test(s)) return 200;
  if (/light/.test(s)) return 300;
  if (/medium/.test(s)) return 500;
  if (/(semi|demi)bold/.test(s)) return 600;
  if (/(extra|ultra)bold/.test(s)) return 800;
  if (/black|heavy/.test(s)) return 900;
  if (/bold/.test(s)) return 700;
  return 400;
}
/** How the preview draws a chosen font (installed fonts work by family name). */
const fontCss = (f?: FontChoice): CSSProperties => (f ? { fontFamily: `"${f.family}"`, fontWeight: weightOf(f.style), fontStyle: /italic|oblique/i.test(f.style) ? "italic" : "normal" } : {});

function FontPicker({ value, onChange }: { value?: FontChoice; onChange: (f: FontChoice | undefined) => void }) {
  const [all, setAll] = useState<InstalledFont[] | null>(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  useEffect(() => void installedFonts().then(setAll), []);
  const families = useMemo(() => {
    const m = new Map<string, InstalledFont[]>();
    for (const f of all ?? []) m.set(f.family, [...(m.get(f.family) ?? []), f]);
    return m;
  }, [all]);
  const pick = (styles: InstalledFont[]) => styles.find((s) => s.style === "Bold") ?? styles.find((s) => s.style === "Regular") ?? styles[0];
  const shown = [...families.keys()].filter((f) => f.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 400);
  const styles = value ? families.get(value.family) ?? [] : [];
  return (
    <div className="font-picker">
      <div className="row">
        <button className="font-current" onClick={() => setOpen(!open)} style={fontCss(value)} title={tr("Font")}>
          <span>{value ? value.family : tr("Klipno Bold (default)")}</span>
          <Icon name="chevronDown" size={13} />
        </button>
        {value && styles.length > 1 && (
          <Select value={value.style} onChange={(e) => { const f = styles.find((s) => s.style === e.target.value)!; onChange({ family: f.family, style: f.style, file: f.file }); }} title={tr("Style")}>
            {styles.map((s) => (
              <option key={s.style} value={s.style}>{s.style}</option>
            ))}
          </Select>
        )}
      </div>
      {open && (
        <div className="font-list">
          <input autoFocus placeholder={tr("Search your fonts")} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setOpen(false))} />
          <div className="font-rows">
            <button className={`font-row ${!value ? "on" : ""}`} onClick={() => (onChange(undefined), setOpen(false))}>{tr("Klipno Bold (default)")}</button>
            {all === null && <span className="muted small"><span className="spinner" /> {tr("Reading your fonts…")}</span>}
            {shown.map((fam) => {
              const st = pick(families.get(fam)!);
              return (
                <button key={fam} className={`font-row ${value?.family === fam ? "on" : ""}`} style={{ fontFamily: `"${fam}"` }} onClick={() => (onChange({ family: fam, style: st.style, file: st.file }), setOpen(false))} title={`${fam} · ${families.get(fam)!.length === 1 ? tr("1 style") : tr("{n} styles", { n: families.get(fam)!.length })}`}>
                  {fam}
                </button>
              );
            })}
            {all !== null && !shown.length && <span className="muted small">{tr("No font matches.")}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- side panel

/** What the side panel's items can do with the edit: add at the playhead, and know what's used or missing. */
interface LibraryActions {
  onAdd: (kind: "video" | "audio", path: string) => void;
  onClipsChanged: () => void;
  /** Files that aren't on disk anymore. */
  missing: Set<string>;
  /** Files used in this edit. */
  used: Set<string>;
}

function SidePanel({ width, tab, onTab, clips, media, sounds, folders, onMediaChanged, onSoundsChanged, onAddText, toasts, lib }: {
  lib: LibraryActions;
  width: number;
  tab: PanelTab;
  onTab: (t: PanelTab) => void;
  clips: Clip[] | null;
  media: LibraryFile[] | null;
  sounds: LibraryFile[] | null;
  folders: string[];
  onMediaChanged: () => void;
  onSoundsChanged: () => void;
  onAddText: () => void;
  toasts: ToastApi;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const tabs: { id: PanelTab; label: string; icon: string }[] = [
    { id: "media", label: "Media", icon: "clip" },
    { id: "audio", label: "Audio", icon: "volume" },
    { id: "fx", label: "FX", icon: "wand" },
  ];
  return (
    <aside className="bin side-panel" style={{ width }}>
      <div className="bin-tabs" role="tablist">
        {tabs.map((x) => (
          <button key={x.id} role="tab" aria-selected={tab === x.id} className={tab === x.id ? "on" : ""} onClick={() => onTab(x.id)}>
            <Icon name={x.icon} size={14} /> {tr(x.label)}
          </button>
        ))}
      </div>
      {tab !== "fx" && (
        <label className="search bin-search">
          <Icon name="search" />
          <input placeholder={tab === "media" ? tr("Search clips and media") : tr("Search sounds")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}
      {tab === "media" && <MediaTab clips={clips} media={media} q={q} onChanged={onMediaChanged} toasts={toasts} lib={lib} />}
      {tab === "audio" && <SoundsTab sounds={sounds} folders={folders} q={q} onChanged={onSoundsChanged} toasts={toasts} lib={lib} />}
      {tab === "fx" && <FxTab onAddText={onAddText} clips={clips} />}
    </aside>
  );
}

/** What's being dragged from the side panel: dragover can only see the payload's type, not its data. */
let dragNow: { kind: DragKind; name: string } | null = null;

function startDrag(e: React.DragEvent, kind: DragKind, path: string, label: string, thumb?: string | null) {
  e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ kind, path }));
  e.dataTransfer.effectAllowed = "copy";
  dragNow = { kind, name: label };
  e.currentTarget.addEventListener("dragend", () => (dragNow = null), { once: true });
  // A compact card follows the cursor instead of the browser's faded copy of the whole tile.
  const ghost = document.createElement("div");
  ghost.className = `drag-ghost ${kind}`;
  if (thumb) {
    const img = document.createElement("img");
    img.src = fileUrl(thumb);
    ghost.append(img);
  }
  const span = document.createElement("span");
  span.textContent = label;
  ghost.append(span);
  document.body.append(ghost);
  e.dataTransfer.setDragImage(ghost, 24, 20);
  setTimeout(() => ghost.remove());
}

function MediaTab({ clips, media, q, onChanged, toasts, lib }: { clips: Clip[] | null; media: LibraryFile[] | null; q: string; onChanged: () => void; toasts: ToastApi; lib: LibraryActions }) {
  const confirm = useConfirm();
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  /** Right-click on a card: add it, find it, or delete it. */
  const cardMenu = (e: React.MouseEvent, path: string, title: string, clip: Clip | undefined, remove: () => void) => {
    e.preventDefault();
    const gone = lib.missing.has(path);
    const usedNote = lib.used.has(path) ? tr(" It's used in this edit, which will show it as missing.") : "";
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: gone
        ? [{ sep: true, label: tr("This file is missing") }, { label: tr("Refresh the list"), icon: "restore", onClick: () => (clip ? lib.onClipsChanged() : onChanged()) }]
        : [
            ...(isImage(path) ? [] : [{ label: tr("Watch"), icon: "play", onClick: () => setWatching(path) }]),
            { label: tr("Add at the playhead"), icon: "plus", onClick: () => lib.onAdd("video", path) },
            ...(isImage(path) ? [] : [{ label: tr("Add only its sound"), icon: "volume", onClick: () => lib.onAdd("audio", path) }]),
            { label: tr("Show in folder"), icon: "folder", onClick: () => api.showInFolder(path) },
            { sep: true },
            {
              label: clip ? tr("Delete the clip…") : tr("Remove from Klipno…"),
              icon: "trash",
              danger: true,
              onClick: async () => {
                if (await confirm({ title: clip ? tr("Delete \"{name}\"?", { name: title }) : tr("Remove \"{name}\"?", { name: title }), body: tr("It goes to the Recycle Bin.") + usedNote, confirmLabel: clip ? tr("Delete") : tr("Remove"), danger: true })) remove();
              },
            },
          ],
    });
  };
  /** Path of the card open in the player (looked up each render, so favorites and renames show). */
  const [watching, setWatching] = useState<string | null>(null);
  const deleteClip = (path: string) => api.deleteClips([path]).then(lib.onClipsChanged, (e) => toasts.push({ kind: "error", title: tr("Couldn't delete that"), body: errText(e) }));
  const [source, setSource] = useState<"all" | "today" | "favorites" | "imported" | "screenshots">("all");
  const [shots, setShots] = useState<Screenshot[] | null>(null);
  const [editingShot, setEditingShot] = useState<Screenshot | null>(null);
  const [shotRevision, setShotRevision] = useState(0);
  const refreshShots = useCallback(() => setShotRevision(n => n + 1), []);
  const shotError = (e: unknown) => toasts.push({ kind: "error", title: tr("Screenshot action failed"), body: errText(e) });
  useEffect(() => {
    let active = true;
    api.listScreenshots().then(items => { if (active) setShots(items); }).catch(e => {
      if (active) { setShots([]); shotError(e); }
    });
    return () => { active = false; };
  }, [shotRevision]);
  useEffect(() => {
    const stop = listen("screenshot-saved", refreshShots);
    window.addEventListener("focus", refreshShots);
    return () => { void stop.then(fn => fn()); window.removeEventListener("focus", refreshShots); };
  }, [refreshShots]);
  const add = async () => {
    const f = await open({ multiple: true, filters: [{ name: tr("Images & videos"), extensions: MEDIA_EXTS }] });
    const paths = Array.isArray(f) ? f : typeof f === "string" ? [f] : [];
    if (!paths.length) return;
    try {
      await api.importMedia(paths);
      onChanged();
      setSource("imported");
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't import that"), body: errText(e) });
    }
  };
  /** Game folder to show ("*": all), like the Library's game filter. */
  const [game, setGame] = useState("*");
  const games = useMemo(() => {
    const counts = new Map<string, number>();
    if (source !== "screenshots") clips?.forEach((c) => counts.set(c.folder, (counts.get(c.folder) ?? 0) + 1));
    shots?.forEach(s => counts.set(s.game, (counts.get(s.game) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [clips, shots, source]);
  // A game whose clips are all gone (deleted, renamed folder) falls back to all.
  useEffect(() => {
    if (game !== "*" && clips && !games.some(([f]) => f === game)) setGame("*");
  }, [games, game, clips]);
  const today = new Date().setHours(0, 0, 0, 0);
  const shownShots = source === "imported" ? [] : (shots ?? []).filter(s =>
    (game === "*" || s.game === game) && (source !== "today" || s.modified >= today) &&
    (source !== "favorites" || s.favorite) && (!q || `${s.name} ${s.game}`.toLowerCase().includes(q)));
  const shownClips = source === "imported" || source === "screenshots" ? [] : (clips ?? []).filter((c) => (game === "*" || c.folder === game) && (source === "today" ? c.modified >= today : source === "favorites" ? c.favorite : true)).filter((c) => !q || c.name.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q)).sort((a, b) => b.modified - a.modified);
  const pagedItems = usePaged([...shownClips, ...shownShots].sort((a, b) => b.modified - a.modified), 60, `${source}|${game}|${q}`);
  const shownMedia = source === "all" || source === "imported" ? (media ?? []).filter((m) => !q || m.name.toLowerCase().includes(q)) : [];
  return (
    <>
      <div className="bin-filter">
        <div className="seg small-seg">
          {(["all", "today", "favorites", "imported"] as const).map((s) => (
            <button key={s} className={source === s ? "on" : ""} onClick={() => setSource(s)}>{s === "all" ? tr("All") : s === "today" ? tr("Today") : s === "favorites" ? "★" : tr("Imported")}</button>
          ))}
        </div>
        <button className="icon-btn" onClick={add} title={tr("Import images or videos (Klipno keeps a copy)")}><Icon name="plus" size={15} /></button>
      </div>
      <button className={`btn small ${source === "screenshots" ? "primary" : "ghost"}`} aria-pressed={source === "screenshots"} onClick={() => { setGame("*"); setSource(source === "screenshots" ? "all" : "screenshots"); }}>
        <Icon name="camera" size={15} /> {tr("Screenshots")} {shots && `(${shots.length})`}
      </button>
      {source !== "imported" && games.length > 1 && (
        <div className="bin-filter">
          <Select value={game} onChange={(e) => setGame(e.target.value)} className={`grow ${game !== "*" ? "active" : ""}`} aria-label={tr("Game")}>
            <option value="*">{tr("All games")}</option>
            {games.map(([f, n]) => (
              <option key={f} value={f}>{(f || tr("Unsorted")) + ` (${n})`}</option>
            ))}
          </Select>
        </div>
      )}
      <div className="media-grid">
        {((clips === null && source !== "screenshots") || (shots === null && source !== "imported")) && <div className="muted small"><span className="spinner" /> {tr("Loading…")}</div>}
        {(clips || source === "screenshots") && (shots || source === "imported") && !shownClips.length && !shownShots.length && !shownMedia.length && <div className="muted small bin-empty">{q || game !== "*" ? tr("Nothing matches.") : source === "screenshots" ? tr("No screenshots yet") : source === "imported" ? tr("Nothing imported yet: + adds images and videos.") : tr("No clips here.")}</div>}
        {shownMedia.map((m) => {
          const remove = () => api.removeMedia(m.path).then(onChanged, (e) => toasts.push({ kind: "error", title: tr("Couldn't remove that"), body: errText(e) }));
          return <MediaCard key={m.path} path={m.path} title={m.name} kind="media" missing={lib.missing.has(m.path)} onRemove={remove} onWatch={isImage(m.path) ? undefined : () => setWatching(m.path)} onMenu={(e) => cardMenu(e, m.path, m.name, undefined, remove)} />;
        })}
        {pagedItems.shown.map((c) => "game" in c ? (
          <MediaCard key={c.path} path={c.path} title={c.name} shot={c} kind="media" missing={lib.missing.has(c.path)} onWatch={() => setEditingShot(c)} onMenu={e => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, entries: lib.missing.has(c.path) ? [
              { label: tr("Refresh the list"), icon: "restore", onClick: refreshShots },
            ] : [
              { label: tr("Edit"), icon: "edit", onClick: () => setEditingShot(c) },
              { label: tr("Add at the playhead"), icon: "plus", onClick: () => lib.onAdd("video", c.path) },
              { label: tr("Show in folder"), icon: "folder", onClick: () => api.showInFolder(c.path).catch(shotError) },
            ] });
          }} />
        ) : (
          <MediaCard key={c.path} path={c.path} title={clipTitle(c)} clip={c} kind="clip" missing={lib.missing.has(c.path)} onWatch={() => setWatching(c.path)} onMenu={(e) => cardMenu(e, c.path, clipTitle(c), c, () => deleteClip(c.path))} />
        ))}
        {pagedItems.more && <div ref={pagedItems.sentinel} className="load-more" />}
        {editingShot && createPortal(<div className="shots studio-shot-editor">
          <div className="lightbox shot-overlay" role="dialog" aria-modal="true" aria-label={editingShot.name}>
            <div className="lb-card shot-panel">
              <ScreenshotEditor key={editingShot.path} shot={editingShot} src={`${fileUrl(editingShot.path)}?mtime=${editingShot.modified}`} report={shotError} onCancel={() => setEditingShot(null)} onSaved={() => {
                setEditingShot(null); refreshShots();
                toasts.push({ kind: "info", title: tr("Screenshot saved") });
              }} />
            </div>
          </div>
        </div>, document.body)}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => setMenu(null)} />}
      {(() => {
        // Same player as the Library; arrows step through the cards shown here.
        const list = [...shownMedia.filter((m) => !isImage(m.path)).map((m): [Clip, boolean] => [{ path: m.path, name: m.name, folder: "", size: 0, modified: 0, favorite: false, linked: false }, true]), ...shownClips.map((c): [Clip, boolean] => [c, false])];
        const i = list.findIndex(([c]) => c.path === watching);
        if (i < 0) return null;
        const [clip, imported] = list[i];
        return createPortal(
          <Player
            clip={clip}
            imported={imported}
            editAs={{ label: tr("Add at the playhead"), icon: "plus", title: tr("Add at the playhead (E)") }}
            onEdit={() => (lib.onAdd("video", clip.path), setWatching(null))}
            onClose={() => setWatching(null)}
            onPrev={i > 0 ? () => setWatching(list[i - 1][0].path) : undefined}
            onNext={i < list.length - 1 ? () => setWatching(list[i + 1][0].path) : undefined}
            onRenamed={(c) => (setWatching(c.path), lib.onClipsChanged())}
            onChanged={lib.onClipsChanged}
            onDeleted={() => (setWatching(list[i + 1]?.[0].path ?? list[i - 1]?.[0].path ?? null), lib.onClipsChanged())}
            toasts={toasts}
          />,
          document.body,
        );
      })()}
    </>
  );
}

/**
 * A clip or imported file, all the same size: thumbnail with length and resolution, title, file
 * size and date. Move the pointer across the picture to scrub through it.
 */
function MediaCard({ path, title, clip, shot, kind, missing, onRemove, onWatch, onMenu }: { path: string; title: string; clip?: Clip; shot?: Screenshot; kind: "clip" | "media"; missing?: boolean; onRemove?: () => void; onWatch?: () => void; onMenu: (e: React.MouseEvent) => void }) {
  const image = isImage(path);
  const [meta, setMeta] = useState<ClipMeta | null>(null);
  // Thumbnails and details load once the card scrolls into view, not for the whole library at once.
  const root = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = root.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setSeen(true), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  useEffect(() => {
    if (seen && !image && !missing) (clip ? cachedClipMeta(clip) : api.clipMeta(path)).then(setMeta).catch(() => {});
  }, [path, clip, image, missing, seen]);
  const thumb = image ? path : meta?.thumb ?? null;
  /** Where the pointer is across the picture (0..1) while hovering; the preview shows that moment. */
  const [scrub, setScrub] = useState<number | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = video.current;
    if (v && scrub !== null && meta?.info.duration) v.currentTime = scrub * meta.info.duration;
  }, [scrub, meta]);
  const info = meta?.info;
  const size = shot?.size ?? clip?.size ?? info?.size ?? 0;
  const res = info && info.height > 0 ? `${info.height}p${info.fps >= 50 ? Math.round(info.fps) : ""}` : null;
  const record = shot ?? clip;
  const when = record ? new Date(record.modified).toLocaleString(lang(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : tr("Imported");
  return (
    <div ref={root} className={`media-card ${missing ? "missing" : ""}`} draggable={!missing} onDragStart={(e) => (setScrub(null), startDrag(e, kind, path, title, thumb))} onContextMenu={(e) => (setScrub(null), onMenu(e))} onDoubleClick={() => !missing && onWatch && (setScrub(null), onWatch())} title={`${title}\n${missing ? tr("Missing: the file isn't there anymore") : shot ? tr("Drag onto a track · double-click to edit · right-click for more") : tr("Drag onto a track · double-click to watch · move across the picture to preview · right-click for more")}`}>
      <div
        className="media-thumb"
        onMouseMove={(e) => {
          if (image || missing) return;
          const r = e.currentTarget.getBoundingClientRect();
          setScrub(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
        }}
        onMouseLeave={() => setScrub(null)}
      >
        {thumb ? <img src={shot ? `${fileUrl(thumb)}?mtime=${shot.modified}` : fileUrl(thumb)} loading="lazy" alt="" draggable={false} /> : <span className="thumb-skeleton" />}
        {scrub !== null && <video ref={video} src={fileUrl(path)} muted preload="auto" />}
        {scrub !== null && <i className="media-scrub" style={{ left: `${scrub * 100}%` }} />}
        <span className="duration">{image ? (path.toLowerCase().endsWith(".gif") ? "GIF" : tr("Image")) : info ? fmtTime(scrub !== null ? scrub * info.duration : info.duration) : ""}</span>
        {res && <span className="res">{res}</span>}
        {missing && <span className="missing-tag big">{tr("Missing")}</span>}
        {!missing && onWatch && (
          <button
            className="media-watch"
            title={shot ? tr("Edit") : tr("Watch")}
            aria-label={shot ? tr("Edit") : tr("Watch")}
            onClick={(e) => {
              e.stopPropagation();
              setScrub(null);
              onWatch();
            }}
          >
            <Icon name={shot ? "edit" : "play"} size={14} />
          </button>
        )}
        {onRemove && !missing && (
          <button
            className="bin-remove"
            title={tr("Remove from Klipno's media")}
            onClick={(e) => {
              e.stopPropagation();
              // Close the preview first: a playing video keeps the file open and Windows won't delete it.
              setScrub(null);
              window.setTimeout(onRemove, 80);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        )}
      </div>
      <span className="media-title" title={title}>{title}</span>
      <span className="media-meta">{[size ? fmtSize(size) : "", when].filter(Boolean).join(" · ")}</span>
    </div>
  );
}

/** Asks for a folder of sounds and adds it to the library. */
async function addSoundFolder(toasts: ToastApi, onChanged: () => void) {
  const d = await open({ directory: true });
  if (typeof d !== "string") return;
  try {
    await api.addSoundFolder(d);
    onChanged();
  } catch (e) {
    toasts.push({ kind: "error", title: tr("Couldn't add that folder"), body: errText(e) });
  }
}

/** Asks for sound files and copies them into Klipno. Returns the copies' paths. */
async function importSounds(toasts: ToastApi, onChanged: () => void) {
  const f = await open({ multiple: true, filters: [{ name: tr("Audio"), extensions: AUDIO_EXTS }] });
  const paths = Array.isArray(f) ? f : typeof f === "string" ? [f] : [];
  const done: string[] = [];
  for (const p of paths) {
    try {
      done.push(await api.importMusic(p));
    } catch (e) {
      toasts.push({ kind: "error", title: tr("Couldn't import that"), body: errText(e) });
    }
  }
  if (paths.length) onChanged();
  return done;
}

function SoundsTab({ sounds, folders, q, onChanged, toasts, lib }: { sounds: LibraryFile[] | null; folders: string[]; q: string; onChanged: () => void; toasts: ToastApi; lib: LibraryActions }) {
  const confirm = useConfirm();
  const [playing, setPlaying] = useState<string | null>(null);
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => () => audio.current?.pause(), []);
  const addFolder = () => addSoundFolder(toasts, onChanged);
  const importFile = () => importSounds(toasts, onChanged);
  const stop = () => {
    audio.current?.pause();
    setPlaying(null);
  };
  const preview = (s: LibraryFile) => {
    const a = audio.current;
    if (!a) return;
    if (playing === s.path) return stop();
    a.src = fileUrl(s.path);
    a.play().then(() => setPlaying(s.path), () => setPlaying(null));
  };
  const remove = async (s: LibraryFile) => {
    const imported = s.folder === "Imported";
    if (!imported && !(await confirm({ title: tr("Delete \"{name}\"?", { name: s.name }), body: tr("It's your own file in {folder}: it goes to the Recycle Bin.", { folder: s.folder }) + (lib.used.has(s.path) ? tr(" It's used in this edit, which will show it as missing.") : ""), confirmLabel: tr("Delete"), danger: true }))) return;
    if (playing === s.path) stop();
    // Let the preview player let go of the file first.
    window.setTimeout(() => (imported ? api.removeMusic(s.path) : api.deleteSoundFile(s.path)).then(onChanged, (e) => toasts.push({ kind: "error", title: tr("Couldn't delete that"), body: errText(e) })), 80);
  };
  const rowMenu = (e: React.MouseEvent, s: LibraryFile) => {
    e.preventDefault();
    const gone = lib.missing.has(s.path);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: gone
        ? [{ sep: true, label: tr("This file is missing") }, { label: tr("Refresh the list"), icon: "restore", onClick: onChanged }]
        : [
            { label: playing === s.path ? tr("Stop") : tr("Play"), icon: playing === s.path ? "pause" : "play", onClick: () => preview(s) },
            { label: tr("Add at the playhead"), icon: "plus", onClick: () => lib.onAdd("audio", s.path) },
            { label: tr("Show in folder"), icon: "folder", onClick: () => api.showInFolder(s.path) },
            { sep: true },
            { label: s.folder === "Imported" ? tr("Remove from Klipno") : tr("Delete the file…"), icon: "trash", danger: true, onClick: () => remove(s) },
          ],
    });
  };
  const shown = (sounds ?? []).filter((s) => !q || s.name.toLowerCase().includes(q) || s.folder.toLowerCase().includes(q));
  const groups = [...new Set(shown.map((s) => s.folder))].sort((a, b) => (a === "Imported" ? -1 : b === "Imported" ? 1 : a.localeCompare(b)));
  const folderOf = (label: string) => folders.find((f) => (f.split(/[\\/]/).pop() ?? f) === label);
  return (
    <>
      <audio ref={audio} onEnded={() => setPlaying(null)} />
      <div className="bin-filter">
        <span className="muted small grow">{sounds ? (sounds.length === 1 ? tr("1 sound") : tr("{n} sounds", { n: sounds.length })) : ""}</span>
        <button className="btn small" onClick={importFile} title={tr("Copy sound files into Klipno")}><Icon name="plus" size={14} /> {tr("Import")}</button>
        <button className="btn small" onClick={addFolder} title={tr("Use a folder of music or sound effects (it's read, never changed)")}><Icon name="folder" size={14} /> {tr("Add folder")}</button>
      </div>
      <div className="sound-lib">
        {sounds === null && <div className="muted small"><span className="spinner" /> {tr("Scanning…")}</div>}
        {sounds !== null && !shown.length && <div className="muted small bin-empty">{q ? tr("Nothing matches.") : tr("No sounds yet. Import files or add a folder of music and sound effects.")}</div>}
        {groups.map((g) => {
          const items = shown.filter((s) => s.folder === g);
          const open_ = !closed.has(g);
          const dir = folderOf(g);
          return (
            <section key={g} className="sound-sec">
              <button
                className="sound-sec-head"
                onClick={() => setClosed((c) => (c.has(g) ? new Set([...c].filter((x) => x !== g)) : new Set([...c, g])))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (dir) setMenu({ x: e.clientX, y: e.clientY, entries: [{ label: tr("Show in folder"), icon: "folder", onClick: () => api.showInFolder(dir) }, { label: tr("Stop using this folder"), icon: "x", onClick: () => api.removeSoundFolder(dir).then(onChanged) }] });
                }}
                title={dir ?? tr("Copies Klipno keeps")}
              >
                <Icon name="chevronDown" size={13} />
                <Icon name={g === "Imported" ? "download" : "folder"} size={13} />
                <span>{g === "Imported" ? tr("Imported") : g}</span>
                <span className="muted small">{items.length}</span>
              </button>
              {open_ && items.map((s) => <SoundRow key={s.path} s={s} playing={playing === s.path} missing={lib.missing.has(s.path)} onPlay={() => preview(s)} onMenu={(e) => rowMenu(e, s)} />)}
            </section>
          );
        })}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => setMenu(null)} />}
    </>
  );
}

/** One sound: play button, name, a little waveform of it, and its length. Loads its details once it scrolls into view. */
function SoundRow({ s, playing, missing, onPlay, onMenu }: { s: LibraryFile; playing: boolean; missing: boolean; onPlay: () => void; onMenu: (e: React.MouseEvent) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [info, setInfo] = useState<{ duration: number; bars: number[] } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || missing) return;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      Promise.all([mediaDuration(s.path), api.audioPeaks(s.path).catch(() => [] as number[])]).then(([d, pk]) => {
        const bars = waveBars(pk, 40);
        setInfo({ duration: d === Infinity ? 0 : d, bars });
      }, () => {});
    }, { rootMargin: "120px" });
    io.observe(el);
    return () => io.disconnect();
  }, [s.path, missing]);
  return (
    <div
      ref={ref}
      className={`sound-row ${playing ? "playing" : ""} ${missing ? "missing" : ""}`}
      draggable={!missing}
      onDragStart={(e) => startDrag(e, "sound", s.path, s.name)}
      onContextMenu={onMenu}
      onDoubleClick={onPlay}
      title={`${s.path}\n${missing ? tr("Missing: the file isn't there anymore") : tr("Drag onto an audio track · double-click to listen · right-click for more")}`}
    >
      <button className="icon-btn" onClick={onPlay} disabled={missing} aria-label={playing ? tr("Stop") : tr("Play")}><Icon name={playing ? "pause" : "play"} size={13} /></button>
      <span className="sound-name">{s.name}</span>
      {missing ? (
        <span className="missing-tag">{tr("Missing")}</span>
      ) : (
        <>
          <svg className="sound-wave" viewBox="0 0 40 20" preserveAspectRatio="none" aria-hidden>
            {info?.bars.map((v, k) => {
              const hgt = Math.max(1, Math.min(1, v) * 20);
              return <rect key={k} x={k + 0.15} y={(20 - hgt) / 2} width={0.7} height={hgt} />;
            })}
          </svg>
          <span className="sound-len">{info ? fmtTime(info.duration) : ""}</span>
        </>
      )}
    </div>
  );
}

/** What each effect's hover preview shows: the "after" look, animated for effects you'd usually keyframe. */
const FX_DEMO: Record<string, { style?: CSSProperties; anim?: string; vignette?: boolean }> = {
  transform: { anim: "fx-zoom" },
  crop: { style: { clipPath: "inset(12% 16% 12% 16%)" } },
  color: { style: { filter: "brightness(1.15) contrast(1.35) saturate(1.9)" } },
  bw: { style: { filter: "grayscale(1)" } },
  blur: { style: { filter: "blur(4px)" } },
  vignette: { vignette: true },
  fade: { anim: "fx-fade" },
  opacity: { style: { opacity: 0.45 } },
  rotate: { anim: "fx-rotate" },
  hue: { anim: "fx-hue" },
  mirror: { style: { transform: "scaleX(-1)" } },
  sharpen: { style: { filter: "contrast(1.25) saturate(1.1)" } },
};

/** A picture to try effects on: a frame of your latest clip, or a stand-in scene. */
function FxSample({ src, style, className, children }: { src: string | null; style?: CSSProperties; className?: string; children?: React.ReactNode }) {
  return (
    <div className="fx-sample">
      {src ? <img src={fileUrl(src)} alt="" draggable={false} style={style} className={className} /> : <div className={`fx-scene ${className ?? ""}`} style={style} />}
      {children}
    </div>
  );
}

function FxPreview({ type, top, left, sample }: { type: string; top: number; left: number; sample: string | null }) {
  const demo = FX_DEMO[type] ?? {};
  const def = type === "text" ? null : effectDef(type);
  return createPortal(
    <div className="fx-preview" style={{ top: Math.max(8, Math.min(top - 120, window.innerHeight - 340)), left }}>
      <div className="fx-preview-pair">
        <figure>
          <FxSample src={sample} />
          <figcaption>{tr("Before")}</figcaption>
        </figure>
        <figure>
          <FxSample src={sample} style={demo.style} className={demo.anim}>
            {demo.vignette && <div className="preview-vignette" />}
            {type === "text" && <span className="fx-demo-text">{tr("Your text")}</span>}
          </FxSample>
          <figcaption>{def?.params.some((p) => p.anim) ? tr("After · keyframed") : tr("After")}</figcaption>
        </figure>
      </div>
      <p>{type === "text" ? tr("Titles and captions on their own track. Move, fade and animate them with keyframes.") : tr(FX_TIPS[type] ?? "")}</p>
    </div>,
    document.body,
  );
}

const FX_TIPS: Record<string, string> = {
  transform: "Zoom in and pan. Keyframe it for a slow push-in or to follow the action.",
  crop: "Cut away the edges of the picture; the track below shows through.",
  color: "Brightness, contrast and saturation. Keyframe them for a flash or a fade to grey.",
  bw: "Black and white.",
  blur: "Soften the whole picture, e.g. behind a title.",
  vignette: "Darker corners that pull the eye to the middle.",
  fade: "Fade the clip in and out (to black, or to the track below).",
  opacity: "See-through: blend with the track below.",
  rotate: "Turn the picture. Keyframe it for a spin.",
  hue: "Shift every color around the color wheel.",
  mirror: "Flip left to right.",
  sharpen: "Crisper edges and detail.",
};

const FX_GROUP_LABEL: Record<string, string> = { Frame: "Frame: zoom, crop, rotate", Color: "Color", Look: "Look: blur, sharpen, vignette", Fade: "Fade and opacity" };

/** Text and effects, in sections: drag text onto a track and effects onto a clip. Hover one to see what it does. */
function FxTab({ onAddText, clips }: { onAddText: () => void; clips: Clip[] | null }) {
  const [sample, setSample] = useState<string | null>(null);
  const latest = useMemo(() => [...(clips ?? [])].sort((a, b) => b.modified - a.modified)[0], [clips]);
  useEffect(() => {
    if (latest) cachedClipMeta(latest).then((m) => setSample(m.thumb), () => {});
  }, [latest]);
  const [hover, setHover] = useState<{ type: string; top: number; left: number } | null>(null);
  const hoverProps = (type: string) => ({
    onMouseEnter: (e: React.MouseEvent) => {
      const r = e.currentTarget.getBoundingClientRect();
      setHover({ type, top: r.top, left: r.right + 10 });
    },
    onMouseLeave: () => setHover(null),
  });
  return (
    <div className="fx-panel">
      {hover && <FxPreview {...hover} sample={sample} />}
      <div className="fx-text-card" draggable {...hoverProps("text")} onDragStart={(e) => (setHover(null), startDrag(e, "text", "text", tr("Text")))} onClick={onAddText} title={tr("Click to add text at the playhead (T), or drag it onto a video track")}>
        <FxSample src={sample}>
          <span className="fx-demo-text">{tr("Your text")}</span>
        </FxSample>
        <span>
          <strong>{tr("Text")}</strong>
          <span className="muted small">{tr("Titles, captions, callouts. Click to add, or drag onto a track.")}</span>
        </span>
      </div>
      {EFFECT_GROUPS.map((g) => (
        <section key={g} className="fx-section">
          <div className="sound-group">{tr(FX_GROUP_LABEL[g] ?? g)}</div>
          <div className="fx-grid">
            {EFFECTS.filter((d) => d.group === g).map((d) => {
              const demo = FX_DEMO[d.type] ?? {};
              return (
                <div key={d.type} className="fx-cell" draggable {...hoverProps(d.type)} onDragStart={(e) => (setHover(null), startDrag(e, "fx", d.type, tr(d.label)))}>
                  <FxSample src={sample} style={demo.style} className={demo.anim}>
                    {demo.vignette && <div className="preview-vignette" />}
                  </FxSample>
                  <span className="fx-name">
                    <Icon name={d.icon} size={12} /> {tr(d.label)}
                    {d.params.some((p) => p.anim) && <i className="fx-kf" title={tr("Can be keyframed")}>◆</i>}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      ))}
      <p className="muted small fx-foot">{tr("Drag an effect onto a clip on the timeline · ◆ can be animated with keyframes")}</p>
    </div>
  );
}

const RATE_KEY = "klipno.renderRate";
/**
 * How much rendering an export is (in "1080p frames", weighted by what's in it), and about how
 * long it takes: from how fast this PC rendered before, or a cautious first guess.
 */
function estimateRender(p: Project, w: number, h: number, fps: number, dur: number): { work: number; text: string; learned: boolean } {
  const used = new Set(p.video.map((v) => v.track)).size;
  const fx = p.video.reduce((n, v) => n + (v.effects ?? []).filter((e) => e.type !== "text" && e.type !== "volume").length, 0);
  const zooms = p.video.filter((v) => v.effects?.some((e) => e.type === "transform")).length;
  const clips = Math.max(1, p.video.length);
  const weight = 1 + 0.35 * Math.max(0, used - 1) + (0.15 * fx + 0.4 * zooms + 0.1 * p.video.filter((v) => v.text).length) / clips + 0.1 * blends(p).length / clips;
  const work = dur * fps * ((w * h) / (1920 * 1080)) * weight;
  const saved = load<number>(RATE_KEY, 0, (s) => +s);
  const rate = saved > 0 ? saved : 70;
  const secs = work / rate;
  const mins = Math.round(secs / 60);
  const text = secs < 15 ? tr("a few seconds") : secs < 90 ? tr("about {n} seconds", { n: Math.round(secs / 5) * 5 }) : mins === 1 ? tr("about 1 minute") : tr("about {n} minutes", { n: mins });
  return { work, text, learned: saved > 0 };
}
/** Remembers how fast that export went (a running average), for the next estimate. */
function learnRenderRate(work: number, seconds: number) {
  if (seconds < 2 || work <= 0) return;
  const now = work / seconds;
  const old = load<number>(RATE_KEY, 0, (s) => +s);
  save(RATE_KEY, String(old > 0 ? old * 0.6 + now * 0.4 : now));
}

const QUALITIES = [
  { id: "medium", label: "Good", note: "Smaller file" },
  { id: "high", label: "High", note: "Recommended" },
  { id: "ultra", label: "Best", note: "Biggest file" },
];
const CODECS = [
  { id: "h264", label: "H.264", note: "Plays everywhere: phones, Discord, YouTube, editors." },
  { id: "hevc", label: "HEVC (H.265)", note: "About a third smaller. Some Windows players need the HEVC extension." },
  { id: "av1", label: "AV1", note: "Smallest. Needs a recent GPU to encode and newer players." },
];
export interface ExportChoice {
  fileName: string;
  useRange: boolean;
  width: number;
  height: number;
  fps: number;
  quality: string;
  codec: string;
  audioKbps: number;
}

/** What will be exported, and how: nothing renders until "Export" is pressed. */
function ExportDialog({ project, name, total, missing, onExport, onClose }: { project: Project; name: string; total: number; missing: Set<string>; onExport: (c: ExportChoice) => void; onClose: () => void }) {
  const lost = [...new Set([...project.video, ...project.audio].map((m) => m.file).filter((f) => f && missing.has(f)))];
  const range = project.range ?? null;
  const [fileName, setFileName] = useState(name);
  const [useRange, setUseRange] = useState(!!range);
  const [res, setRes] = useState(() => Math.max(0, RESOLUTIONS.findIndex((r) => r.w === (project.width ?? 0) && r.h === (project.height ?? 0))));
  const [fps, setFps] = useState(project.fps ?? 0);
  const [quality, setQuality] = useState("high");
  const [codec, setCodec] = useState("");
  const [audioKbps, setAudioKbps] = useState(192);
  const [folder, setFolder] = useState("");
  /** What "match my clips" works out to: the first video's size (at most 1080p) and 60 or 30 fps, like the export. */
  const [auto, setAuto] = useState<{ w: number; h: number; fps: number } | null>(null);
  useEffect(() => {
    api.getSettings().then((s) => {
      setCodec((c) => c || (s.codec === "hevc" || s.codec === "av1" ? s.codec : "h264"));
      setFolder(`${s.clipsDir.replace(/[\\/]+$/, "")}\\${MONTAGE_FOLDER}`);
    }, () => setCodec((c) => c || "h264"));
    const first = project.video.filter((v) => !v.text && !isImage(v.file)).sort((a, b) => a.track - b.track || a.at - b.at)[0];
    if (first)
      api.clipMeta(first.file).then((m) => {
        const k = Math.min(1, 1080 / Math.max(2, m.info.height));
        setAuto({ w: Math.round((m.info.width * k) / 2) * 2, h: Math.round((m.info.height * k) / 2) * 2, fps: m.info.fps >= 50 ? 60 : 30 });
      }, () => {});
  }, []);
  const r = RESOLUTIONS[res];
  const w = r.w || auto?.w || 1920;
  const h = r.h || auto?.h || 1080;
  const f = fps || auto?.fps || 30;
  const dur = useRange && range ? range[1] - range[0] : total;
  // A rough size: constant-quality H.264 at 1080p30 "High" runs about 8 Mbit/s for game footage.
  const mbps = (8 * (w * h)) / (1920 * 1080) * Math.pow(f / 30, 0.7) * ({ medium: 0.6, high: 1, ultra: 1.8 }[quality] ?? 1) * ({ h264: 1, hevc: 0.65, av1: 0.5 }[codec] ?? 1);
  const bytes = (dur * (mbps * 1e6 + audioKbps * 1000)) / 8;
  const clipsN = project.video.filter((v) => !v.text).length;
  const textN = project.video.filter((v) => v.text).length;
  const fxN = project.video.reduce((n, v) => n + (v.effects ?? []).filter((e) => e.type !== "text" && e.type !== "volume").length, 0);
  const est = estimateRender(project, w, h, f, dur);
  const go = () => onExport({ fileName: fileName.trim() || name, useRange: useRange && !!range, width: r.w, height: r.h, fps, quality, codec: codec || "h264", audioKbps });
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal export-dialog" role="dialog" aria-labelledby="ex-title" onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLElement).tagName !== "SELECT" && go()}>
        <div className="trimmer-head">
          <h2 id="ex-title">{tr("Export video")}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={tr("Close")}><Icon name="x" size={18} /></button>
        </div>
        <div className="ex-cols">
          <div className="ex-form">
            <label className="ex-field">
              <span>{tr("File name")}</span>
              <input value={fileName} onChange={(e) => setFileName(e.target.value)} maxLength={80} autoFocus />
              <small className="muted">{tr("Saved to {path}", { path: `${folder || tr("your clips folder")}\\${fileName.trim() || name}.mp4` })}</small>
            </label>
            <div className="ex-field">
              <span>{tr("What")}</span>
              <div className="seg">
                <button className={!useRange ? "on" : ""} onClick={() => setUseRange(false)}>{tr("Whole edit")} · {fmtTime(total, true)}</button>
                <button className={useRange ? "on" : ""} disabled={!range} onClick={() => setUseRange(true)} title={range ? "" : tr("Set In and Out on the timeline (I and O) to export just part")}>
                  {tr("In to Out")}{range ? ` · ${fmtTime(range[1] - range[0], true)}` : ""}
                </button>
              </div>
            </div>
            <div className="ex-row">
              <label className="ex-field">
                <span>{tr("Resolution")}</span>
                <Select value={res} onChange={(e) => setRes(+e.target.value)}>
                  {RESOLUTIONS.map((x, k) => (
                    <option key={x.label} value={k}>{k === 0 && auto ? tr("Match my clips ({size})", { size: `${auto.w}×${auto.h}` }) : tr(x.label)}</option>
                  ))}
                </Select>
              </label>
              <label className="ex-field">
                <span>{tr("Frame rate")}</span>
                <Select value={fps} onChange={(e) => setFps(+e.target.value)}>
                  {FRAME_RATES.map((x) => (
                    <option key={x} value={x}>{x ? tr("{n} fps", { n: x }) : auto ? tr("Match my clips ({size})", { size: auto.fps }) : tr("Match my clips")}</option>
                  ))}
                </Select>
              </label>
            </div>
            <div className="ex-field">
              <span>{tr("Quality")}</span>
              <div className="seg">
                {QUALITIES.map((q) => (
                  <button key={q.id} className={quality === q.id ? "on" : ""} onClick={() => setQuality(q.id)} title={tr(q.note)}>{tr(q.label)}</button>
                ))}
              </div>
            </div>
            <div className="ex-field">
              <span>{tr("Format")}</span>
              <div className="seg">
                {CODECS.map((c) => (
                  <button key={c.id} className={codec === c.id ? "on" : ""} onClick={() => setCodec(c.id)}>{tr(c.label)}</button>
                ))}
              </div>
              <small className="muted">{tr(CODECS.find((c) => c.id === codec)?.note ?? "")}</small>
            </div>
            <label className="ex-field">
              <span>{tr("Audio")}</span>
              <Select value={audioKbps} onChange={(e) => setAudioKbps(+e.target.value)}>
                <option value={128}>{tr("128 kbit/s (smaller)")}</option>
                <option value={192}>{tr("192 kbit/s (recommended)")}</option>
                <option value={320}>{tr("320 kbit/s (best)")}</option>
              </Select>
            </label>
          </div>
          <aside className="ex-summary">
            <div className="ex-big">{w} × {h}</div>
            <div className="ex-sub">{tr("{n} fps", { n: f })} · {tr(CODECS.find((c) => c.id === codec)?.label ?? "H.264")} · {tr("{quality} quality", { quality: tr(QUALITIES.find((q) => q.id === quality)?.label ?? "") })}</div>
            <dl>
              <dt>{tr("Length")}</dt>
              <dd>{fmtTime(dur, true)}{useRange && range ? ` (${tr("{from} to {to}", { from: fmtTime(range[0], true), to: fmtTime(range[1], true) })})` : ""}</dd>
              <dt>{tr("Takes")}</dt>
              <dd>{est.text}{est.learned ? "" : tr(" (first guess: it learns from your exports)")}</dd>
              <dt>{tr("Size")}</dt>
              <dd>{tr("about {size}", { size: fmtSize(bytes) })}</dd>
              <dt>{tr("Contains")}</dt>
              <dd>
                {[
                  clipsN === 1 ? tr("1 clip") : tr("{n} clips", { n: clipsN }),
                  textN ? tr("{n} text", { n: textN }) : "",
                  project.audio.length ? (project.audio.length === 1 ? tr("1 sound") : tr("{n} sounds", { n: project.audio.length })) : "",
                  fxN ? (fxN === 1 ? tr("1 effect") : tr("{n} effects", { n: fxN })) : "",
                ].filter(Boolean).join(", ")}
              </dd>
              <dt>{tr("Tracks")}</dt>
              <dd>{tr("{video} video, {audio} audio", { video: project.videoTracks.length, audio: project.audioTracks.length })}</dd>
              <dt>{tr("Ending")}</dt>
              <dd>{project.fadeOut ? tr("Fades to black") : tr("Cuts at the end")}{project.title ? tr(" · starts with a title card") : ""}</dd>
            </dl>
            <p className="muted small">{tr("Your GPU encodes it when it can, so exporting is usually faster than the video's length.")}</p>
          </aside>
        </div>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose}>{tr("Cancel")}</button>
          {lost.length > 0 && <span className="ex-warn"><Icon name="alert" size={14} /> {lost.length === 1 ? tr("1 file is missing: right-click it on the timeline to find it.") : tr("{n} files are missing: right-click them on the timeline to find them.", { n: lost.length })}</span>}
          <button className="btn primary" onClick={go} disabled={!project.video.length || lost.length > 0}><Icon name="export" /> {tr("Export")}</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- clip properties

const fmtParam = (v: number, pct?: boolean) => (pct ? `${Math.round(v * 100)}%` : Math.abs(v) >= 10 ? v.toFixed(0) : v.toFixed(2));

/**
 * A clip's properties and effects in a floating panel, opened from the timeline (double-click,
 * right-click or its fx badge). Settings with ◆ can be keyframed: turn on the stopwatch, move the
 * playhead, change the value, and a keyframe is set there.
 */
function ClipPanel({ x, y, list, i, project, t, nameOf, onList, onSeek, onDetach, onClose }: {
  x: number;
  y: number;
  list: ListKey;
  i: number;
  project: Project;
  t: number;
  nameOf: (path: string) => string;
  onList: (list: ListKey, i: number, patch: Partial<VideoItem>, mergeKey?: string) => void;
  onSeek: (t: number) => void;
  onDetach: (i: number) => void;
  onClose: () => void;
}) {
  const m = project[list][i] as VideoItem;
  // Opens in the middle of the window (never off its bottom edge); dragging it gives it a place of its own.
  void x;
  void y;
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const inClip = t >= m.at - 1e-6 && t <= endOf(m) + 1e-6;
  const src = Math.max(m.start, Math.min(m.end, srcAt(m, t)));
  const set = (patch: Partial<VideoItem>, merge?: string) => onList(list, i, patch, merge ? `props:${list}:${i}:${merge}` : undefined);
  const b = list === "video" ? blends(project).find((x) => x.i === i) : undefined;
  const effects = m.effects ?? [];
  const setEffect = (ei: number, e: Effect, merge?: string) => set({ effects: effects.map((x, k) => (k === ei ? e : x)) }, merge);
  const missing = EFFECTS.filter((d) => !effects.some((e) => e.type === d.type));
  // Volume: a plain value, or keyframes (the "volume" effect, with the clip's own volume at 100%).
  const volFx = effects.find((e) => e.type === "volume");
  const volParam: Param = volFx ? volFx.params.level ?? 1 : m.volume;
  const setVolume = (p: Param, merge?: string) => {
    const rest = effects.filter((e) => e.type !== "volume");
    if (typeof p === "number") set({ volume: p, effects: rest }, merge && "volume");
    else set({ volume: m.volume === 0 ? 0 : 1, effects: [...rest, { type: "volume", params: { level: p } }] }, merge && "volume");
  };
  return createPortal(
    <div ref={panelRef} className={`clip-panel ${pos ? "" : "centered"}`} style={pos ? { left: pos.x, top: pos.y } : undefined} role="dialog" aria-label={tr("Clip properties")} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div
        className="cp-head"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const r = panelRef.current!.getBoundingClientRect();
          drag.current = { x: e.clientX, y: e.clientY, px: r.left, py: r.top };
        }}
        onPointerMove={(e) => drag.current && setPos({ x: drag.current.px + e.clientX - drag.current.x, y: Math.max(0, drag.current.py + e.clientY - drag.current.y) })}
        onPointerUp={() => (drag.current = null)}
      >
        <Icon name={m.text ? "edit" : list === "audio" ? "volume" : "clip"} size={14} />
        <strong>{itemName(m, nameOf)}</strong>
        <span className="muted small">{list === "video" ? "V" : "A"}{m.track + 1} · {fmtTime(len(m), true)}</span>
        <button className="icon-btn" onClick={onClose} title={tr("Close (Esc)")}><Icon name="x" size={14} /></button>
      </div>
      <div className="cp-body">
        {m.text && (
          <section className="cp-section">
            <h4>{tr("Text")}</h4>
            <textarea rows={2} value={m.text.content} onChange={(e) => set({ text: { ...m.text!, content: e.target.value } }, "text")} />
            <FontPicker value={m.text.font} onChange={(font) => set({ text: { ...m.text!, font } })} />
            <div className="cp-param">
              <span className="kf-spacer" />
              <span className="cp-label">{tr("Size")}</span>
              <input type="range" min={16} max={300} step={1} value={m.text.size} onChange={(e) => set({ text: { ...m.text!, size: +e.target.value } }, "size")} />
              <span className="value">{m.text.size}</span>
            </div>
            <div className="row">
              <label className="cp-color"><input type="color" value={m.text.color} onChange={(e) => set({ text: { ...m.text!, color: e.target.value } }, "color")} /> {tr("Color")}</label>
              <label className="cp-check"><input type="checkbox" checked={m.text.box} onChange={(e) => set({ text: { ...m.text!, box: e.target.checked } })} /> {tr("Box")}</label>
              <label className="cp-check"><input type="checkbox" checked={!!m.text.outline} onChange={(e) => set({ text: { ...m.text!, outline: e.target.checked } })} /> {tr("Outline")}</label>
              <label className="cp-check"><input type="checkbox" checked={!!m.text.shadow} onChange={(e) => set({ text: { ...m.text!, shadow: e.target.checked } })} /> {tr("Shadow")}</label>
            </div>
          </section>
        )}
        {!isStill(m) && (
          <section className="cp-section">
            <h4>
              <Icon name="volume" size={13} /> {tr("Sound")}
              <span className="cp-head-tools">
                <PresetPicker type="volume" onPick={(make) => setVolume({ k: (make(m.start, m.end).level as { k: Key[] }).k.map((x) => [x[0], x[1] * (volFx ? 1 : m.volume), ...x.slice(2)] as Key) })} />
                <button className={`icon-btn ${m.volume === 0 ? "on" : ""}`} onClick={() => set({ volume: m.volume === 0 ? 1 : 0 })} title={m.volume === 0 ? tr("Unmute") : tr("Mute")}><Icon name={m.volume === 0 ? "mute" : "volume"} size={13} /></button>
              </span>
            </h4>
            <ParamRow def={VOLUME_EFFECT.params[0]} param={volParam} src={src} inClip={inClip} start={m.start} end={m.end} onSeekSource={(s) => onSeek(atSrc(m, s))} onParam={setVolume} />
            {list === "video" && m.volume > 0 && !volFx && <button className="btn ghost small" onClick={() => onDetach(i)}>{tr("Detach audio to its own track")}</button>}
          </section>
        )}
        {b && (
          <section className="cp-section">
            <h4>{tr("Transition in")} <span className="muted small">· {tr("{n}s overlap", { n: b.len.toFixed(2) })}</span></h4>
            <Select value={m.transition} onChange={(e) => set({ transition: e.target.value })}>
              {TRANSITIONS.map((x) => (
                <option key={x.id} value={x.id}>{tr(x.label)}</option>
              ))}
            </Select>
          </section>
        )}
        {!inClip ? (
          <p className="cp-tip"><Icon name="info" size={13} /> {tr("The playhead isn't on this clip: move it there to add or change keyframes.")}</p>
        ) : (
          <p className="cp-tip"><Icon name="info" size={13} /> {tr("◆ adds a keyframe at the playhead. With keyframes, a setting changes over time: move the playhead, change the value, and a new keyframe is made. Presets do it for you.")}</p>
        )}
        {list === "video" &&
          effects.map((e, ei) =>
            e.type === "volume" ? null : (
            <EffectBlock
              key={`${e.type}${ei}`}
              effect={e}
              src={src}
              inClip={inClip}
              start={m.start}
              end={m.end}
              onChange={(next, merge) => setEffect(ei, next, merge)}
              onRemove={e.type === "text" ? undefined : () => set({ effects: effects.filter((_, k) => k !== ei) })}
              onSeekSource={(s) => onSeek(atSrc(m, s))}
            />
            ),
          )}
        {list === "video" && missing.length > 0 && (
          <Select className="cp-add" value="" onChange={(e) => e.target.value && set({ effects: [...effects, newEffect(e.target.value)] })}>
            <option value="">{tr("+ Add an effect…")}</option>
            {missing.map((d) => (
              <option key={d.type} value={d.type}>{tr(d.label)}</option>
            ))}
          </Select>
        )}

      </div>
    </div>,
    document.body,
  );
}

const nearKey = (a: number, b: number) => Math.abs(a - b) < 1 / 120;

/**
 * One setting: ◆ adds a keyframe at the playhead (the first one turns animation on); once it has
 * keyframes, moving the slider sets the keyframe at the playhead. The strip below is the clip's
 * own little timeline: click to jump there, drag a diamond to move it, double-click to delete.
 */
function ParamRow({ def, param, src, inClip, start, end, onParam, onSeekSource }: {
  def: ParamDef;
  param: Param;
  src: number;
  inClip: boolean;
  start: number;
  end: number;
  onParam: (p: Param, mergeKey?: string) => void;
  onSeekSource: (s: number) => void;
}) {
  const animated = typeof param !== "number";
  const v = valueAt(param, src);
  const keys = animated ? param.k : [];
  const here = keys.find(([kt]) => nearKey(kt, src));
  const prev = [...keys].reverse().find(([kt]) => kt < src - 1 / 120);
  const next = keys.find(([kt]) => kt > src + 1 / 120);
  const setKeys = (k: Key[], merge?: string) => onParam(k.length ? { k } : v, merge);
  const diamond = () => {
    if (!animated) return onParam({ k: [[src, v]] });
    if (here) return setKeys(keys.filter((x) => x !== here));
    onParam(setValue(param, src, v));
  };
  return (
    <div className={`cp-prow ${animated ? "animated" : ""}`}>
      <div className="cp-param">
        {def.anim ? (
          <button className={`kf-add ${here ? "on" : animated ? "anim" : ""}`} disabled={!inClip} onClick={diamond} title={tr(!inClip ? "Move the playhead onto this clip to add keyframes" : here ? "Remove the keyframe at the playhead" : animated ? "Add a keyframe at the playhead" : "Animate: add the first keyframe at the playhead")}>
            ◆
          </button>
        ) : (
          <span className="kf-spacer" />
        )}
        <span className="cp-label" title={tr(def.label)}>{tr(def.label)}</span>
        <input type="range" min={def.min} max={def.max} step={def.step} value={Math.max(def.min, Math.min(def.max, v))} disabled={animated && !inClip} onChange={(e) => onParam(setValue(param, src, +e.target.value), def.id)} onDoubleClick={() => onParam(setValue(param, src, def.def))} title={tr("Double-click to reset")} />
        <span className="value">{fmtParam(v, def.pct)}</span>
        {animated ? (
          <span className="kf-nav">
            <button disabled={!prev} onClick={() => prev && onSeekSource(prev[0])} title={tr("Previous keyframe")}>‹</button>
            <button disabled={!next} onClick={() => next && onSeekSource(next[0])} title={tr("Next keyframe")}>›</button>
            <button className={here?.[2] ? "on" : ""} disabled={!here} onClick={() => here && setKeys(keys.map((x) => (x === here ? (x[2] ? ([x[0], x[1]] as Key) : ([x[0], x[1], 1] as Key)) : x)))} title={here?.[2] ? tr("Smooth from this keyframe: click for linear") : tr("Linear from this keyframe: click to make it smooth (ease in and out)")}>∿</button>
            <button onClick={() => onParam(valueAt(param, src))} title={tr("Stop animating (keeps the value at the playhead)")}>✕</button>
          </span>
        ) : (
          <span />
        )}
      </div>
      {animated && <KeyStrip keys={keys} start={start} end={end} src={inClip ? src : null} onSeek={onSeekSource} onChange={(k) => setKeys(k)} />}
    </div>
  );
}

function KeyStrip({ keys, start, end, src, onSeek, onChange }: { keys: Key[]; start: number; end: number; src: number | null; onSeek: (s: number) => void; onChange: (k: Key[]) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ idx: number; t: number } | null>(null);
  const span = Math.max(0.01, end - start);
  const pos = (t: number) => `${Math.max(0, Math.min(1, (t - start) / span)) * 100}%`;
  const tAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return start + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * span;
  };
  const shown = drag ? keys.map((k, i) => (i === drag.idx ? ([drag.t, ...k.slice(1)] as Key) : k)) : keys;
  return (
    <div className="kf-strip" ref={ref} onPointerDown={(e) => !(e.target as HTMLElement).dataset.k && onSeek(tAt(e.clientX))} title={tr("Click to move the playhead here")}>
      <i className="kf-strip-line" />
      {src !== null && <i className="kf-strip-head" style={{ left: pos(src) }} />}
      {shown.map((k, idx) => (
        <b
          key={idx}
          data-k
          className={`kf-dot ${k[2] ? "eased" : ""} ${src !== null && nearKey(k[0], src) ? "on" : ""}`}
          style={{ left: pos(k[0]) }}
          title={tr("{time} into the clip · drag to move · double-click to delete", { time: fmtTime(k[0] - start, true) })}
          onPointerDown={(e) => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setDrag({ idx, t: k[0] });
          }}
          onPointerMove={(e) => drag?.idx === idx && setDrag({ idx, t: tAt(e.clientX) })}
          onPointerUp={() => {
            if (drag && Math.abs(drag.t - keys[idx][0]) > 1e-3) onChange(shown.filter((x, j) => j === idx || !nearKey(x[0], drag.t)).sort((a, b) => a[0] - b[0]));
            else onSeek(k[0]);
            setDrag(null);
          }}
          onDoubleClick={() => onChange(keys.filter((_, j) => j !== idx))}
        />
      ))}
    </div>
  );
}

/** One-click animations for an effect, spread over the clip. */
function PresetPicker({ type, onPick }: { type: string; onPick: (make: (s: number, e: number) => Record<string, Param>) => void }) {
  const list = PRESETS[type];
  if (!list?.length) return null;
  return (
    <Select className="cp-preset" value="" onChange={(e) => e.target.value && onPick(list[+e.target.value].make)} title={tr("One-click animations")}>
      <option value="">{tr("Presets…")}</option>
      {list.map((pr, k) => (
        <option key={pr.label} value={k}>{tr(pr.label)}</option>
      ))}
    </Select>
  );
}

function EffectBlock({ effect, src, inClip, start, end, onChange, onRemove, onSeekSource }: {
  effect: Effect;
  src: number;
  inClip: boolean;
  start: number;
  end: number;
  onChange: (e: Effect, mergeKey?: string) => void;
  onRemove?: () => void;
  onSeekSource: (s: number) => void;
}) {
  const def = effectDef(effect.type);
  if (!def) return null;
  return (
    <section className="cp-section">
      <h4>
        <Icon name={def.icon} size={13} /> {tr(def.label)}
        <span className="cp-head-tools">
          <PresetPicker type={effect.type} onPick={(make) => onChange({ ...effect, params: { ...effect.params, ...make(start, end) } })} />
          {onRemove && <button className="icon-btn cp-remove" onClick={onRemove} title={tr("Remove this effect")}><Icon name="trash" size={13} /></button>}
        </span>
      </h4>
      {!def.params.length && <span className="muted small">{tr("No settings: it's on.")}</span>}
      {def.params.map((d) => (
        <ParamRow key={d.id} def={d} param={effect.params[d.id] ?? d.def} src={src} inClip={inClip} start={start} end={end} onSeekSource={onSeekSource} onParam={(p, merge) => onChange({ ...effect, params: { ...effect.params, [d.id]: p } }, merge && `${effect.type}:${merge}`)} />
      ))}
    </section>
  );
}

/** Saved edits: open one or move it to the Recycle Bin. */
function ProjectsDialog({ current, onOpen, onClose }: { current: string | null; onOpen: (name: string) => void; onClose: () => void }) {
  const confirm = useConfirm();
  const [list, setList] = useState<{ name: string; modified: number }[] | null>(null);
  const refresh = useCallback(() => api.listProjects().then(setList, () => setList([])), []);
  useEffect(() => void refresh(), [refresh]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal picker projects" role="dialog" aria-labelledby="pj-title">
        <h2 id="pj-title">{tr("Open an edit")}</h2>
        <div className="pj-list">
          {list === null && <span className="muted small"><span className="spinner" /> {tr("Loading…")}</span>}
          {list?.length === 0 && <span className="muted small">{tr("No saved edits yet. Name your edit at the top and press Ctrl+S.")}</span>}
          {list?.map((x) => (
            <div key={x.name} className={`pj-row ${x.name === current ? "on" : ""}`} onDoubleClick={() => onOpen(x.name)}>
              <Icon name="clip" size={16} />
              <span className="pj-name">{x.name}</span>
              <span className="muted small">{new Date(x.modified).toLocaleString(lang(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
              <button className="btn small" onClick={() => onOpen(x.name)} disabled={x.name === current}>{x.name === current ? tr("Open now") : tr("Open")}</button>
              <button
                className="icon-btn"
                title={tr("Delete (to the Recycle Bin)")}
                onClick={async () => {
                  if (await confirm({ title: tr("Delete \"{name}\"?", { name: x.name }), body: tr("It goes to the Recycle Bin. Your clips aren't touched."), confirmLabel: tr("Delete"), danger: true })) api.deleteProject(x.name).then(refresh);
                }}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
          ))}
        </div>
        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose}>{tr("Close")}</button>
        </div>
      </div>
    </div>
  );
}

function ProjectSettings({ project, onTitle, commit, onClose }: { project: Project; onTitle: (t: Project["title"], mergeKey?: string) => void; commit: Commit; onClose: () => void }) {
  const title = project.title;
  const res = RESOLUTIONS.findIndex((r) => r.w === (project.width ?? 0) && r.h === (project.height ?? 0));
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal picker project-settings" role="dialog" aria-labelledby="ps-title">
        <h2 id="ps-title">{tr("Project settings")}</h2>
        <label className="ps-row">
          <span>{tr("Resolution")}</span>
          <Select value={res < 0 ? 0 : res} onChange={(e) => commit((p) => ({ ...p, width: RESOLUTIONS[+e.target.value].w, height: RESOLUTIONS[+e.target.value].h }))}>
            {RESOLUTIONS.map((r, k) => (
              <option key={r.label} value={k}>{tr(r.label)}</option>
            ))}
          </Select>
        </label>
        <label className="ps-row">
          <span>{tr("Frame rate")}</span>
          <Select value={project.fps ?? 0} onChange={(e) => commit((p) => ({ ...p, fps: +e.target.value }))}>
            {FRAME_RATES.map((f) => (
              <option key={f} value={f}>{f ? tr("{n} fps", { n: f }) : tr("Match my clips (30 or 60)")}</option>
            ))}
          </Select>
        </label>
        <div className="ps-row">
          <span>{tr("Title card at the start")}</span>
          <button role="switch" aria-checked={!!title} className={`toggle ${title ? "on" : ""}`} onClick={() => onTitle(title ? null : { text: tr("Highlights"), subtitle: new Date().toLocaleDateString(lang(), { month: "long", day: "numeric", year: "numeric" }), duration: 2.5 })}><span /></button>
        </div>
        {title && (
          <div className="ps-title">
            <input value={title.text} maxLength={60} placeholder={tr("Title")} onChange={(e) => commit((p) => ({ ...p, title: { ...title, text: e.target.value } }), "title-text")} />
            <input value={title.subtitle} maxLength={80} placeholder={tr("Subtitle (optional)")} onChange={(e) => commit((p) => ({ ...p, title: { ...title, subtitle: e.target.value } }), "title-sub")} />
            <label className="ps-row">
              <span>{tr("Shows for {n}s", { n: title.duration.toFixed(1) })}</span>
              <input type="range" min={1} max={10} step={0.25} value={title.duration} onChange={(e) => onTitle({ ...title, duration: +e.target.value }, "title-len")} />
            </label>
            <span className="muted small">{tr("Everything after the title moves with it.")}</span>
          </div>
        )}
        <div className="ps-row">
          <span>{tr("Fade to black at the end")}</span>
          <button role="switch" aria-checked={project.fadeOut} className={`toggle ${project.fadeOut ? "on" : ""}`} onClick={() => commit((p) => ({ ...p, fadeOut: !p.fadeOut }))}><span /></button>
        </div>
        <div className="modal-actions">
          <button className="btn primary" onClick={onClose}>{tr("Done")}</button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- menus

interface MenuEntry {
  label?: string;
  icon?: string;
  hint?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** A separator, or a small heading when `label` is set. */
  sep?: boolean;
  /** Opens this list in place of the menu. */
  sub?: MenuEntry[];
}

function ContextMenu({ x, y, entries, onClose }: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ x, y });
  const [stack, setStack] = useState<MenuEntry[][]>([]);
  const shown = stack.length ? [{ label: tr("Back"), icon: "back", onClick: () => setStack((s) => s.slice(0, -1)), keepOpen: true }, { sep: true }, ...stack[stack.length - 1]] : entries;
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setAt({ x: Math.min(x, window.innerWidth - r.width - 8), y: Math.min(y, window.innerHeight - r.height - 8) });
  }, [x, y, stack]);
  useEffect(() => {
    const close = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("wheel", close);
    window.addEventListener("resize", onClose);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("wheel", close);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("keydown", esc, true);
    };
  }, [onClose]);
  return createPortal(
    <div ref={ref} className="menu compact ctx-menu" style={{ left: at.x, top: at.y }} onContextMenu={(e) => e.preventDefault()}>
      {shown.map((e: MenuEntry & { keepOpen?: boolean }, i) =>
        e.sep ? (
          e.label ? <div key={i} className="menu-label">{tr(e.label)}</div> : <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            className={`menu-item ${e.danger ? "danger" : ""}`}
            disabled={e.disabled}
            onClick={() => {
              if (e.sub) return setStack((s) => [...s, e.sub!]);
              if (!e.keepOpen) onClose();
              e.onClick?.();
            }}
          >
            {e.icon ? <Icon name={e.icon} /> : <span className="menu-check">{e.checked ? <Icon name="check" size={14} /> : null}</span>}
            <span>{tr(e.label ?? "")}</span>
            {e.sub ? <span className="menu-more">›</span> : e.hint && <kbd>{e.hint}</kbd>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}



// ---------------------------------------------------------------- timeline

const PAD = 16;
/** Width of the track headers (sticky on the left of the scroll area). */
const HEAD_W = 200;
/** Two presses on the same thing within this long are a double-click. */
const DOUBLE_MS = 350;

interface TimelineProps {
  height: number;
  project: Project;
  total: number;
  t: number;
  playing: boolean;
  sel: Selection;
  tool: Tool;
  snapping: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canPaste: boolean;
  byPath: Map<string, Clip>;
  nameOf: (path: string) => string;
  onUndo: () => void;
  onRedo: () => void;
  onTool: (t: Tool) => void;
  onSnapping: (on: boolean) => void;
  onSeek: (t: number) => void;
  onPlay: () => void;
  onJumpEdit: (dir: 1 | -1) => void;
  onSelect: (s: Selection) => void;
  onScrubFrame: (f: { i: number; source: number } | null) => void;
  onList: (list: ListKey, i: number, patch: Partial<VideoItem>, mergeKey?: string) => void;
  onApply: (changes: Change[], copies: Copy[]) => void;
  onTrack: (kind: TrackKind, i: number, patch: Partial<Track>, mergeKey?: string) => void;
  onAddTrack: (kind: TrackKind) => void;
  onRemoveTrack: (kind: TrackKind, i: number) => void;
  onMoveTrack: (kind: TrackKind, from: number, to: number) => void;
  onClearTrack: (kind: TrackKind, i: number) => void;
  onRemoveEmptyTracks: () => void;
  onDropVideo: (path: string, at: number, track: number) => void;
  onDropSound: (path: string, at: number, track: number) => void;
  onDropText: (at: number, track?: number) => void;
  onAddEffect: (i: number, type: string) => void;
  onSplit: (list: ListKey, i: number, at: number) => void;
  onSplitAtPlayhead: () => void;
  onDuplicate: (refs: Ref[]) => void;
  onCopy: (refs: Ref[]) => void;
  onPaste: (at: number) => void;
  onRemove: (refs: Ref[], ripple?: boolean) => void;
  onRemoveSelected: () => void;
  onDetach: (i: number) => void;
  onRemoveTransition: (i: number) => void;
  onOpenProps: (list: ListKey, i: number, x: number, y: number) => void;
  onOpenSettings: () => void;
  /** What the pointer is over (or the drag going on), for the hint bar. */
  onHover: (what: string | null) => void;
  /** Audio peaks per file, for the track meters. */
  peaks: Map<string, number[]>;
  /** Files that aren't on disk anymore (their clips show as missing). */
  missing: Set<string>;
  onRelink: (file: string) => void;
  onMarkers: (markers: number[], mergeKey?: string) => void;
  onToggleMarker: () => void;
  /** Adds linked partners to a selection (when linked selection is on). */
  expand: (s: Selection) => Selection;
  linked: boolean;
  onLinked: (on: boolean) => void;
  onSpeed: (refs: Ref[], speed: number) => void;
  onLink: (refs: Ref[], on: boolean) => void;
  onCopyEffects: (r: Ref) => void;
  onPasteEffects: (refs: Ref[]) => void;
  canPasteEffects: boolean;
  range: [number, number] | null;
  onRange: (r: [number, number] | null) => void;
  onSetIn: () => void;
  onSetOut: () => void;
  onRangeFromMarkers: () => void;
}

type Gesture =
  | { kind: "scrub" }
  | { kind: "pan"; x0: number; y0: number; sl: number; st: number }
  /** Slip: the clip stays put; which part of its source plays slides under it. */
  | { kind: "slip"; list: ListKey; i: number; x0: number; m0: Media; max: number; changes: Change[] }
  | { kind: "marker"; idx: number; x0: number; t0: number; to: number; moved: boolean }
  /** A box drawn on empty space selects what it touches (x/y in canvas pixels). */
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number; additive: boolean; base: Ref[]; moved: boolean }
  /** `collapse`: a plain click on an already-selected item selects just it, unless it was dragged. */
  | { kind: "move"; refs: Ref[]; lead: number; x0: number; m0s: Media[]; copy: boolean; lockTrack: boolean; started: boolean; changes: Change[]; collapse: boolean }
  /** `ripple` (Ctrl): later items on the track follow the edge, staying connected. */
  | { kind: "trim"; list: ListKey; i: number; edge: "start" | "end"; x0: number; m0: Media; max: number; ripple: boolean; changes: Change[] }
  /** A ◆ dragged sideways moves it in time; up/down changes the volume there (`h`: the clip's height). */
  | { kind: "key"; list: ListKey; i: number; from: number; x0: number; y0: number; h: number; m0: Media; to: number; level: number | null; axis: "x" | "y" | null };

function Timeline(p: TimelineProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  /** Pixels per second. Set once to fit, then only changed by zooming, never by editing. */
  const [pps, setPps] = useState<number | null>(null);
  /** How far right the canvas goes (seconds); grows as you scroll, so there's always more room. */
  const [extent, setExtent] = useState(120);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const view = width - HEAD_W;
  const fit = useCallback(() => {
    setPps(Math.max(0.5, (view - PAD * 2) / Math.max(p.total + 3, 10)));
    if (scroller.current) scroller.current.scrollLeft = 0;
  }, [view, p.total]);
  useEffect(() => {
    if (pps === null && width > 200) fit();
  }, [pps, width, fit]);
  const scale = pps ?? 20;
  const x = (s: number) => PAD + s * scale;
  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    return Math.max(0, (clientX - el.getBoundingClientRect().left + el.scrollLeft - HEAD_W - PAD) / scale);
  };
  /** Pointer position in canvas pixels (what the marquee is drawn in). */
  const canvasAt = (e: { clientX: number; clientY: number }) => {
    const el = scroller.current!;
    const r = el.getBoundingClientRect();
    return { cx: e.clientX - r.left + el.scrollLeft, cy: e.clientY - r.top + el.scrollTop };
  };
  const zoomBy = (f: number, anchorClientX?: number) => {
    const el = scroller.current!;
    const r = el.getBoundingClientRect();
    const ax = anchorClientX ?? r.left + HEAD_W + view / 2;
    const time = timeAt(ax);
    const next = Math.max(0.5, Math.min(800, scale * f));
    setPps(next);
    setExtent((e) => Math.max(e, time + (view / next) * 2));
    requestAnimationFrame(() => (el.scrollLeft = PAD + time * next - (ax - r.left - HEAD_W)));
  };
  // Ctrl + wheel zooms around the pointer. A native listener: React's is passive, so it couldn't
  // stop the webview from zooming the whole app instead.
  const zoomRef = useRef(zoomBy);
  zoomRef.current = zoomBy;
  useEffect(() => {
    const el = scroller.current!;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomRef.current(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const seconds = Math.max(extent, p.total + 60, (view / scale) * 2);
  const canvasW = x(seconds) + PAD;
  const onScroll = () => {
    const el = scroller.current!;
    if (el.scrollLeft + el.clientWidth > el.scrollWidth - 400) setExtent(seconds + view / scale);
  };

  // Media lengths, so an edge can be pulled out to (but not past) the end of the file.
  const [durations, setDurations] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    const paths = new Set([...p.project.video, ...p.project.audio].filter((m) => m.file).map((m) => m.file));
    for (const path of paths) if (!durations.has(path)) mediaDuration(path).then((d) => setDurations((m) => new Map(m).set(path, d)), () => {});
  }, [p.project]);

  // Follow the playhead while playing.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !p.playing) return;
    const px = x(p.t);
    if (px < el.scrollLeft + 40 || px > el.scrollLeft + view - 40) el.scrollLeft = px - 60;
  }, [p.t, p.playing]);

  const gesture = useRef<Gesture | null>(null);
  const lastDown = useRef<{ key: string; at: number }>({ key: "", at: 0 });
  /** Items as they are mid-drag; `copies` are Alt+drag duplicates (drawn on top, originals stay). */
  const [live, setLive] = useState<{ changes: Change[]; copy: boolean } | null>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [dropAt, setDropAt] = useState<{ lane: string; at: number; fx?: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const [razorAt, setRazorAt] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [trackDrag, setTrackDrag] = useState<{ kind: TrackKind; from: number; to: number; y?: number } | null>(null);
  const [liveMarker, setLiveMarker] = useState<{ idx: number; t: number } | null>(null);
  const headPress = useRef<{ kind: TrackKind; k: number; y: number } | null>(null);
  const markers = p.project.markers ?? [];

  // What's drawn: the project with dragged items where they are right now.
  let shown: Project = p.project;
  if (live && !live.copy) for (const c of live.changes) shown = { ...shown, [c.list]: (shown[c.list] as Media[]).map((m, k) => (k === c.i ? c.m : m)) };
  if (live?.copy) for (const c of live.changes) shown = { ...shown, [c.list]: [...shown[c.list], c.m] };
  const movingKeys = new Set(live?.changes.map((c) => (live.copy ? "" : refKey(c))) ?? []);
  const shownBlends = blends(shown);
  const isSel = (list: ListKey, i: number) => p.sel.items.some((r) => r.list === list && r.i === i);

  /** Snapping: the nearest of `times` to a clip edge, the playhead or 0 within 8 px; returns the shift. */
  const snapShift = (times: number[], skip?: Set<string>) => {
    if (!p.snapping) return 0;
    const points = [0, p.t];
    if (p.project.title) points.push(titleLen(p.project));
    (["video", "audio"] as const).forEach((list) =>
      p.project[list].forEach((m, i) => {
        if (!skip?.has(`${list}:${i}`)) points.push(m.at, endOf(m));
      }),
    );
    let best = 0;
    let reach = 8 / scale;
    for (const pt of points) for (const tm of times) if (Math.abs(pt - tm) < reach) [best, reach] = [pt - tm, Math.abs(pt - tm)];
    return best;
  };
  /** Which track lane of a kind is under the pointer. */
  const laneAt = (clientY: number, kind: "v" | "a", allowLocked = false) => {
    for (const el of scroller.current!.querySelectorAll<HTMLElement>("[data-lane]")) {
      const r = el.getBoundingClientRect();
      if (clientY >= r.top - 2 && clientY < r.bottom + 2 && el.dataset.lane![0] === kind) {
        const k = +el.dataset.lane!.slice(1);
        // Clips can't be dragged onto a locked track (but tracks can be reordered past one).
        return allowLocked || !isLocked(p.project, kind === "v" ? "video" : "audio", k) ? k : null;
      }
    }
    return null;
  };
  /** A press that completes a double-click on the same thing. */
  const isDouble = (key: string) => {
    const now = performance.now();
    const hit = lastDown.current.key === key && now - lastDown.current.at < DOUBLE_MS;
    lastDown.current = hit ? { key: "", at: 0 } : { key, at: now };
    return hit;
  };

  const startMove = (e: React.PointerEvent, list: ListKey, i: number, lockTrack: boolean) => {
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    const was = isSel(list, i);
    let refs: Ref[];
    if (additive) {
      // Shift/Ctrl+click adds or removes; dragging then moves everything selected.
      refs = was ? p.sel.items.filter((r) => !(r.list === list && r.i === i)) : [...p.sel.items, { list, i }];
      p.onSelect({ items: refs });
      if (was) return;
    } else refs = was ? p.sel.items : p.expand(one(list, i)).items;
    if (!was && !additive) p.onSelect(one(list, i));
    const lead = refs.findIndex((r) => r.list === list && r.i === i);
    gesture.current = { kind: "move", refs, lead, x0: e.clientX, m0s: refs.map((r) => p.project[r.list][r.i]), copy: e.altKey, lockTrack, started: false, changes: [], collapse: was && !additive && refs.length > 1 };
    hover(e.altKey ? "drag-copy" : refs.length > 1 ? "drag-group" : "drag-move");
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const target = e.target as HTMLElement;
    const el = scroller.current!;
    if (e.button === 1) {
      // Middle mouse: pan in any direction.
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      gesture.current = { kind: "pan", x0: e.clientX, y0: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
      setPanning(true);
      return;
    }
    if (e.button !== 0 || target.closest(".tl-head, .tl-corner")) return;
    el.setPointerCapture(e.pointerId);
    const mk = target.closest<HTMLElement>("[data-marker]");
    if (mk) {
      const idx = +mk.dataset.marker!;
      gesture.current = { kind: "marker", idx, x0: e.clientX, t0: markers[idx], to: markers[idx], moved: false };
      hover("drag-marker");
      return;
    }
    if (p.tool === "hand") {
      gesture.current = { kind: "pan", x0: e.clientX, y0: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
      setPanning(true);
      return;
    }
    const laneOf = target.closest<HTMLElement>("[data-lane]")?.dataset.lane;
    // On a locked track, clips, edges and keyframes can't be grabbed: it acts like empty space.
    const lockedHere = !!laneOf && isLocked(p.project, laneOf[0] === "v" ? "video" : "audio", +laneOf.slice(1));
    const item = lockedHere ? null : target.closest<HTMLElement>("[data-item]");
    const key = lockedHere ? null : target.closest<HTMLElement>("[data-kt]");
    const list = item?.dataset.list as ListKey | undefined;
    const i = item ? +item.dataset.i! : -1;
    if (lockedHere && (target.closest("[data-edge], [data-xmove], [data-xfade]") || p.tool !== "select")) {
      gesture.current = { kind: "scrub" };
      return p.onSeek(timeAt(e.clientX));
    }
    // Pointer capture sends the second click of a double-click to the timeline, not the clip, so
    // double-clicks are recognised here.
    if (item && isDouble(key ? `k${i}:${key.dataset.kt}` : `${list}:${i}`)) return p.onOpenProps(list!, i, e.clientX + 12, e.clientY - 40);
    if (key && p.tool === "select") {
      const m0 = p.project[list!][i];
      const from = +key.dataset.kt!;
      const vol = m0.effects?.find((x) => x.type === "volume")?.params.level;
      const level = vol && typeof vol !== "number" && vol.k.some(([kt]) => nearKey(kt, from)) ? valueAt(vol, from) : null;
      gesture.current = { kind: "key", list: list!, i, from, x0: e.clientX, y0: e.clientY, h: item!.getBoundingClientRect().height, m0, to: from, level, axis: null };
      hover(level !== null ? "drag-key-volume" : "drag-key");
      return;
    }
    if (target.closest(".tl-fx")) return p.onOpenProps("video", i, e.clientX + 12, e.clientY - 40);
    if (p.tool === "track" && !target.closest(".tl-ruler-row")) {
      // Everything from here on (all tracks; Shift: just this track) gets selected and can be dragged along.
      const tm = timeAt(e.clientX);
      const laneId = target.closest<HTMLElement>("[data-lane]")?.dataset.lane;
      const only = e.shiftKey && laneId ? { list: (laneId[0] === "v" ? "video" : "audio") as ListKey, track: +laneId.slice(1) } : null;
      const refs = (["video", "audio"] as const).flatMap((l) => p.project[l].flatMap((m, k) => ((m.at >= tm - 0.01 || (item && l === list && k === i)) && (!only || (only.list === l && only.track === m.track)) ? [{ list: l, i: k }] : [])));
      if (!refs.length) return p.onSeek(tm);
      p.onSelect({ items: refs });
      const lead = Math.max(0, refs.findIndex((r) => r.list === list && r.i === i));
      gesture.current = { kind: "move", refs, lead, x0: e.clientX, m0s: refs.map((r) => p.project[r.list][r.i]), copy: false, lockTrack: false, started: false, changes: [], collapse: false };
      hover("drag-group");
      return;
    }
    if (p.tool === "slip") {
      if (item && !isStill(p.project[list!][i])) {
        const m0 = p.project[list!][i];
        gesture.current = { kind: "slip", list: list!, i, x0: e.clientX, m0, max: durations.get(m0.file) ?? m0.end, changes: [] };
        p.onSelect(one(list!, i));
        hover("drag-slip");
      } else p.onSeek(timeAt(e.clientX));
      return;
    }
    if (p.tool === "razor") {
      if (item) p.onSplit(list!, i, razorAt ?? timeAt(e.clientX));
      else p.onSeek(timeAt(e.clientX));
      return;
    }
    const xmove = target.closest<HTMLElement>("[data-xmove]");
    if (xmove) {
      gesture.current = null;
      return startMove(e, "video", +xmove.dataset.xmove!, true);
    }
    const edge = target.closest<HTMLElement>("[data-edge]");
    if (edge) {
      const el2 = edge.dataset.list as ListKey;
      const j = +edge.dataset.i!;
      const m0 = p.project[el2][j];
      gesture.current = { kind: "trim", list: el2, i: j, edge: edge.dataset.edge as "start" | "end", x0: e.clientX, m0, max: isStill(m0) ? Infinity : durations.get(m0.file) ?? Infinity, ripple: e.ctrlKey || e.metaKey, changes: [] };
      hover(e.ctrlKey || e.metaKey ? "drag-ripple" : "drag-trim");
      if (!isSel(el2, j)) p.onSelect(one(el2, j));
      return;
    }
    const xf = target.closest<HTMLElement>("[data-xfade]");
    if (xf) return p.onSelect({ items: [], transition: +xf.dataset.xfade! });
    if (item) return startMove(e, list!, i, false);
    if (target.closest(".tl-ruler-row")) {
      gesture.current = { kind: "scrub" };
      return p.onSeek(timeAt(e.clientX));
    }
    // Empty space: drag a box to select, or click to move the playhead.
    const { cx, cy } = canvasAt(e);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    gesture.current = { kind: "marquee", x0: cx, y0: cy, x1: cx, y1: cy, additive, base: additive ? p.sel.items : [], moved: false };
    hover("drag-box");
  };

  const lastHover = useRef<string | null>(null);
  const hover = (what: string | null) => {
    if (what !== lastHover.current) p.onHover((lastHover.current = what));
  };
  /** What kind of thing is under the pointer. */
  const hoverOf = (t: HTMLElement) =>
    t.closest(".tl-head") ? "head" : t.closest("[data-marker]") ? "marker" : t.closest("[data-kt]") ? "key" : t.closest("[data-xfade]") ? (t.closest("[data-edge], [data-xmove]") ? "xfade-edge" : "xfade") : t.closest("[data-edge]") ? "edge" : t.closest(".tl-fx") ? "fx" : t.closest("[data-item]") ? (t.closest("[data-list='audio']") ? "sound" : "item") : t.closest(".tl-ruler-row") ? "ruler" : "empty";

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) {
      const what = hoverOf(e.target as HTMLElement);
      hover(what === "head" || what === "marker" ? what : p.tool === "select" ? what : p.tool === "razor" ? "razor" : `tool-${p.tool}`);
      if (p.tool === "razor") {
        const tm = timeAt(e.clientX);
        setRazorAt(tm + snapShift([tm]));
      }
      return;
    }
    if (g.kind === "pan") {
      const el = scroller.current!;
      el.scrollLeft = g.sl - (e.clientX - g.x0);
      el.scrollTop = g.st - (e.clientY - g.y0);
      return;
    }
    if (g.kind === "scrub") return p.onSeek(timeAt(e.clientX));
    if (g.kind === "marker") {
      let to = Math.max(0, g.t0 + (e.clientX - g.x0) / scale);
      to += snapShift([to]);
      g.to = to;
      g.moved = g.moved || Math.abs(e.clientX - g.x0) > 3;
      if (g.moved) setLiveMarker({ idx: g.idx, t: to });
      return;
    }
    if (g.kind === "slip") {
      const m0 = g.m0;
      // Drag right to see earlier in the source, like pulling the film along.
      const span = m0.end - m0.start;
      const start = Math.max(0, Math.min(g.max - span, m0.start - ((e.clientX - g.x0) / scale) * speedOf(m0)));
      const next = { ...m0, start, end: start + span };
      g.changes = [{ list: g.list, i: g.i, m: next }];
      const pr = p.linked ? partnerOf(p.project, g.list, g.i) : null;
      if (pr) {
        const pm = p.project[pr.list][pr.i];
        g.changes.push({ ...pr, m: { ...pm, start: pm.start + (start - m0.start), end: pm.end + (start - m0.start) } });
      }
      setLive({ changes: g.changes, copy: false });
      if (g.list === "video") p.onScrubFrame({ i: g.i, source: start });
      return;
    }
    if (g.kind === "marquee") {
      const { cx, cy } = canvasAt(e);
      Object.assign(g, { x1: cx, y1: cy });
      if (!g.moved && Math.hypot(cx - g.x0, cy - g.y0) < 4) return;
      g.moved = true;
      const box = { x: Math.min(g.x0, cx), y: Math.min(g.y0, cy), w: Math.abs(cx - g.x0), h: Math.abs(cy - g.y0) };
      setMarquee(box);
      const el = scroller.current!;
      const r = el.getBoundingClientRect();
      const hits: Ref[] = [];
      for (const it of el.querySelectorAll<HTMLElement>("[data-item]")) {
        const b = it.getBoundingClientRect();
        const bx = b.left - r.left + el.scrollLeft;
        const by = b.top - r.top + el.scrollTop;
        if (bx < box.x + box.w && bx + b.width > box.x && by < box.y + box.h && by + b.height > box.y) hits.push({ list: it.dataset.list as ListKey, i: +it.dataset.i! });
      }
      const keys = new Set(g.base.map(refKey));
      // Selection leaves out locked tracks (onSelect filters them).
      p.onSelect({ items: [...g.base, ...hits.filter((h) => !keys.has(refKey(h)))] });
      return;
    }
    const dt = (e.clientX - g.x0) / scale;
    if (g.kind === "key") {
      const m = g.m0;
      const dy = e.clientY - g.y0;
      if (!g.axis) {
        if (Math.max(Math.abs(e.clientX - g.x0), Math.abs(dy)) < 4) return;
        g.axis = g.level !== null && Math.abs(dy) > Math.abs(e.clientX - g.x0) ? "y" : "x";
      }
      if (g.axis === "y") {
        // Up is louder: the clip's height spans 0% to 200%.
        const level = Math.max(0, Math.min(2, g.level! - (dy / Math.max(10, g.h)) * 2));
        const effects = (m.effects ?? []).map((x) => (x.type !== "volume" ? x : { ...x, params: { ...x.params, level: setValue(x.params.level ?? 1, g.from, +level.toFixed(3)) } }));
        setLive({ changes: [{ list: g.list, i: g.i, m: { ...m, effects } }], copy: false });
        g.to = g.from;
        return;
      }
      let to = Math.max(m.start, Math.min(m.end, g.from + dt * speedOf(m)));
      if (p.snapping && Math.abs(atSrc(m, to) - p.t) * scale < 8) to = srcAt(m, p.t);
      g.to = to;
      setLive({ changes: [{ list: g.list, i: g.i, m: { ...m, effects: moveKeys(m.effects ?? [], g.from, to) } }], copy: false });
      return;
    }
    if (g.kind === "trim") {
      const m0 = g.m0;
      const skip = new Set([`${g.list}:${g.i}`]);
      const still = isStill(m0);
      let next: Media;
      const sp = speedOf(m0);
      if (g.edge === "start" && g.ripple) {
        // Ripple: the clip keeps its place and gets shorter or longer; what follows moves with it.
        const d = Math.max(still ? -Infinity : -m0.start / sp, Math.min(len(m0) - 0.1, dt));
        next = still ? { ...m0, end: m0.end - d } : { ...m0, start: m0.start + d * sp };
      } else if (g.edge === "start") {
        const lo = still ? -m0.at : Math.max(-m0.start / sp, -m0.at);
        let d = Math.max(lo, Math.min(len(m0) - 0.1, dt));
        d += snapShift([m0.at + d], skip);
        d = Math.max(lo, Math.min(len(m0) - 0.1, d));
        next = still ? { ...m0, at: m0.at + d, end: m0.end - d } : { ...m0, at: m0.at + d, start: m0.start + d * sp };
      } else {
        let d = dt + snapShift([endOf(m0) + dt], skip);
        d = Math.max(0.1 - len(m0), Math.min((g.max - m0.end) / sp, d));
        next = { ...m0, end: m0.end + d * sp };
      }
      const later = g.ripple ? (p.project[g.list] as Media[]).flatMap((m, k) => (k !== g.i && m.track === m0.track && m.at >= endOf(m0) - 0.01 ? [k] : [])) : [];
      const shift = endOf(next) - endOf(m0);
      // Too far over a neighbour: stay at the last spot that fit.
      const rest = later.length ? { ...p.project, [g.list]: (p.project[g.list] as Media[]).filter((_, k) => !later.includes(k)) } : p.project;
      const ok = g.list !== "video" || fits(rest as Project, next.track, next.at, len(next), later.length ? undefined : g.i) || later.length > 0;
      if (!ok) return;
      g.changes = [{ list: g.list, i: g.i, m: next }, ...later.map((k) => ({ list: g.list, i: k, m: { ...p.project[g.list][k], at: Math.max(0, p.project[g.list][k].at + shift) } }))];
      // A linked partner gets the same edge moved by the same amount of time.
      const pr = p.linked && !still ? partnerOf(p.project, g.list, g.i) : null;
      if (pr) {
        const pm = p.project[pr.list][pr.i];
        const psp = speedOf(pm);
        const pnext = g.edge === "start" ? { ...pm, at: pm.at + (next.at - m0.at), start: Math.max(0, pm.start + ((next.start - m0.start) / sp) * psp) } : { ...pm, end: pm.end + ((next.end - m0.end) / sp) * psp };
        if (pr.list !== "video" || fits(p.project, pnext.track, pnext.at, len(pnext), pr.i)) g.changes.push({ ...pr, m: pnext });
      }
      setLive({ changes: g.changes, copy: false });
      if (g.list === "video" && !still) p.onScrubFrame({ i: g.i, source: g.edge === "start" ? next.start : next.end - 0.03 });
      return;
    }
    // Moving one or more items (up and down too: the clip you grabbed picks the track; the rest keep their distance).
    const lead = g.m0s[g.lead];
    const leadRef = g.refs[g.lead];
    const single = g.refs.length === 1;
    const lane = g.lockTrack ? null : laneAt(e.clientY, leadRef.list === "video" ? "v" : "a");
    const track = lane ?? g.changes[g.lead]?.m.track ?? g.changes[0]?.m.track ?? lead.track;
    if (!g.started && Math.abs(e.clientX - g.x0) < 4 && track === lead.track) return;
    g.started = true;
    const skip = g.copy ? undefined : new Set(g.refs.map(refKey));
    if (single) {
      const l = len(lead);
      let want = Math.max(0, lead.at + dt);
      want += snapShift([want, want + l], skip);
      const at = leadRef.list === "video" ? fitAt(p.project, track, l, want, g.copy ? undefined : leadRef.i) : Math.max(0, want);
      g.changes = [{ list: leadRef.list, i: leadRef.i, m: { ...lead, at, track } }];
    } else {
      let d = dt + snapShift([lead.at + dt, endOf(lead) + dt], skip);
      d = Math.max(d, -Math.min(...g.m0s.map((m) => m.at)));
      // Tracks shift together, kept within the tracks there are.
      const kindTracks = g.refs.flatMap((r, k) => (r.list === leadRef.list ? [g.m0s[k].track] : []));
      const n = (leadRef.list === "video" ? p.project.videoTracks : p.project.audioTracks).length;
      const dTrack = Math.max(-Math.min(...kindTracks), Math.min(n - 1 - Math.max(...kindTracks), track - lead.track));
      const moved = g.refs.map((r, k) => ({ ...g.m0s[k], at: g.m0s[k].at + d, track: g.m0s[k].track + (r.list === leadRef.list ? dTrack : 0) }));
      // Everything moves by the same amount, or not at all if a clip would land too far over another.
      const rest = g.copy ? p.project : { ...p.project, video: p.project.video.filter((_, k) => !g.refs.some((r) => r.list === "video" && r.i === k)) };
      if (!g.refs.every((r, k) => r.list !== "video" || fits(rest, moved[k].track, moved[k].at, len(moved[k])))) return;
      g.changes = g.refs.map((r, k) => ({ list: r.list, i: r.i, m: moved[k] }));
    }
    setLive({ changes: g.changes, copy: g.copy });
  };

  const onPointerUp = () => {
    const g = gesture.current;
    gesture.current = null;
    hover(null);
    setPanning(false);
    setMarquee(null);
    setLive(null);
    if (!g) return;
    if (g.kind === "marquee" && !g.moved) {
      if (!g.additive) p.onSelect(NONE);
      p.onSeek(timeAt(g.x0 - scroller.current!.scrollLeft + scroller.current!.getBoundingClientRect().left));
    }
    if (g.kind === "key") {
      if (g.axis === "y" && live) p.onApply(live.changes, []);
      else if (g.axis === "x" && Math.abs(g.to - g.from) > 1e-4) p.onList(g.list, g.i, { effects: moveKeys(g.m0.effects ?? [], g.from, g.to) });
      else if (!g.axis) p.onSeek(g.m0.at + (g.from - g.m0.start));
    }
    if (g.kind === "trim" || g.kind === "slip") {
      p.onScrubFrame(null);
      if (g.changes.length) p.onApply(g.changes, []);
    }
    if (g.kind === "marker") {
      setLiveMarker(null);
      if (g.moved) p.onMarkers(markers.map((m, k) => (k === g.idx ? g.to : m)));
      else p.onSeek(g.t0);
    }
    if (g.kind === "move") {
      if (g.started && g.changes.length) p.onApply(g.copy ? [] : g.changes, g.copy ? g.changes.map((c) => ({ list: c.list, m: c.m })) : []);
      else if (g.collapse) p.onSelect(one(g.refs[g.lead].list, g.refs[g.lead].i));
    }
  };

  const addTrackMenu: MenuEntry = {
    label: "Add track",
    icon: "plus",
    sub: [
      { label: "Video track", icon: "monitor", onClick: () => p.onAddTrack("video") },
      { label: "Audio track", icon: "volume", onClick: () => p.onAddTrack("audio") },
    ],
  };
  const toolsMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const sel = p.sel.items;
    const all = (["video", "audio"] as const).flatMap((l) => p.project[l].map((_, k) => ({ list: l, i: k })));
    setMenu({
      x: r.left,
      y: r.bottom + 4,
      entries: [
        { label: "Add", icon: "plus", sub: [
          { label: "Text at the playhead", icon: "edit", hint: "T", onClick: () => p.onDropText(p.t) },
          { label: "Paste at the playhead", icon: "plus", hint: "Ctrl+V", disabled: !p.canPaste, onClick: () => p.onPaste(p.t) },
          { label: "Video track", icon: "monitor", onClick: () => p.onAddTrack("video") },
          { label: "Audio track", icon: "volume", onClick: () => p.onAddTrack("audio") },
        ] },
        { label: "Select", icon: "checked", sub: [
          { label: "Everything", icon: "checked", hint: "Ctrl+A", onClick: () => p.onSelect({ items: all }) },
          { label: "Everything after the playhead", icon: "trackSel", onClick: () => p.onSelect({ items: all.filter((x) => p.project[x.list][x.i].at >= p.t - 0.01) }) },
          { label: "Everything before the playhead", icon: "trackSel", onClick: () => p.onSelect({ items: all.filter((x) => endOf(p.project[x.list][x.i]) <= p.t + 0.01) }) },
          { label: "Linked selection", checked: p.linked, onClick: () => p.onLinked(!p.linked) },
        ] },
        { label: tr("Selected clips") + (sel.length ? ` (${sel.length})` : ""), icon: "clip", disabled: !sel.length, sub: [
          { label: "Speed", icon: "clock", sub: SPEEDS.map((s) => ({ label: s === 1 ? tr("100% (normal)") : `${Math.round(s * 100)}%`, onClick: () => p.onSpeed(sel, s) })) },
          { label: "Copy effects", icon: "wand", hint: "Ctrl+Alt+C", disabled: sel.length !== 1, onClick: () => p.onCopyEffects(sel[0]) },
          { label: "Paste effects", icon: "wand", hint: "Ctrl+Alt+V", disabled: !p.canPasteEffects, onClick: () => p.onPasteEffects(sel) },
          { label: "Link (clip and sound)", icon: "link", disabled: !(sel.length === 2 && sel.some((x) => x.list === "video") && sel.some((x) => x.list === "audio")), onClick: () => p.onLink(sel, true) },
          { label: "Unlink", icon: "link", disabled: !sel.some((x) => p.project[x.list][x.i]?.link), onClick: () => p.onLink(sel, false) },
        ] },
        { label: "Markers and In/Out", icon: "marker", sub: [
          { label: "Marker at the playhead", icon: "marker", hint: "M", onClick: p.onToggleMarker },
          { label: "Set In here", icon: "markIn", hint: "I", onClick: p.onSetIn },
          { label: "Set Out here", icon: "markOut", hint: "O", onClick: p.onSetOut },
          { label: "In/Out from the markers around here", icon: "marker", disabled: !markers.length, onClick: p.onRangeFromMarkers },
          { label: "Clear In/Out", icon: "x", hint: "Ctrl+Shift+X", disabled: !p.range, onClick: () => p.onRange(null) },
          { label: "Delete all markers", icon: "trash", disabled: !markers.length, onClick: () => p.onMarkers([]) },
        ] },
        { label: "Tracks", icon: "grid", sub: [
          { label: "Lock all tracks", icon: "lock", onClick: () => (["video", "audio"] as const).forEach((kd) => (kd === "video" ? p.project.videoTracks : p.project.audioTracks).forEach((_, k) => p.onTrack(kd, k, { locked: true }))) },
          { label: "Unlock all tracks", icon: "unlock", onClick: () => (["video", "audio"] as const).forEach((kd) => (kd === "video" ? p.project.videoTracks : p.project.audioTracks).forEach((_, k) => p.onTrack(kd, k, { locked: false }))) },
          { label: "Remove empty tracks", icon: "trash", onClick: p.onRemoveEmptyTracks },
        ] },
      ],
    });
  };

  const trackMenu = (e: React.MouseEvent, kind: TrackKind, k: number) => {
    const tracks = kind === "video" ? p.project.videoTracks : p.project.audioTracks;
    const track = tracks[k] ?? newTrack();
    const label = `${kind === "video" ? "V" : "A"}${k + 1}`;
    const list: ListKey = kind === "video" ? "video" : "audio";
    const onTrack = p.project[list].flatMap((m, i) => (m.track === k ? [{ list, i }] : []));
    // Video tracks are drawn highest first, so "up" is a higher number there.
    const up = kind === "video" ? k + 1 : k - 1;
    const down = kind === "video" ? k - 1 : k + 1;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: [
        { sep: true, label: tr("Track {label}", { label }) },
        ...(kind === "video" ? [{ label: "Hidden", checked: !!track.hidden, onClick: () => p.onTrack(kind, k, { hidden: !track.hidden }) }] : []),
        { label: "Locked (no edits)", checked: !!track.locked, onClick: () => p.onTrack(kind, k, { locked: !track.locked }) },
        { label: "Muted", checked: track.mute, onClick: () => p.onTrack(kind, k, { mute: !track.mute }) },
        { label: "Solo", checked: track.solo, onClick: () => p.onTrack(kind, k, { solo: !track.solo }) },
        { label: "Volume 100%", icon: "volume", disabled: track.volume === 1, onClick: () => p.onTrack(kind, k, { volume: 1 }) },
        { sep: true },
        { label: tr("Select everything on {label}", { label }), icon: "checked", disabled: !onTrack.length, onClick: () => p.onSelect({ items: onTrack }) },
        { label: "Move up", icon: "chevronDown", disabled: up < 0 || up >= tracks.length, onClick: () => p.onMoveTrack(kind, k, up) },
        { label: "Move down", icon: "chevronDown", disabled: down < 0 || down >= tracks.length, onClick: () => p.onMoveTrack(kind, k, down) },
        addTrackMenu,
        { sep: true },
        { label: tr("Delete everything on {label}", { label }), icon: "trash", danger: true, disabled: !onTrack.length, onClick: () => p.onClearTrack(kind, k) },
        { label: "Remove track", icon: "x", danger: true, disabled: k === 0, onClick: () => p.onRemoveTrack(kind, k) },
      ],
    });
  };

  const keyMenu = (e: React.MouseEvent, list: ListKey, i: number, kt: number) => {
    const m = p.project[list][i];
    const fx = m.effects ?? [];
    const eased = isEased(fx, kt);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: [
        { sep: true, label: "Keyframe" },
        { label: "Smooth (ease in and out)", checked: eased, onClick: () => p.onList(list, i, { effects: easeKeys(fx, kt, true) }) },
        { label: "Linear", checked: !eased, onClick: () => p.onList(list, i, { effects: easeKeys(fx, kt, false) }) },
        { sep: true },
        { label: "Go to this keyframe", icon: "play", onClick: () => p.onSeek(atSrc(m, kt)) },
        { label: "Edit keyframes…", icon: "settings", onClick: () => p.onOpenProps(list, i, e.clientX + 12, e.clientY - 40) },
        { label: "Delete keyframe", icon: "trash", danger: true, onClick: () => p.onList(list, i, { effects: deleteKeys(fx, kt) }) },
      ],
    });
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const headEl = target.closest<HTMLElement>("[data-head]");
    if (headEl) return trackMenu(e, headEl.dataset.head![0] === "v" ? "video" : "audio", +headEl.dataset.head!.slice(1));
    if (target.closest(".tl-corner")) return;
    const at = timeAt(e.clientX);
    const mk = target.closest<HTMLElement>("[data-marker]");
    if (mk) {
      const idx = +mk.dataset.marker!;
      return setMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          { sep: true, label: tr("Marker at {time}", { time: fmtTime(markers[idx], true) }) },
          { label: "Go to this marker", icon: "play", onClick: () => p.onSeek(markers[idx]) },
          { label: "Delete marker", icon: "trash", danger: true, onClick: () => p.onMarkers(markers.filter((_, k) => k !== idx)) },
          { label: "Delete all markers", icon: "trash", danger: true, onClick: () => p.onMarkers([]) },
        ],
      });
    }
    const keyEl = target.closest<HTMLElement>("[data-kt]");
    if (keyEl) {
      const it = keyEl.closest<HTMLElement>("[data-item]")!;
      return keyMenu(e, it.dataset.list as ListKey, +it.dataset.i!, +keyEl.dataset.kt!);
    }
    const xf = target.closest<HTMLElement>("[data-xfade]");
    if (xf) {
      const i = +xf.dataset.xfade!;
      p.onSelect({ items: [], transition: i });
      return setMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          { sep: true, label: "Transition" },
          ...QUICK_TRANSITIONS.map((id) => ({ label: transitionLabel(id), checked: p.project.video[i].transition === id, onClick: () => p.onList("video", i, { transition: id }) })),
          { label: "More styles", icon: "settings", sub: TRANSITIONS.filter((x) => !QUICK_TRANSITIONS.includes(x.id)).map((x) => ({ label: x.label, checked: p.project.video[i].transition === x.id, onClick: () => p.onList("video", i, { transition: x.id }) })) },
          { sep: true },
          { label: "Remove transition", icon: "trash", danger: true, onClick: () => p.onRemoveTransition(i) },
        ],
      });
    }
    const item = target.closest<HTMLElement>("[data-item]");
    if (item && isLocked(p.project, item.dataset.list as ListKey, p.project[item.dataset.list as ListKey][+item.dataset.i!].track)) {
      const list = item.dataset.list as ListKey;
      const k = p.project[list][+item.dataset.i!].track;
      return setMenu({ x: e.clientX, y: e.clientY, entries: [{ sep: true, label: tr("{track} is locked", { track: `${list === "video" ? "V" : "A"}${k + 1}` }) }, { label: "Unlock the track", icon: "unlock", onClick: () => p.onTrack(list === "video" ? "video" : "audio", k, { locked: false }) }] });
    }
    if (item) {
      const list = item.dataset.list as ListKey;
      const i = +item.dataset.i!;
      const m = p.project[list][i] as VideoItem;
      // Right-clicking inside a multi-selection acts on all of it.
      if (isSel(list, i) && p.sel.items.length > 1) {
        const refs = p.sel.items;
        const vids = refs.filter((r) => r.list === "video" && !isStill(p.project.video[r.i]));
        return setMenu({
          x: e.clientX,
          y: e.clientY,
          entries: [
            { sep: true, label: tr("{n} items", { n: refs.length }) },
            { label: "Duplicate", icon: "plus", hint: "Ctrl+D", onClick: () => p.onDuplicate(refs) },
            { label: "Copy", icon: "clip", hint: "Ctrl+C", onClick: () => p.onCopy(refs) },
            { label: "Mute all", icon: "mute", onClick: () => p.onApply(refs.map((r) => ({ ...r, m: { ...p.project[r.list][r.i], volume: 0 } })), []) },
            { label: "Speed", icon: "clock", sub: SPEEDS.map((s) => ({ label: s === 1 ? tr("100% (normal)") : `${Math.round(s * 100)}%`, onClick: () => p.onSpeed(refs, s) })) },
            ...(p.canPasteEffects ? [{ label: "Paste effects onto all", icon: "wand", hint: "Ctrl+Alt+V", onClick: () => p.onPasteEffects(refs) }] : []),
            ...(refs.length === 2 && refs.some((r) => r.list === "video") && refs.some((r) => r.list === "audio") ? [{ label: "Link them (move and trim together)", icon: "link", onClick: () => p.onLink(refs, true) }] : []),
            ...(refs.some((r) => p.project[r.list][r.i].link) ? [{ label: "Unlink", icon: "link", onClick: () => p.onLink(refs, false) }] : []),
            ...(vids.length ? [{ label: "Add effect to all", icon: "wand", sub: EFFECTS.map((d) => ({ label: d.label, onClick: () => p.onApply(vids.filter((r) => !p.project.video[r.i].effects?.some((x) => x.type === d.type)).map((r) => ({ ...r, m: { ...p.project.video[r.i], effects: [...(p.project.video[r.i].effects ?? []), newEffect(d.type)] } as VideoItem })), []) })) }] : []),
            { sep: true },
            { label: "Delete", icon: "trash", hint: "Del", danger: true, onClick: () => p.onRemove(refs) },
            { label: "Ripple delete (close the gaps)", icon: "trash", hint: "Shift+Del", danger: true, onClick: () => p.onRemove(refs, true) },
          ],
        });
      }
      const inside = (time: number) => time > m.at + 0.1 && time < endOf(m) - 0.1;
      p.onSelect(one(list, i));
      return setMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          ...(m.file && p.missing.has(m.file) ? [{ sep: true, label: "The file is missing" } as MenuEntry, { label: "Find the file…", icon: "search", onClick: () => p.onRelink(m.file) }, { sep: true } as MenuEntry] : []),
          { label: m.text ? "Edit text and effects…" : list === "video" ? "Properties and effects…" : "Volume and properties…", icon: "settings", hint: tr("Double-click"), onClick: () => p.onOpenProps(list, i, e.clientX + 12, e.clientY - 40) },
          ...(list === "video" && !m.text ? [{ label: "Add effect", icon: "wand", sub: EFFECTS.map((d) => ({ label: d.label, disabled: !!m.effects?.some((x) => x.type === d.type), onClick: () => p.onAddEffect(i, d.type) })) }] : []),
          ...(list === "video" && m.effects?.some((x) => x.type !== "text") ? [{ label: "Remove all effects", icon: "x", onClick: () => p.onList("video", i, { effects: m.effects!.filter((x) => x.type === "text") }) }] : []),
          ...(isStill(m)
            ? []
            : [
                { label: "Add volume keyframe here", icon: "volume", onClick: () => p.onList(list, i, { effects: withVolumeKey(m, srcAt(m, Math.max(m.at, Math.min(endOf(m), at)))) }) },
                { label: "Volume fades", icon: "volume", sub: PRESETS.volume.map((pr) => ({ label: pr.label, onClick: () => p.onList(list, i, { volume: m.volume ? 1 : 0, effects: [...(m.effects ?? []).filter((x) => x.type !== "volume"), { type: "volume", params: { level: { k: ((pr.make(m.start, m.end).level as { k: Key[] }).k.map((x) => [x[0], x[1] * (m.volume || 1), ...x.slice(2)])) as Key[] } } }] }) })) },
              ]),
          ...(isStill(m) ? [] : [{ label: tr("Speed ({n}%)", { n: Math.round(speedOf(m) * 100) }), icon: "clock", sub: SPEEDS.map((s) => ({ label: s === 1 ? tr("100% (normal)") : `${Math.round(s * 100)}%${s < 1 ? tr(" (slow motion)") : ""}`, checked: Math.abs(speedOf(m) - s) < 1e-6, onClick: () => p.onSpeed([{ list, i }], s) })) }]),
          ...(list === "video" && m.effects?.some((x) => x.type !== "text" && x.type !== "volume") ? [{ label: "Copy effects", icon: "wand", hint: "Ctrl+Alt+C", onClick: () => p.onCopyEffects({ list, i }) }] : []),
          ...(list === "video" && p.canPasteEffects ? [{ label: "Paste effects", icon: "wand", hint: "Ctrl+Alt+V", onClick: () => p.onPasteEffects([{ list, i }]) }] : []),
          ...(m.link ? [{ label: "Unlink from its sound/clip", icon: "link", onClick: () => p.onLink([{ list, i }], false) }] : []),
          { sep: true },
          { label: "Split here", icon: "scissors", disabled: !inside(at), onClick: () => p.onSplit(list, i, at) },
          { label: "Split at playhead", icon: "scissors", hint: "S", disabled: !inside(p.t), onClick: () => p.onSplit(list, i, p.t) },
          ...(list === "video" && !isStill(m) ? [{ label: "Detach audio", icon: "volume", disabled: m.volume === 0, onClick: () => p.onDetach(i) }] : []),
          ...(isStill(m) ? [] : [{ label: m.volume === 0 ? "Unmute" : "Mute", icon: m.volume === 0 ? "volume" : "mute", onClick: () => p.onList(list, i, { volume: m.volume === 0 ? 1 : 0 }) }]),
          { sep: true },
          { label: "Duplicate", icon: "plus", hint: "Ctrl+D", onClick: () => p.onDuplicate([{ list, i }]) },
          { label: "Copy", icon: "clip", hint: "Ctrl+C", onClick: () => p.onCopy([{ list, i }]) },
          { label: "Delete", icon: "trash", hint: "Del", danger: true, onClick: () => p.onRemove([{ list, i }]) },
          { label: "Ripple delete (close the gap)", icon: "trash", hint: "Shift+Del", danger: true, onClick: () => p.onRemove([{ list, i }], true) },
        ],
      });
    }
    const laneEl = target.closest<HTMLElement>("[data-lane]");
    const lane = laneEl?.dataset.lane;
    const laneKind: TrackKind | null = lane ? (lane[0] === "v" ? "video" : "audio") : null;
    const laneTrack = lane ? +lane.slice(1) : 0;
    const laneList: ListKey = laneKind === "video" ? "video" : "audio";
    const onLane = laneKind ? p.project[laneList].flatMap((m, i) => (m.track === laneTrack ? [{ list: laneList, i }] : [])) : [];
    // The empty stretch under the pointer on this track, from the end of what's before to the start of what's after.
    const mine = onLane.map((r) => ({ ...r, m: p.project[laneList][r.i] }));
    const gapFrom = Math.max(0, laneKind === "video" && laneTrack === 0 && at >= titleLen(p.project) ? titleLen(p.project) : 0, ...mine.filter((x) => endOf(x.m) <= at + 1e-6).map((x) => endOf(x.m)));
    const after = mine.filter((x) => x.m.at >= at - 1e-6);
    const gapTo = after.length ? Math.min(...after.map((x) => x.m.at)) : null;
    const gap = gapTo !== null && !mine.some((x) => x.m.at < at && endOf(x.m) > at) ? gapTo - gapFrom : 0;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      entries: [
        ...(gap > 0.01 ? [{ label: tr("Close this gap ({time})", { time: fmtTime(gap, true) }), icon: "chevronsLeft", onClick: () => p.onApply(after.map((x) => ({ list: laneList, i: x.i, m: { ...x.m, at: x.m.at - gap } })), []) }] : []),
        { label: "Paste here", icon: "plus", hint: "Ctrl+V", disabled: !p.canPaste, onClick: () => p.onPaste(at) },
        { label: "Add marker here", icon: "marker", onClick: () => p.onMarkers([...markers, at]) },
        { label: "Add text here", icon: "edit", onClick: () => p.onDropText(at, laneKind === "video" ? laneTrack : undefined) },
        { label: "Move playhead here", icon: "play", onClick: () => p.onSeek(at) },
        ...(laneKind ? [{ label: "Select everything on this track", icon: "checked", disabled: !onLane.length, onClick: () => p.onSelect({ items: onLane }) }] : []),
        { sep: true },
        addTrackMenu,
      ],
    });
  };

  const readDrag = (e: React.DragEvent): { kind: DragKind; path: string } | null => {
    try {
      return JSON.parse(e.dataTransfer.getData(DRAG_MIME));
    } catch {
      return null;
    }
  };
  /** The video clip under the pointer (for dropping an effect on it). */
  const clipAt = (e: React.DragEvent) => {
    const el = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-item][data-list='video']");
    return el ? +el.dataset.i! : undefined;
  };
  const dropProps = (kind: TrackKind, track: number) => {
    const lane = `${kind[0]}${track}`;
    return {
      onDragOver: (e: React.DragEvent) => {
        // Not onto a locked track: the cursor shows it can't drop there.
        if (!e.dataTransfer.types.includes(DRAG_MIME) || isLocked(p.project, kind, track)) return;
        e.preventDefault();
        const tm = timeAt(e.clientX);
        setDropAt({ lane, at: tm + snapShift([tm]), fx: dragNow?.kind === "fx" ? clipAt(e) : undefined });
      },
      onDragLeave: () => setDropAt(null),
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        const d = readDrag(e);
        const at = dropAt?.lane === lane ? dropAt.at : timeAt(e.clientX);
        setDropAt(null);
        if (!d) return;
        if (d.kind === "fx") {
          const i = clipAt(e);
          return i === undefined ? undefined : p.onAddEffect(i, d.path);
        }
        if (d.kind === "text") return p.onDropText(at, kind === "video" ? track : undefined);
        // Sounds always go to an audio track; clips dropped on an audio track bring just their sound.
        if (kind === "video" && d.kind !== "sound") p.onDropVideo(d.path, at, track);
        else p.onDropSound(d.path, at, kind === "audio" ? track : 0);
      },
    };
  };
  const dropMarker = (kind: TrackKind, track: number) =>
    dropAt?.lane === `${kind[0]}${track}` &&
    dragNow?.kind !== "fx" && (
      <span className="tl-drop" style={{ left: x(dropAt.at) }}>
        {dragNow && <span className={`tl-ghost ${kind === "audio" ? "audio" : ""}`}>{dragNow.name}</span>}
      </span>
    );

  const ticks = useMemo(() => {
    const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => s * scale >= 70) ?? 1200;
    const out: number[] = [];
    for (let s = 0; s <= seconds + 0.001; s += step) out.push(+s.toFixed(3));
    return out;
  }, [scale, seconds]);
  const vTracks = p.project.videoTracks.map((_, k) => k).reverse(); // top track first, as editors stack them
  const aTracks = p.project.audioTracks.map((_, k) => k);
  const off = (kind: TrackKind, k: number) => !!(kind === "video" && p.project.videoTracks[k]?.hidden) || trackGain(p.project, kind, k) === 0;

  /** Dragging a track's name moves the track up or down. */
  const gripProps = (kind: TrackKind, k: number) => ({
    onPointerDown: (e: React.PointerEvent) => {
      // Anywhere on the header but its buttons and volume slider; it lifts after a small move.
      if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      headPress.current = { kind, k, y: e.clientY };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const press = headPress.current;
      if (press && !trackDrag && press.kind === kind && Math.abs(e.clientY - press.y) > 4) {
        setTrackDrag({ kind, from: press.k, to: press.k, y: canvasAt(e).cy });
        hover("drag-track");
        return;
      }
      if (trackDrag?.kind !== kind) return;
      const to = laneAt(e.clientY, kind === "video" ? "v" : "a", true);
      setTrackDrag({ ...trackDrag, to: to ?? trackDrag.to, y: canvasAt(e).cy });
    },
    onPointerUp: () => {
      headPress.current = null;
      if (trackDrag && trackDrag.to !== trackDrag.from) p.onMoveTrack(trackDrag.kind, trackDrag.from, trackDrag.to);
      setTrackDrag(null);
      hover(null);
    },
  });

  /** The row being dragged lifts; the row it would land on shows a line on the side it goes. */
  const rowDrag = (kind: TrackKind, k: number) => {
    if (trackDrag?.kind !== kind) return "";
    if (trackDrag.from === k) return "lifting";
    if (trackDrag.to !== k) return "";
    // Video tracks are drawn highest first.
    return (kind === "video" ? trackDrag.to > trackDrag.from : trackDrag.to < trackDrag.from) ? "drop-above" : "drop-below";
  };
  const meter = (kind: TrackKind, k: number) => {
    const lv = levelAt(p.project, p.t, p.peaks, { kind, track: k });
    const db = lv > 1e-5 ? 20 * Math.log10(lv) : -60;
    return (
      <div className="th-meter" title={lv > 1e-5 ? `${db.toFixed(1)} dB` : tr("Silent here")}>
        <i className={lv > 1 ? "hot" : lv > 0.5 ? "warm" : ""} style={{ width: `${Math.max(0, Math.min(1, (db + 60) / 60)) * 100}%` }} />
      </div>
    );
  };

  const head = (kind: TrackKind, k: number) => {
    const track = (kind === "video" ? p.project.videoTracks : p.project.audioTracks)[k] ?? newTrack();
    const label = `${kind === "video" ? "V" : "A"}${k + 1}`;
    const dragging = trackDrag?.kind === kind && trackDrag.from === k;
    const target = trackDrag?.kind === kind && trackDrag.to === k && trackDrag.from !== k;
    return (
      <div data-head={`${kind[0]}${k}`} className={`tl-head ${kind === "video" ? "v" : "a"} ${off(kind, k) ? "off" : ""} ${dragging ? "lifting" : ""} ${target ? "drop-here" : ""}`} {...gripProps(kind, k)}>
        <div className="th-row">
          <strong className="th-grip">{label}</strong>
          {kind === "video" && (
            <button className={`th-btn ${track.hidden ? "on" : ""}`} onClick={() => p.onTrack(kind, k, { hidden: !track.hidden })} title={track.hidden ? tr("Show this track") : tr("Hide this track")} aria-pressed={!!track.hidden}>
              <Icon name={track.hidden ? "eyeOff" : "eye"} size={13} />
            </button>
          )}
          <button className={`th-btn ${track.locked ? "on lock" : ""}`} onClick={() => p.onTrack(kind, k, { locked: !track.locked })} title={track.locked ? tr("Unlock: allow edits on this track") : tr("Lock: prevent edits on this track")} aria-pressed={!!track.locked}>
            <Icon name={track.locked ? "lock" : "unlock"} size={12} />
          </button>
          <button className={`th-btn ${track.mute ? "on mute" : ""}`} onClick={() => p.onTrack(kind, k, { mute: !track.mute })} title={tr("Mute this track's sound")} aria-pressed={track.mute}>M</button>
          <button className={`th-btn ${track.solo ? "on solo" : ""}`} onClick={() => p.onTrack(kind, k, { solo: !track.solo })} title={tr("Solo: hear only soloed tracks")} aria-pressed={track.solo}>S</button>
          <button className="th-btn" onClick={(e) => trackMenu(e, kind, k)} title={tr("More")}><Icon name="more" size={13} /></button>
        </div>
        <div className="th-vol">
          <Icon name="volume" size={11} />
          <input type="range" min={0} max={2} step={0.01} value={track.volume} onChange={(e) => p.onTrack(kind, k, { volume: +e.target.value }, `track:${kind}${k}`)} onDoubleClick={() => p.onTrack(kind, k, { volume: 1 })} title={tr("{label} volume {n}% (double-click: 100%)", { label, n: Math.round(track.volume * 100) })} aria-label={tr("{label} volume", { label })} />
          <span>{Math.round(track.volume * 100)}%</span>
        </div>
        {meter(kind, k)}
      </div>
    );
  };

  const item = (list: ListKey, m: Media, i: number) => (
    <TlItem
      key={`${list}${i}`}
      list={list}
      index={i}
      item={m}
      clip={list === "video" ? p.byPath.get(m.file) : undefined}
      name={list === "video" ? itemName(m, p.nameOf) : fileName(m.file)}
      left={x(m.at)}
      width={Math.max(8, len(m) * scale)}
      scale={scale}
      selected={isSel(list, i)}
      moving={movingKeys.has(`${list}:${i}`) || (!!live?.copy && i >= p.project[list].length)}
      fxTarget={list === "video" && dropAt?.fx === i}
      missing={!!m.file && p.missing.has(m.file)}
      peaks={list === "audio" ? p.peaks.get(m.file) : undefined}
    />
  );

  const videoLane = (k: number) => (
    <div key={`v${k}`} className={`tl-row ${rowDrag("video", k)} ${p.project.videoTracks[k]?.locked ? "locked" : ""}`}>
      {head("video", k)}
      <div data-lane={`v${k}`} className={`tl-lane v ${off("video", k) ? "off" : ""} ${dropAt?.lane === `v${k}` && dragNow?.kind !== "fx" ? "drop-target" : ""} ${trackDrag?.kind === "video" && trackDrag.to === k && trackDrag.from !== k ? "drop-here" : ""}`} style={{ width: canvasW }} {...dropProps("video", k)}>
        {k === 0 && shown.title && (
          <div className="tl-title" style={{ left: x(0), width: titleLen(shown) * scale }}>
            <Icon name="edit" size={12} /> {shown.title.text || "Title"}
          </div>
        )}
        {shown.video.map((m, i) => (m.track !== k ? null : item("video", m, i)))}
        {shownBlends
          .filter((b) => shown.video[b.i].track === k)
          .map((b) => (
            <div key={`x${b.i}`} data-xfade={b.i} className={`tl-xfade ${p.sel.transition === b.i ? "on" : ""}`} style={{ left: x(b.at), width: Math.max(6, b.len * scale) }} title={tr("{name} · {n}s (the overlap). Drag either end to change it; right-click for styles.", { name: tr(transitionLabel(shown.video[b.i].transition)), n: b.len.toFixed(2) })}>
              <span className="tl-xend in" data-xmove={b.i} title={tr("Where the next clip starts: drag to change the overlap")} />
              {b.from >= 0 && <span className="tl-xend out" data-edge="end" data-list="video" data-i={b.from} title={tr("Where the clip before ends: drag to change the overlap")} />}
              {b.len * scale > 54 && <span className="tl-xlabel">{transitionLabel(shown.video[b.i].transition)} {b.len.toFixed(1)}s</span>}
            </div>
          ))}
        {dropMarker("video", k)}
        {k === 0 && !shown.video.some((v) => v.track === 0) && !shown.title && <div className="tl-empty" style={{ width: Math.min(canvasW, view) - 32 }}>{tr("Drag clips, videos or images here")}</div>}
      </div>
    </div>
  );
  const audioLane = (k: number) => (
    <div key={`a${k}`} className={`tl-row ${rowDrag("audio", k)} ${p.project.audioTracks[k]?.locked ? "locked" : ""}`}>
      {head("audio", k)}
      <div data-lane={`a${k}`} className={`tl-lane a ${off("audio", k) ? "off" : ""} ${dropAt?.lane === `a${k}` ? "drop-target" : ""} ${trackDrag?.kind === "audio" && trackDrag.to === k && trackDrag.from !== k ? "drop-here" : ""}`} style={{ width: canvasW }} {...dropProps("audio", k)}>
        {shown.audio.map((m, i) => (m.track !== k ? null : item("audio", m, i)))}
        {dropMarker("audio", k)}
        {k === 0 && !shown.audio.some((a) => a.track === 0) && <span className="tl-hint muted small" style={{ left: x(0) }}>{tr("Drag music or sounds here from the Audio tab.")}</span>}
      </div>
    </div>
  );

  const nSel = p.sel.items.length;
  return (
    <div className="timeline2" style={{ height: p.height }}>
      <div className="tl-tools">
        <div className="tl-tools-left">
          <button className="tool-btn solo-btn tools-btn" onClick={toolsMenu} title={tr("Tools: add, select, speed, effects, markers, In/Out, tracks")}><Icon name="toolbox" size={16} /></button>
          <div className="tool-group" role="group" aria-label={tr("Tools")}>
            <button className={`tool-btn ${p.tool === "select" ? "on" : ""}`} onClick={() => p.onTool("select")} title={tr("Selection (V): select, move, trim")}><Icon name="pointer" size={15} /></button>
            <button className={`tool-btn ${p.tool === "track" ? "on" : ""}`} onClick={() => p.onTool("track")} title={tr("Track select forward (A): click to select everything from there on and drag it to make room · Shift: just that track")}><Icon name="trackSel" size={15} /></button>
            <button className={`tool-btn ${p.tool === "razor" ? "on" : ""}`} onClick={() => p.onTool("razor")} title={tr("Razor (C): click a clip to cut it there")}><Icon name="scissors" size={15} /></button>
            <button className={`tool-btn ${p.tool === "slip" ? "on" : ""}`} onClick={() => p.onTool("slip")} title={tr("Slip (Y): drag a clip to change which part of it plays, without moving it")}><Icon name="slip" size={15} /></button>
            <button className={`tool-btn ${p.tool === "hand" ? "on" : ""}`} onClick={() => p.onTool("hand")} title={tr("Hand (H): drag to scroll the timeline")}><Icon name="hand" size={15} /></button>
          </div>
          <div className="tool-group">
            <button className="tool-btn" onClick={p.onUndo} disabled={!p.canUndo} title={tr("Undo (Ctrl+Z)")}><Icon name="undo" size={15} /></button>
            <button className="tool-btn" onClick={p.onRedo} disabled={!p.canRedo} title={tr("Redo (Ctrl+Y)")}><Icon name="redo" size={15} /></button>
          </div>
          <div className="tool-group">
            <button className="tool-btn" onClick={p.onSplitAtPlayhead} title={tr("Split at the playhead (S)")}><Icon name="splitAt" size={15} /></button>
            <button className="tool-btn" onClick={() => p.onRemove(p.sel.items, true)} disabled={!nSel} title={tr("Ripple delete (Shift+Del): delete and close the gap")}><Icon name="rippleDel" size={15} /></button>
            <button className="tool-btn" onClick={p.onRemoveSelected} disabled={!nSel && p.sel.transition === undefined} title={tr("Delete (Del)")}><Icon name="trash" size={15} /></button>
            <button className="tool-btn" onClick={p.onToggleMarker} title={tr("Add or remove a marker at the playhead (M)")}><Icon name="marker" size={15} /></button>
          </div>
          <button className={`tool-btn solo-btn ${p.snapping ? "on" : ""}`} onClick={() => p.onSnapping(!p.snapping)} aria-pressed={p.snapping} title={tr("Snapping: edges stick to other clips and the playhead")}><Icon name="magnet" size={15} /></button>
          <button className={`tool-btn solo-btn ${p.linked ? "on" : ""}`} onClick={() => p.onLinked(!p.linked)} aria-pressed={p.linked} title={tr("Linked selection: a clip and its detached sound move, trim and split together")}><Icon name="link" size={15} /></button>
          {nSel > 1 && <span className="sel-count">{tr("{n} selected", { n: nSel })}</span>}
        </div>
        <div className="transport" role="group" aria-label={tr("Playback")}>
          <button className="tool-btn" onClick={() => p.onSeek(0)} title={tr("Go to start (Home)")}><Icon name="stepBack" size={14} /></button>
          <button className="tool-btn" onClick={() => p.onJumpEdit(-1)} title={tr("Previous edit (↑)")}><Icon name="chevronsLeft" size={15} /></button>
          <button className="tool-btn" onClick={() => p.onSeek(p.t - FRAME)} title={tr("Back one frame (←)")}><Icon name="back" size={15} /></button>
          <button className="tool-btn play" onClick={p.onPlay} disabled={!p.project.video.length} title={tr("Play / pause (Space)")}><Icon name={p.playing ? "pause" : "play"} size={16} /></button>
          <button className="tool-btn" onClick={() => p.onSeek(p.t + FRAME)} title={tr("Forward one frame (→)")}><Icon name="chevronRight" size={15} /></button>
          <button className="tool-btn" onClick={() => p.onJumpEdit(1)} title={tr("Next edit (↓)")}><Icon name="chevronsRight" size={15} /></button>
          <button className="tool-btn" onClick={() => p.onSeek(p.total)} title={tr("Go to end (End)")}><Icon name="stepFwd" size={14} /></button>
          <span className="timecode">{fmtTime(p.t, true)} <span className="muted">/ {fmtTime(p.total, true)}</span></span>
        </div>
        <div className="tl-tools-right">
          <button className="icon-btn" onClick={() => zoomBy(1 / 1.4)} title={tr("Zoom out (Ctrl + scroll)")}><Icon name="winMin" size={14} /></button>
          <button className="btn ghost small" onClick={fit} title={tr("Fit the whole edit")}>{tr("Fit")}</button>
          <button className="icon-btn" onClick={() => zoomBy(1.4)} title={tr("Zoom in (Ctrl + scroll)")}><Icon name="plus" size={14} /></button>
        </div>
      </div>
      <div
        className={`tl-scroll tool-${p.tool} ${live && !live.copy && gesture.current?.kind === "move" ? "dragging" : ""} ${live?.copy ? "copying" : ""} ${panning ? "panning" : ""} ${trackDrag ? "track-drag" : ""}`}
        ref={scroller}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => {
          setRazorAt(null);
          if (!gesture.current) hover(null);
        }}
        onMouseDown={(e) => e.button === 1 && e.preventDefault()}
        onContextMenu={openMenu}
      >
        <div className="tl-grid" style={{ width: HEAD_W + canvasW }}>
          <div className="tl-row tl-ruler-row">
            <div className="tl-corner" />
            <div className="tl-ruler" style={{ width: canvasW }}>
              {ticks.map((s) => (
                <span key={s} style={{ left: x(s) }}>{fmtTime(s)}</span>
              ))}
              {p.range && <span className="tl-range" style={{ left: x(p.range[0]), width: (p.range[1] - p.range[0]) * scale }} title={tr("In {from} → Out {to} · Export can export just this part", { from: fmtTime(p.range[0], true), to: fmtTime(p.range[1], true) })} />}
              {markers.map((m, idx) => (
                <span key={idx} data-marker={idx} className="tl-marker" style={{ left: x(liveMarker?.idx === idx ? liveMarker.t : m) }} title={tr("Marker at {time} · drag to move · right-click to delete", { time: fmtTime(m, true) })} />
              ))}
              <span className="tl-grip" style={{ left: x(p.t) }} />
            </div>
          </div>
          {vTracks.map(videoLane)}
          <div className="tl-row tl-divider-row">
            <div className="tl-corner" />
            <div className="tl-divider" style={{ width: canvasW }} />
          </div>
          {aTracks.map(audioLane)}
          {p.tool === "razor" && razorAt !== null && <div className="tl-razor" style={{ left: HEAD_W + x(razorAt) }} />}
          {p.range && <i className="tl-range-shade" style={{ left: HEAD_W + x(p.range[0]), width: (p.range[1] - p.range[0]) * scale }} />}
          {markers.map((m, idx) => (
            <i key={idx} className="tl-marker-line" style={{ left: HEAD_W + x(liveMarker?.idx === idx ? liveMarker.t : m) }} />
          ))}
          <div className="tl-playhead" style={{ left: HEAD_W + x(p.t) }} />
          {trackDrag?.y !== undefined && trackDrag.to !== trackDrag.from && (
            <div className="tl-track-chip" style={{ top: trackDrag.y - 12 }}>
              {trackDrag.kind === "video" ? "V" : "A"}
              {trackDrag.from + 1} → {trackDrag.kind === "video" ? "V" : "A"}
              {trackDrag.to + 1}
            </div>
          )}
          {marquee && <div className="tl-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.w, height: marquee.h }} />}
        </div>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** Adds a volume keyframe at source time `src` (keeping the volume there). */
function withVolumeKey(m: Media, src: number): Effect[] {
  const fx = m.effects ?? [];
  const vol = fx.find((e) => e.type === "volume");
  if (!vol) return [...fx, { type: "volume", params: { level: { k: [[src, 1]] } } }];
  const level = vol.params.level ?? 1;
  const keyed: Param = typeof level === "number" ? { k: [[src, level]] } : setValue(level, src, valueAt(level, src));
  return fx.map((e) => (e === vol ? { ...e, params: { ...e.params, level: keyed } } : e));
}

type Hint = [keys: string, what: string][];
/** The hint bar's text for what's under the pointer, the drag going on, or what's selected. */
const HINTS: Record<string, Hint> = {
  razor: [[mark("Click a clip"), mark("cut it there")], [mark("Esc / V"), mark("back to the selection tool")]],
  "tool-track": [[mark("Click"), mark("select everything from there on, on every track")], [mark("Shift+click"), mark("just this track")], [mark("Drag"), mark("move it all to make room")], [mark("Esc"), mark("selection tool")]],
  "tool-slip": [[mark("Drag a clip"), mark("change which part of it plays; it stays in place")], [mark("Esc"), mark("selection tool")]],
  "tool-hand": [[mark("Drag"), mark("scroll the timeline any way")], [mark("Esc"), mark("selection tool")]],
  marker: [[mark("Drag"), mark("move the marker")], [mark("Click"), mark("go there")], [mark("Right-click"), mark("delete")], [mark("↑ / ↓"), mark("jump between markers and edits")]],
  "drag-marker": [[mark("Release"), mark("put the marker here (snaps to clip edges)")]],
  "drag-slip": [[mark("Sideways"), mark("slide the clip's content under it")], [mark("Release"), mark("keep it")]],
  head: [[mark("Drag"), mark("move the track up or down")], [mark("Right-click"), mark("track options")], [mark("M / S"), mark("mute, solo")]],
  key: [[mark("Drag sideways"), mark("move the keyframe")], [mark("Drag up/down"), mark("change the volume there (on the volume line)")], [mark("Right-click"), mark("smooth or linear")], [mark("Double-click"), mark("edit keyframes")]],
  "xfade": [[mark("Right-click"), mark("transition styles")], [mark("Drag either end"), mark("make it longer or shorter")], [mark("Del"), mark("remove it (cut instead)")]],
  "xfade-edge": [[mark("Drag"), mark("change how long the two clips overlap (the transition's length)")]],
  edge: [[mark("Drag"), mark("trim")], [mark("Ctrl+drag"), mark("trim and keep the clips after it attached")]],
  fx: [[mark("Click"), mark("edit this clip's effects and keyframes")]],
  item: [[mark("Double-click"), mark("volume, effects, keyframes")], [mark("Drag"), mark("move (also to another track)")], [mark("Alt+drag"), mark("copy")], [mark("Shift+click"), mark("select more")], [mark("Right-click"), mark("more")]],
  sound: [[mark("Double-click"), mark("volume and fades")], [mark("Drag"), mark("move")], [mark("Right-click"), mark("fades, volume keyframes")], [mark("Alt+drag"), mark("copy")]],
  ruler: [[mark("Click or drag"), mark("move the playhead")]],
  empty: [[mark("Drag"), mark("select with a box")], [mark("Click"), mark("move the playhead")], [mark("Right-click"), mark("close a gap, paste, add text")], [mark("Middle mouse"), mark("pan")], [mark("Ctrl+scroll"), mark("zoom")]],
  "frame-text": [[mark("Drag"), mark("place the text (snaps to the guides)")], [mark("Alt+drag"), mark("place it freely")], [mark("Guides"), mark("thirds, grids, safe margins")]],
  "drag-move": [[mark("Release"), mark("drop it here")], [mark("Hold over another track"), mark("move it there")], [mark("Snap"), mark("edges stick to clips and the playhead")]],
  "drag-group": [[mark("Release"), mark("drop them here")], [mark("Up / down"), mark("they change tracks together")]],
  "drag-copy": [[mark("Release"), mark("drop a copy here (the original stays)")]],
  "drag-trim": [[mark("Release"), mark("set the new edge")], [mark("Snap"), mark("edges stick to clips and the playhead")]],
  "drag-ripple": [[mark("Release"), mark("trim; the clips after it move with the edge")]],
  "drag-box": [[mark("Release"), mark("select everything the box touches")], [mark("Shift"), mark("add to what's selected")]],
  "drag-key": [[mark("Release"), mark("drop the keyframe here (it snaps to the playhead)")]],
  "drag-key-volume": [[mark("Up / down"), mark("louder or quieter")], [mark("Sideways"), mark("move it in time")]],
  "drag-track": [[mark("Release"), mark("put the track here (its clips go with it)")]],
};

function HintBar({ hover, tool, sel, project }: { hover: string | null; tool: Tool; sel: Selection; project: Project }) {
  let hint: Hint;
  let label: string;
  if (hover && HINTS[hover]) {
    hint = HINTS[hover];
    label = hover.startsWith("drag") ? mark("Dragging") : tool === "razor" ? mark("Razor") : mark("Here");
  } else if (tool === "razor") {
    [hint, label] = [HINTS.razor, mark("Razor")];
  } else if (sel.items.length > 1) {
    [hint, label] = [[[mark("Drag"), mark("move them together, also to other tracks")], [mark("Ctrl+D"), mark("duplicate")], [mark("Ctrl+C"), mark("copy")], [mark("Del"), mark("delete")], [mark("Shift+Del"), mark("delete and close the gaps")], [mark("Right-click"), mark("mute all, add an effect to all")]], tr("{n} selected", { n: sel.items.length })];
  } else if (sel.items.length === 1) {
    const r = sel.items[0];
    const m = project[r.list][r.i] as VideoItem | undefined;
    label = m?.text ? mark("Text") : r.list === "audio" ? mark("Sound") : mark("Clip");
    hint = m?.text
      ? [[mark("Drag it on the video"), mark("place it")], [mark("Double-click"), mark("edit the text, size, color")], [mark("Presets"), mark("fade or slide it in")]]
      : [["Double-click", r.list === "audio" ? mark("volume and fades") : mark("volume, effects, keyframes")], [mark("S"), mark("split at the playhead")], [mark("Ctrl+D"), mark("duplicate")], [mark("Del"), mark("delete")], [mark("Alt+drag"), mark("copy")]];
  } else if (sel.transition !== undefined) {
    [hint, label] = [HINTS.xfade, mark("Transition")];
  } else if (!project.video.length && !project.audio.length) {
    [hint, label] = [[[mark("Drag from the left"), mark("clips, sounds, text and effects onto the timeline")], [mark("Auto-edit"), mark("let Klipno make a first cut")]], mark("Start")];
  } else {
    [hint, label] = [[[mark("Click"), mark("select")], [mark("Double-click a clip"), mark("volume, effects, keyframes")], [mark("Space"), mark("play")], [mark("Right-click"), mark("anything for more")], [mark("Ctrl+S"), mark("save")]], mark("Tips")];
  }
  return (
    <footer className="hint-bar" aria-live="polite">
      <span className="hint-label">{tr(label)}</span>
      {hint.map(([k, what]) => (
        <span key={k} className="hint">
          <kbd>{tr(k)}</kbd> {tr(what)}
        </span>
      ))}
    </footer>
  );
}

function useThumb(path: string, clip?: Clip, skip?: boolean) {
  const [thumb, setThumb] = useState<string | null>(isImage(path) ? path : null);
  useEffect(() => {
    if (skip || !path) return;
    if (isImage(path)) return setThumb(path);
    (clip ? cachedClipMeta(clip) : api.clipMeta(path)).then((m) => setThumb(m.thumb), () => {});
  }, [clip, path, skip]);
  return skip ? null : thumb;
}

function TlItem({ list, index, item, clip, name, left, width, scale, selected, moving, fxTarget, missing, peaks }: { list: ListKey; index: number; item: Media; clip?: Clip; name: string; left: number; width: number; scale: number; selected: boolean; moving: boolean; fxTarget?: boolean; missing?: boolean; peaks?: number[] }) {
  const v = item as VideoItem;
  // The used part of the sound as one bar every ~3 px (one path, so long songs stay cheap).
  const barCount = Math.max(1, Math.floor(width / 3));
  const wave = useMemo(() => {
    const part = peaks?.slice(Math.floor(item.start * PEAK_RATE), Math.ceil(item.end * PEAK_RATE)) ?? [];
    const bars = waveBars(part, Math.min(barCount, part.length));
    return bars.length ? { n: bars.length, d: bars.map((b, k) => `M${k + 0.5} ${50 - b * 48}V${50 + b * 48}`).join("") } : null;
  }, [peaks, item.start, item.end, barCount]);
  const thumb = useThumb(item.file, clip, list === "audio" || !!v.text);
  const fx = (v.effects ?? []).filter((e) => e.type !== "text").length;
  const keys = keyTimes(item);
  const sp = speedOf(item);
  const vol = item.effects?.find((e) => e.type === "volume")?.params.level;
  // The volume line, like a rubber band: top of the clip = 200%, middle = 100%, bottom = silent.
  const env = vol && typeof vol !== "number" && vol.k.length ? [[item.start, valueAt(vol, item.start)], ...vol.k.filter(([kt]) => kt > item.start && kt < item.end), [item.end, valueAt(vol, item.end)]] : null;
  return (
    <div
      data-item
      data-list={list}
      data-i={index}
      className={`${list === "video" ? "tl-item" : "tl-sound"} ${v.text ? "text" : ""} ${selected ? "selected" : ""} ${moving ? "dragged" : ""} ${isImage(item.file) ? "image" : ""} ${item.volume === 0 ? "muted" : ""} ${fxTarget ? "fx-target" : ""} ${missing ? "missing" : ""}`}
      style={{ left, width, backgroundImage: thumb ? `url("${fileUrl(thumb)}")` : undefined }}
      title={missing ? tr("{name}: the file is missing (moved or deleted). Right-click to find it.", { name }) : tr("{name} · {time} · double-click for volume and effects", { name, time: fmtTime(len(item), true) })}
    >
      {wave && (
        <svg className="tl-wave" viewBox={`0 0 ${wave.n} 100`} preserveAspectRatio="none" aria-hidden>
          <path d={wave.d} />
        </svg>
      )}
      <span className="tl-label">
        {list === "audio" && <Icon name={item.volume === 0 ? "mute" : "volume"} size={11} />}
        {v.text && <Icon name="edit" size={11} />} {name} · {fmtTime(len(item))}
      </span>
      <span className="tl-badges">
        {sp !== 1 && <span className="tl-badge" title={tr("Speed {n}%", { n: Math.round(sp * 100) })}>{Math.round(sp * 100)}%</span>}
        {item.link && <span className="tl-badge link" title={tr("Linked: moves and trims with its clip/sound")}><Icon name="link" size={10} /></span>}
        {fx > 0 && <span className="tl-fx" title={tr("Effects: click to edit")}>fx{fx > 1 ? ` ${fx}` : ""}</span>}
      </span>
      {list === "video" && item.volume === 0 && !isStill(item) && <span className="tl-muted"><Icon name="mute" size={11} /></span>}
      {env && (
        <svg className="tl-env" viewBox={`0 0 ${Math.max(1, width)} 100`} preserveAspectRatio="none" aria-hidden>
          <polyline points={env.map(([kt, lv]) => `${(((kt - item.start) / sp) * scale).toFixed(1)},${(100 - (lv / 2) * 100).toFixed(1)}`).join(" ")} />
        </svg>
      )}
      {keys.map((kt) => {
        const px = ((kt - item.start) / sp) * scale;
        const lv = env ? valueAt(vol!, kt) : null;
        const onVol = !!env && (vol as { k: Key[] }).k.some(([x]) => nearKey(x, kt));
        return px >= 0 && px <= width ? <i key={kt} className={`tl-key ${isEased(item.effects ?? [], kt) ? "eased" : ""} ${onVol ? "vol" : ""}`} data-kt={kt} style={{ left: px, ...(onVol && lv !== null ? { top: `calc(${100 - (lv / 2) * 100}% - 5px)`, bottom: "auto" } : {}) }} /> : null;
      })}
      <span className="tl-edge left" data-edge="start" data-list={list} data-i={index} />
      <span className="tl-edge right" data-edge="end" data-list={list} data-i={index} />
    </div>
  );
}

// ---------------------------------------------------------------- auto montage

/** A pickable clip in Auto-edit: thumbnail (loaded once it scrolls into view), title and time. */
const AutoClip = memo(function AutoClip({ clip, on, onToggle }: { clip: Clip; on: boolean; onToggle: (path: string) => void }) {
  const root = useRef<HTMLLabelElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = root.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setSeen(true), { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  const thumb = useThumb(clip.path, clip, !seen);
  return (
    <label ref={root} className={`auto-clip ${on ? "on" : ""}`} title={clipTitle(clip)}>
      <div className="auto-clip-thumb">
        {thumb ? <img src={fileUrl(thumb)} alt="" draggable={false} /> : <span className="thumb-skeleton" />}
        <input type="checkbox" checked={on} onChange={() => onToggle(clip.path)} />
      </div>
      <span>{clipTitle(clip)}</span>
      <small>{new Date(clip.modified).toLocaleString(lang(), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
    </label>
  );
});

function AutoMontage(props: {
  initial: string[];
  clips: Clip[] | null;
  sounds: LibraryFile[] | null;
  hasEdit: boolean;
  onSoundsChanged: () => void;
  onClose: () => void;
  /** An auto montage's sequence (the editor places it with `migrate`), as a new edit or over the current one. False if it didn't go through. */
  onCreated: (p: unknown, mode: "new" | "replace") => Promise<boolean>;
  toasts: ToastApi;
}) {
  const confirm = useConfirm();
  /** The keep-or-replace question is open: Esc belongs to it, not to this dialog. */
  const asking = useRef(false);
  const [picked, setPicked] = useState<string[]>(() => {
    if (props.initial.length) return props.initial;
    const start = new Date().setHours(0, 0, 0, 0);
    return (props.clips ?? []).filter((c) => c.modified >= start).map((c) => c.path);
  });
  const [source, setSource] = useState<"today" | "favorites" | "all">(props.initial.length ? "all" : "today");
  const [music, setMusic] = useState("");
  const [songQuery, setSongQuery] = useState("");
  const [pace, setPace] = useState(0);
  const [withTitle, setWithTitle] = useState(false);
  const [title, setTitle] = useState(() => tr("Highlights"));
  const [subtitle, setSubtitle] = useState(() => new Date().toLocaleDateString(lang(), { weekday: "long", month: "long", day: "numeric" }));
  const [gameAudio, setGameAudio] = useState(true);
  const [busy, setBusy] = useState<{ pct: number; label: string } | null>(null);
  /** Which step is showing: 0 clips, 1 music, 2 style. */
  const [step, setStep] = useState(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => () => audio.current?.pause(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy && !asking.current) {
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const [game, setGame] = useState("*");
  const [clipQuery, setClipQuery] = useState("");
  const games = useMemo(() => {
    const counts = new Map<string, number>();
    props.clips?.forEach((c) => counts.set(c.folder, (counts.get(c.folder) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [props.clips]);
  const shown = useMemo(() => {
    const start = new Date().setHours(0, 0, 0, 0);
    const q = clipQuery.trim().toLowerCase();
    return (props.clips ?? [])
      .filter((c) => (source === "today" ? c.modified >= start : source === "favorites" ? c.favorite : true) && (game === "*" || c.folder === game) && (!q || c.name.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q)))
      .sort((a, b) => b.modified - a.modified);
  }, [props.clips, source, game, clipQuery]);
  // Thousands of clips: draw a page at a time as you scroll, and look picks up in a Set.
  const paged = usePaged(shown, 60, `${source}|${game}|${clipQuery}`);
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const toggle = useCallback((path: string) => setPicked((p) => (p.includes(path) ? p.filter((x) => x !== path) : [...p, path])), []);
  const songs = (props.sounds ?? []).filter((s) => !songQuery.trim() || s.name.toLowerCase().includes(songQuery.trim().toLowerCase()));

  const preview = (s: LibraryFile) => {
    const a = audio.current;
    if (!a) return;
    if (playing === s.path) {
      a.pause();
      return setPlaying(null);
    }
    a.src = fileUrl(s.path);
    a.play().then(() => setPlaying(s.path), () => setPlaying(null));
  };
  const importSong = async () => {
    const [p] = await importSounds(props.toasts, props.onSoundsChanged);
    if (p) setMusic(p);
  };
  const create = async () => {
    let mode: "new" | "replace" = "replace";
    if (props.hasEdit) {
      asking.current = true;
      const c = await confirm({ title: tr("Keep your current edit?"), body: tr("Save it and put the montage in a new edit, or replace what's on the timeline (you can undo that)."), confirmLabel: tr("Save and start new"), altLabel: tr("Replace this edit") });
      asking.current = false;
      if (!c) return;
      mode = c === true ? "new" : "replace";
    }
    audio.current?.pause();
    setPlaying(null);
    setBusy({ pct: 0, label: mark("Starting…") });
    const un = await listen<{ pct: number; label: string }>("edit-progress", (e) => setBusy(e.payload));
    try {
      const when = new Map(props.clips?.map((c) => [c.path, c.modified]));
      const time = (p: string) => when.get(p) ?? 0;
      const ordered = [...picked].sort((a, b) => time(a) - time(b));
      const p = await api.autoMontage({ clips: ordered, music, beatsPerClip: pace, gameAudio, title: withTitle ? { text: title, subtitle, duration: 0 } : null, accent: "" });
      if (!(await props.onCreated(p, mode))) setBusy(null);
    } catch (e) {
      props.toasts.push({ kind: "error", title: tr("Couldn't make the montage"), body: errText(e) });
      setBusy(null);
    } finally {
      un();
    }
  };

  const STEPS = [mark("Clips"), mark("Music"), mark("Style")];
  const canNext = step > 0 || picked.length >= 2;
  const goTo = (k: number) => {
    // Leaving the music step stops the preview.
    if (k !== 1) {
      audio.current?.pause();
      setPlaying(null);
    }
    setStep(k);
  };
  const song = props.sounds?.find((x) => x.path === music);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && props.onClose()}>
      <div className="modal automontage" role="dialog" aria-labelledby="auto-title">
        <audio ref={audio} onEnded={() => setPlaying(null)} />
        <div className="trimmer-head">
          <div>
            <h2 id="auto-title">{tr("Auto-edit")}</h2>
            <p className="muted small">{music ? tr("Klipno picks the best moment of each clip and cuts them on the beat of your song. Everything stays editable on the timeline.") : tr("Klipno picks the best moment of each clip. Everything stays editable on the timeline.")}</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} disabled={!!busy} aria-label={tr("Close")}><Icon name="x" size={18} /></button>
        </div>
        <ol className="auto-steps">
          {STEPS.map((label, k) => (
            <li key={label}>
              {/* Steps you've reached are clickable; later ones need the clips picked first. */}
              <button className={`${k === step ? "on" : ""} ${k < step ? "done" : ""}`} onClick={() => goTo(k)} disabled={!!busy || (k > 0 && picked.length < 2)} aria-current={k === step ? "step" : undefined}>
                <span className="auto-step-n">{k < step ? <Icon name="check" size={12} /> : k + 1}</span> {tr(label)}
              </button>
            </li>
          ))}
        </ol>

        <section className="auto-step">
          {step === 0 && (
            <>
              <div className="insp-row">
                <h4>{tr("Pick the clips to use")} ({picked.length})</h4>
                <div className="seg">
                  {(["today", "favorites", "all"] as const).map((s) => (
                    <button key={s} className={source === s ? "on" : ""} onClick={() => setSource(s)}>{s === "today" ? tr("Today") : s === "favorites" ? tr("Favorites") : tr("All")}</button>
                  ))}
                </div>
              </div>
              <div className="row">
                <label className="search bin-search grow">
                  <Icon name="search" />
                  <input placeholder={tr("Search clips or games")} value={clipQuery} onChange={(e) => setClipQuery(e.target.value)} />
                </label>
                {games.length > 1 && (
                  <Select value={game} onChange={(e) => setGame(e.target.value)} className={game !== "*" ? "active" : ""} aria-label={tr("Game")}>
                    <option value="*">{tr("All games")}</option>
                    {games.map(([f, n]) => (
                      <option key={f} value={f}>{(f || tr("Unsorted")) + ` (${n})`}</option>
                    ))}
                  </Select>
                )}
              </div>
              <div className="row">
                <button className="btn ghost small" onClick={() => setPicked((p) => [...new Set([...p, ...shown.map((c) => c.path)])])} disabled={!shown.length}>{tr("Select all ({n})", { n: shown.length })}</button>
                <button className="btn ghost small" onClick={() => setPicked([])} disabled={!picked.length}>{tr("Clear")}</button>
              </div>
              <div className="auto-clips">
                {!shown.length && <span className="muted small">{tr("No clips here.")}</span>}
                {paged.shown.map((c) => <AutoClip key={c.path} clip={c} on={pickedSet.has(c.path)} onToggle={toggle} />)}
                {paged.more && <div ref={paged.sentinel} className="load-more" />}
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <div className="insp-row">
                <h4>{tr("Pick a song")}</h4>
                <div className="row">
                  <button className="btn small" onClick={importSong} title={tr("Copy sound files into Klipno")}><Icon name="plus" size={14} /> {tr("Import")}</button>
                  <button className="btn small" onClick={() => addSoundFolder(props.toasts, props.onSoundsChanged)} title={tr("Use a folder of music or sound effects (it's read, never changed)")}><Icon name="folder" size={14} /> {tr("Add folder")}</button>
                </div>
              </div>
              <label className="search bin-search">
                <Icon name="search" />
                <input placeholder={tr("Search your sounds")} value={songQuery} onChange={(e) => setSongQuery(e.target.value)} />
              </label>
              <div className="tracks">
                <div className={`track ${music === "" ? "on" : ""}`}>
                  <span className="icon-btn" aria-hidden><Icon name="mute" /></span>
                  <button className="track-pick" onClick={() => setMusic("")} aria-pressed={music === ""}>
                    <strong>{tr("No music")}</strong>
                    <small>{tr("Clips keep their own sound")}</small>
                  </button>
                </div>
                {songs.map((s) => (
                  <div key={s.path} className={`track ${music === s.path ? "on" : ""}`}>
                    <button className="icon-btn" onClick={() => preview(s)} aria-label={playing === s.path ? tr("Stop preview") : tr("Preview")}><Icon name={playing === s.path ? "pause" : "play"} /></button>
                    <button className="track-pick" onClick={() => setMusic(s.path)} aria-pressed={music === s.path}>
                      <strong>{s.name}</strong>
                      <small>{s.folder === "Imported" ? tr("Imported") : s.folder}</small>
                    </button>
                  </div>
                ))}
                {props.sounds?.length === 0 && <span className="muted small">{tr("No sounds yet. Import files or add a folder of music and sound effects.")}</span>}
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h4>{tr("Choose the style")}</h4>
              <div className="insp-row">
                <span className="muted small">{tr("Pace")}</span>
                <div className="seg">
                  {[[0, mark("Auto")], [2, mark("Fast")], [4, mark("Normal")], [8, mark("Chill")]].map(([v, l]) => (
                    <button key={v} className={pace === v ? "on" : ""} onClick={() => setPace(v as number)}>{tr(l as string)}</button>
                  ))}
                </div>
              </div>
              <div className="insp-row">
                <span className="muted small">{tr("Title card")}</span>
                <button role="switch" aria-checked={withTitle} className={`toggle ${withTitle ? "on" : ""}`} onClick={() => setWithTitle(!withTitle)}><span /></button>
              </div>
              {withTitle && (
                <div className="row">
                  <input className="grow" value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} placeholder={tr("Title")} />
                  <input className="grow" value={subtitle} maxLength={80} onChange={(e) => setSubtitle(e.target.value)} placeholder={tr("Subtitle")} />
                </div>
              )}
              {music && (
                <div className="insp-row">
                  <span className="muted small">{tr("Keep clip sound under the music")}</span>
                  <button role="switch" aria-checked={gameAudio} className={`toggle ${gameAudio ? "on" : ""}`} onClick={() => setGameAudio(!gameAudio)}><span /></button>
                </div>
              )}
              <dl className="confirm-details auto-summary">
                <div>
                  <dt>{tr("Clips")}</dt>
                  <dd>{picked.length}</dd>
                </div>
                <div>
                  <dt>{tr("Music")}</dt>
                  <dd>{song ? song.name : tr("No music")}</dd>
                </div>
              </dl>
            </>
          )}
        </section>

        <div className="modal-actions">
          {busy ? (
            <div className="progress grow">
              <div style={{ width: `${Math.round(busy.pct * 100)}%` }} />
              {/* Stage names come from montage.rs `progress()`. */}
              <span>{tr(busy.label)}</span>
            </div>
          ) : (
            <>
              <button className="btn ghost" onClick={props.onClose}>{tr("Cancel")}</button>
              <div className="spacer" />
              {step > 0 && <button className="btn" onClick={() => goTo(step - 1)}><Icon name="back" size={14} /> {tr("Back")}</button>}
              {step < STEPS.length - 1 ? (
                <button className="btn primary" onClick={() => goTo(step + 1)} disabled={!canNext}>{canNext ? tr("Next") : tr("Pick at least 2 clips")} <Icon name="chevronRight" size={14} /></button>
              ) : (
                <button className="btn primary" onClick={create} disabled={picked.length < 2}><Icon name="wand" /> {tr("Generate")}</button>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
