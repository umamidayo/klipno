import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, Clip, ClipMeta, clipTitle, errText, fileUrl, fmtSize, fmtTime } from "../lib/api";
import { usePlaybackVolume } from "../lib/volume";
import { Icon } from "../components/Icon";
import { VolumeControl } from "../components/VolumeControl";
import type { ToastApi } from "../components/Toasts";
import { useConfirm } from "../components/Confirm";
import { lang, t } from "../lib/i18n";

interface Props {
  /** Metadata the library already has: shows the thumbnail instantly and skips a re-probe. */
  cachedMeta?: ClipMeta;
  clip: Clip;
  onClose: () => void;
  onEdit: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onRenamed: (clip: Clip) => void;
  onDeleted: () => void;
  /** Something about the clip changed (e.g. its favorite star). */
  onChanged: () => void;
  /** Replaces the Edit button (still the E key): e.g. the editor's "Add at the playhead". */
  editAs?: { label: string; icon: string; title: string };
  /** An imported file, not a recorded clip: no rename, favorite or delete. */
  imported?: boolean;
  toasts: ToastApi;
}

/** Clip viewer shown over the library. Click outside the card (or Esc) to close. */
export default function Player({ clip, cachedMeta, onClose, onEdit, onPrev, onNext, onRenamed, onDeleted, onChanged, editAs, imported, toasts }: Props) {
  const confirm = useConfirm();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [meta, setMeta] = useState<ClipMeta | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [idle, setIdle] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(clip.name);
  const { volume, muted, toggleMute, setVolume } = usePlaybackVolume();

  useEffect(() => {
    setName(clip.name);
    setMeta(cachedMeta ?? null);
    setTime(0);
    if (!cachedMeta) api.clipMeta(clip.path).then(setMeta).catch(() => {});
  }, [clip.path, clip.name, cachedMeta]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
  }, [volume, muted]);

  // Leave window fullscreen when the viewer closes.
  useEffect(() => () => void getCurrentWindow().setFullscreen(false), []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused || v.ended) v.play();
    else v.pause();
  }, []);

  const seek = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, t));
    setTime(v.currentTime);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const next = !fullscreen;
    await getCurrentWindow().setFullscreen(next);
    setFullscreen(next);
  }, [fullscreen]);

  // Hide the controls while playing and the mouse is still.
  const idleTimer = useRef<number>(0);
  const poke = useCallback(() => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), 2500);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      const k = e.key.toLowerCase();
      if (k === " " || k === "k") { e.preventDefault(); togglePlay(); }
      else if (k === "arrowleft") { e.preventDefault(); seek((videoRef.current?.currentTime ?? 0) - 5); }
      else if (k === "arrowright") { e.preventDefault(); seek((videoRef.current?.currentTime ?? 0) + 5); }
      else if (k === "arrowup") { e.preventDefault(); setVolume(Math.min(1, volume + 0.05)); }
      else if (k === "arrowdown") { e.preventDefault(); setVolume(Math.max(0, volume - 0.05)); }
      else if (k === "pageup" || k === ",") onPrev?.();
      else if (k === "pagedown" || k === ".") onNext?.();
      else if (k === "m") toggleMute();
      else if (k === "f") toggleFullscreen();
      else if (k === "e" && !fullscreen) onEdit();
      else if (k === "escape") fullscreen ? toggleFullscreen() : onClose();
      // Other keys go nowhere: the viewer covers the screen, so the editor's S, Delete… mustn't act behind it.
      else return e.stopPropagation();
      e.stopPropagation();
      poke();
    };
    // Capture phase so the library underneath doesn't also react (e.g. Esc clearing selection).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [togglePlay, seek, toggleMute, toggleFullscreen, onEdit, onClose, onPrev, onNext, fullscreen, poke, setVolume, volume]);

  const commitRename = async () => {
    setRenaming(false);
    if (!name.trim() || name === clip.name) return setName(clip.name);
    try {
      const path = await api.renameClip(clip.path, name);
      onRenamed({ ...clip, path, name: path.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, "") });
    } catch (e) {
      setName(clip.name);
      toasts.push({ kind: "error", title: t("Rename failed"), body: errText(e) });
    }
  };

  const doDelete = async () => {
    const ok = await confirm({
      title: t("Delete this clip?"),
      body: t("\"{name}\" will be moved to the Recycle Bin.", { name: clip.name }),
      confirmLabel: t("Delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      // Release the file handle before moving it to the Recycle Bin.
      videoRef.current?.pause();
      videoRef.current?.removeAttribute("src");
      videoRef.current?.load();
      await api.deleteClips([clip.path]);
      toasts.push({ kind: "info", title: t("Moved to Recycle Bin"), body: clip.name });
      onDeleted();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Delete failed"), body: errText(e) });
    }
  };

  const info = meta?.info;
  return (
    <div
      className={`lightbox ${fullscreen ? "fullscreen" : ""}`}
      onMouseDown={(e) => {
        // Only a press that starts on the backdrop itself closes (not a drag out of the seek bar).
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {onPrev && !fullscreen && (
        <button className="lb-nav prev" onClick={onPrev} title={t("Previous clip (Page Up)")}>
          <Icon name="back" size={22} />
        </button>
      )}

      <div className="lb-card">
        {!fullscreen && (
          <div className="lb-head">
            <div className="player-title">
              {imported ? (
                <span className="card-title big"><span>{clipTitle(clip)}</span></span>
              ) : renaming ? (
                <input
                  className="rename"
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") commitRename();
                    if (e.key === "Escape") { setName(clip.name); setRenaming(false); }
                  }}
                />
              ) : (
                <button className="card-title big" onClick={() => setRenaming(true)} title={t("{name} (click to rename)", { name: clip.name })}>
                  <span>{clipTitle(clip)}</span>
                  <Icon name="edit" size={14} />
                </button>
              )}
              <span className="muted">
                {clip.folder && clip.folder !== clipTitle(clip) && <>{clip.folder} · </>}
                {imported ? t("Imported") : new Date(clip.modified).toLocaleString(lang())}
                {info && <> · {info.width}×{info.height} · {Math.round(info.fps)} fps · {fmtSize(clip.size || info.size)}</>}
              </span>
            </div>
            <div className="spacer" />
            {!imported && (
            <button
              className={`icon-btn fav-icon ${clip.favorite ? "is-fav" : ""}`}
              title={clip.favorite ? t("Remove from favorites") : t("Add to favorites")}
              aria-pressed={clip.favorite}
              onClick={() => api.setFavorite(clip.path, !clip.favorite).then(onChanged, (e) => toasts.push({ kind: "error", title: t("Couldn't update favorites"), body: errText(e) }))}
            >
              <Icon name="star" />
            </button>
            )}
            <button className="icon-btn" title={t("Show in folder")} onClick={() => api.showInFolder(clip.path)}><Icon name="folder" /></button>
            {!imported && <button className="icon-btn" title={t("Delete")} onClick={doDelete}><Icon name="trash" /></button>}
            <button className="btn primary small" onClick={onEdit} title={editAs?.title ?? t("Edit (E)")}>
              <Icon name={editAs?.icon ?? "scissors"} /> {editAs?.label ?? t("Edit")}
            </button>
            <button className="icon-btn" onClick={onClose} title={t("Close (Esc)")}><Icon name="x" size={18} /></button>
          </div>
        )}

        <div className={`player-stage ${idle && playing ? "idle" : ""}`} onMouseMove={poke}>
          <video
            ref={videoRef}
            key={clip.path}
            src={fileUrl(clip.path)}
            poster={meta?.thumb ? fileUrl(meta.thumb) : undefined}
            preload="auto"
            autoPlay
            loop
            playsInline
            onClick={togglePlay}
            onDoubleClick={toggleFullscreen}
            onPlay={() => { setPlaying(true); poke(); }}
            onPause={() => { setPlaying(false); setIdle(false); }}
            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              setDuration(v.duration);
              v.volume = volume;
              v.muted = muted;
            }}
          />
          {!playing && duration > 0 && (
            <button className="big-play" onClick={togglePlay} aria-label={t("Play")}>
              <Icon name="play" size={30} />
            </button>
          )}
          <div className="player-controls">
            <SeekBar time={time} duration={duration} onSeek={seek} />
            <div className="player-row">
              <button className="icon-btn" onClick={togglePlay} title={t("Play / pause (Space)")}>
                <Icon name={playing ? "pause" : "play"} size={18} />
              </button>
              <VolumeControl />
              <span className="timecode">
                {fmtTime(time)} <span className="muted">/ {fmtTime(duration)}</span>
              </span>
              <div className="spacer" />
              <button className="icon-btn" onClick={toggleFullscreen} title={t("Fullscreen (F)")}>
                <Icon name={fullscreen ? "exitFullscreen" : "fullscreen"} size={18} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {onNext && !fullscreen && (
        <button className="lb-nav next" onClick={onNext} title={t("Next clip (Page Down)")}>
          <Icon name="back" size={22} />
        </button>
      )}
    </div>
  );
}

export function SeekBar({ time, duration, onSeek }: { time: number; duration: number; onSeek: (t: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const dragging = useRef(false);
  const tAt = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (x - r.left) / r.width)) * duration;
  };
  const pct = duration ? (time / duration) * 100 : 0;
  return (
    <div
      ref={ref}
      className="seekbar"
      onPointerDown={(e) => {
        dragging.current = true;
        ref.current!.setPointerCapture(e.pointerId);
        onSeek(tAt(e.clientX));
      }}
      onPointerMove={(e) => {
        setHover(tAt(e.clientX));
        if (dragging.current) onSeek(tAt(e.clientX));
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerLeave={() => setHover(null)}
    >
      <div className="seek-track">
        {hover !== null && <div className="seek-hover" style={{ width: `${(hover / duration) * 100}%` }} />}
        <div className="seek-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="seek-thumb" style={{ left: `${pct}%` }} />
      {hover !== null && (
        <span className="seek-tip" style={{ left: `${(hover / duration) * 100}%` }}>{fmtTime(hover)}</span>
      )}
    </div>
  );
}
