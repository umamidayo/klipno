import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText, fmtSize } from "../lib/api";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";
import { t } from "../lib/i18n";

type Scan = { count: number; bytes: number; folders: string[] };

/** Brings clips over from Medal, OBS, NVIDIA or any folder into the Klipno library. */
export function ImportClips({ onClose, toasts }: { onClose: () => void; toasts: ToastApi }) {
  const [sources, setSources] = useState<[string, string][]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [copy, setCopy] = useState(true);
  const [progress, setProgress] = useState<[number, number] | null>(null);

  useEffect(() => void api.importSources().then(setSources, () => {}), []);
  useEffect(() => {
    setScan(null);
    if (source) api.importScan(source).then(setScan, (e) => toasts.push({ kind: "error", title: t("Couldn't read that folder"), body: errText(e) }));
  }, [source, toasts]);

  const browse = async () => {
    const dir = await open({ directory: true, title: t("Folder with your old clips") });
    if (typeof dir === "string") setSource(dir);
  };
  const run = async () => {
    if (!source) return;
    setProgress([0, scan?.count ?? 0]);
    const un = await listen<[number, number]>("import-progress", (e) => setProgress(e.payload));
    try {
      const r = await api.importClips(source, copy);
      toasts.push(
        r.failed.length
          ? { kind: "error", title: t("Imported {n}, {failed} failed", { n: r.imported, failed: r.failed.length }), body: r.failed.slice(0, 3).join("\n") }
          : { kind: "success", title: r.imported === 1 ? t("Imported 1 clip") : t("Imported {n} clips", { n: r.imported }) },
      );
      onClose();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Import failed"), body: errText(e) });
      setProgress(null);
    } finally {
      un();
    }
  };
  const busy = progress !== null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal picker import" role="dialog" aria-labelledby="import-title">
        <h2 id="import-title">{t("Import clips")}</h2>
        <p className="muted small">{t("Bring the clips you made with Medal, OBS, NVIDIA or any other app into Klipno. Clips in game folders keep their folder; the rest go to \"Imported\".")}</p>
        <div className="import-sources">
          {sources.map(([label, path]) => (
            <button key={path} className={`import-src ${source === path ? "on" : ""}`} onClick={() => setSource(path)} disabled={busy}>
              <strong>{label}</strong>
              <span className="muted small">{path}</span>
            </button>
          ))}
          <button className={`import-src ${source && !sources.some(([, p]) => p === source) ? "on" : ""}`} onClick={browse} disabled={busy}>
            <strong><Icon name="folder" size={14} /> {t("Choose a folder…")}</strong>
            <span className="muted small">{source && !sources.some(([, p]) => p === source) ? source : t("Any folder with videos (mp4, mkv, mov, webm)")}</span>
          </button>
        </div>
        {source && (
          <div className="import-summary">
            {!scan ? (
              <span className="muted small">{t("Looking for videos…")}</span>
            ) : scan.count === 0 ? (
              <span className="muted small">{t("No videos found there (Klipno looks 3 folders deep).")}</span>
            ) : (
              <>
                <strong>{scan.count === 1 ? t("1 video") : t("{n} videos", { n: scan.count })} · {fmtSize(scan.bytes)}</strong>
                <span className="muted small">{t("Into: {folders}", { folders: scan.folders.slice(0, 6).join(", ") })}{scan.folders.length > 6 ? t(" and {n} more", { n: scan.folders.length - 6 }) : ""}</span>
                <div className="seg">
                  <button className={copy ? "on" : ""} onClick={() => setCopy(true)} disabled={busy}>{t("Copy")}</button>
                  <button className={!copy ? "on" : ""} onClick={() => setCopy(false)} disabled={busy}>{t("Move")}</button>
                </div>
                <span className="muted small">{copy ? t("The originals stay where they are (uses more disk space).") : t("Frees the space: the clips leave the old folder, so the other app won't show them anymore.")}</span>
              </>
            )}
          </div>
        )}
        <div className="modal-actions">
          {progress ? (
            <div className="progress inline">
              <div style={{ width: `${progress[1] ? Math.round((progress[0] / progress[1]) * 100) : 0}%` }} />
              <span>{t("Importing {done} / {total}", { done: progress[0], total: progress[1] })}</span>
            </div>
          ) : (
            <>
              <button className="btn ghost" onClick={onClose}>{t("Cancel")}</button>
              <button className="btn primary" onClick={run} disabled={!scan?.count}>
                <Icon name="download" /> {scan?.count === 1 ? (copy ? t("Copy 1 clip") : t("Move 1 clip")) : t(copy ? "Copy {n} clips" : "Move {n} clips", { n: scan?.count || "" })}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
