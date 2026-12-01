import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, Clip, ClipMeta, errText, fileUrl, fmtTime, TimelineAssets } from "../lib/api";
import * as T from "../lib/timeline";
import { Icon } from "../components/Icon";
import { Select } from "../components/Select";
import { VolumeControl } from "../components/VolumeControl";
import { SeekBar } from "./Player";
import { usePlaybackVolume } from "../lib/volume";
import type { ToastApi } from "../components/Toasts";
import { useConfirm } from "../components/Confirm";
import { t } from "../lib/i18n";
import { Toggle } from "./Settings";

/** Size limits offered by "Compress to fit", in MB. */
const SIZE_TARGETS = [10, 25, 50, 100];

interface Props {
  clip: Clip;
  onClose: () => void;
  /** Opened in place of the viewer: skip the fade-in, which would flash the library between them. */
  instant?: boolean;
  toasts: ToastApi;
}

const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 4];
const ASPECTS = [
  { id: "original", label: "Original" },
  { id: "16:9", label: "16:9" },
  { id: "9:16", label: "9:16" },
  { id: "1:1", label: "1:1" },
  { id: "4:5", label: "4:5" },
];
/** Output heights; only ones below the clip's own are offered. */
const HEIGHTS = [
  { v: 0, label: "Source" },
  { v: 1440, label: "1440p" },
  { v: 1080, label: "1080p" },
  { v: 720, label: "720p" },
  { v: 480, label: "480p" },
  { v: 360, label: "360p" },
  { v: 240, label: "240p" },
  { v: 144, label: "144p" },
];
/** Frame rates offered below the clip's own (0 = keep it). */
const FPS_OPTIONS = [0, 60, 30];
/** Separate-tracks clips: which audio track to keep. */
const TRACKS = [
  { v: 0, label: "Game + mic" },
  { v: 1, label: "Game" },
  { v: 2, label: "Mic" },
];
const MIN_LEN = 0.3;

type Trim = { start: number; end: number };

/**
 * Medal-style editor: drag the handles to trim, the trimmed part loops, save.
 * Split / remove sections, speed, volume, crop and resolution live under "More edits".
 */
export default function Editor({ clip, onClose, instant, toasts }: Props) {
  const confirm = useConfirm();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [meta, setMeta] = useState<ClipMeta | null>(null);
  const [assets, setAssets] = useState<TimelineAssets | null>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [trim, setTrim] = useState<Trim>({ start: 0, end: 0 });
  const [more, setMore] = useState(false);

  // Advanced: removed sections (with undo/redo).
  const [hist, setHist] = useState<{ past: T.Cuts[]; present: T.Cuts; future: T.Cuts[] } | null>(null);
  const cuts = hist?.present ?? null;

  const [speed, setSpeed] = useState(1);
  const [volume, setVolume] = useState(1);
  const [mute, setMute] = useState(false);
  const [aspect, setAspect] = useState("original");
  const [cropPos, setCropPos] = useState(0.5);
  const [outputHeight, setOutputHeight] = useState(0);
  const [outFps, setOutFps] = useState(0);
  const [fade, setFade] = useState(false);
  const [mirror, setMirror] = useState(false);
  const [audioTrack, setAudioTrack] = useState(0);
  const [exportName, setExportName] = useState(() => t("{name} (edit)", { name: clip.name }));
  const [saveMenu, setSaveMenu] = useState(false);
  const playback = usePlaybackVolume();

  useEffect(() => {
    api.clipMeta(clip.path).then(setMeta).catch(() => {});
    api.timelineAssets(clip.path).then(setAssets).catch(() => {});
  }, [clip.path]);

  const commit = useCallback((next: T.Cuts | ((c: T.Cuts) => T.Cuts)) => {
    setHist((h) => {
      if (!h) return h;
      const n = typeof next === "function" ? next(h.present) : next;
      if (n === h.present) return h;
      return { past: [...h.past.slice(-100), h.present], present: n, future: [] };
    });
  }, []);
  const undo = useCallback(() => setHist((h) => (h && h.past.length ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] } : h)), []);
  const redo = useCallback(() => setHist((h) => (h && h.future.length ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) } : h)), []);

  const onLoaded = () => {
    const v = videoRef.current!;
    setDuration(v.duration);
    setTrim({ start: 0, end: v.duration });
    setHist({ past: [], present: T.initCuts(v.duration), future: [] });
    v.play().catch(() => {});
  };

  // Playback loop: stay inside the trim, skip removed sections, loop back to the start.
  const live = useRef({ cuts, trim });
  live.current = { cuts, trim };
  const dragging = useRef(false);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      const { cuts: c, trim: tr } = live.current;
      if (v && c && tr.end > 0 && !dragging.current) {
        if (!v.paused && !v.seeking) {
          let t = v.currentTime;
          if (t < tr.start - 0.05) t = tr.start;
          const i = T.pieceAt(c, t);
          if (c.removed[i]) t = T.nextKeptStart(c, t) ?? tr.end;
          if (t >= tr.end - 0.03 || v.ended) {
            const first = T.nextKeptStart(c, tr.start) ?? tr.start;
            v.currentTime = first;
            if (v.ended) v.play().catch(() => {});
          } else if (Math.abs(t - v.currentTime) > 0.01) {
            v.currentTime = t;
          }
        }
        setTime(v.currentTime);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Live preview of speed / volume (export gain on top of the player volume).
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = speed;
    v.muted = mute || playback.muted;
  }, [speed, mute, playback.muted, duration]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      const { trim: tr } = live.current;
      if (v.currentTime < tr.start || v.currentTime >= tr.end - 0.05) v.currentTime = tr.start;
      v.play();
    } else v.pause();
  }, []);

  const seek = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, t));
    setTime(v.currentTime);
  }, []);

  const setTrimEdge = useCallback(
    (edge: "start" | "end", t: number) => {
      setTrim((tr) => {
        const next = edge === "start" ? { ...tr, start: Math.max(0, Math.min(t, tr.end - MIN_LEN)) } : { ...tr, end: Math.min(duration, Math.max(t, tr.start + MIN_LEN)) };
        // Show the exact frame under the handle while dragging.
        seek(edge === "start" ? next.start : next.end);
        return next;
      });
    },
    [duration, seek],
  );

  const fps = meta?.info.fps || 60;
  const requestCloseRef = useRef<() => void>(() => {});
  const selected = cuts ? T.pieceAt(cuts, time) : 0;
  const doSplit = useCallback(() => commit((c) => T.split(c, videoRef.current?.currentTime ?? 0)), [commit]);
  const doToggle = useCallback(() => commit((c) => T.toggle(c, Math.min(selected, c.removed.length - 1))), [commit, selected]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const k = e.key.toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      const now = videoRef.current?.currentTime ?? 0;
      if (ctrl && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((ctrl && k === "y") || (ctrl && e.shiftKey && k === "z")) { e.preventDefault(); redo(); }
      else if (k === " ") { e.preventDefault(); togglePlay(); }
      else if (k === "i" || k === "[") setTrimEdge("start", now);
      else if (k === "o" || k === "]") setTrimEdge("end", now);
      else if (k === "s" && !ctrl && more) doSplit();
      else if ((k === "delete" || k === "backspace") && more) doToggle();
      else if (k === "arrowleft") { e.preventDefault(); seek(now - (e.shiftKey ? 1 : 1 / fps)); }
      else if (k === "arrowright") { e.preventDefault(); seek(now + (e.shiftKey ? 1 : 1 / fps)); }
      else if (k === "escape") requestCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, togglePlay, setTrimEdge, doSplit, doToggle, seek, fps, more]);

  const segments = useMemo(() => {
    if (!cuts) return [];
    return T.keptRanges(cuts)
      .map((r) => ({ start: Math.max(r.start, trim.start), end: Math.min(r.end, trim.end) }))
      .filter((r) => r.end - r.start > 0.05);
  }, [cuts, trim]);
  const outLen = segments.reduce((s, r) => s + r.end - r.start, 0) / speed;

  // Fade preview: how visible/audible the playhead's moment is (0..1), on the output timeline
  // (after cuts and speed) with the export's fade length (editor.rs: up to 0.5 s, at most a quarter).
  const fadeLevel = (() => {
    const d = Math.min(0.5, outLen / 4);
    if (!fade || d <= 0.05) return 1;
    let before = 0;
    for (const r of segments) {
      if (time >= r.end) before += r.end - r.start;
      else {
        if (time > r.start) before += time - r.start;
        break;
      }
    }
    const out = before / speed;
    return Math.max(0, Math.min(1, out / d, (outLen - out) / d));
  })();
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.volume = Math.min(1, volume * playback.volume * fadeLevel);
  }, [volume, playback.volume, fadeLevel, duration]);
  const needsReencode = speed !== 1 || volume !== 1 || mute || aspect !== "original" || outputHeight !== 0 || outFps !== 0 || fade || mirror || audioTrack !== 0;

  const dirty =
    duration > 0 &&
    (trim.start > 0.05 ||
      trim.end < duration - 0.05 ||
      !(cuts && cuts.bounds.length === 2 && T.isPristine(cuts)) ||
      needsReencode);

  requestCloseRef.current = () => void requestCloseFn();
  /** Leave the editor, asking first if there are unsaved changes. */
  const requestCloseFn = async () => {
    if (
      dirty &&
      !(await confirm({
        title: t("Discard your changes?"),
        body: t("You've edited this clip but haven't saved it. If you leave now, your changes are lost."),
        confirmLabel: t("Discard changes"),
        cancelLabel: t("Keep editing"),
        danger: true,
      }))
    )
      return;
    onClose();
  };
  const requestClose = () => void requestCloseFn();

  // "More edits" settings that differ from the original clip, and putting them all back.
  const changed = needsReencode;
  const resetMore = () => {
    setOutFps(0);
    setFade(false);
    setMirror(false);
    setAudioTrack(0);
    setSpeed(1);
    setVolume(1);
    setMute(false);
    setAspect("original");
    setCropPos(0.5);
    setOutputHeight(0);
  };

  const doExport = async (opts: { targetMb?: number; replace?: boolean } = {}) => {
    const { targetMb, replace } = opts;
    setSaveMenu(false);
    if (!segments.length) return;
    if (
      replace &&
      !(await confirm({
        title: t("Overwrite the original clip?"),
        body: t("The edited version replaces the original file. The original goes to the Recycle Bin, so you can still restore it."),
        confirmLabel: t("Overwrite"),
      }))
    )
      return;
    // The player holds the file open; release it so the original can be replaced.
    if (replace && videoRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute("src");
      videoRef.current.load();
    }
    const title = replace ? t("Clip updated") : targetMb ? t("Saved compressed (under {mb} MB)", { mb: targetMb }) : t("Saved as a new clip");
    const toastId = toasts.push({ kind: "progress", title: t("Saving edit…"), body: clip.name });
    const done = (toast: Parameters<ToastApi["push"]>[0]) => void (toasts.update(toastId, toast) || toasts.push(toast));
    // Renders in the background: back to the library now, a toast says when it's ready.
    onClose();
    api
      .exportClip({
        input: clip.path,
        segments,
        speed,
        volume,
        mute,
        aspect,
        cropPos,
        outputHeight,
        // Trims are frame-accurate: the GPU re-encode takes a moment, but cuts land exactly.
        mode: "precise",
        name: targetMb ? t("{name} (compressed)", { name: clip.name }) : exportName,
        targetMb,
        replaceOriginal: !!replace,
        fps: outFps,
        fade,
        mirror,
        audioTrack,
      })
      .then(
        (out) => done({ kind: "success", title, body: out.split(/[\\/]/).pop(), action: { label: t("Show"), run: () => api.showInFolder(out) } }),
        (e) => done({ kind: "error", title: t("Couldn't save"), body: errText(e) }),
      );
  };

  const info = meta?.info;
  return (
    <div
      className={`lightbox ${instant ? "instant" : ""}`}
      onMouseDown={(e) => {
        // Like the viewer: a press on the blurred backdrop leaves (asking first if there are edits).
        if (e.target === e.currentTarget) requestClose();
      }}
    >
    <div className="lb-card editor">
      <div className="editor-head">
        <button className="btn ghost" onClick={requestClose}>
          <Icon name="back" /> {t("Back")}
        </button>
        <div className="editor-title">
          <strong>
            {clip.name}
            {dirty && <span className="unsaved-dot" title={t("Unsaved changes")} />}
          </strong>
          {info && (
            <span className="muted">
              {info.width}×{info.height} · {Math.round(info.fps)} fps · {fmtTime(info.duration, true)}
            </span>
          )}
        </div>
        <div className="spacer" />
        <button className={`btn ghost ${more ? "on" : ""}`} onClick={() => setMore(!more)}>
          <Icon name="settings" /> {more ? t("Fewer edits") : t("More edits")}
        </button>
      </div>

      <div className="editor-body">
        <div className="editor-main">
          <Stage
            videoRef={videoRef}
            src={fileUrl(clip.path)}
            aspect={aspect}
            cropPos={cropPos}
            onCropPos={setCropPos}
            onLoaded={onLoaded}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onClick={togglePlay}
            mirror={mirror}
            veil={1 - fadeLevel}
            controls={
              // The viewer's play bar; clicks on it mustn't reach the frame (play toggle / crop drag).
              <div className="player-controls" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                <SeekBar time={time} duration={duration} onSeek={seek} />
                <div className="player-row">
                  <button className="icon-btn" onClick={togglePlay} title={t("Play / pause (Space)")}>
                    <Icon name={playing ? "pause" : "play"} size={18} />
                  </button>
                  <VolumeControl />
                  <span className="timecode">
                    {fmtTime(time, true)} <span className="muted">/ {fmtTime(duration, true)}</span>
                  </span>
                </div>
              </div>
            }
          />

          {cuts && duration > 0 && (
            <TrimTimeline
              duration={duration}
              time={time}
              trim={trim}
              cuts={more ? cuts : null}
              selected={selected}
              assets={assets}
              onSeek={seek}
              onTrim={setTrimEdge}
              onDrag={(d) => (dragging.current = d)}
              onRemoveBound={(i) => commit((c) => T.removeBound(c, i))}
              onMoveBound={(i, t) => setHist((h) => (h ? { ...h, present: T.moveBound(h.present, i, t) } : h))}
              onBoundDragStart={() => setHist((h) => (h ? { past: [...h.past, h.present], present: h.present, future: [] } : h))}
            />
          )}

          <div className="trim-bar">
            {more && (
              <div className="toolgroup">
                <button className="tool" onClick={doSplit} title={t("Split at playhead (S)")}><Icon name="scissors" /> {t("Split")}</button>
                <button className="tool" onClick={doToggle} title={t("Remove / restore the section under the playhead (Delete)")}>
                  <Icon name={cuts?.removed[selected] ? "restore" : "trash"} /> {cuts?.removed[selected] ? t("Restore") : t("Remove")}
                </button>
                <button className="icon-btn" onClick={undo} disabled={!hist?.past.length} title={t("Undo (Ctrl+Z)")}><Icon name="undo" /></button>
                <button className="icon-btn" onClick={redo} disabled={!hist?.future.length} title={t("Redo (Ctrl+Y)")}><Icon name="redo" /></button>
              </div>
            )}
            <div className="spacer" />
            <span className="trim-len">
              <span className="muted">{t("Clip length")}</span> <strong>{fmtTime(outLen, true)}</strong>
            </span>
            {/* Overwrite sits beside Save as copy (not in the menu); it still confirms first. A linked
                folder's clip belongs to another app, so it's never overwritten. */}
            {!clip.linked && (
              <button
                className="btn"
                onClick={() => doExport({ replace: true })}
                disabled={!segments.length || !dirty}
                title={!dirty ? t("Drag the handles to trim first") : t("Replace this clip with the edit")}
              >
                <Icon name="edit" /> {t("Overwrite original")}
              </button>
            )}
            <div className="save-split">
              <button
                className="btn primary"
                onClick={() => doExport()}
                disabled={!segments.length || !dirty}
                title={!dirty ? t("Drag the handles to trim first") : t("Save the edit as a new clip (the original stays)")}
              >
                <Icon name="export" /> {t("Save as copy")}
              </button>
              <button className="btn primary caret" onClick={() => setSaveMenu(!saveMenu)} disabled={!segments.length} aria-label={t("More save options")}>
                <Icon name="chevronDown" />
              </button>
              {saveMenu && (
                <div className="menu up">
                  <div className="menu-label">{t("Compress to fit")}</div>
                  {SIZE_TARGETS.map((mb) => (
                    <button key={mb} className="menu-item" onClick={() => doExport({ targetMb: mb })}>
                      <Icon name="export" size={18} />
                      <span><strong>{t("Under {mb} MB", { mb })}</strong><small>{t("Lowers bitrate, then resolution, only as needed")}</small></span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="hints muted">
            <span>{t("Drag the handles to trim")}</span>
            <span><kbd>I</kbd>/<kbd>O</kbd> {t("set start/end at the playhead")}</span>
            <span><kbd>{t("Space")}</kbd> {t("play")}</span>
            <span><kbd>←</kbd><kbd>→</kbd> {t("frame step")}</span>
            {more && <span><kbd>S</kbd> {t("split")} · <kbd>Del</kbd> {t("remove section")}</span>}
          </div>
        </div>

        {more && (
          // One compact list: a label and its control per row. Crop position is set by dragging on the video.
          <aside className="panel compact">
            <div className="panel-top">
              <h3>{t("More edits")}</h3>
              {changed && (
                <button className="link-btn" onClick={resetMore} title={t("Back to the original speed, volume, shape and resolution")}>
                  <Icon name="undo" size={13} /> {t("Reset")}
                </button>
              )}
            </div>
            <div className="opt">
              <span>{t("Speed")}</span>
              <div className="seg wrap">
                {SPEEDS.map((s) => (
                  <button key={s} className={speed === s ? "on" : ""} onClick={() => setSpeed(s)}>{s}×</button>
                ))}
              </div>
            </div>
            <div className="opt">
              <span>{t("Volume")}</span>
              <div className="row">
                <button className={`icon-btn ${mute ? "on" : ""}`} onClick={() => setMute(!mute)} title={mute ? t("Unmute") : t("Mute")} disabled={info && !info.hasAudio}>
                  <Icon name={mute ? "mute" : "volume"} />
                </button>
                <input type="range" min={0} max={2} step={0.05} value={volume} disabled={mute} onChange={(e) => setVolume(+e.target.value)} />
                <span className="value">{Math.round(volume * 100)}%</span>
              </div>
            </div>
            <div className="opt">
              <span>{t("Shape")}</span>
              <div className="seg wrap">
                {ASPECTS.map((a) => (
                  <button key={a.id} className={aspect === a.id ? "on" : ""} onClick={() => setAspect(a.id)}>{t(a.label)}</button>
                ))}
              </div>
            </div>
            {aspect !== "original" && <p className="muted small opt-tip">{t("Tip: drag the highlighted area on the video.")}</p>}
            <div className="opt-pair">
              <div className="opt">
                <span>{t("Resolution")}</span>
                <Select value={outputHeight} onChange={(e) => setOutputHeight(+e.target.value)}>
                  {HEIGHTS.filter((h) => h.v === 0 || !info || h.v < info.height).map((h) => (
                    <option key={h.v} value={h.v}>{h.v === 0 && info ? t("Source ({h}p)", { h: info.height }) : t(h.label)}</option>
                  ))}
                </Select>
              </div>
              <div className="opt">
                <span>{t("Frame rate")}</span>
                <Select value={outFps} onChange={(e) => setOutFps(+e.target.value)}>
                  {FPS_OPTIONS.filter((f) => f === 0 || !info || f < Math.round(info.fps)).map((f) => (
                    <option key={f} value={f}>{f === 0 ? (info ? t("Source ({n} fps)", { n: Math.round(info.fps) }) : t("Source")) : t("{n} fps", { n: f })}</option>
                  ))}
                </Select>
              </div>
            </div>
            {/* Only clips saved with "Separate audio tracks" have a game and a mic track to pick from. */}
            {info && info.audioTracks >= 3 && (
              <div className="opt">
                <span>{t("Audio")}</span>
                <div className="seg">
                  {TRACKS.map((tr) => (
                    <button key={tr.v} className={audioTrack === tr.v ? "on" : ""} onClick={() => setAudioTrack(tr.v)}>{t(tr.label)}</button>
                  ))}
                </div>
              </div>
            )}
            <div className="opt-toggle">
              <span>{t("Fade in & out")}</span>
              <Toggle value={fade} onChange={setFade} />
            </div>
            <div className="opt-toggle">
              <span>{t("Mirror")}</span>
              <Toggle value={mirror} onChange={setMirror} />
            </div>
            <div className="opt">
              <span>{t("File name")}</span>
              <input className="block-input" value={exportName} onChange={(e) => setExportName(e.target.value)} />
            </div>
          </aside>
        )}
      </div>
    </div>
    </div>
  );
}

// ---------------------------------------------------------------- video stage with crop preview

function Stage(props: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  src: string;
  aspect: string;
  cropPos: number;
  onCropPos: (p: number) => void;
  onLoaded: () => void;
  onPlay: () => void;
  onPause: () => void;
  onClick: () => void;
  controls: React.ReactNode;
  /** Preview of the Mirror edit. */
  mirror: boolean;
  /** Preview of the fade: how dark the picture is right now (0..1). */
  veil: number;
}) {
  const { videoRef, aspect, cropPos, onCropPos } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [vid, setVid] = useState({ w: 16, h: 9 });

  // Fit the video's intrinsic aspect into the available space so overlays line up exactly.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const fit = () => {
      const W = el.clientWidth, H = el.clientHeight, r = vid.w / vid.h;
      setBox(W / H > r ? { w: H * r, h: H } : { w: W, h: W / r });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [vid]);

  const crop = useMemo(() => {
    if (aspect === "original") return null;
    const [a, b] = aspect.split(":").map(Number);
    const target = a / b, src = vid.w / vid.h;
    if (src > target) {
      const f = target / src;
      return { horizontal: true, start: (1 - f) * cropPos, size: f };
    }
    const f = src / target;
    return { horizontal: false, start: (1 - f) * cropPos, size: f };
  }, [aspect, cropPos, vid]);

  const drag = useRef<{ x: number; y: number; pos: number; moved: boolean } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (!crop) return;
    drag.current = { x: e.clientX, y: e.clientY, pos: cropPos, moved: false };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !crop) return;
    const delta = crop.horizontal ? (e.clientX - d.x) / box.w : (e.clientY - d.y) / box.h;
    if (Math.abs(delta) > 0.003) d.moved = true;
    const free = 1 - crop.size;
    if (free > 0) onCropPos(Math.max(0, Math.min(1, d.pos + delta / free)));
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) props.onClick();
  };

  return (
    <div className="stage" ref={wrapRef}>
      <div className="frame" style={{ width: box.w, height: box.h }} onPointerDown={crop ? onDown : undefined} onPointerMove={onMove} onPointerUp={crop ? onUp : undefined} onClick={crop ? undefined : props.onClick}>
        <video
          ref={videoRef}
          src={props.src}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            setVid({ w: v.videoWidth || 16, h: v.videoHeight || 9 });
            props.onLoaded();
          }}
          onPlay={props.onPlay}
          onPause={props.onPause}
          preload="auto"
          style={props.mirror ? { transform: "scaleX(-1)" } : undefined}
        />
        {crop && (
          <div className={`crop ${crop.horizontal ? "h" : "v"}`}>
            <div className="mask" style={crop.horizontal ? { left: 0, width: `${crop.start * 100}%` } : { top: 0, height: `${crop.start * 100}%` }} />
            <div className="window" style={crop.horizontal ? { left: `${crop.start * 100}%`, width: `${crop.size * 100}%` } : { top: `${crop.start * 100}%`, height: `${crop.size * 100}%` }} />
            <div className="mask" style={crop.horizontal ? { left: `${(crop.start + crop.size) * 100}%`, right: 0 } : { top: `${(crop.start + crop.size) * 100}%`, bottom: 0 }} />
          </div>
        )}
        {props.veil > 0 && <div className="fade-veil" style={{ opacity: props.veil }} />}
        {props.controls}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- trim timeline

/** Key/mouse activity (APM) as bars, in place of the waveform for clips recorded with it. */
function InputActivity({ tag, duration }: { tag: string; duration: number }) {
  const BIN = 0.5;
  const bins = useMemo(() => tag.split(",").map(Number), [tag]);
  // Bins are aligned to the clip's end (see activity.rs); the SVG crops any before the start.
  const first = duration - bins.length * BIN;
  const path = useMemo(() => {
    // Soften the half-second steps (5-tap blur), then curve through the midpoints between them.
    const k = [1, 4, 6, 4, 1];
    const v = bins.map((_, i) => k.reduce((s, w, j) => s + w * (bins[i + j - 2] ?? 0), 0) / 16);
    const peak = Math.max(1e-6, ...v);
    const pts = v.map((n, i) => [first + (i + 0.5) * BIN, 1 - (n / peak) * 0.95]);
    if (!pts.length) return "";
    let d = `M${pts[0][0]},1 L${pts[0][0]},${pts[0][1]}`;
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      d += ` Q${x0},${y0} ${(x0 + x1) / 2},${(y0 + y1) / 2}`;
    }
    const [xl, yl] = pts[pts.length - 1];
    return `${d} L${xl},${yl} L${xl},1 Z`;
  }, [bins, first]);

  // Hover tip. The strip still passes presses to the timeline (it captures the pointer itself),
  // so trimming and scrubbing work through it.
  const [tip, setTip] = useState<{ x: number; w: number; apm: number } | null>(null);
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - r.left) / r.width) * duration;
    // Presses per minute over ~5 s around the cursor: shorter windows read as burst peaks, not a rate.
    const near = bins.filter((_, i) => Math.abs(first + (i + 0.5) * BIN - at) <= 2.5);
    const apm = near.length ? Math.round((near.reduce((a, b) => a + b, 0) / (near.length * BIN)) * 60) : 0;
    setTip({ x: e.clientX - r.left, w: r.width, apm });
  };
  return (
    <div className="apm" onPointerMove={onMove} onPointerLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${duration} 1`} preserveAspectRatio="none">
        <path d={path} />
      </svg>
      {tip && (
        <div className="apm-tip" style={{ left: Math.min(Math.max(tip.x, 110), tip.w - 110) }}>
          <strong>{t("Key & mouse activity")}</strong> · {t("{apm} APM", { apm: tip.apm })}
          <div className="muted">{t("How fast you were pressing keys and clicking. Auto-edit uses it to find the action.")}</div>
        </div>
      )}
    </div>
  );
}

function TrimTimeline(props: {
  duration: number;
  time: number;
  trim: Trim;
  /** Section cuts (only shown with "More edits"). */
  cuts: T.Cuts | null;
  selected: number;
  assets: TimelineAssets | null;
  onSeek: (t: number) => void;
  onTrim: (edge: "start" | "end", t: number) => void;
  onDrag: (dragging: boolean) => void;
  onRemoveBound: (i: number) => void;
  onMoveBound: (i: number, t: number) => void;
  onBoundDragStart: () => void;
}) {
  const { duration, time, trim, cuts, selected, assets } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const pct = (t: number) => `${(t / duration) * 100}%`;
  const tAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(duration, ((clientX - r.left) / r.width) * duration));
  };

  // What the pointer is dragging: the playhead (scrub), a trim handle, or a section cut.
  type Drag = { kind: "scrub" } | { kind: "start" } | { kind: "end" } | { kind: "bound"; i: number };
  const drag = useRef<Drag | null>(null);
  const move = (clientX: number) => {
    const d = drag.current;
    if (!d) return;
    const t = tAt(clientX);
    if (d.kind === "scrub") props.onSeek(Math.max(trim.start, Math.min(trim.end, t)));
    else if (d.kind === "bound") props.onMoveBound(d.i, t);
    else props.onTrim(d.kind, t);
  };
  const begin = (e: React.PointerEvent, d: Drag) => {
    e.stopPropagation();
    drag.current = d;
    ref.current!.setPointerCapture(e.pointerId);
    props.onDrag(true);
    if (d.kind === "bound") props.onBoundDragStart();
    else move(e.clientX);
  };
  const end = () => {
    if (!drag.current) return;
    drag.current = null;
    props.onDrag(false);
  };

  const ticks = useMemo(() => {
    const step = duration > 120 ? 30 : duration > 60 ? 10 : duration > 20 ? 5 : 1;
    const out: number[] = [];
    for (let t = 0; t <= duration; t += step) out.push(t);
    return out;
  }, [duration]);

  return (
    <div className="timeline-wrap">
      <div className="ruler">
        {ticks.map((t) => (
          <span key={t} style={{ left: pct(t) }}>{fmtTime(t)}</span>
        ))}
      </div>
      <div
        ref={ref}
        className="timeline trim"
        onPointerDown={(e) => begin(e, { kind: "scrub" })}
        onPointerMove={(e) => {
          setHover(tAt(e.clientX));
          move(e.clientX);
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onPointerLeave={() => setHover(null)}
      >
        {assets?.filmstrip && <div className="filmstrip" style={{ backgroundImage: `url("${fileUrl(assets.filmstrip)}")` }} />}
        {assets?.input ? (
          <InputActivity tag={assets.input} duration={duration} />
        ) : (
          assets?.waveform && <img className="waveform" src={fileUrl(assets.waveform)} alt="" draggable={false} />
        )}

        {cuts &&
          cuts.removed.map((removed, i) =>
            removed ? (
              <div key={i} className={`piece removed ${i === selected ? "selected" : ""}`} style={{ left: pct(cuts.bounds[i]), width: pct(cuts.bounds[i + 1] - cuts.bounds[i]) }} />
            ) : null,
          )}
        {cuts &&
          cuts.bounds.slice(1, -1).map((b, k) => (
            <div
              key={k}
              className="bound"
              style={{ left: pct(b) }}
              title={t("Drag to adjust · double-click to merge")}
              onPointerDown={(e) => begin(e, { kind: "bound", i: k + 1 })}
              onDoubleClick={() => props.onRemoveBound(k + 1)}
            />
          ))}

        {/* Outside the trim is dimmed; the kept part has a bright frame with two handles. */}
        <div className="trim-dim" style={{ left: 0, width: pct(trim.start) }} />
        <div className="trim-dim" style={{ left: pct(trim.end), right: 0 }} />
        <div className="trim-window" style={{ left: pct(trim.start), width: pct(trim.end - trim.start) }}>
          <div className="trim-handle left" onPointerDown={(e) => begin(e, { kind: "start" })} title={t("Drag to set the start (I)")}>
            <span />
          </div>
          <div className="trim-handle right" onPointerDown={(e) => begin(e, { kind: "end" })} title={t("Drag to set the end (O)")}>
            <span />
          </div>
        </div>

        {hover !== null && <div className="hoverline" style={{ left: pct(hover) }}><span>{fmtTime(hover, true)}</span></div>}
        <div className="playhead" style={{ left: pct(time) }} />
      </div>
      <div className="trim-labels">
        <span style={{ left: pct(trim.start) }}>{fmtTime(trim.start, true)}</span>
        <span style={{ left: pct(trim.end) }}>{fmtTime(trim.end, true)}</span>
      </div>
    </div>
  );
}
