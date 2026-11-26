import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, errText, fileUrl, fmtTime } from "../lib/api";
import { Icon } from "./Icon";
import { t as tr, tx } from "../lib/i18n";

/** Must match `sounds::MAX_SECS` in the backend. */
export const MAX_SOUND_SECS = 10;
const MIN_LEN = 0.1;
const LENGTHS = [0.5, 1, 2, 3, 5, 10];
/** Seconds shown in the zoomed waveform (whole file if shorter). */
const VIEW_SECS = 20;
/** Must match `PEAKS_PER_SEC` in the backend. */
const PPS = 100;

interface Props {
  path: string;
  volume: number;
  onCancel: () => void;
  onAdd: (start: number, length: number) => void;
}

type Drag = "start" | "end" | "move" | "audition";

/** Pick which part of an audio file becomes the clip sound, on its waveform. */
export function SoundTrimmer({ path, volume, onCancel, onAdd }: Props) {
  const audio = useRef<HTMLAudioElement>(null);
  const [peaks, setPeaks] = useState<{ duration: number; peaks: number[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState({ start: 0, end: 3 });
  const [viewStart, setViewStart] = useState(0);
  const [playhead, setPlayhead] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const stopAt = useRef(0);

  useEffect(() => {
    api
      .soundPeaks(path)
      .then((p) => {
        setPeaks(p);
        setSel({ start: 0, end: Math.min(3, p.duration) });
      })
      .catch((e) => setError(errText(e)));
  }, [path]);

  const duration = peaks?.duration ?? 0;
  const viewLen = Math.min(duration, VIEW_SECS) || 1;
  const len = sel.end - sel.start;
  // Quiet files still fill the height.
  const norm = useMemo(() => 1 / Math.max(0.05, ...(peaks?.peaks ?? [0])), [peaks]);

  // Keep the selection in view (after overview jumps, preset lengths, nudges).
  const showSel = (s: { start: number; end: number }) =>
    setViewStart((v) => (s.start >= v && s.end <= v + viewLen ? v : Math.max(0, Math.min(duration - viewLen, (s.start + s.end) / 2 - viewLen / 2))));
  const setSelection = (start: number, l: number, reveal = true) => {
    l = Math.max(MIN_LEN, Math.min(MAX_SOUND_SECS, l, duration));
    start = Math.max(0, Math.min(duration - l, start));
    const s = { start, end: start + l };
    setSel(s);
    if (reveal) showSel(s);
  };

  // ---------------------------------------------------------------- playback
  const play = (from: number, to: number) => {
    const a = audio.current;
    if (!a) return;
    a.volume = Math.min(1, volume);
    a.currentTime = from;
    stopAt.current = to;
    a.play().catch(() => {});
  };
  const stop = () => {
    audio.current?.pause();
    setPlayhead(null);
  };
  const playing = playhead !== null;
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const a = audio.current;
      if (!a || a.paused) return setPlayhead(null);
      if (a.currentTime >= stopAt.current) return stop();
      setPlayhead(a.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  const toggle = () => (playing ? stop() : play(sel.start, sel.end));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = e.shiftKey ? 0.5 : 0.05;
      if (e.key === "Escape") onCancel();
      else if (e.key === " ") toggle();
      else if (e.key === "Enter" && peaks) onAdd(sel.start, len);
      else if (e.key === "ArrowLeft") setSelection(sel.start - step, len);
      else if (e.key === "ArrowRight") setSelection(sel.start + step, len);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  // ---------------------------------------------------------------- zoomed waveform
  const detail = useRef<HTMLDivElement>(null);
  const drag = useRef<{ kind: Drag; grab: number } | null>(null);
  const tAt = (x: number) => {
    const r = detail.current!.getBoundingClientRect();
    return viewStart + Math.max(0, Math.min(1, (x - r.left) / r.width)) * viewLen;
  };
  const moveDrag = (x: number) => {
    const d = drag.current;
    if (!d) return;
    const t = tAt(x);
    if (d.kind === "start") {
      const start = Math.max(sel.end - MAX_SOUND_SECS, Math.min(sel.end - MIN_LEN, t));
      setSel({ start: Math.max(0, start), end: sel.end });
    } else if (d.kind === "end") {
      const end = Math.min(sel.start + MAX_SOUND_SECS, Math.max(sel.start + MIN_LEN, t));
      setSel({ start: sel.start, end: Math.min(duration, end) });
    } else if (d.kind === "move") setSelection(t - d.grab, len, false);
  };
  const begin = (e: React.PointerEvent, kind: Drag) => {
    e.stopPropagation();
    if (!peaks) return;
    const t = tAt(e.clientX);
    if (kind === "audition") return play(t, Math.min(duration, t + 5));
    stop();
    drag.current = { kind, grab: t - sel.start };
    detail.current!.setPointerCapture(e.pointerId);
  };
  const endDrag = () => {
    if (!drag.current) return;
    drag.current = null;
    showSel(sel);
    // Hear the result straight away after adjusting.
    play(sel.start, sel.end);
  };

  const vp = (t: number) => `${((t - viewStart) / viewLen) * 100}%`;
  const ticks = useMemo(() => {
    const step = viewLen > 10 ? 2 : viewLen > 4 ? 1 : 0.5;
    const out: number[] = [];
    for (let t = Math.ceil(viewStart / step) * step; t <= viewStart + viewLen + 1e-6; t += step) out.push(t);
    return out;
  }, [viewStart, viewLen]);

  // ---------------------------------------------------------------- overview (whole file)
  const jump = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!peaks || (e.type === "pointermove" && !e.buttons)) return;
    if (e.type === "pointerdown") e.currentTarget.setPointerCapture(e.pointerId);
    const r = e.currentTarget.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * duration;
    setSelection(t - len / 2, len, false);
    setViewStart(Math.max(0, Math.min(duration - viewLen, t - viewLen / 2)));
  };
  const op = (t: number) => `${(t / (duration || 1)) * 100}%`;

  const name = path.split(/[\\/]/).pop();
  // Portal: the settings page's own styling would otherwise confine the "fixed" backdrop to it.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="modal trimmer" role="dialog" aria-labelledby="trim-title">
        <audio ref={audio} src={fileUrl(path)} preload="auto" onPlay={() => setPlayhead(audio.current?.currentTime ?? 0)} />
        <div className="trimmer-head">
          <div>
            <h2 id="trim-title">{tr("Choose the part to use")}</h2>
            <p className="muted small">{name}{duration > 0 && ` · ${fmtTime(duration)}`}</p>
          </div>
          <button className="icon-btn" onClick={onCancel} aria-label={tr("Close")}><Icon name="x" size={18} /></button>
        </div>

        {error ? (
          <div className="trim-error"><Icon name="alert" /> {error}</div>
        ) : !peaks ? (
          <div className="trim-loading"><span className="spinner" /> {tr("Reading the sound…")}</div>
        ) : (
          <>
            {duration > viewLen && (
              <div className="wave-overview" onPointerDown={jump} onPointerMove={jump} title={tr("Click or drag to jump to any part")}>
                <Wave peaks={peaks.peaks} from={0} to={duration} norm={norm} sel={sel} />
                <div className="ov-view" style={{ left: op(viewStart), width: op(viewLen) }} />
              </div>
            )}

            <div className="ruler">
              {ticks.map((t) => (
                <span key={t} style={{ left: vp(t) }}>{fmtTime(t)}</span>
              ))}
            </div>
            {/* Padded and clipped, so the handles show at the edges but the frame never spills out. */}
            <div className="wave-clip">
            <div
              ref={detail}
              className="wave-detail"
              onPointerDown={(e) => begin(e, "audition")}
              onPointerMove={(e) => {
                setHover(tAt(e.clientX));
                moveDrag(e.clientX);
              }}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onPointerLeave={() => setHover(null)}
            >
              <Wave peaks={peaks.peaks} from={viewStart} to={viewStart + viewLen} norm={norm} sel={sel} />
              <div className="trim-dim" style={{ left: 0, width: vp(sel.start) }} />
              <div className="trim-dim" style={{ left: vp(sel.end), right: 0 }} />
              <div className="trim-window sound" style={{ left: vp(sel.start), width: `${(len / viewLen) * 100}%` }} onPointerDown={(e) => begin(e, "move")} title={tr("Drag to move")}>
                <div className="trim-handle left" onPointerDown={(e) => begin(e, "start")} title={tr("Drag to set the start")}><span /></div>
                <div className="trim-handle right" onPointerDown={(e) => begin(e, "end")} title={tr("Drag to set the end")}><span /></div>
              </div>
              {hover !== null && <div className="hoverline" style={{ left: vp(hover) }}><span>{fmtTime(hover, true)}</span></div>}
              {playhead !== null && <div className="playhead" style={{ left: vp(playhead) }} />}
            </div>
            </div>

            <div className="trim-info">
              <span>{tr("Start")} <strong>{fmtTime(sel.start, true)}</strong></span>
              <span>{tr("End")} <strong>{fmtTime(sel.end, true)}</strong></span>
              <span>{tr("Length")} <strong>{len.toFixed(1)} s</strong></span>
              <div className="spacer" />
              <div className="seg" role="group" aria-label={tr("Length")}>
                {LENGTHS.filter((l) => l <= Math.min(MAX_SOUND_SECS, duration) + 1e-6).map((l) => (
                  <button key={l} className={Math.abs(len - l) < 0.05 ? "on" : ""} onClick={() => setSelection(sel.start, l)}>{l}s</button>
                ))}
              </div>
            </div>
            <p className="trim-hint muted small">
              {tx("Drag the yellow edges to trim · drag the middle to move · click outside to listen from there · {keys} nudge", { keys: <><kbd>←</kbd><kbd>→</kbd></> })}
            </p>
          </>
        )}

        <div className="modal-actions">
          <button className="btn" onClick={toggle} disabled={!peaks}>
            <Icon name={playing ? "pause" : "play"} /> {playing ? tr("Stop") : tr("Play selection")} <kbd>{tr("Space")}</kbd>
          </button>
          <div className="spacer" />
          <button className="btn ghost" onClick={onCancel}>{tr("Cancel")}</button>
          <button className="btn primary" disabled={!peaks} onClick={() => { stop(); onAdd(sel.start, len); }}>
            <Icon name="plus" /> {tr("Add sound")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Mirrored peak bars for `from`..`to` seconds; the selected part is drawn in the accent colour. */
function Wave({ peaks, from, to, norm, sel }: { peaks: number[]; from: number; to: number; norm: number; sel: { start: number; end: number } }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const c = ref.current!;
    const ro = new ResizeObserver(() => setSize({ w: c.clientWidth, h: c.clientHeight }));
    ro.observe(c);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const c = ref.current;
    if (!c || !size.w) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = size.w * dpr;
    c.height = size.h * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    const css = getComputedStyle(c);
    const on = css.getPropertyValue("--accent").trim() || "#ff4655";
    const off = css.getPropertyValue("--text-3").trim() || "#6c7489";
    const bar = 2;
    const gap = 1;
    const cols = Math.floor(size.w / (bar + gap));
    const mid = size.h / 2;
    for (let i = 0; i < cols; i++) {
      const t0 = from + ((to - from) * i) / cols;
      const t1 = from + ((to - from) * (i + 1)) / cols;
      let p = 0;
      for (let k = Math.floor(t0 * PPS); k < Math.max(Math.floor(t0 * PPS) + 1, Math.ceil(t1 * PPS)) && k < peaks.length; k++) p = Math.max(p, peaks[k]);
      const h = Math.max(1, Math.min(1, p * norm) * (size.h - 4));
      const t = (t0 + t1) / 2;
      g.fillStyle = t >= sel.start && t <= sel.end ? on : off;
      g.fillRect(i * (bar + gap), mid - h / 2, bar, h);
    }
  }, [peaks, from, to, norm, sel.start, sel.end, size]);

  return <canvas ref={ref} className="wave" />;
}
