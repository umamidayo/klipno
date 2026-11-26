import { useEffect, useMemo, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { api, cachedClipMeta, Clip, ClipMeta, clipTitle, errText, fileUrl, fmtSize, fmtTime, MONTAGE_FOLDER, prettyHotkey, Status } from "../lib/api";
import { PatchNotes } from "../components/PatchNotes";
import { Stats } from "../components/Stats";
import { CHANGELOG, newer } from "../lib/changelog";
import { Icon } from "../components/Icon";
import type { ToastApi } from "../components/Toasts";
import { lang, t, tx } from "../lib/i18n";

interface Props {
  status: Status | null;
  /** Bumped whenever clips change (saved, deleted, renamed). */
  version: number;
  /** Opens a clip (by path) in the viewer. */
  onOpen: (path: string) => void;
  onLibrary: () => void;
  /** Opens the montage studio with these clips. */
  onMontage: (clips: string[]) => void;
  toasts: ToastApi;
}

/** The newest tiles in today's montage; more go to the Library. */
const MONTAGE_MAX = 7;

export default function Home({ status, version, onOpen, onLibrary, onMontage, toasts }: Props) {
  const [clips, setClips] = useState<Clip[] | null>(null);
  const [appVersion, setAppVersion] = useState("");
  const [seen, setSeen] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);

  useEffect(() => {
    api.listClips().then(setClips).catch((e) => toasts.push({ kind: "error", title: t("Couldn't list clips"), body: errText(e) }));
  }, [version, toasts]);
  useEffect(() => {
    getVersion().then(setAppVersion);
    api.getSettings().then((s) => setSeen(s.lastSeenVersion));
  }, []);

  // Montages are made from clips, so they don't count as clips themselves.
  const gameplay = useMemo(() => (clips ?? []).filter((c) => c.folder !== MONTAGE_FOLDER), [clips]);
  const today = useMemo(() => {
    const start = new Date().setHours(0, 0, 0, 0);
    return gameplay.filter((c) => c.modified >= start).sort((a, b) => b.modified - a.modified);
  }, [gameplay]);
  const favorites = useMemo(() => (clips ?? []).filter((c) => c.favorite).sort((a, b) => b.modified - a.modified), [clips]);

  const makeMontage = () => onMontage([...today].sort((a, b) => a.modified - b.modified).map((c) => c.path));

  // Patch notes for versions newer than the last one dismissed.
  const unseen = seen === null || !appVersion ? [] : CHANGELOG.filter((r) => newer(r.version, seen) && !newer(r.version, appVersion));
  // After "Got it", this version's notes stay as a small card that reopens the full list.
  const current = seen === null || !appVersion ? undefined : CHANGELOG.find((r) => !newer(r.version, appVersion));
  const dismissNotes = async () => {
    try {
      const s = await api.getSettings();
      await api.saveSettings({ ...s, lastSeenVersion: appVersion });
      setSeen(appVersion);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't save that"), body: errText(e) });
    }
  };

  return (
    <div className="home">
      <header className="home-head">
        <div>
          <h1>{greeting()}</h1>
          <p className="muted"><StatusLine status={status} /></p>
        </div>
        {clips && (
          <div className="home-stats">
            <Stat value={today.length} label={today.length === 1 ? t("clip today") : t("clips today")} />
            <Stat value={gameplay.length} label={t("in library")} />
            <Stat value={fmtSize(clips.reduce((n, c) => n + c.size, 0))} label={t("on disk")} />
          </div>
        )}
      </header>

      {unseen.length > 0 ? (
        <section className="home-card notes">
          <div className="notes-head">
            <span className="notes-badge">{t("New in {version}", { version: unseen[0].version })}</span>
            <h2>{unseen[0].headline}</h2>
            <button className="icon-btn" onClick={dismissNotes} title={t("Got it")} aria-label={t("Dismiss patch notes")}><Icon name="x" size={18} /></button>
          </div>
          <ul className="notes-list">
            {unseen.flatMap((r) => r.notes).map((n, i) => (
              <li key={i} style={{ animationDelay: `${i * 35}ms` }}>
                <strong>{n.title}</strong>
                <span className="muted">{n.text}</span>
              </li>
            ))}
          </ul>
          <div className="notes-foot">
            <button className="btn ghost small" onClick={() => setNotesOpen(true)}>{t("All patch notes")}</button>
            <button className="btn primary small" onClick={dismissNotes}>{t("Got it")}</button>
          </div>
        </section>
      ) : (
        current && (
          <section className="home-card notes">
            <div className="notes-head">
              <span className="notes-badge">{current.version}</span>
              <h2>{current.headline}</h2>
              <button className="btn ghost small" onClick={() => setNotesOpen(true)}>{t("All patch notes")}</button>
            </div>
          </section>
        )
      )}

      <section className="home-section">
        <div className="home-section-head">
          <h2>{t("Today")}</h2>
          {today.length > 0 && <span className="muted small">{today.length === 1 ? t("1 clip") : t("{n} clips", { n: today.length })} · {fmtSize(today.reduce((n, c) => n + c.size, 0))}</span>}
          <div className="spacer" />
          {today.length >= 2 && (
            <button className="btn small" onClick={makeMontage} title={t("Let Klipno edit today's clips into one video, cut to music")}>
              <Icon name="wand" size={14} /> {t("Auto-edit")}
            </button>
          )}
          {clips && clips.length > 0 && <button className="btn ghost small" onClick={onLibrary}>{t("Open Library")} <Icon name="back" size={14} /></button>}
        </div>
        {clips === null ? (
          <div className="montage skeleton"><div className="thumb-skeleton" /></div>
        ) : today.length === 0 ? (
          <div className="home-empty">
            <Icon name="clip" size={28} />
            <div>
              <strong>{t("No clips yet today")}</strong>
              <span className="muted">
                {status?.mode === "off" ? t("Recording is off. Turn it on from the menu at the top.") : tx("Press {key} in a game to save what just happened.", { key: <kbd>{prettyHotkey(status?.hotkey ?? "")}</kbd> })}
              </span>
            </div>
          </div>
        ) : (
          <div className={`montage n${Math.min(today.length, MONTAGE_MAX)}`}>
            {today.slice(0, MONTAGE_MAX).map((c, i) => (
              <Tile key={c.path} clip={c} hero={i === 0} more={i === MONTAGE_MAX - 1 ? today.length - MONTAGE_MAX : 0} onOpen={() => (i === MONTAGE_MAX - 1 && today.length > MONTAGE_MAX ? onLibrary() : onOpen(c.path))} />
            ))}
          </div>
        )}
      </section>

      {favorites.length > 0 && (
        <section className="home-section">
          <div className="home-section-head">
            <h2>{t("Favorites")}</h2>
            <span className="muted small">{t("{n} starred", { n: favorites.length })}</span>
          </div>
          <div className="fav-strip">
            {favorites.slice(0, 12).map((c) => (
              <Tile key={c.path} clip={c} hero={false} more={0} onOpen={() => onOpen(c.path)} />
            ))}
          </div>
        </section>
      )}

      {clips && gameplay.length > 0 && <Stats clips={gameplay} />}

      {notesOpen && <PatchNotes onClose={() => setNotesOpen(false)} />}
    </div>
  );
}

/** One montage tile: the newest clip plays on its own (muted); the others play on hover. */
function Tile({ clip, hero, more, onOpen }: { clip: Clip; hero: boolean; more: number; onOpen: () => void }) {
  const [meta, setMeta] = useState<ClipMeta | null>(null);
  const [hover, setHover] = useState(false);
  useEffect(() => void cachedClipMeta(clip).then(setMeta).catch(() => {}), [clip]);
  const time = new Date(clip.modified).toLocaleTimeString(lang(), { hour: "numeric", minute: "2-digit" });
  return (
    <button className={`tile ${hero ? "hero" : ""}`} onClick={onOpen} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} title={clip.name}>
      {meta?.thumb ? <img src={fileUrl(meta.thumb)} alt="" draggable={false} /> : <div className="thumb-skeleton" />}
      {(hero || hover) && more === 0 && <video src={fileUrl(clip.path)} muted autoPlay loop playsInline />}
      <span className="tile-info">
        <strong>{clipTitle(clip)}</strong>
        <span>{time}{meta && ` · ${fmtTime(meta.info.duration)}`}</span>
      </span>
      {more > 0 && <span className="tile-more">{t("+{n} more", { n: more + 1 })}</span>}
    </button>
  );
}

function Stat({ value, label }: { value: string | number; label: string }) {
  return (
    <div className="stat">
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

function StatusLine({ status }: { status: Status | null }) {
  if (!status) return <>…</>;
  if (status.mode === "off") return <>{t("Recording is off.")}</>;
  if (status.running && status.target)
    return (
      <>
        <span className="live-dot" /> {tx("Recording {target}. Press {key} to clip.", { target: status.target, key: <kbd>{prettyHotkey(status.hotkey)}</kbd> })}
      </>
    );
  return <>{status.mode === "games" ? t("Waiting for a game. Klipno starts recording when you play.") : t("Ready to record your desktop.")}</>;
}

function greeting(): string {
  const h = new Date().getHours();
  return t(h < 5 ? "Late night session?" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening");
}
