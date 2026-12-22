import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Icon } from "../components/Icon";
import type { ToastApi } from "../components/Toasts";
import { api, errText, fileUrl, fmtSize, type Screenshot } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { usePaged } from "../lib/paging";

interface Props {
  onBack: () => void;
  toasts: ToastApi;
}

export default function Screenshots({ onBack, toasts }: Props) {
  const [shots, setShots] = useState<Screenshot[] | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const paged = usePaged(shots ?? [], 24, null);
  const index = shots?.findIndex((shot) => shot.path === selected) ?? -1;
  const current = shots?.[index];
  const dialog = useRef<HTMLDialogElement>(null);
  const report = (e: unknown) => toasts.push({ kind: "error", title: t("Couldn't read that folder"), body: errText(e) });

  useEffect(() => {
    const unlisten = listen("screenshot-saved", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      unlisten.then((stop) => stop());
      window.removeEventListener("focus", refresh);
    };
  }, []);

  useEffect(() => {
    let active = true;
    api.listScreenshots().then((items) => {
      if (!active) return;
      setShots(items);
      setError("");
      setSelected((path) => items.some((item) => item.path === path) ? path : null);
    }).catch((e) => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    const el = dialog.current;
    if (current && el && !el.open) el.showModal();
    if (!current && el?.open) el.close();
  }, [current]);

  const move = (offset: number) => {
    const next = shots?.[index + offset];
    if (next) setSelected(next.path);
  };

  return (
    <div className="library shots">
      <div className="lib-head">
        <button className="btn ghost" onClick={onBack}><Icon name="back" /> {t("Library")}</button>
        <h1>{t("Screenshots")}</h1>
        {shots && <span className="muted">{shots.length} · {fmtSize(shots.reduce((sum, item) => sum + item.size, 0))}</span>}
        <div className="spacer" />
        <button className="btn ghost" onClick={() => api.openScreenshotsFolder().catch(report)}>
          <Icon name="folder" /> {t("Open screenshots folder")}
        </button>
      </div>
      {error ? (
        <div className="empty" role="alert">
          <h2>{t("Couldn't read that folder")}</h2><p>{error}</p>
          <button className="btn ghost" onClick={refresh}>{t("Retry")}</button>
        </div>
      ) : !shots ? <p className="muted">{t("Loading…")}</p> : !shots.length ? (
        <div className="empty">
          <div className="empty-art"><Icon name="camera" size={40} /></div>
          <h2>{t("No screenshots yet")}</h2>
          <button className="btn" onClick={() => api.takeScreenshot().catch((e) => toasts.push({ kind: "error", title: t("Couldn't save screenshot"), body: errText(e) }))}>
            <Icon name="camera" /> {t("Take screenshot")}
          </button>
        </div>
      ) : (
        <div className="shot-grid">
          {paged.shown.map((shot) => (
            <button key={shot.path} className="card shot-card" title={shot.name} onClick={() => setSelected(shot.path)}>
              <span className="thumb"><ShotImage key={shot.modified} shot={shot} /></span>
              <span className="card-body">
                <span className="card-title">{shot.name}</span>
                <span className="card-meta">{new Date(shot.modified).toLocaleString(lang())} · {fmtSize(shot.size)}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      {paged.more && <div ref={paged.sentinel} className="load-more" />}
      <dialog ref={dialog} className="shot-viewer" aria-label={current?.name} onClose={() => setSelected(null)}
        onClick={(e) => { if (e.target === e.currentTarget) dialog.current?.close(); }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            move(e.key === "ArrowLeft" ? -1 : 1);
          }
        }}>
        {current && shots && <>
          <div className="lb-head">
            <strong className="card-title">{current.name}</strong>
            <span className="muted">{index + 1} / {shots.length}</span>
            <div className="spacer" />
            <button className="btn ghost small" onClick={() => api.showInFolder(current.path).catch(report)}><Icon name="folder" /> {t("Show in folder")}</button>
            <button className="icon-btn" aria-label={t("Close")} onClick={() => dialog.current?.close()}><Icon name="x" /></button>
          </div>
          <div className="shot-stage">
            <button className="lb-nav" aria-label={t("Previous screenshot")} disabled={index === 0} onClick={() => move(-1)}><Icon name="back" /></button>
            <ShotImage key={`${current.path}:${current.modified}`} shot={current} full />
            <button className="lb-nav next" aria-label={t("Next screenshot")} disabled={index === shots.length - 1} onClick={() => move(1)}><Icon name="back" /></button>
          </div>
        </>}
      </dialog>
    </div>
  );
}

function ShotImage({ shot, full = false }: { shot: Screenshot; full?: boolean }) {
  const [failed, setFailed] = useState(false);
  return failed ? <span className="muted">{t("Couldn't load image")}</span> : (
    <img src={fileUrl(shot.path)} alt={full ? shot.name : ""} loading={full ? "eager" : "lazy"} decoding="async" onError={() => setFailed(true)} />
  );
}
