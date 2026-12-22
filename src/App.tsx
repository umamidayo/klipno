import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errText, prettyHotkey, Settings, Status } from "./lib/api";
import Library from "./views/Library";
import SettingsView from "./views/Settings";
import Welcome from "./views/Welcome";
import Home from "./views/Home";
// The editor is the biggest part of the app: it loads the first time the Edit tab opens.
const Studio = lazy(() => import("./views/Studio"));
import { Toasts, useToasts } from "./components/Toasts";
import { Icon } from "./components/Icon";
import { WindowControls } from "./components/TitleBar";
import { ModeMenu } from "./components/ModeMenu";
import { ScreenshotMenu } from "./components/ScreenshotMenu";
import { ErrorBoundary } from "./components/ErrorBoundary";
import logo from "./assets/klipno.svg";
import { t } from "./lib/i18n";
import { importToast, stopImport, useImport, watchImports } from "./lib/importJob";

type View =
  | { name: "home" }
  /** `auto`: open Auto-edit with these clips. `add`: put these clips at the end of the timeline. */
  | { name: "edit"; auto?: string[]; add?: string[] }
  /** `open`: clip to show in the viewer over the library. */
  | { name: "library"; open?: string; shot?: { path: string; edit: boolean } }
  | { name: "settings" };

export default function App() {
  const [view, setView] = useState<View>({ name: "home" });
  const [status, setStatus] = useState<Status | null>(null);
  /** Only needed to know whether to show the first-run welcome. */
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => void api.getSettings().then(setSettings).catch(() => {}), []);
  const onboarding = settings !== null && !settings.onboarded;
  const [libraryVersion, setLibraryVersion] = useState(0);
  /** Counts saves (button or hotkey); each new value replays the Save clip button's snip effect. */
  const [snips, setSnips] = useState(0);
  const [captures, setCaptures] = useState(0);
  const toasts = useToasts();
  const toastRef = useRef(toasts);
  toastRef.current = toasts;
  /** Clip job id -> its toast, so "Clipped! saving…" becomes "Clip saved". */
  const pendingClips = useRef(new Map<number, number>());

  useEffect(() => {
    api.getStatus().then(setStatus);
    const un = [
      listen<Status>("status", (e) => setStatus(e.payload)),
      // Hotkey pressed: show feedback immediately; the same toast updates when the clip is ready.
      listen<{ id: number; label: string; secs: number }>("clip-started", (e) => {
        setSnips((n) => n + 1);
        const toastId = toastRef.current.push({ kind: "progress", title: t("Clipped!"), body: t("{label} · last {secs}s · saving…", e.payload) });
        pendingClips.current.set(e.payload.id, toastId);
      }),
      listen<{ id: number; path: string; hiddenSecs: number }>("clip-saved", (e) => {
        setLibraryVersion((v) => v + 1);
        const { id, path, hiddenSecs } = e.payload;
        const toast = {
          kind: "success" as const,
          title: t("Clip saved"),
          body: path.split(/[\\/]/).pop() + (hiddenSecs >= 0.5 ? t(" · {secs}s hidden while tabbed out", { secs: Math.round(hiddenSecs) }) : ""),
          action: { label: t("Show"), run: () => api.showInFolder(path) },
        };
        const toastId = pendingClips.current.get(id);
        pendingClips.current.delete(id);
        if (toastId === undefined || !toastRef.current.update(toastId, toast)) toastRef.current.push(toast);
      }),
      listen<[string, boolean]>("screenshot-saved", ({ payload: [path, area] }) => {
        setCaptures((n) => n + 1);
        toastRef.current.push({
          kind: "success",
          title: t("Screenshot saved"),
          body: path.split(/[\\/]/).pop(),
          areaPath: area ? path : undefined,
          action: area ? undefined : { label: t("Show"), run: () => api.showInFolder(path) },
        });
      }),
      listen<[string, boolean]>("open-screenshot", ({ payload: [path, edit] }) => {
        setView({ name: "library", shot: { path, edit } });
      }),
      listen<string>("screenshot-copy-error", ({ payload }) => {
        toastRef.current.push({ kind: "error", title: t("Couldn’t copy screenshot"), body: payload });
      }),
      listen<string>("screenshot-error", ({ payload }) => {
        toastRef.current.push({ kind: "error", title: t("Couldn't save screenshot"), body: t(payload) });
      }),
      listen("library-changed", () => setLibraryVersion((v) => v + 1)),
      listen<{ id: number; error: string }>("clip-error", (e) => {
        const toast = { kind: "error" as const, title: t("Couldn't save clip"), body: e.payload.error };
        const toastId = pendingClips.current.get(e.payload.id);
        pendingClips.current.delete(e.payload.id);
        if (toastId === undefined || !toastRef.current.update(toastId, toast)) toastRef.current.push(toast);
      }),
    ];
    return () => un.forEach((p) => p.then((f) => f()));
  }, []);

  // Imports run in the background; their result arrives as a toast wherever you are.
  useEffect(() => watchImports((r) => toastRef.current.push(importToast(r))), []);
  const importing = useImport();

  // Once per launch, after onboarding: quietly look for a newer Klipno and offer it.
  const checkedUpdate = useRef(false);
  useEffect(() => {
    if (checkedUpdate.current || !settings || onboarding || !settings.autoUpdateCheck) return;
    checkedUpdate.current = true;
    api
      .checkUpdate()
      .then((u) => {
        if (!u.available) return;
        toastRef.current.push({
          kind: "info",
          title: t("Klipno {version} is out", { version: u.latest }),
          body: t("Update now, or later from Settings → About."),
          action: {
            label: t("Update"),
            run: () => api.installUpdate(u).catch((e) => toastRef.current.push({ kind: "error", title: t("Couldn't update"), body: errText(e) })),
          },
        });
      })
      .catch(() => {});
  }, [settings, onboarding]);

  const saveNow = useCallback(async () => {
    try {
      await api.saveClip();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't save clip"), body: errText(e) });
    }
  }, [toasts]);

  const toLibrary = useCallback(() => setView({ name: "library" }), []);
  const inLibrary = view.name === "library";
  const areaMode = settings?.screenshotMode === "area";
  const cameraKey = settings?.preferredHotkey || (areaMode ? settings?.areaHotkey : settings?.screenshotHotkey);

  return (
    <div className="app">
      <header className="titlebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <img className="brand-mark" src={logo} alt="" draggable={false} data-tauri-drag-region />
          Klipno
        </div>
        {!onboarding && (
        <>
        <nav className="tabs">
          <button className={view.name === "home" ? "tab active" : "tab"} onClick={() => setView({ name: "home" })}>
            {t("Home")}
          </button>
          <button className={inLibrary ? "tab active" : "tab"} onClick={toLibrary}>
            {t("Library")}
          </button>
          <button className={view.name === "edit" ? "tab active" : "tab"} onClick={() => setView({ name: "edit" })}>
            {t("Edit")}
          </button>
          <button className={view.name === "settings" ? "tab active" : "tab"} onClick={() => setView({ name: "settings" })}>
            {t("Settings")}
          </button>
        </nav>
        <div className="spacer" data-tauri-drag-region />
        {importing.progress && (
          <div
            className="import-pill"
            title={t("Importing clips in the background")}
            style={{ "--done": `${(importing.progress[0] / Math.max(1, importing.progress[1])) * 100}%` } as React.CSSProperties}
          >
            <span className="spinner" />
            <span>{importing.stopping ? t("Stopping…") : t("Importing {done} / {total}", { done: importing.progress[0], total: importing.progress[1] })}</span>
            <button className="icon-btn" onClick={stopImport} disabled={importing.stopping} title={t("Stops safely: the clip being copied is discarded and its original stays where it was.")} aria-label={t("Stop")}>
              <Icon name="x" size={14} />
            </button>
          </div>
        )}
        <ModeMenu status={status} toasts={toasts} />
        <div className="camera-group">
        <button
          className="btn ghost"
          aria-label={t("Take screenshot")}
          title={`${t("Take screenshot")} · ${areaMode ? t("Area") : t("Fullscreen")}${cameraKey && !status?.hotkeyError ? ` (${prettyHotkey(cameraKey)})` : ""}`}
          disabled={!status || status.mode === "off" || (status.mode === "games" && !status.target)}
          onClick={() => api.takeScreenshot().catch((e) => toasts.push({ kind: "error", title: t("Couldn't save screenshot"), body: errText(e) }))}
        >
          <span key={captures} className={captures ? "camera-lens captured" : "camera-lens"} aria-hidden="true">
            <Icon name="camera" size={19} />
          </span>
        </button>
        {settings && <ScreenshotMenu settings={settings} onSaved={setSettings} toasts={toasts} />}
        </div>
        <button
          className="btn primary save-btn"
          onClick={saveNow}
          disabled={!status?.running}
          title={
            !status?.running
              ? t("Not recording right now")
              : status.hotkey && !status.hotkeyError
                ? t("Save the last {secs}s (or press {key} anywhere)", { secs: status.replaySeconds, key: prettyHotkey(status.hotkey) })
                : t("Save the last {secs}s", { secs: status.replaySeconds })
          }
        >
          {/* Keyed on `snips`, so each save remounts these and their animations play again. */}
          <span className={snips ? "snip-icon go" : "snip-icon"} key={`i${snips}`}><Icon name="scissors" /></span> {t("Save clip")}
          {status?.hotkey && !status.hotkeyError && <kbd>{prettyHotkey(status.hotkey)}</kbd>}
          {snips > 0 && (
            <>
              <span className="snip-shine" key={`s${snips}`} aria-hidden />
              <span className="snip-ring" key={`r${snips}`} aria-hidden />
            </>
          )}
        </button>
        </>
        )}
        {onboarding && <div className="spacer" data-tauri-drag-region />}
        <div className="titlebar-sep" />
        <WindowControls />
      </header>

      {status?.error && status.mode !== "off" && !status.running && status.target && (
        <div className="banner error">
          <Icon name="alert" />
          <span>{status.error}</span>
        </div>
      )}
      {status?.hotkeyError && (
        <div className="banner warn">
          <Icon name="alert" />
          <span>{status.hotkeyError}</span>
          <button className="btn ghost small" onClick={() => setView({ name: "settings" })}>{t("Change hotkey")}</button>
        </div>
      )}

      <main className="content view-enter" key={onboarding ? "welcome" : view.name}>
        <ErrorBoundary resetKey={view.name}>
        {onboarding && <Welcome initial={settings} onDone={setSettings} toasts={toasts} />}
        {!onboarding && view.name === "home" && (
          <Home
            status={status}
            version={libraryVersion}
            onOpen={(path) => setView({ name: "library", open: path })}
            onLibrary={toLibrary}
            onMontage={(clips) => setView({ name: "edit", auto: clips })}
            toasts={toasts}
          />
        )}
        {!onboarding && view.name === "edit" && (
          <Suspense fallback={<div className="muted small" style={{ padding: 24 }}><span className="spinner" /> {t("Opening the editor…")}</div>}>
            <Studio
              autoClips={view.auto}
              addClips={view.add}
              version={libraryVersion}
              onExported={(path) => {
                setLibraryVersion((v) => v + 1);
                setView({ name: "library", open: path });
              }}
              toasts={toasts}
            />
          </Suspense>
        )}
        {!onboarding && view.name === "library" && (
          <Library
            version={libraryVersion}
            status={status}
            initialOpen={view.open}
            initialShot={view.shot}
            onMontage={(clips) => setView({ name: "edit", auto: clips })}
            onAddToEdit={(clips) => setView({ name: "edit", add: clips })}
            toasts={toasts}
          />
        )}
        {!onboarding && view.name === "settings" && <SettingsView status={status} camera={settings} toasts={toasts} onSaved={setSettings} />}
        </ErrorBoundary>
      </main>
      <Toasts toasts={toasts} />
    </div>
  );
}
