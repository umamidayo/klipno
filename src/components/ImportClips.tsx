import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, errText, fmtSize, ImportScan } from "../lib/api";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";
import { t } from "../lib/i18n";
import { useConfirm } from "./Confirm";
import { startImport, useImport } from "../lib/importJob";

type Mode = "copy" | "move" | "link";

/** Opens a suggested folder in Explorer, to check it's the right one before importing. */
function OpenFolder({ path, toasts }: { path: string; toasts: ToastApi }) {
  return (
    <button
      className="icon-btn"
      title={t("Open folder")}
      aria-label={t("Open folder")}
      onClick={() => api.openFolder(path).catch((e) => toasts.push({ kind: "error", title: t("Couldn't read that folder"), body: errText(e) }))}
    >
      <Icon name="export" />
    </button>
  );
}

/** Brings clips over from Medal, OBS, NVIDIA or any folder into the Klipno library, or shows them where they are. */
export function ImportClips({ onClose, toasts }: { onClose: () => void; toasts: ToastApi }) {
  const [sources, setSources] = useState<[string, string][]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [scan, setScan] = useState<ImportScan | null>(null);
  const [mode, setMode] = useState<Mode>("copy");
  const confirm = useConfirm();
  const [clipsDir, setClipsDir] = useState("");
  useEffect(() => void api.getSettings().then((s) => setClipsDir(s.clipsDir), () => {}), []);

  useEffect(() => void api.importSources().then(setSources, () => {}), []);
  useEffect(() => {
    setScan(null);
    if (source) api.importScan(source).then(setScan, (e) => toasts.push({ kind: "error", title: t("Couldn't read that folder"), body: errText(e) }));
  }, [source, toasts]);

  const browse = async () => {
    const dir = await open({ directory: true, title: t("Folder with your old clips") });
    if (typeof dir === "string") setSource(dir);
  };
  // Room on the library's drive (what's left after keeping space free for recording).
  const need = !scan || mode === "link" ? 0 : mode === "copy" ? scan.needCopy : scan.needMove;
  const noRoom = scan?.free != null && need > scan.free;

  const link = async () => {
    if (!source) return;
    try {
      await api.linkFolder(source);
      toasts.push({ kind: "success", title: t("Added {name} to the Library", { name: source.split(/[\\/]/).filter(Boolean).pop() ?? source }) });
      onClose();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Import failed"), body: errText(e) });
    }
  };
  /** Spells out what will happen and waits for a yes: nothing starts from a single click. */
  const confirmed = () => {
    if (!source || !scan) return Promise.resolve(false);
    const n = scan.count;
    const files: [string, string] = [t("Clips"), `${n === 1 ? t("1 video") : t("{n} videos", { n })} · ${fmtSize(scan.bytes)}`];
    if (mode === "link")
      return confirm({
        title: t("Add this folder to the Library?"),
        body: t("Klipno shows the clips from where they are. Nothing is copied, moved or changed, and automatic cleanup never deletes them."),
        details: [[t("Folder"), source], files],
        confirmLabel: t("Add to the Library"),
      });
    const more = scan.folders.length > 6 ? t(" and {n} more", { n: scan.folders.length - 6 }) : "";
    return confirm({
      title: mode === "copy" ? t("Copy these clips into Klipno?") : t("Move these clips into Klipno?"),
      body:
        mode === "copy"
          ? t("The originals stay where they are (uses more disk space).")
          : t("Each original is removed from the old folder once its copy is complete. The other app won't show them anymore."),
      details: [
        [t("From"), source],
        [t("To"), clipsDir],
        files,
        [t("Into folders"), scan.folders.slice(0, 6).join(", ") + more],
        [t("Space used"), scan.free == null ? fmtSize(need) : t("{need} of {free} available", { need: fmtSize(need), free: fmtSize(scan.free) })],
      ],
      confirmLabel: n === 1 ? (mode === "copy" ? t("Copy 1 clip") : t("Move 1 clip")) : t(mode === "copy" ? "Copy {n} clips" : "Move {n} clips", { n }),
      danger: mode === "move",
    });
  };

  const run = async () => {
    if (!source || !(await confirmed())) return;
    if (mode === "link") return link();
    // Runs in the background: the title bar shows progress and a Stop button.
    startImport(source, mode === "copy").catch((e) => toasts.push({ kind: "error", title: t("Import failed"), body: errText(e) }));
    onClose();
  };
  const busy = useImport().progress !== null;
  /** A folder picked with "Choose a folder…" (not one of the suggestions). */
  const custom = source && !sources.some(([, p]) => p === source) ? source : null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal picker import" role="dialog" aria-labelledby="import-title">
        <h2 id="import-title">{t("Import clips")}</h2>
        <p className="muted small">{t("Bring the clips you made with Medal, OBS, NVIDIA or any other app into Klipno. Clips in game folders keep their folder; the rest go to \"Imported\".")}</p>
        <div className="import-sources">
          {sources.map(([label, path]) => (
            <div key={path} className="import-src-row">
              <button className={`import-src ${source === path ? "on" : ""}`} onClick={() => setSource(path)}>
                <strong>{label}</strong>
                <span className="muted small">{path}</span>
              </button>
              <OpenFolder path={path} toasts={toasts} />
            </div>
          ))}
          <div className="import-src-row">
            <button className={`import-src ${custom ? "on" : ""}`} onClick={browse}>
              <strong><Icon name="folder" size={14} /> {t("Choose a folder…")}</strong>
              <span className="muted small">{custom ?? t("Any folder with videos (mp4, mkv, mov, webm)")}</span>
            </button>
            {custom && <OpenFolder path={custom} toasts={toasts} />}
          </div>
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
                {mode !== "link" && <span className="muted small">{t("Into: {folders}", { folders: scan.folders.slice(0, 6).join(", ") })}{scan.folders.length > 6 ? t(" and {n} more", { n: scan.folders.length - 6 }) : ""}</span>}
                <div className="seg">
                  <button className={mode === "copy" ? "on" : ""} onClick={() => setMode("copy")}>{t("Copy")}</button>
                  <button className={mode === "move" ? "on" : ""} onClick={() => setMode("move")}>{t("Move")}</button>
                  <button className={mode === "link" ? "on" : ""} onClick={() => setMode("link")}>{t("Keep in place")}</button>
                </div>
                <span className="muted small">
                  {mode === "copy"
                    ? t("The originals stay where they are (uses more disk space).")
                    : mode === "move"
                      ? t("Frees the space: the clips leave the old folder, so the other app won't show them anymore.")
                      : t("Klipno shows the clips from where they are. Nothing is copied, moved or changed, and automatic cleanup never deletes them.")}
                </span>
                {noRoom && (
                  <span className="ex-warn">
                    <Icon name="alert" size={14} /> {t("Not enough space: this needs {need}, but only {free} is available ({keep} GB stays free for recording).", { need: fmtSize(need), free: fmtSize(scan.free!), keep: 2 })}
                  </span>
                )}
              </>
            )}
          </div>
        )}
        <div className="modal-actions">
          {/* One import at a time; linking a folder copies nothing, so it's fine meanwhile. */}
          {busy && mode !== "link" && <span className="ex-warn"><Icon name="info" size={14} /> {t("An import is already running. Follow it in the top bar.")}</span>}
          <button className="btn ghost" onClick={onClose}>{t("Cancel")}</button>
          <button className="btn primary" onClick={run} disabled={!scan?.count || noRoom || (busy && mode !== "link")}>
                {mode === "link" ? (
                  <><Icon name="folder" /> {t("Add to the Library")}</>
                ) : (
                  <><Icon name="download" /> {scan?.count === 1 ? (mode === "copy" ? t("Copy 1 clip") : t("Move 1 clip")) : t(mode === "copy" ? "Copy {n} clips" : "Move {n} clips", { n: scan?.count || "" })}</>
                )}
          </button>
        </div>
      </div>
    </div>
  );
}
