import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api, cachedClipMeta, Clip, ClipMeta, clipTitle, errText, fileUrl, fmtTime, LibraryFile, MONTAGE_FOLDER } from "../lib/api";
import { AudioItem, emptyProject, frameAt, IMAGE_SECONDS, isImage, Item, layout, migrate, move, Project, Slot, split, splitAudio, TRANSITIONS, transitionStyles } from "../lib/project";
import { Icon } from "../components/Icon";
import { useConfirm } from "../components/Confirm";
import type { ToastApi } from "../components/Toasts";

const STORE_KEY = "klipno.editProject";
const NAME_KEY = "klipno.editName";
const MAX_HISTORY = 80;
/** Drag payload from the library: JSON { kind, path }. */
const DRAG_MIME = "application/x-klipno-media";
const AUDIO_EXTS = ["mp3", "ogg", "opus", "wav", "flac", "m4a", "aac"];
const MEDIA_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "mp4", "mov", "webm", "mkv"];
const QUICK_TRANSITIONS = ["cut", "fade", "fadeblack", "slideleft", "zoomin", "circleopen", "wipeleft"];

type DragKind = "clip" | "media" | "sound";
type Selection = { kind: "video"; i: number } | { kind: "audio"; i: number } | { kind: "transition"; i: number } | null;

interface Props {
  /** Open "Auto montage" with these clips (from Home or a Library selection). */
  autoClips?: string[];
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
    /* storage unavailable: the edit just isn't kept between sessions */
  }
}
const fileName = (p: string) => p.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "") ?? p;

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

/** The Edit tab: a timeline video editor, with "Auto montage" to build an edit for you. */
export default function Studio({ autoClips, version, onExported, toasts }: Props) {
  const confirm = useConfirm();

  // ---- project + undo history
  const [hist, setHist] = useState(() => ({ past: [] as Project[], present: load<Project>(STORE_KEY, emptyProject(), (s) => migrate(JSON.parse(s))), future: [] as Project[] }));
  const project = hist.present;
  const commit = useCallback((next: Project | ((p: Project) => Project)) => {
    setHist((h) => {
      const n = typeof next === "function" ? next(h.present) : next;
      return n === h.present ? h : { past: [...h.past, h.present].slice(-MAX_HISTORY), present: n, future: [] };
    });
  }, []);
  const undo = () => setHist((h) => (h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] } : h));
  const redo = () => setHist((h) => (h.future.length ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) } : h));
  useEffect(() => save(STORE_KEY, JSON.stringify(project)), [project]);
  const [name, setName] = useState(() => load(NAME_KEY, "My edit", (s) => s));
  useEffect(() => save(NAME_KEY, name), [name]);

  // ---- library
  const [clips, setClips] = useState<Clip[] | null>(null);
  useEffect(() => {
    api.listClips().then((all) => setClips(all.filter((c) => c.folder !== MONTAGE_FOLDER))).catch((e) => toasts.push({ kind: "error", title: "Couldn't list clips", body: errText(e) }));
  }, [version, toasts]);
  const byPath = useMemo(() => new Map((clips ?? []).map((c) => [c.path, c])), [clips]);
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
  const { titleLen, slots, total } = useMemo(() => layout(project), [project]);
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sel, setSel] = useState<Selection>(null);
  const tRef = useRef(0);
  tRef.current = t;
  useEffect(() => {
    if (t > total) setT(total);
  }, [total, t]);
  useEffect(() => {
    // Drop a selection whose item no longer exists.
    if (sel?.kind === "video" && sel.i >= project.items.length) setSel(null);
    if (sel?.kind === "audio" && sel.i >= project.audio.length) setSel(null);
    if (sel?.kind === "transition" && sel.i >= project.items.length) setSel(null);
  }, [project, sel]);
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const next = tRef.current + (now - last) / 1000;
      last = now;
      if (next >= total) {
        setT(total);
        setPlaying(false);
        return;
      }
      setT(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, total]);
  const togglePlay = () => {
    if (!project.items.length) return;
    if (!playing && t >= total - 0.05) setT(0);
    setPlaying(!playing);
  };
  const seek = (x: number) => {
    setPlaying(false);
    setT(Math.max(0, Math.min(total, x)));
  };
  /** While a clip edge is pulled, the preview shows that frame. */
  const [scrubFrame, setScrubFrame] = useState<{ i: number; source: number } | null>(null);

  // ---- editing
  const updateItem = (i: number, patch: Partial<Item>) => commit((p) => ({ ...p, items: p.items.map((it, k) => (k === i ? { ...it, ...patch } : it)) }));
  const updateAudio = (i: number, patch: Partial<AudioItem>) => commit((p) => ({ ...p, audio: p.audio.map((a, k) => (k === i ? { ...a, ...patch } : a)) }));
  const insertMedia = async (path: string, index: number) => {
    try {
      const d = await mediaDuration(path);
      const end = d === Infinity ? IMAGE_SECONDS : d;
      commit((p) => {
        const items = [...p.items];
        items.splice(Math.max(0, Math.min(items.length, index)), 0, { clip: path, start: 0, end, volume: 1, transition: "fade" });
        return { ...p, items };
      });
      setSel({ kind: "video", i: Math.max(0, Math.min(project.items.length, index)) });
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't add that", body: errText(e) });
    }
  };
  const insertSound = async (path: string, at: number) => {
    try {
      const d = await mediaDuration(path);
      commit((p) => ({ ...p, audio: [...p.audio, { file: path, at: Math.max(0, at), start: 0, end: d, volume: 1 }] }));
      setSel({ kind: "audio", i: project.audio.length });
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't add that sound", body: errText(e) });
    }
  };
  const removeSelected = () => {
    if (!sel) return;
    if (sel.kind === "video") commit((p) => ({ ...p, items: p.items.filter((_, k) => k !== sel.i) }));
    else if (sel.kind === "audio") commit((p) => ({ ...p, audio: p.audio.filter((_, k) => k !== sel.i) }));
    else updateItem(sel.i, { transition: "cut", transitionDuration: null });
    if (sel.kind !== "transition") setSel(null);
  };
  const duplicateItem = (i: number) => {
    commit((p) => ({ ...p, items: [...p.items.slice(0, i + 1), { ...p.items[i], transition: "cut", transitionDuration: null }, ...p.items.slice(i + 1)] }));
    setSel({ kind: "video", i: i + 1 });
  };
  const duplicateAudio = (i: number) => {
    commit((p) => {
      const a = p.audio[i];
      return { ...p, audio: [...p.audio, { ...a, at: a.at + (a.end - a.start) }] };
    });
    setSel({ kind: "audio", i: project.audio.length });
  };
  const splitVideo = (i: number, at: number) => {
    const next = split(project, i, at, slots);
    if (!next) return toasts.push({ kind: "info", title: "Too close to the edge to split" });
    commit(next);
    setSel({ kind: "video", i: i + 1 });
  };
  const splitSound = (i: number, at: number) => {
    const next = splitAudio(project, i, at);
    if (!next) return toasts.push({ kind: "info", title: "Too close to the edge to split" });
    commit(next);
  };
  const newProject = async () => {
    if ((project.items.length || project.audio.length) && !(await confirm({ title: "Start a new edit?", body: "The timeline is cleared. You can undo this.", confirmLabel: "Start new" }))) return;
    commit(emptyProject());
    setT(0);
    setSel(null);
  };

  // ---- keyboard
  const frame = frameAt(project, slots, titleLen, t);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "z") e.shiftKey ? redo() : undo();
      else if ((e.ctrlKey || e.metaKey) && k === "y") redo();
      else if ((e.ctrlKey || e.metaKey) && k === "d" && sel?.kind === "video") duplicateItem(sel.i);
      else if ((e.ctrlKey || e.metaKey) && k === "d" && sel?.kind === "audio") duplicateAudio(sel.i);
      else if (k === " ") togglePlay();
      else if (k === "s" && sel?.kind === "audio") splitSound(sel.i, t);
      else if (k === "s" && frame.kind === "item") splitVideo(frame.index, t);
      else if (k === "delete" || k === "backspace") removeSelected();
      else if (k === "arrowleft") seek(t - (e.shiftKey ? 1 : 1 / 30));
      else if (k === "arrowright") seek(t + (e.shiftKey ? 1 : 1 / 30));
      else if (k === "home") seek(0);
      else if (k === "end") seek(total);
      else if (k === "escape") setSel(null);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---- auto montage + export
  const [auto, setAuto] = useState<string[] | null>(autoClips?.length ? autoClips : null);
  const [exporting, setExporting] = useState<{ pct: number; label: string } | null>(null);
  const doExport = async () => {
    setPlaying(false);
    setExporting({ pct: 0, label: "Preparing…" });
    const un = await listen<{ pct: number; label: string }>("edit-progress", (e) => setExporting(e.payload));
    try {
      const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
      const out = await api.exportProject({ ...project, accent }, name);
      toasts.push({ kind: "success", title: "Video exported", body: out.split(/[\\/]/).pop(), action: { label: "Show", run: () => api.showInFolder(out) } });
      onExported(out);
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't export", body: errText(e) });
    } finally {
      un();
      setExporting(null);
    }
  };

  return (
    <div className="studio2">
      <header className="studio-bar">
        <input className="project-name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Edit name" maxLength={80} />
        <button className="icon-btn" onClick={undo} disabled={!hist.past.length} title="Undo (Ctrl+Z)"><Icon name="undo" /></button>
        <button className="icon-btn" onClick={redo} disabled={!hist.future.length} title="Redo (Ctrl+Y)"><Icon name="redo" /></button>
        <div className="spacer" />
        <button className="btn ghost" onClick={newProject}><Icon name="plus" /> New</button>
        <button className="btn" onClick={() => setAuto(autoClips?.length ? autoClips : [])}><Icon name="wand" /> Auto montage</button>
        {exporting ? (
          <div className="progress inline">
            <div style={{ width: `${Math.round(exporting.pct * 100)}%` }} />
            <span>{exporting.label} {Math.round(exporting.pct * 100)}%</span>
          </div>
        ) : (
          <button className="btn primary" onClick={doExport} disabled={!project.items.length}><Icon name="export" /> Export</button>
        )}
      </header>

      <div className="studio-main">
        <LibraryPanel
          clips={clips}
          media={media}
          sounds={sounds}
          folders={folders}
          onMediaChanged={loadMedia}
          onSoundsChanged={() => {
            loadSounds();
            loadFolders();
          }}
          toasts={toasts}
        />

        <section className="studio-preview">
          <Preview project={project} frame={frame} t={t} total={total} playing={playing} scrub={scrubFrame} onClick={togglePlay} />
          <div className="preview-controls">
            <button className="play-btn" onClick={togglePlay} disabled={!project.items.length} aria-label={playing ? "Pause" : "Play"}><Icon name={playing ? "pause" : "play"} size={18} /></button>
            <span className="timecode">{fmtTime(t, true)} <span className="muted">/ {fmtTime(total, true)}</span></span>
            <div className="spacer" />
            <span className="muted small">Space play · S split · Del delete · Ctrl+Z undo</span>
          </div>
        </section>

        <Inspector
          project={project}
          sel={sel}
          frame={frame}
          t={t}
          nameOf={nameOf}
          onItem={updateItem}
          onAudio={updateAudio}
          onProject={(patch) => commit((p) => ({ ...p, ...patch }))}
          onSelect={setSel}
          onRemove={removeSelected}
          onDuplicate={() => sel?.kind === "video" ? duplicateItem(sel.i) : sel?.kind === "audio" && duplicateAudio(sel.i)}
          onMove={(i, d) => {
            commit((p) => move(p, i, i + d));
            setSel({ kind: "video", i: i + d });
          }}
        />
      </div>

      <Timeline
        project={project}
        slots={slots}
        titleLen={titleLen}
        total={total}
        t={t}
        playing={playing}
        sel={sel}
        byPath={byPath}
        nameOf={nameOf}
        onSeek={seek}
        onSelect={setSel}
        onScrubFrame={setScrubFrame}
        onItem={updateItem}
        onAudio={updateAudio}
        onMove={(from, to) => {
          commit((p) => move(p, from, to));
          setSel({ kind: "video", i: to });
        }}
        onDropMedia={insertMedia}
        onDropSound={insertSound}
        onSplitVideo={splitVideo}
        onSplitAudio={splitSound}
        onDuplicateVideo={duplicateItem}
        onDuplicateAudio={duplicateAudio}
        onRemoveVideo={(i) => {
          commit((p) => ({ ...p, items: p.items.filter((_, k) => k !== i) }));
          setSel(null);
        }}
        onRemoveAudio={(i) => {
          commit((p) => ({ ...p, audio: p.audio.filter((_, k) => k !== i) }));
          setSel(null);
        }}
      />

      {auto !== null && (
        <AutoMontage
          initial={auto}
          clips={clips}
          sounds={sounds}
          hasEdit={project.items.length > 0}
          onClose={() => setAuto(null)}
          onCreated={(p) => {
            commit(migrate(p));
            setAuto(null);
            setT(0);
            setSel(null);
          }}
          toasts={toasts}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- preview

/**
 * Two picture layers that take turns (item k plays on layer k % 2), so the next clip is
 * already loaded at a cut and both are visible during a transition.
 */
function Preview({ project, frame, t, total, playing, scrub, onClick }: {
  project: Project;
  frame: ReturnType<typeof frameAt>;
  t: number;
  total: number;
  playing: boolean;
  scrub: { i: number; source: number } | null;
  onClick: () => void;
}) {
  const layers: { index: number | null; source: number; style: CSSProperties; active: boolean; volume: number }[] = [
    { index: null, source: 0, style: { opacity: 0 }, active: false, volume: 0 },
    { index: null, source: 0, style: { opacity: 0 }, active: false, volume: 0 },
  ];
  let black = 0;
  let titleOpacity = 0;
  if (scrub) {
    layers[scrub.i % 2] = { index: scrub.i, source: scrub.source, style: { zIndex: 2 }, active: false, volume: 0 };
  } else if (frame.kind === "item") {
    const cur = project.items[frame.index];
    if (frame.from) {
      const st = transitionStyles(cur.transition, frame.from.progress);
      black = st.black ?? 0;
      layers[frame.from.index % 2] = { index: frame.from.index, source: frame.from.source, style: { ...st.out, zIndex: 1 }, active: true, volume: project.items[frame.from.index].volume * (1 - frame.from.progress) };
      layers[frame.index % 2] = { index: frame.index, source: frame.source, style: { ...st.in, zIndex: 2 }, active: true, volume: cur.volume * frame.from.progress };
    } else {
      layers[frame.index % 2] = { index: frame.index, source: frame.source, style: { zIndex: 2 }, active: true, volume: cur.volume };
      // Preload the next item on the other layer, so the cut is instant.
      const next = frame.index + 1;
      if (next < project.items.length) layers[next % 2] = { index: next, source: project.items[next].start, style: { opacity: 0 }, active: false, volume: 0 };
    }
    // Fading from the title card into the first clip.
    if (project.title && frame.index === 0 && project.items[0]) {
      const ov = layout(project).slots[0].overlap;
      const into = t - (layout(project).titleLen - ov);
      if (into < ov) titleOpacity = 1 - into / Math.max(ov, 0.01);
    }
  } else if (frame.kind === "title") {
    titleOpacity = 1;
    if (project.items[0]) layers[0] = { index: 0, source: project.items[0].start, style: { opacity: 0 }, active: false, volume: 0 };
  }
  const fadeLen = project.fadeOut ? Math.min(1.2, total / 4) : 0;
  const endFade = fadeLen > 0 && t > total - fadeLen ? (t - (total - fadeLen)) / fadeLen : 0;

  return (
    <div className="preview-stage" onClick={onClick}>
      {layers.map((l, k) => (
        <PreviewLayer key={k} item={l.index !== null ? project.items[l.index] : null} source={l.source} style={l.style} playing={playing && l.active} volume={l.volume} />
      ))}
      {black > 0 && <div className="preview-black" style={{ opacity: black }} />}
      {project.title && titleOpacity > 0 && (
        <div className="preview-title" style={{ opacity: titleOpacity }}>
          <strong>{project.title.text}</strong>
          <i />
          <span>{project.title.subtitle}</span>
        </div>
      )}
      {endFade > 0 && <div className="preview-black" style={{ opacity: endFade, zIndex: 6 }} />}
      <AudioTrackPlayer project={project} t={t} playing={playing} />
      {!project.items.length && (
        <div className="preview-empty" onClick={(e) => e.stopPropagation()}>
          <Icon name="clip" size={30} />
          <strong>Drag clips onto the timeline</strong>
          <span>Clips, your own images and videos, and sounds: drag them from the library on the left onto the tracks below.</span>
        </div>
      )}
    </div>
  );
}

function PreviewLayer({ item, source, style, playing, volume }: { item: Item | null; source: number; style: CSSProperties; playing: boolean; volume: number }) {
  const ref = useRef<HTMLVideoElement>(null);
  const image = item && isImage(item.clip);
  useEffect(() => {
    const v = ref.current;
    if (!v || !item || image) return;
    const src = fileUrl(item.clip);
    if (v.dataset.src !== src) {
      v.dataset.src = src;
      v.src = src;
      v.currentTime = source;
    } else if (!playing || Math.abs(v.currentTime - source) > 0.25) {
      v.currentTime = source;
    }
    v.volume = Math.max(0, Math.min(1, volume));
    if (playing && v.paused) v.play().catch(() => {});
    if (!playing && !v.paused) v.pause();
  });
  if (!item) return null;
  return image ? (
    <img className="preview-layer" src={fileUrl(item.clip)} style={style} alt="" draggable={false} />
  ) : (
    <video ref={ref} className="preview-layer" style={style} playsInline />
  );
}

/** Plays every audio-track item that overlaps the playhead. */
function AudioTrackPlayer({ project, t, playing }: { project: Project; t: number; playing: boolean }) {
  return (
    <>
      {project.audio.map((a, i) => (
        <AudioVoice key={i} item={a} t={t} playing={playing} />
      ))}
    </>
  );
}

function AudioVoice({ item, t, playing }: { item: AudioItem; t: number; playing: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    const src = fileUrl(item.file);
    if (a.dataset.src !== src) {
      a.dataset.src = src;
      a.src = src;
    }
    const inside = t >= item.at && t < item.at + (item.end - item.start);
    const target = item.start + (t - item.at);
    a.volume = Math.max(0, Math.min(1, item.volume));
    if (inside) {
      if (!playing || Math.abs(a.currentTime - target) > 0.25) a.currentTime = target;
      if (playing && a.paused) a.play().catch(() => {});
      if (!playing && !a.paused) a.pause();
    } else if (!a.paused) a.pause();
  });
  return <audio ref={ref} preload="auto" />;
}

// ---------------------------------------------------------------- library panel

function LibraryPanel({ clips, media, sounds, folders, onMediaChanged, onSoundsChanged, toasts }: {
  clips: Clip[] | null;
  media: LibraryFile[] | null;
  sounds: LibraryFile[] | null;
  folders: string[];
  onMediaChanged: () => void;
  onSoundsChanged: () => void;
  toasts: ToastApi;
}) {
  const [tab, setTab] = useState<"clips" | "media" | "sounds">("clips");
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  return (
    <aside className="bin">
      <div className="bin-tabs" role="tablist">
        {(["clips", "media", "sounds"] as const).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            <Icon name={k === "clips" ? "clip" : k === "media" ? "grid" : "volume"} size={14} /> {k === "clips" ? "Clips" : k === "media" ? "Media" : "Sounds"}
          </button>
        ))}
      </div>
      <label className="search bin-search">
        <Icon name="search" />
        <input placeholder={`Search ${tab}`} value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {tab === "clips" && <ClipsTab clips={clips} q={q} />}
      {tab === "media" && <MediaTab media={media} q={q} onChanged={onMediaChanged} toasts={toasts} />}
      {tab === "sounds" && <SoundsTab sounds={sounds} folders={folders} q={q} onChanged={onSoundsChanged} toasts={toasts} />}
    </aside>
  );
}

function startDrag(e: React.DragEvent, kind: DragKind, path: string) {
  e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ kind, path }));
  e.dataTransfer.effectAllowed = "copy";
}

function ClipsTab({ clips, q }: { clips: Clip[] | null; q: string }) {
  const [source, setSource] = useState<"all" | "today" | "favorites">("all");
  const shown = useMemo(() => {
    const start = new Date().setHours(0, 0, 0, 0);
    return (clips ?? [])
      .filter((c) => (source === "today" ? c.modified >= start : source === "favorites" ? c.favorite : true))
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q))
      .sort((a, b) => b.modified - a.modified);
  }, [clips, source, q]);
  return (
    <>
      <div className="seg small-seg">
        {(["all", "today", "favorites"] as const).map((s) => (
          <button key={s} className={source === s ? "on" : ""} onClick={() => setSource(s)}>{s === "all" ? "All" : s === "today" ? "Today" : "Favorites"}</button>
        ))}
      </div>
      <span className="bin-hint"><Icon name="info" size={13} /> Drag onto the video track</span>
      <div className="bin-list">
        {clips === null && <div className="muted small"><span className="spinner" /> Loading…</div>}
        {clips && !shown.length && <div className="muted small bin-empty">No clips here.</div>}
        {shown.map((c) => (
          <ClipTile key={c.path} clip={c} />
        ))}
      </div>
    </>
  );
}

function ClipTile({ clip }: { clip: Clip }) {
  const [meta, setMeta] = useState<ClipMeta | null>(null);
  useEffect(() => void cachedClipMeta(clip).then(setMeta).catch(() => {}), [clip]);
  return (
    <div className="bin-tile" draggable onDragStart={(e) => startDrag(e, "clip", clip.path)} title={`${clip.name}: drag onto the video track`}>
      <span className="bin-thumb">
        {meta?.thumb ? <img src={fileUrl(meta.thumb)} alt="" draggable={false} /> : <span className="thumb-skeleton" />}
        {meta && <span className="duration">{fmtTime(meta.info.duration)}</span>}
      </span>
      <span className="bin-name">{clipTitle(clip)}</span>
      <span className="bin-meta">{new Date(clip.modified).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
    </div>
  );
}

function MediaTab({ media, q, onChanged, toasts }: { media: LibraryFile[] | null; q: string; onChanged: () => void; toasts: ToastApi }) {
  const add = async () => {
    const f = await open({ multiple: true, filters: [{ name: "Images & videos", extensions: MEDIA_EXTS }] });
    const paths = Array.isArray(f) ? f : typeof f === "string" ? [f] : [];
    if (!paths.length) return;
    try {
      await api.importMedia(paths);
      onChanged();
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't import that", body: errText(e) });
    }
  };
  const shown = (media ?? []).filter((m) => !q || m.name.toLowerCase().includes(q));
  return (
    <>
      <button className="btn small block-btn" onClick={add}><Icon name="plus" size={14} /> Import images or videos</button>
      <span className="bin-hint"><Icon name="info" size={13} /> Memes, GIFs, stickers, intros… Klipno keeps a copy.</span>
      <div className="bin-list">
        {media !== null && !shown.length && <div className="muted small bin-empty">{q ? "Nothing matches." : "Nothing imported yet."}</div>}
        {shown.map((m) => (
          <MediaTile key={m.path} file={m} onRemove={() => api.removeMedia(m.path).then(onChanged, (e) => toasts.push({ kind: "error", title: "Couldn't remove that", body: errText(e) }))} />
        ))}
      </div>
    </>
  );
}

function MediaTile({ file, onRemove }: { file: LibraryFile; onRemove: () => void }) {
  const image = isImage(file.path);
  const [thumb, setThumb] = useState<string | null>(image ? file.path : null);
  useEffect(() => {
    if (!image) api.clipMeta(file.path).then((m) => setThumb(m.thumb), () => {});
  }, [file.path, image]);
  return (
    <div className="bin-tile" draggable onDragStart={(e) => startDrag(e, "media", file.path)} title={`${file.name}: drag onto the video track`}>
      <span className="bin-thumb">
        {thumb ? <img src={fileUrl(thumb)} alt="" draggable={false} /> : <span className="thumb-skeleton" />}
        <span className="duration">{image ? (file.path.toLowerCase().endsWith(".gif") ? "GIF" : "Image") : "Video"}</span>
        <button className="bin-remove" title="Remove from library" onClick={onRemove}><Icon name="x" size={12} /></button>
      </span>
      <span className="bin-name">{file.name}</span>
    </div>
  );
}

function SoundsTab({ sounds, folders, q, onChanged, toasts }: { sounds: LibraryFile[] | null; folders: string[]; q: string; onChanged: () => void; toasts: ToastApi }) {
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => () => audio.current?.pause(), []);
  const addFolder = async () => {
    const d = await open({ directory: true });
    if (typeof d !== "string") return;
    try {
      await api.addSoundFolder(d);
      onChanged();
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't add that folder", body: errText(e) });
    }
  };
  const importFile = async () => {
    const f = await open({ filters: [{ name: "Audio", extensions: AUDIO_EXTS }] });
    if (typeof f !== "string") return;
    try {
      await api.importMusic(f);
      onChanged();
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't import that", body: errText(e) });
    }
  };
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
  const shown = (sounds ?? []).filter((s) => !q || s.name.toLowerCase().includes(q) || s.folder.toLowerCase().includes(q));
  const groups = [...new Set(shown.map((s) => s.folder))];
  return (
    <>
      <audio ref={audio} onEnded={() => setPlaying(null)} />
      <div className="row">
        <button className="btn small grow" onClick={addFolder}><Icon name="folder" size={14} /> Add folder</button>
        <button className="btn small grow" onClick={importFile}><Icon name="plus" size={14} /> Import file</button>
      </div>
      {folders.length > 0 && (
        <div className="folder-chips">
          {folders.map((f) => (
            <span key={f} className="folder-chip" title={f}>
              <Icon name="folder" size={12} /> {f.split(/[\\/]/).pop()}
              <button onClick={() => api.removeSoundFolder(f).then(onChanged)} aria-label={`Stop using ${f}`}><Icon name="x" size={11} /></button>
            </span>
          ))}
        </div>
      )}
      <span className="bin-hint"><Icon name="info" size={13} /> Drag onto the audio track. Add folders where you keep music and sound effects.</span>
      <div className="sound-list-lib">
        {sounds === null && <div className="muted small"><span className="spinner" /> Scanning…</div>}
        {sounds !== null && !shown.length && <div className="muted small bin-empty">{q ? "Nothing matches." : "No sounds yet. Add a folder or import a file."}</div>}
        {groups.map((g) => (
          <div key={g}>
            <div className="sound-group">{g}</div>
            {shown.filter((s) => s.folder === g).map((s) => (
              <div key={s.path} className="sound-item" draggable onDragStart={(e) => startDrag(e, "sound", s.path)} title={`${s.path}\nDrag onto the audio track`}>
                <button className="icon-btn" onClick={() => preview(s)} aria-label={playing === s.path ? "Stop" : "Preview"}><Icon name={playing === s.path ? "pause" : "play"} size={14} /></button>
                <span>{s.name}</span>
                <Icon name="more" size={14} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- inspector

function Section({ icon, title, children, open: initial = true }: { icon: string; title: string; children: ReactNode; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <section className={`insp-section ${open ? "open" : ""}`}>
      <button className="insp-section-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={icon} size={15} />
        <span>{title}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && <div className="insp-section-body">{children}</div>}
    </section>
  );
}

function NumField({ label, value, onChange, min = 0, step = 0.1, suffix = "s" }: { label: string; value: number; onChange: (v: number) => void; min?: number; step?: number; suffix?: string }) {
  return (
    <label className="num-field">
      <span>{label}</span>
      <span className="num-wrap">
        <input type="number" step={step} min={min} value={Number(value.toFixed(2))} onChange={(e) => Number.isFinite(+e.target.value) && onChange(Math.max(min, +e.target.value))} />
        <i>{suffix}</i>
      </span>
    </label>
  );
}

function TransitionPicker({ value, duration, fallback, onType, onDuration }: { value: string; duration: number | null | undefined; fallback: number; onType: (id: string) => void; onDuration: (d: number | null) => void }) {
  return (
    <>
      <div className="trans-grid">
        {TRANSITIONS.map((tr) => (
          <button key={tr.id} className={value === tr.id ? "on" : ""} onClick={() => onType(tr.id)}>{tr.label}</button>
        ))}
      </div>
      {value !== "cut" && (
        <div className="row">
          <span className="muted small lbl">Length</span>
          <input type="range" min={0.1} max={2} step={0.05} value={duration ?? fallback} onChange={(e) => onDuration(+e.target.value)} />
          <span className="value">{(duration ?? fallback).toFixed(2)}s</span>
        </div>
      )}
      {value !== "cut" && duration != null && (
        <button className="btn ghost small" onClick={() => onDuration(null)}>Use the default length ({fallback.toFixed(2)}s)</button>
      )}
    </>
  );
}

function Inspector(p: {
  project: Project;
  sel: Selection;
  frame: ReturnType<typeof frameAt>;
  t: number;
  nameOf: (path: string) => string;
  onItem: (i: number, patch: Partial<Item>) => void;
  onAudio: (i: number, patch: Partial<AudioItem>) => void;
  onProject: (patch: Partial<Project>) => void;
  onSelect: (s: Selection) => void;
  onRemove: () => void;
  onDuplicate: () => void;
  onMove: (i: number, d: -1 | 1) => void;
}) {
  const { project, sel } = p;
  const back = (
    <button className="icon-btn" onClick={() => p.onSelect(null)} title="Back to project settings (Esc)"><Icon name="back" /></button>
  );

  if (sel?.kind === "transition" && project.items[sel.i]) {
    const it = project.items[sel.i];
    return (
      <aside className="inspector">
        <div className="insp-head">
          {back}
          <div>
            <h3>Transition</h3>
            <span className="muted small">{sel.i === 0 ? "Title card" : p.nameOf(project.items[sel.i - 1].clip)} → {p.nameOf(it.clip)}</span>
          </div>
        </div>
        <Section icon="wand" title="Style">
          <TransitionPicker value={it.transition} duration={it.transitionDuration} fallback={project.transition} onType={(id) => p.onItem(sel.i, { transition: id })} onDuration={(d) => p.onItem(sel.i, { transitionDuration: d })} />
          <button className="btn ghost small" onClick={() => p.onProject({ items: project.items.map((x, k) => (k === 0 && !project.title ? x : { ...x, transition: it.transition, transitionDuration: it.transitionDuration })) })}>Use this for every transition</button>
        </Section>
      </aside>
    );
  }

  if (sel?.kind === "audio" && project.audio[sel.i]) {
    const a = project.audio[sel.i];
    return (
      <aside className="inspector">
        <div className="insp-head">
          {back}
          <div>
            <h3>Sound</h3>
            <span className="muted small">{fileName(a.file)}</span>
          </div>
        </div>
        <Section icon="clock" title="Timing">
          <NumField label="Starts on the timeline at" value={a.at} onChange={(v) => p.onAudio(sel.i, { at: v })} />
          <div className="field-pair">
            <NumField label="Plays from" value={a.start} onChange={(v) => p.onAudio(sel.i, { start: Math.min(v, a.end - 0.1) })} />
            <NumField label="to" value={a.end} onChange={(v) => p.onAudio(sel.i, { end: Math.max(v, a.start + 0.1) })} />
          </div>
          <button className="btn ghost small" onClick={() => p.onAudio(sel.i, { at: p.t })}>Move to the playhead</button>
          <span className="muted small">{fmtTime(a.end - a.start, true)} long. Drag it on the audio track, or pull its edges.</span>
        </Section>
        <Section icon="volume" title="Volume">
          <div className="row">
            <button className={`icon-btn ${a.volume === 0 ? "on" : ""}`} onClick={() => p.onAudio(sel.i, { volume: a.volume === 0 ? 1 : 0 })} title={a.volume === 0 ? "Unmute" : "Mute"}><Icon name={a.volume === 0 ? "mute" : "volume"} /></button>
            <input type="range" min={0} max={2} step={0.05} value={a.volume} onChange={(e) => p.onAudio(sel.i, { volume: +e.target.value })} />
            <span className="value">{Math.round(a.volume * 100)}%</span>
          </div>
        </Section>
        <Section icon="grid" title="Arrange">
          <div className="row wrap">
            <button className="btn ghost small" onClick={p.onDuplicate}>Duplicate</button>
            <button className="btn danger-outline small" onClick={p.onRemove}><Icon name="trash" size={14} /> Delete</button>
          </div>
        </Section>
      </aside>
    );
  }

  if (sel?.kind === "video" && project.items[sel.i]) {
    const i = sel.i;
    const it = project.items[i];
    const image = isImage(it.clip);
    const first = i === 0 && !project.title;
    const here = p.frame.kind === "item" && p.frame.index === i ? p.frame.source : null;
    return (
      <aside className="inspector">
        <div className="insp-head">
          {back}
          <div>
            <h3>{image ? "Image" : "Clip"} {i + 1} of {project.items.length}</h3>
            <span className="muted small">{p.nameOf(it.clip)}</span>
          </div>
        </div>
        <Section icon="clock" title="Timing">
          {image ? (
            <NumField label="Shows for" value={it.end - it.start} min={0.2} onChange={(v) => p.onItem(i, { start: 0, end: Math.max(0.2, v) })} />
          ) : (
            <>
              <div className="field-pair">
                <NumField label="Starts at" value={it.start} onChange={(v) => p.onItem(i, { start: Math.min(v, it.end - 0.2) })} />
                <NumField label="Ends at" value={it.end} onChange={(v) => p.onItem(i, { end: Math.max(v, it.start + 0.2) })} />
              </div>
              <div className="row">
                <button className="btn ghost small" disabled={here === null} onClick={() => here !== null && p.onItem(i, { start: Math.min(here, it.end - 0.2) })}>Start here</button>
                <button className="btn ghost small" disabled={here === null} onClick={() => here !== null && p.onItem(i, { end: Math.max(here, it.start + 0.2) })}>End here</button>
              </div>
            </>
          )}
          <span className="muted small">{fmtTime(it.end - it.start, true)} on screen. Tip: pull its edges on the timeline.</span>
        </Section>
        <Section icon="wand" title="Transition in" open={!first}>
          {first ? (
            <span className="muted small">The first clip starts the video. Turn on a title card to transition into it.</span>
          ) : (
            <TransitionPicker value={it.transition} duration={it.transitionDuration} fallback={project.transition} onType={(id) => p.onItem(i, { transition: id })} onDuration={(d) => p.onItem(i, { transitionDuration: d })} />
          )}
        </Section>
        {!image && (
          <Section icon="volume" title="Audio">
            <div className="row">
              <button className={`icon-btn ${it.volume === 0 ? "on" : ""}`} onClick={() => p.onItem(i, { volume: it.volume === 0 ? 1 : 0 })} title={it.volume === 0 ? "Unmute" : "Mute"}><Icon name={it.volume === 0 ? "mute" : "volume"} /></button>
              <input type="range" min={0} max={2} step={0.05} value={it.volume} onChange={(e) => p.onItem(i, { volume: +e.target.value })} />
              <span className="value">{Math.round(it.volume * 100)}%</span>
            </div>
          </Section>
        )}
        <Section icon="grid" title="Arrange">
          <div className="row wrap">
            <button className="btn ghost small" onClick={() => p.onMove(i, -1)} disabled={i === 0}>Move earlier</button>
            <button className="btn ghost small" onClick={() => p.onMove(i, 1)} disabled={i === project.items.length - 1}>Move later</button>
            <button className="btn ghost small" onClick={p.onDuplicate}>Duplicate</button>
            <button className="btn danger-outline small" onClick={p.onRemove}><Icon name="trash" size={14} /> Delete</button>
          </div>
        </Section>
      </aside>
    );
  }

  // Project settings, in the order you'd set them up.
  const title = project.title;
  return (
    <aside className="inspector">
      <div className="insp-head">
        <div>
          <h3>Project</h3>
          <span className="muted small">Select something on the timeline to edit it.</span>
        </div>
      </div>
      <Section icon="edit" title="Title card">
        <div className="insp-row">
          <span className="muted small">Show a title at the start</span>
          <button role="switch" aria-checked={!!title} className={`toggle ${title ? "on" : ""}`} onClick={() => p.onProject({ title: title ? null : { text: "Highlights", subtitle: new Date().toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" }), duration: 2.5 } })}><span /></button>
        </div>
        {title && (
          <>
            <input value={title.text} maxLength={60} placeholder="Title" onChange={(e) => p.onProject({ title: { ...title, text: e.target.value } })} />
            <input value={title.subtitle} maxLength={80} placeholder="Subtitle (optional)" onChange={(e) => p.onProject({ title: { ...title, subtitle: e.target.value } })} />
            <NumField label="Shows for" value={title.duration} min={1} step={0.25} onChange={(v) => p.onProject({ title: { ...title, duration: Math.min(10, v) } })} />
          </>
        )}
      </Section>
      <Section icon="wand" title="Transitions">
        <div className="row">
          <span className="muted small lbl">Default length</span>
          <input type="range" min={0.1} max={2} step={0.05} value={project.transition} onChange={(e) => p.onProject({ transition: +e.target.value })} />
          <span className="value">{project.transition.toFixed(2)}s</span>
        </div>
        <span className="muted small">Click a ◆ between two clips to change that transition.</span>
      </Section>
      <Section icon="export" title="Ending">
        <div className="insp-row">
          <span className="muted small">Fade to black at the end</span>
          <button role="switch" aria-checked={project.fadeOut} className={`toggle ${project.fadeOut ? "on" : ""}`} onClick={() => p.onProject({ fadeOut: !project.fadeOut })}><span /></button>
        </div>
      </Section>
    </aside>
  );
}

// ---------------------------------------------------------------- right-click menu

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
}

function ContextMenu({ x, y, entries, onClose }: { x: number; y: number; entries: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ x, y });
  useEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setAt({ x: Math.min(x, window.innerWidth - r.width - 8), y: Math.min(y, window.innerHeight - r.height - 8) });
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
  }, [x, y, onClose]);
  return createPortal(
    <div ref={ref} className="menu compact ctx-menu" style={{ left: at.x, top: at.y }} onContextMenu={(e) => e.preventDefault()}>
      {entries.map((e, i) =>
        e.sep ? (
          e.label ? <div key={i} className="menu-label">{e.label}</div> : <div key={i} className="menu-sep" />
        ) : (
          <button
            key={i}
            className={`menu-item ${e.danger ? "danger" : ""}`}
            disabled={e.disabled}
            onClick={() => {
              onClose();
              e.onClick?.();
            }}
          >
            {e.icon ? <Icon name={e.icon} /> : <span className="menu-check">{e.checked ? <Icon name="check" size={14} /> : null}</span>}
            <span>{e.label}</span>
            {e.hint && <kbd>{e.hint}</kbd>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- timeline

const PAD = 16;

interface TimelineProps {
  project: Project;
  slots: Slot[];
  titleLen: number;
  total: number;
  t: number;
  playing: boolean;
  sel: Selection;
  byPath: Map<string, Clip>;
  nameOf: (path: string) => string;
  onSeek: (t: number) => void;
  onSelect: (s: Selection) => void;
  onScrubFrame: (f: { i: number; source: number } | null) => void;
  onItem: (i: number, patch: Partial<Item>) => void;
  onAudio: (i: number, patch: Partial<AudioItem>) => void;
  onMove: (from: number, to: number) => void;
  onDropMedia: (path: string, index: number) => void;
  onDropSound: (path: string, at: number) => void;
  onSplitVideo: (i: number, t: number) => void;
  onSplitAudio: (i: number, t: number) => void;
  onDuplicateVideo: (i: number) => void;
  onDuplicateAudio: (i: number) => void;
  onRemoveVideo: (i: number) => void;
  onRemoveAudio: (i: number) => void;
}

type Gesture =
  | { kind: "scrub" }
  | { kind: "trim"; i: number; edge: "start" | "end"; x0: number; v0: number; max: number; value: number }
  | { kind: "drag"; i: number; x0: number; started: boolean }
  | { kind: "atrim"; i: number; edge: "start" | "end"; x0: number; a0: AudioItem; max: number; next: AudioItem }
  | { kind: "amove"; i: number; x0: number; a0: AudioItem; next: AudioItem; started: boolean };

function Timeline(p: TimelineProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  /** Pixels per second. Set once to fit, then only changed by zooming, never by editing. */
  const [pps, setPps] = useState<number | null>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fit = useCallback(() => setPps(Math.max(4, (width - PAD * 2) / Math.max(p.total + 3, 20))), [width, p.total]);
  useEffect(() => {
    if (pps === null && width > 100) fit();
  }, [pps, width, fit]);
  const scale = pps ?? 20;
  const x = (s: number) => PAD + s * scale;
  const timeAt = (clientX: number) => {
    const el = scroller.current!;
    return Math.max(0, (clientX - el.getBoundingClientRect().left + el.scrollLeft - PAD) / scale);
  };
  const zoomBy = (f: number, anchorClientX?: number) => {
    const el = scroller.current!;
    const ax = anchorClientX ?? el.getBoundingClientRect().left + el.clientWidth / 2;
    const time = timeAt(ax);
    const next = Math.max(2, Math.min(400, scale * f));
    setPps(next);
    requestAnimationFrame(() => (el.scrollLeft = PAD + time * next - (ax - el.getBoundingClientRect().left)));
  };

  // Media lengths, so an edge can be pulled out to (but not past) the end of the file.
  const [durations, setDurations] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    const paths = new Set([...p.project.items.map((i) => i.clip), ...p.project.audio.map((a) => a.file)]);
    for (const path of paths) if (!durations.has(path)) mediaDuration(path).then((d) => setDurations((m) => new Map(m).set(path, d)), () => {});
  }, [p.project]);

  // Follow the playhead while playing.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !p.playing) return;
    const px = x(p.t);
    if (px < el.scrollLeft + 40 || px > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = px - 60;
  }, [p.t, p.playing]);

  const gesture = useRef<Gesture | null>(null);
  const [live, setLive] = useState<{ i: number; edge: "start" | "end"; value: number } | null>(null);
  const [liveAudio, setLiveAudio] = useState<{ i: number; a: AudioItem } | null>(null);
  const [dropVideo, setDropVideo] = useState<number | null>(null);
  const [dropAudio, setDropAudio] = useState<number | null>(null);
  const [dragging, setDragging] = useState<{ i: number; dx: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null);

  const indexAt = (time: number, skip?: number) => p.slots.reduce((n, s, k) => (k !== skip && s.offset + s.len / 2 < time ? n + 1 : n), 0);
  /** The transition whose junction is under `time` (within its overlap, or a few pixels). */
  const junctionAt = (time: number) => {
    let best: number | null = null;
    p.slots.forEach((s, k) => {
      if (k === 0 && !p.project.title) return;
      const mid = s.offset + s.overlap / 2;
      const reach = Math.max(s.overlap / 2, 7 / scale);
      if (Math.abs(time - mid) <= reach) best = k;
    });
    return best;
  };
  const snap = (time: number) => (Math.abs(time - p.t) * scale < 8 ? p.t : Math.abs(time) * scale < 8 ? 0 : time);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest(".tl-trans")) return; // handled by its own click
    scroller.current!.setPointerCapture(e.pointerId);
    const edge = target.closest<HTMLElement>("[data-edge]");
    const item = target.closest<HTMLElement>("[data-item]");
    const sound = target.closest<HTMLElement>("[data-audio]");
    if (edge && edge.dataset.track === "audio") {
      const i = +edge.dataset.i!;
      const a0 = p.project.audio[i];
      gesture.current = { kind: "atrim", i, edge: edge.dataset.edge as "start" | "end", x0: e.clientX, a0, max: durations.get(a0.file) ?? Infinity, next: a0 };
      p.onSelect({ kind: "audio", i });
      return;
    }
    if (edge) {
      const i = +edge.dataset.i!;
      const it = p.project.items[i];
      const which = edge.dataset.edge as "start" | "end";
      const v0 = which === "start" ? it.start : it.end;
      gesture.current = { kind: "trim", i, edge: which, x0: e.clientX, v0, max: durations.get(it.clip) ?? Infinity, value: v0 };
      p.onSelect({ kind: "video", i });
      setLive({ i, edge: which, value: v0 });
      return;
    }
    if (sound) {
      const i = +sound.dataset.audio!;
      const a0 = p.project.audio[i];
      gesture.current = { kind: "amove", i, x0: e.clientX, a0, next: a0, started: false };
      p.onSelect({ kind: "audio", i });
      return;
    }
    if (item) {
      const i = +item.dataset.item!;
      gesture.current = { kind: "drag", i, x0: e.clientX, started: false };
      p.onSelect({ kind: "video", i });
      return;
    }
    gesture.current = { kind: "scrub" };
    if (target.closest(".tl-lane")) p.onSelect(null);
    p.onSeek(timeAt(e.clientX));
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    const dt = (e.clientX - (("x0" in g && g.x0) || 0)) / scale;
    if (g.kind === "scrub") return p.onSeek(timeAt(e.clientX));
    if (g.kind === "trim") {
      const it = p.project.items[g.i];
      if (isImage(it.clip)) {
        // Images have no source: their right edge sets how long they show.
        g.value = g.edge === "end" ? Math.max(0.2, g.v0 + dt) : g.v0;
      } else {
        g.value = g.edge === "start" ? Math.max(0, Math.min(it.end - 0.2, g.v0 + dt)) : Math.max(it.start + 0.2, Math.min(g.max, g.v0 + dt));
        p.onScrubFrame({ i: g.i, source: g.edge === "start" ? g.value : g.value - 0.03 });
      }
      setLive({ i: g.i, edge: g.edge, value: g.value });
      return;
    }
    if (g.kind === "atrim") {
      const a = g.a0;
      if (g.edge === "start") {
        const d = Math.max(-a.start, Math.min(a.end - a.start - 0.1, dt));
        g.next = { ...a, start: a.start + d, at: Math.max(0, a.at + d) };
      } else {
        g.next = { ...a, end: Math.max(a.start + 0.1, Math.min(g.max, a.end + dt)) };
      }
      setLiveAudio({ i: g.i, a: g.next });
      return;
    }
    if (g.kind === "amove") {
      if (!g.started && Math.abs(e.clientX - g.x0) < 4) return;
      g.started = true;
      g.next = { ...g.a0, at: snap(Math.max(0, g.a0.at + dt)) };
      setLiveAudio({ i: g.i, a: g.next });
      return;
    }
    const dx = e.clientX - g.x0;
    if (!g.started && Math.abs(dx) < 5) return;
    g.started = true;
    setDragging({ i: g.i, dx });
    setDropVideo(indexAt(timeAt(e.clientX), g.i));
  };

  const onPointerUp = () => {
    const g = gesture.current;
    gesture.current = null;
    if (g?.kind === "trim") {
      const it = p.project.items[g.i];
      const changed = g.value !== (g.edge === "start" ? it.start : it.end);
      if (changed) p.onItem(g.i, isImage(it.clip) ? { start: 0, end: g.value } : g.edge === "start" ? { start: g.value } : { end: g.value });
      p.onScrubFrame(null);
      setLive(null);
    } else if (g?.kind === "drag" && g.started && dropVideo !== null) {
      const to = dropVideo > g.i ? dropVideo - 1 : dropVideo;
      if (to !== g.i) p.onMove(g.i, to);
    } else if ((g?.kind === "atrim" || (g?.kind === "amove" && g.started)) && g.next !== g.a0) {
      p.onAudio(g.i, g.next);
    }
    setLiveAudio(null);
    setDragging(null);
    setDropVideo(null);
  };

  const onWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) zoomBy(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX);
    else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) scroller.current!.scrollLeft += e.deltaY;
  };

  const transitionMenu = (i: number): MenuEntry[] => {
    const it = p.project.items[i];
    return [
      { sep: true, label: "Transition" },
      ...QUICK_TRANSITIONS.map((id) => ({ label: TRANSITIONS.find((tr) => tr.id === id)!.label, checked: it.transition === id, onClick: () => p.onItem(i, { transition: id }) })),
      { sep: true },
      { label: "More styles and length…", icon: "settings", onClick: () => p.onSelect({ kind: "transition", i }) },
    ];
  };

  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const target = e.target as HTMLElement;
    const at = timeAt(e.clientX);
    const sound = target.closest<HTMLElement>("[data-audio]");
    const chip = target.closest<HTMLElement>("[data-trans]");
    if (sound) {
      const i = +sound.dataset.audio!;
      const a = p.project.audio[i];
      p.onSelect({ kind: "audio", i });
      const inside = (time: number) => time > a.at + 0.1 && time < a.at + (a.end - a.start) - 0.1;
      return setMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          { label: "Split here", icon: "scissors", disabled: !inside(at), onClick: () => p.onSplitAudio(i, at) },
          { label: "Split at playhead", icon: "scissors", hint: "S", disabled: !inside(p.t), onClick: () => p.onSplitAudio(i, p.t) },
          { label: "Move to playhead", icon: "play", onClick: () => p.onAudio(i, { at: p.t }) },
          { sep: true },
          { label: "Duplicate", icon: "plus", hint: "Ctrl+D", onClick: () => p.onDuplicateAudio(i) },
          { label: a.volume === 0 ? "Unmute" : "Mute", icon: a.volume === 0 ? "volume" : "mute", onClick: () => p.onAudio(i, { volume: a.volume === 0 ? 1 : 0 }) },
          { sep: true },
          { label: "Delete", icon: "trash", hint: "Del", danger: true, onClick: () => p.onRemoveAudio(i) },
        ],
      });
    }
    // Right-clicking where two clips blend (or on the ◆) edits that transition.
    const junction = chip ? +chip.dataset.trans! : target.closest(".tl-lane.video") ? junctionAt(at) : null;
    if (junction !== null) {
      p.onSelect({ kind: "transition", i: junction });
      return setMenu({ x: e.clientX, y: e.clientY, entries: transitionMenu(junction) });
    }
    const item = target.closest<HTMLElement>("[data-item]");
    if (item) {
      const i = +item.dataset.item!;
      const it = p.project.items[i];
      const s = p.slots[i];
      const inItem = (time: number) => time > s.offset + 0.1 && time < s.offset + s.len - 0.1;
      p.onSelect({ kind: "video", i });
      return setMenu({
        x: e.clientX,
        y: e.clientY,
        entries: [
          { label: "Split here", icon: "scissors", disabled: !inItem(at), onClick: () => p.onSplitVideo(i, at) },
          { label: "Split at playhead", icon: "scissors", hint: "S", disabled: !inItem(p.t), onClick: () => p.onSplitVideo(i, p.t) },
          { sep: true },
          { label: "Duplicate", icon: "plus", hint: "Ctrl+D", onClick: () => p.onDuplicateVideo(i) },
          ...(isImage(it.clip) ? [] : [{ label: it.volume === 0 ? "Unmute clip sound" : "Mute clip sound", icon: it.volume === 0 ? "volume" : "mute", onClick: () => p.onItem(i, { volume: it.volume === 0 ? 1 : 0 }) }]),
          { label: "Move earlier", icon: "back", disabled: i === 0, onClick: () => p.onMove(i, i - 1) },
          { label: "Move later", icon: "chevronDown", disabled: i === p.project.items.length - 1, onClick: () => p.onMove(i, i + 1) },
          { sep: true },
          { label: "Delete", icon: "trash", hint: "Del", danger: true, onClick: () => p.onRemoveVideo(i) },
        ],
      });
    }
    setMenu({ x: e.clientX, y: e.clientY, entries: [{ label: "Move playhead here", icon: "play", onClick: () => p.onSeek(at) }] });
  };

  const readDrag = (e: React.DragEvent): { kind: DragKind; path: string } | null => {
    try {
      return JSON.parse(e.dataTransfer.getData(DRAG_MIME));
    } catch {
      return null;
    }
  };

  const span = Math.max(p.total + 10, (width - PAD * 2) / scale);
  const ticks = useMemo(() => {
    const step = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120].find((s) => s * scale >= 64) ?? 300;
    const out: number[] = [];
    for (let s = 0; s <= span + 0.001; s += step) out.push(s);
    return out;
  }, [scale, span]);
  const selV = p.sel?.kind === "video" ? p.sel.i : null;
  const selA = p.sel?.kind === "audio" ? p.sel.i : null;
  const selT = p.sel?.kind === "transition" ? p.sel.i : null;
  const lastVideoEnd = p.slots.length ? p.slots[p.slots.length - 1].offset + p.slots[p.slots.length - 1].len : p.titleLen;

  return (
    <div className="timeline2">
      <div className="tl-tools">
        <span className="muted small">Drag from the library · pull edges to trim · right-click for more · click ◆ to change a transition</span>
        <div className="spacer" />
        <button className="btn ghost small" onClick={fit} title="Fit the whole edit">Fit</button>
        <button className="icon-btn" onClick={() => zoomBy(1 / 1.4)} title="Zoom out (Ctrl + scroll)"><Icon name="winMin" size={14} /></button>
        <button className="icon-btn" onClick={() => zoomBy(1.4)} title="Zoom in (Ctrl + scroll)"><Icon name="plus" size={14} /></button>
      </div>
      <div className="tl-body">
        <div className="tl-heads">
          <span className="tl-head-ruler" />
          <span className="tl-head-trans" />
          <span className="tl-head video"><Icon name="monitor" size={14} /> Video</span>
          <span className="tl-head audio"><Icon name="volume" size={14} /> Audio</span>
        </div>
        <div
          className={`tl-scroll ${dragging ? "dragging" : ""}`}
          ref={scroller}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onWheel={onWheel}
          onContextMenu={openMenu}
          onDoubleClick={(e) => {
            const item = (e.target as HTMLElement).closest<HTMLElement>("[data-item]");
            if (item) p.onSeek(p.slots[+item.dataset.item!].offset + 0.001);
          }}
        >
          <div className="tl-canvas" style={{ width: x(span) + PAD }}>
            <div className="tl-ruler">
              {ticks.map((s) => (
                <span key={s} style={{ left: x(s) }}>{fmtTime(s)}</span>
              ))}
            </div>

            <div className="tl-trans-row">
              {p.project.items.map((it, i) =>
                (i === 0 && !p.project.title) || dragging ? null : (
                  <button
                    key={i}
                    data-trans={i}
                    className={`tl-trans ${it.transition === "cut" ? "cut" : ""} ${selT === i ? "on" : ""}`}
                    style={{ left: x(p.slots[i].offset + p.slots[i].overlap / 2) }}
                    title={`${TRANSITIONS.find((tr) => tr.id === it.transition)?.label ?? it.transition}: click to change`}
                    onClick={() => p.onSelect({ kind: "transition", i })}
                  >
                    <i />
                    <span>{TRANSITIONS.find((tr) => tr.id === it.transition)?.label ?? it.transition}</span>
                  </button>
                ),
              )}
            </div>

            <div
              className={`tl-lane video ${dropVideo !== null && !dragging ? "drop-target" : ""}`}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
                e.preventDefault();
                setDropVideo(indexAt(timeAt(e.clientX)));
              }}
              onDragLeave={() => setDropVideo(null)}
              onDrop={(e) => {
                e.preventDefault();
                const d = readDrag(e);
                setDropVideo(null);
                if (d?.kind === "sound") return p.onDropSound(d.path, snap(timeAt(e.clientX)));
                if (d) p.onDropMedia(d.path, indexAt(timeAt(e.clientX)));
              }}
            >
              {p.project.title && (
                <div className="tl-title" style={{ left: x(0), width: p.titleLen * scale }}>
                  <Icon name="edit" size={12} /> {p.project.title.text || "Title"}
                </div>
              )}
              {p.project.items.map((it, i) => {
                const s = p.slots[i];
                let left = x(s.offset);
                let w = s.len * scale;
                if (live?.i === i) {
                  if (live.edge === "start" && !isImage(it.clip)) {
                    left += (live.value - it.start) * scale;
                    w -= (live.value - it.start) * scale;
                  } else if (live.edge === "end") w += (live.value - it.end) * scale;
                }
                return (
                  <TlClip
                    key={i}
                    index={i}
                    item={it}
                    clip={p.byPath.get(it.clip)}
                    name={p.nameOf(it.clip)}
                    left={dragging?.i === i ? left + dragging.dx : left}
                    width={Math.max(8, w)}
                    selected={selV === i}
                    dragged={dragging?.i === i}
                    blendIn={s.overlap * scale}
                  />
                );
              })}
              {dropVideo !== null && (
                <span className="tl-drop" style={{ left: x(dropVideo === 0 ? p.titleLen : p.slots[dropVideo - 1] ? p.slots[dropVideo - 1].offset + p.slots[dropVideo - 1].len : lastVideoEnd) }} />
              )}
              {!p.project.items.length && <div className="tl-empty">Drag clips, videos or images here</div>}
            </div>

            <div
              className="tl-lane audio"
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
                e.preventDefault();
                setDropAudio(snap(timeAt(e.clientX)));
              }}
              onDragLeave={() => setDropAudio(null)}
              onDrop={(e) => {
                e.preventDefault();
                const d = readDrag(e);
                setDropAudio(null);
                if (d?.kind === "sound") p.onDropSound(d.path, snap(timeAt(e.clientX)));
                else if (d) p.onDropMedia(d.path, p.project.items.length);
              }}
            >
              {p.project.audio.map((a0, i) => {
                const a = liveAudio?.i === i ? liveAudio.a : a0;
                return (
                  <div key={i} data-audio={i} className={`tl-sound ${selA === i ? "selected" : ""} ${a.volume === 0 ? "muted" : ""}`} style={{ left: x(a.at), width: Math.max(8, (a.end - a.start) * scale) }} title={`${fileName(a.file)} · ${fmtTime(a.end - a.start, true)}`}>
                    <span className="tl-label"><Icon name={a.volume === 0 ? "mute" : "volume"} size={11} /> {fileName(a.file)}</span>
                    <span className="tl-edge left" data-edge="start" data-track="audio" data-i={i} />
                    <span className="tl-edge right" data-edge="end" data-track="audio" data-i={i} />
                  </div>
                );
              })}
              {dropAudio !== null && <span className="tl-drop" style={{ left: x(dropAudio) }} />}
              {!p.project.audio.length && <span className="tl-hint muted small" style={{ left: x(0) }}>Drag music or sounds here from the Sounds tab.</span>}
            </div>

            <div className="tl-playhead" style={{ left: x(p.t) }}>
              <span className="tl-grip" />
            </div>
          </div>
        </div>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} entries={menu.entries} onClose={() => setMenu(null)} />}
    </div>
  );
}

function TlClip({ index, item, clip, name, left, width, selected, dragged, blendIn }: { index: number; item: Item; clip?: Clip; name: string; left: number; width: number; selected: boolean; dragged: boolean; blendIn: number }) {
  const [thumb, setThumb] = useState<string | null>(isImage(item.clip) ? item.clip : null);
  useEffect(() => {
    if (isImage(item.clip)) return;
    (clip ? cachedClipMeta(clip) : api.clipMeta(item.clip)).then((m) => setThumb(m.thumb), () => {});
  }, [clip, item.clip]);
  return (
    <div
      data-item={index}
      className={`tl-item ${selected ? "selected" : ""} ${dragged ? "dragged" : ""} ${isImage(item.clip) ? "image" : ""}`}
      style={{ left, width, backgroundImage: thumb ? `url("${fileUrl(thumb)}")` : undefined }}
      title={`${name} · ${fmtTime(item.end - item.start, true)}`}
    >
      {blendIn > 3 && <span className="tl-blend" style={{ width: blendIn }} />}
      <span className="tl-label">{isImage(item.clip) && <Icon name="grid" size={11} />} {name} · {fmtTime(item.end - item.start)}</span>
      {item.volume === 0 && !isImage(item.clip) && <span className="tl-muted"><Icon name="mute" size={11} /></span>}
      <span className="tl-edge left" data-edge="start" data-i={index} />
      <span className="tl-edge right" data-edge="end" data-i={index} />
    </div>
  );
}

// ---------------------------------------------------------------- auto montage

function AutoMontage(props: {
  initial: string[];
  clips: Clip[] | null;
  sounds: LibraryFile[] | null;
  hasEdit: boolean;
  onClose: () => void;
  onCreated: (p: Project) => void;
  toasts: ToastApi;
}) {
  const confirm = useConfirm();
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
  const [title, setTitle] = useState("Highlights");
  const [subtitle, setSubtitle] = useState(() => new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }));
  const [gameAudio, setGameAudio] = useState(true);
  const [busy, setBusy] = useState<{ pct: number; label: string } | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => () => audio.current?.pause(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const shown = useMemo(() => {
    const start = new Date().setHours(0, 0, 0, 0);
    return (props.clips ?? []).filter((c) => (source === "today" ? c.modified >= start : source === "favorites" ? c.favorite : true)).sort((a, b) => b.modified - a.modified);
  }, [props.clips, source]);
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
  const create = async () => {
    if (props.hasEdit && !(await confirm({ title: "Replace your current edit?", body: "Auto montage replaces what's on the timeline. You can undo this.", confirmLabel: "Replace" }))) return;
    audio.current?.pause();
    setPlaying(null);
    setBusy({ pct: 0, label: "Starting…" });
    const un = await listen<{ pct: number; label: string }>("edit-progress", (e) => setBusy(e.payload));
    try {
      const time = (p: string) => props.clips?.find((c) => c.path === p)?.modified ?? 0;
      const ordered = [...picked].sort((a, b) => time(a) - time(b));
      const p = await api.autoMontage({ clips: ordered, music, beatsPerClip: pace, gameAudio, title: withTitle ? { text: title, subtitle, duration: 0 } : null, accent: "" });
      props.onCreated(p);
    } catch (e) {
      props.toasts.push({ kind: "error", title: "Couldn't make the montage", body: errText(e) });
      setBusy(null);
    } finally {
      un();
    }
  };

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && props.onClose()}>
      <div className="modal automontage" role="dialog" aria-labelledby="auto-title">
        <audio ref={audio} onEnded={() => setPlaying(null)} />
        <div className="trimmer-head">
          <div>
            <h2 id="auto-title">Auto montage</h2>
            <p className="muted small">Klipno picks the best moment of each clip{music ? " and cuts them on the beat of your song" : ""}. Everything stays editable on the timeline.</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} disabled={!!busy} aria-label="Close"><Icon name="x" size={18} /></button>
        </div>
        <div className="auto-cols">
          <section>
            <div className="insp-row">
              <h4>1 · Clips ({picked.length})</h4>
              <div className="seg">
                {(["today", "favorites", "all"] as const).map((s) => (
                  <button key={s} className={source === s ? "on" : ""} onClick={() => setSource(s)}>{s === "today" ? "Today" : s === "favorites" ? "Favorites" : "All"}</button>
                ))}
              </div>
            </div>
            <div className="auto-clips">
              {!shown.length && <span className="muted small">No clips here.</span>}
              {shown.map((c) => {
                const on = picked.includes(c.path);
                return (
                  <label key={c.path} className={`auto-clip ${on ? "on" : ""}`}>
                    <input type="checkbox" checked={on} onChange={() => setPicked((p) => (on ? p.filter((x) => x !== c.path) : [...p, c.path]))} />
                    <span>{clipTitle(c)}</span>
                    <small>{new Date(c.modified).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
                  </label>
                );
              })}
            </div>
          </section>
          <section>
            <h4>2 · Music</h4>
            <label className="search bin-search">
              <Icon name="search" />
              <input placeholder="Search your sounds" value={songQuery} onChange={(e) => setSongQuery(e.target.value)} />
            </label>
            <div className="tracks">
              <div className={`track ${music === "" ? "on" : ""}`}>
                <span className="icon-btn" aria-hidden><Icon name="mute" /></span>
                <button className="track-pick" onClick={() => setMusic("")} aria-pressed={music === ""}>
                  <strong>No music</strong>
                  <small>Clips keep their own sound</small>
                </button>
              </div>
              {songs.map((s) => (
                <div key={s.path} className={`track ${music === s.path ? "on" : ""}`}>
                  <button className="icon-btn" onClick={() => preview(s)} aria-label={playing === s.path ? "Stop preview" : "Preview"}><Icon name={playing === s.path ? "pause" : "play"} /></button>
                  <button className="track-pick" onClick={() => setMusic(s.path)} aria-pressed={music === s.path}>
                    <strong>{s.name}</strong>
                    <small>{s.folder}</small>
                  </button>
                </div>
              ))}
              {props.sounds?.length === 0 && <span className="muted small">Add a folder with your music in the editor's Sounds tab.</span>}
            </div>
            <h4>3 · Style</h4>
            <div className="insp-row">
              <span className="muted small">Pace</span>
              <div className="seg">
                {[[0, "Auto"], [2, "Fast"], [4, "Normal"], [8, "Chill"]].map(([v, l]) => (
                  <button key={v} className={pace === v ? "on" : ""} onClick={() => setPace(v as number)}>{l}</button>
                ))}
              </div>
            </div>
            <div className="insp-row">
              <span className="muted small">Title card</span>
              <button role="switch" aria-checked={withTitle} className={`toggle ${withTitle ? "on" : ""}`} onClick={() => setWithTitle(!withTitle)}><span /></button>
            </div>
            {withTitle && (
              <div className="row">
                <input className="grow" value={title} maxLength={60} onChange={(e) => setTitle(e.target.value)} placeholder="Title" />
                <input className="grow" value={subtitle} maxLength={80} onChange={(e) => setSubtitle(e.target.value)} placeholder="Subtitle" />
              </div>
            )}
            {music && (
              <div className="insp-row">
                <span className="muted small">Keep clip sound under the music</span>
                <button role="switch" aria-checked={gameAudio} className={`toggle ${gameAudio ? "on" : ""}`} onClick={() => setGameAudio(!gameAudio)}><span /></button>
              </div>
            )}
          </section>
        </div>
        <div className="modal-actions">
          {busy ? (
            <div className="progress grow">
              <div style={{ width: `${Math.round(busy.pct * 100)}%` }} />
              <span>{busy.label}</span>
            </div>
          ) : (
            <>
              <button className="btn ghost" onClick={props.onClose}>Cancel</button>
              <button className="btn primary" onClick={create} disabled={picked.length < 2}><Icon name="wand" /> {picked.length < 2 ? "Pick at least 2 clips" : "Create montage"}</button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
