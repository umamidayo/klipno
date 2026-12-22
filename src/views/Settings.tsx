import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { getVersion } from "@tauri-apps/api/app";
import { api, CLIP_SOUNDS, ClipSound, errText, RunningApp, SoundFile, fmtSize, Game, micParamsOf, Monitor, prettyHotkey, Settings, Status, UpdateInfo } from "../lib/api";
import { Icon } from "../components/Icon";
import { Select } from "../components/Select";
import { MicTester } from "../components/MicTester";
import { SoundTrimmer } from "../components/SoundTrimmer";
import { PatchNotes } from "../components/PatchNotes";
import { useConfirm } from "../components/Confirm";
import logo from "../assets/klipno.svg";
import { ACCENTS, applyTheme, PRESETS, resolveTheme, ThemeColors, TOKENS } from "../lib/theme";
import type { ToastApi } from "../components/Toasts";
import { lang, LANGUAGES, t } from "../lib/i18n";

const REPLAY = [15, 30, 60, 120, 300];
/** Clip length presets as `Seg` options (Settings and the Recording menu). */
export const replayOptions = () => REPLAY.map((r) => ({ v: r, label: r < 60 ? t("{n}s", { n: r }) : t("{n}m", { n: r / 60 }) }));
const FPS = [30, 60, 120, 144];
/** Audio bitrates, best first. 16 kbps and below are mono at a low sample rate (ffmpeg.rs `aac_args`). */
const AUDIO_QUALITIES = [
  { v: 320, label: "Ultra · {kbps} kbps" },
  { v: 192, label: "High · {kbps} kbps (default)" },
  { v: 128, label: "Medium · {kbps} kbps" },
  { v: 96, label: "Low · {kbps} kbps" },
  { v: 64, label: "{kbps} kbps · thin" },
  { v: 32, label: "{kbps} kbps · muffled" },
  { v: 16, label: "{kbps} kbps · phone call (mono)" },
  { v: 8, label: "{kbps} kbps · deep-fried (mono)" },
];
/** Output resolutions: YouTube's sizes, largest first. */
const HEIGHTS = [
  { v: 0, label: "Native" },
  { v: 2160, label: "4K (2160p)" },
  { v: 1440, label: "2K (1440p)" },
  { v: 1080, label: "1080p" },
  { v: 720, label: "720p" },
  { v: 480, label: "480p" },
  { v: 360, label: "360p" },
  { v: 240, label: "240p" },
  { v: 144, label: "144p" },
];

/** Each quality level's bitrate cap at 1080p60 (must match `preset_mbps` in ffmpeg.rs) and what it looks like. */
const QUALITY_INFO: Record<Settings["quality"], { title: string; text: string; mbps: number }> = {
  potato: { title: "Potato", text: "Tiny files for slow PCs or storage. Fast motion gets blurry and blocky.", mbps: 4 },
  low: { title: "Low", text: "Small files. Fast motion and fine detail look soft.", mbps: 8 },
  medium: { title: "Medium", text: "Good for sharing. Slight softness in fast action.", mbps: 15 },
  high: { title: "High", text: "Looks like the game in almost every scene.", mbps: 25 },
  ultra: { title: "Ultra", text: "Movie quality: fast motion and fine textures stay crisp.", mbps: 40 },
};
/** MB per minute at most, from a bitrate. */
const mbPerMin = (mbps: number) => Math.round((mbps * 60) / 8);
/** A preset's cap at this size and frame rate. Must match `preset_kbps` in ffmpeg.rs. */
const presetMbps = (q: Settings["quality"], w: number, h: number, fps: number) =>
  Math.max(0.5, QUALITY_INFO[q].mbps * Math.pow((w * h) / (1920 * 1080), 0.75) * Math.pow(fps / 60, 0.6));
const fmtMbps = (m: number) => (m < 10 ? m.toFixed(1) : String(Math.round(m)));
/** Recording size: the chosen display (or the primary, or 1080p) scaled to the output height, if set. */
function recordSize(s: Settings, monitors: Monitor[]): [number, number] {
  const m = monitors.find((x) => x.index === s.monitor) ?? monitors.find((x) => x.primary);
  const [w, h] = m ? [m.width, m.height] : [1920, 1080];
  return s.outputHeight ? [Math.round((w * s.outputHeight) / h / 2) * 2, s.outputHeight] : [w, h];
}

type Page = "general" | "screenshots" | "appearance" | "video" | "audio" | "games" | "storage" | "about";
const PAGES: { id: Page; label: string; icon: string }[] = [
  { id: "general", label: "General", icon: "settings" },
  { id: "screenshots", label: "Screenshots", icon: "camera" },
  { id: "appearance", label: "Appearance", icon: "palette" },
  { id: "video", label: "Video", icon: "monitor" },
  { id: "audio", label: "Audio", icon: "volume" },
  { id: "games", label: "Games", icon: "gamepad" },
  { id: "storage", label: "Storage", icon: "folder" },
  { id: "about", label: "About", icon: "clip" },
];

const SCREENSHOT_KEYS = [
  { key: "screenshotHotkey", label: "Fullscreen hotkey" },
  { key: "areaHotkey", label: "Area hotkey" },
  { key: "preferredHotkey", label: "Preferred mode hotkey" },
] as const;

function hotkeyConflict(draft: Settings) {
  const seen = new Map<string, string>();
  for (const { key, label } of [{ key: "hotkey", label: "Clip hotkey" } as const, ...SCREENSHOT_KEYS]) {
    const value = draft[key]?.trim();
    if (!value) continue;
    const normalized = prettyHotkey(value).toLowerCase().split("+").map((part) =>
      part.trim().replace(/^control$/, "ctrl").replace(/^(meta|win)$/, "super")
    ).sort().join("+");
    const other = seen.get(normalized);
    if (other) return t("{first} and {second} must use different hotkeys.", { first: t(other), second: t(label) });
    seen.set(normalized, label);
  }
  return null;
}

export default function SettingsView({ status, camera, toasts, onSaved }: { status: Status | null; camera?: Settings | null; toasts: ToastApi; onSaved?: (settings: Settings) => void }) {
  const [page, setPage] = useState<Page>("general");
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const confirm = useConfirm();

  useEffect(() => {
    api.getSettings().then((s) => {
      setSaved(s);
      setDraft(s);
    });
  }, []);

  // Preview the draft's theme live; leaving Settings goes back to the saved one.
  const savedRef = useRef(saved);
  savedRef.current = saved;
  useEffect(() => {
    if (draft) applyTheme(draft, true);
  }, [draft?.theme, draft?.accent, draft?.customThemes]);
  useEffect(() => () => void (savedRef.current && applyTheme(savedRef.current, true)), []);

  // Clip length and display can also change from the Recording menu: take them, so saving here doesn't undo them.
  useEffect(() => {
    const previous = savedRef.current;
    if (!camera || !previous) return;
    const patch: Partial<Settings> = {};
    if (camera.screenshotMode !== previous.screenshotMode) patch.screenshotMode = camera.screenshotMode;
    if (camera.screenshotDelay !== previous.screenshotDelay) patch.screenshotDelay = camera.screenshotDelay;
    if (camera.screenshotDelayScope !== previous.screenshotDelayScope) patch.screenshotDelayScope = camera.screenshotDelayScope;
    if (!Object.keys(patch).length) return;
    setSaved(s => s && { ...s, ...patch });
    setDraft(d => d && { ...d, ...patch });
  }, [camera?.screenshotMode, camera?.screenshotDelay, camera?.screenshotDelayScope]);
  const liveReplay = status?.replaySeconds;
  useEffect(() => {
    if (liveReplay === undefined || liveReplay === savedRef.current?.replaySeconds) return;
    setSaved((s) => s && { ...s, replaySeconds: liveReplay });
    setDraft((d) => d && { ...d, replaySeconds: liveReplay });
  }, [liveReplay]);
  const liveMonitor = status?.monitor;
  useEffect(() => {
    if (liveMonitor === undefined || liveMonitor === savedRef.current?.monitor) return;
    setSaved((s) => s && { ...s, monitor: liveMonitor });
    setDraft((d) => d && { ...d, monitor: liveMonitor });
  }, [liveMonitor]);

  if (!draft || !saved) return null;
  // Functional update, so several `set` calls in one handler all land.
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft((d) => d && { ...d, [k]: v });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);

  const conflict = hotkeyConflict(draft);
  const save = async () => {
    if (conflict) return;
    // New cleanup limits apply on save: say what goes to the Recycle Bin first.
    if (draft.autoCleanup !== saved.autoCleanup || draft.storageLimitGb !== saved.storageLimitGb || draft.maxClipAgeDays !== saved.maxClipAgeDays) {
      const p = await api.cleanupPreview(draft.autoCleanup, draft.storageLimitGb, draft.maxClipAgeDays).catch(() => null);
      if (
        p?.count &&
        !(await confirm({
          title: p.count === 1 ? t("Move 1 clip to the Recycle Bin?") : t("Move {n} clips to the Recycle Bin?", { n: p.count }),
          body: t("Your new cleanup limits remove the oldest clips now ({size}). Favorites are kept, and you can restore clips from the Recycle Bin.", { size: fmtSize(p.bytes) }),
          confirmLabel: t("Save and clean up"),
          danger: true,
        }))
      )
        return;
    }
    setBusy(true);
    try {
      const s = await api.saveSettings(draft);
      onSaved?.(s);
      // The whole UI re-renders in the new language.
      if (s.language !== saved.language) return location.reload();
      setSaved(s);
      setDraft(s);
      toasts.push({ kind: "success", title: t("Settings saved") });
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't save settings"), body: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  const props = { draft, saved, set, status, toasts };
  return (
    <div className="settings-layout">
      <nav className="settings-nav">
        <h1>{t("Settings")}</h1>
        {PAGES.map((p) => (
          <button key={p.id} className={page === p.id ? "on" : ""} onClick={() => setPage(p.id)}>
            <Icon name={p.icon} /> {t(p.label)}
          </button>
        ))}
      </nav>
      <div className="settings view-enter" key={page}>
        {page === "general" && <GeneralPage {...props} />}
        {page === "screenshots" && <ScreenshotsPage {...props} />}
        {page === "appearance" && <AppearancePage {...props} />}
        {page === "video" && <VideoPage {...props} />}
        {page === "audio" && <AudioPage {...props} />}
        {page === "games" && <GamesPage toasts={toasts} />}
        {page === "storage" && <StoragePage {...props} />}
        {page === "about" && <AboutPage {...props} />}
      </div>
      <div className={`savebar ${dirty ? "show" : ""}`}>
        <span aria-live="polite">{conflict ?? (status?.running ? t("You have unsaved changes (recording restarts if needed).") : t("You have unsaved changes."))}</span>
        <button className="btn ghost" onClick={() => setDraft(saved)}>{t("Discard")}</button>
        <button className="btn primary" onClick={save} disabled={busy || !!conflict}>{busy ? t("Saving…") : t("Save changes")}</button>
      </div>
    </div>
  );
}

interface PageProps {
  draft: Settings;
  saved: Settings;
  set: <K extends keyof Settings>(k: K, v: Settings[K]) => void;
  status: Status | null;
  toasts: ToastApi;
}

// ---------------------------------------------------------------- General

function GeneralPage({ draft, set }: PageProps) {
  return (
    <>
      <PageHeader title="General" desc="The essentials: what Klipno records and how you clip it." />
      <Section>
        <Field
          label="Record"
          hint={
            draft.captureMode === "games"
              ? "Records while a game is running. When you tab out, clips show a “Game not in focus” screen instead of your desktop."
              : draft.captureMode === "desktop"
                ? "Always records your screen, even with no game open."
                : "Nothing is recorded."
          }
        >
          <Seg
            value={draft.captureMode}
            onChange={(v) => set("captureMode", v)}
            options={[
              { v: "games", label: "Games" },
              { v: "desktop", label: "Desktop" },
              { v: "off", label: "Off" },
            ]}
          />
        </Field>
        <Field label="Clip hotkey" hint="Press it any time, even in-game, to save what just happened.">
          <HotkeyInput value={draft.hotkey} onChange={(v) => set("hotkey", v)} />
        </Field>
        <Field label="Language">
          <LanguageSelect value={draft.language} onChange={(v) => set("language", v)} />
        </Field>
        <Field label="Clip length" hint="How far back each clip goes: pick a preset or type any length from 5 seconds to 10 minutes.">
          <div className="row">
            <Seg value={draft.replaySeconds} onChange={(v) => set("replaySeconds", v)} options={replayOptions()} />
            <ClipLengthInput value={draft.replaySeconds} onChange={(v) => set("replaySeconds", v)} />
          </div>
        </Field>
      </Section>
      <Section title="Startup">
        <Field label="Launch when Windows starts" hint="Starts quietly in the tray, ready to clip.">
          <Toggle value={draft.launchAtStartup} onChange={(v) => set("launchAtStartup", v)} />
        </Field>
        <Field label="Start minimized" hint="Open to the tray instead of showing this window.">
          <Toggle value={draft.startMinimized} onChange={(v) => set("startMinimized", v)} />
        </Field>
        <Field label="Close to tray" hint="Closing the window keeps Klipno running (and recording) in the tray.">
          <Toggle value={draft.closeToTray} onChange={(v) => set("closeToTray", v)} />
        </Field>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- Screenshots

const DELAYS = [0, 3, 5, 10];

export function ScreenshotDelay({ value, onChange }: { value: number; onChange: (seconds: number) => void }) {
  const [text, setText] = useState(value ? String(value) : "");
  useEffect(() => setText(value ? String(value) : ""), [value]);
  const commit = () => {
    if (!text || !Number.isFinite(+text)) return setText(value ? String(value) : "");
    const seconds = Math.max(1, Math.min(60, Math.round(+text)));
    setText(String(seconds));
    onChange(seconds);
  };
  return (
    <div className="row">
      <Seg value={value} onChange={onChange} options={DELAYS.map((n) => ({ v: n, label: n ? t("{n}s", { n }) : "Off" }))} />
      <label className="row clip-len" title={t("Custom delay in seconds (1–60)")}>
        <input className="num" type="number" min={1} max={60} step={1} value={text}
          placeholder={t("Custom")} aria-label={t("Custom delay in seconds (1–60)")}
          onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
        <span className="unit">{t("sec")}</span>
      </label>
    </div>
  );
}

function ScreenshotsPage({ draft, set, toasts }: PageProps) {
  const defaultDir = `${draft.clipsDir.replace(/[\\/]+$/, "")}\\Screenshots`;
  const browse = async () => {
    try {
      const dir = await open({ directory: true, defaultPath: draft.screenshotDir || draft.clipsDir });
      if (typeof dir === "string") set("screenshotDir", dir);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't select folder"), body: errText(e) });
    }
  };
  const modes = [
    { v: "fullscreen" as const, label: "Fullscreen" },
    { v: "area" as const, label: "Area" },
  ];
  return (
    <>
      <PageHeader title="Screenshots" />
      <Section title="Hotkeys">
        {SCREENSHOT_KEYS.map(({ key, label }) => (
          <Field key={key} label={label} hint={key === "preferredHotkey" ? "Optional. Uses the same mode as the camera button." : undefined}>
            <div className="row">
              <HotkeyInput value={draft[key]} onChange={(v) => set(key, v)} />
              {draft[key] && <button className="btn ghost small" onClick={() => set(key, "")}>{t("Clear")}</button>}
            </div>
          </Field>
        ))}
      </Section>
      <Section title="Capture">
        <Field label="Preferred camera mode">
          <Seg value={draft.screenshotMode} options={modes} onChange={(v) => set("screenshotMode", v)} />
        </Field>
        <Field label="Capture delay" hint="Choose a preset or enter 1–60 seconds.">
          <ScreenshotDelay value={draft.screenshotDelay} onChange={(v) => set("screenshotDelay", v)} />
        </Field>
        {draft.screenshotDelay > 0 && (
          <>
            <Field label="Apply delay to">
              <Seg value={draft.screenshotDelayScope} options={[{ v: "both", label: "Both" }, ...modes]} onChange={(v) => set("screenshotDelayScope", v)} />
            </Field>
            <Field label="Show countdown">
              <Toggle value={draft.screenshotCountdown} onChange={(v) => set("screenshotCountdown", v)} />
            </Field>
          </>
        )}
        <Field label="Remember selected area">
          <Toggle value={draft.rememberArea} onChange={(v) => set("rememberArea", v)} />
        </Field>
        <Field label="Show mouse cursor">
          <Toggle value={draft.screenshotCursor} onChange={(v) => set("screenshotCursor", v)} />
        </Field>
      </Section>
      <Section title="Shutter sound">
        <Field label="Shutter sound">
          <Toggle value={draft.screenshotSound} onChange={(v) => set("screenshotSound", v)} />
        </Field>
        {draft.screenshotSound && (
          <>
            <div className="set-field block">
              <SoundPicker screenshot draft={draft} set={set} toasts={toasts} />
            </div>
            <Field label="Sound volume">
              <div className="row">
                <input type="range" aria-label={t("Sound volume")} min={0} max={1} step={0.05} value={draft.screenshotSoundVolume} onChange={(e) => set("screenshotSoundVolume", +e.target.value)} />
                <span className="value">{Math.round(draft.screenshotSoundVolume * 100)}%</span>
              </div>
            </Field>
          </>
        )}
      </Section>
      <Section title="Output">
        <Field label="Image format">
          <Seg value={draft.screenshotFormat} onChange={(v) => set("screenshotFormat", v)} options={[
            { v: "png", label: "PNG" }, { v: "jpg", label: "JPEG" }, { v: "webp", label: "WebP" },
          ]} />
        </Field>
        <Field label="Maximum resolution">
          <Select value={draft.screenshotHeight} onChange={(e) => set("screenshotHeight", +e.target.value)}>
            {HEIGHTS.map((h) => <option key={h.v} value={h.v}>{t(h.label)}</option>)}
          </Select>
        </Field>
        <Field label="Save screenshots to">
          <div className="row">
            <input className="grow" readOnly value={draft.screenshotDir || defaultDir} title={draft.screenshotDir || defaultDir} aria-label={t("Save screenshots to")} />
            <button className="btn ghost" onClick={browse}><Icon name="folder" /> {t("Browse")}</button>
            {draft.screenshotDir && <button className="btn ghost small" onClick={() => set("screenshotDir", "")}>{t("Reset to default")}</button>}
          </div>
        </Field>
        <Field label="Automatically copy to clipboard">
          <Toggle value={draft.screenshotCopy} onChange={(v) => set("screenshotCopy", v)} />
        </Field>
        <Field label="After capture">
          <Seg value={draft.screenshotAfter} onChange={(v) => set("screenshotAfter", v)} options={[
            { v: "save", label: "Save only" }, { v: "view", label: "View" }, { v: "edit", label: "Edit" },
          ]} />
        </Field>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- Appearance

function AppearancePage({ draft, set }: PageProps) {
  const custom = draft.customThemes.find((c) => `custom:${c.id}` === draft.theme);
  const current = resolveTheme({ ...draft, accent: "" });

  const createCustom = () => {
    const id = Date.now().toString(36);
    const base = PRESETS.find((p) => p.id === draft.theme)?.name ?? custom?.name ?? "Klipno";
    // Start from what's on screen, accent override included, so nothing jumps.
    const colors: Record<string, string> = { ...resolveTheme(draft) };
    const theme = { id, name: t("My {theme}", { theme: base }), colors };
    setMany({ customThemes: [...draft.customThemes, theme], theme: `custom:${id}`, accent: "" });
  };
  // `set` replaces one key from the same draft, so batch multi-key changes.
  const setMany = (patch: Partial<Settings>) => Object.entries(patch).forEach(([k, v]) => set(k as keyof Settings, v as never));
  const editCustom = (patch: { name?: string; colors?: Record<string, string> }) =>
    set("customThemes", draft.customThemes.map((c) => (c.id === custom!.id ? { ...c, ...patch } : c)));
  const deleteCustom = () => setMany({ customThemes: draft.customThemes.filter((c) => c.id !== custom!.id), theme: "klipno" });

  return (
    <>
      <PageHeader title="Appearance" desc="Pick a theme, or make your own. Changes preview right away; save to keep them." />
      <Section title="Theme">
        <div className="theme-grid">
          {PRESETS.map((p) => (
            <ThemeCard key={p.id} name={p.name} blurb={t(p.blurb)} colors={p.colors} on={draft.theme === p.id} onClick={() => set("theme", p.id)} />
          ))}
          {draft.customThemes.map((c) => (
            <ThemeCard
              key={c.id}
              name={c.name || t("Untitled")}
              blurb={t("Your theme")}
              colors={resolveTheme({ theme: `custom:${c.id}`, accent: "", customThemes: [c] })}
              on={draft.theme === `custom:${c.id}`}
              onClick={() => set("theme", `custom:${c.id}`)}
            />
          ))}
        </div>
      </Section>
      <Section>
        <Field label="Accent color" hint="Buttons, highlights and selections. Works with any theme.">
          <div className="swatches">
            <button className={`swatch default ${!draft.accent ? "on" : ""}`} onClick={() => set("accent", "")}>{t("Theme default")}</button>
            {ACCENTS.map((a) => (
              <button key={a} className={`swatch ${draft.accent === a ? "on" : ""}`} style={{ background: a }} aria-label={t("Accent {color}", { color: a })} onClick={() => set("accent", a)} />
            ))}
            <label className="color-input" title={t("Pick any color")}>
              <input type="color" value={draft.accent || current.accent} onChange={(e) => set("accent", e.target.value)} />
              {t("Custom")}
            </label>
          </div>
        </Field>
        <Field label="Custom theme" hint={custom ? "Editing your theme below." : "Copies the current theme so you can change any color."}>
          <button className="btn ghost" onClick={createCustom}><Icon name="plus" /> {custom ? t("Duplicate") : t("Create custom theme")}</button>
        </Field>
      </Section>
      {custom && (
        <Section title="Edit custom theme">
          <Field label="Name">
            <div className="row">
              <input className="grow" value={custom.name} maxLength={40} onChange={(e) => editCustom({ name: e.target.value })} />
              <button className="btn danger-outline" onClick={deleteCustom}><Icon name="trash" /> {t("Delete")}</button>
            </div>
          </Field>
          <div className="token-grid">
            {TOKENS.map((tok) => (
              <label key={tok.key}>
                {t(tok.label)}
                <span className="color-input">
                  <input type="color" value={current[tok.key]} onChange={(e) => editCustom({ colors: { ...current, [tok.key]: e.target.value } })} />
                  <span className="mono">{current[tok.key]}</span>
                </span>
              </label>
            ))}
          </div>
        </Section>
      )}
      <p className="muted small">{t("Animations follow Windows: turn off Settings → Accessibility → Visual effects → Animation effects to disable them.")}</p>
    </>
  );
}

export function ThemeCard({ name, blurb, colors: c, on, onClick }: { name: string; blurb: string; colors: ThemeColors; on: boolean; onClick: () => void }) {
  return (
    <button className={`theme-card ${on ? "on" : ""}`} onClick={onClick} aria-pressed={on}>
      <div className="theme-preview" style={{ background: c.bg }}>
        <div className="tp-side" style={{ background: c["bg-2"] }}>
          <i style={{ background: c.accent, width: "70%" }} />
          <i style={{ background: c["text-3"], width: "90%" }} />
          <i style={{ background: c["text-3"], width: "60%" }} />
        </div>
        <div className="tp-main">
          {[0, 1].map((n) => (
            <div key={n} className="tp-card" style={{ background: c.surface, border: `1px solid ${c.border}` }}>
              <i style={{ background: c["surface-2"], height: 16 }} />
              <i style={{ background: c.text, width: "80%" }} />
              <i style={{ background: c["text-2"], width: "50%" }} />
            </div>
          ))}
        </div>
      </div>
      <strong>{name}</strong>
      <small>{blurb}</small>
      {on && <span className="check"><Icon name="check" size={13} /></span>}
    </button>
  );
}

/** Any clip length in seconds; applied on Enter / blur and clamped to what the recorder supports. */
export function ClipLengthInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(+text);
    if (!isFinite(n) || n <= 0) return setText(String(value));
    const v = Math.max(5, Math.min(600, n));
    setText(String(v));
    onChange(v);
  };
  return (
    <label className="row clip-len" title={t("Custom length in seconds")}>
      <input
        className="num"
        type="number"
        min={5}
        max={600}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        aria-label={t("Clip length in seconds")}
      />
      <span className="unit">{t("sec")}</span>
    </label>
  );
}

// ---------------------------------------------------------------- Video

function VideoPage({ draft, set, status }: PageProps) {
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  useEffect(() => void api.listMonitors().then(setMonitors), []);
  const backends = status?.backends ?? [];
  const activeBackend = draft.encoder === "auto" ? backends[0] ?? "x264" : draft.encoder;
  const [rw, rh] = recordSize(draft, monitors);
  const mbpsOf = (q: Settings["quality"]) => presetMbps(q, rw, rh, draft.fps);
  const cur = mbpsOf(draft.quality);

  return (
    <>
      <PageHeader title="Video" desc="How your clips look. The defaults are a good balance of quality and file size." />
      <Section>
        {draft.rateControl === "quality" ? (
          <div className="set-field block">
            <div className="set-label">
              <span>{t("Quality")}</span>
              <small>
                {t("At {w}×{h}, {fps} fps: a fixed {mbps} Mbps, at most {mb} MB per minute (≈ {clipMb} MB per {secs}s clip). Changes with resolution and frame rate; a windowed game uses its window size. Higher? Set a custom bitrate under Advanced.", {
                  w: rw,
                  h: rh,
                  fps: draft.fps,
                  mbps: fmtMbps(cur),
                  mb: mbPerMin(cur),
                  clipMb: Math.round((cur * draft.replaySeconds) / 8),
                  secs: draft.replaySeconds,
                })}
              </small>
            </div>
            <div className="quality-grid" role="radiogroup" aria-label={t("Quality")}>
              {(Object.keys(QUALITY_INFO) as Settings["quality"][]).map((q) => (
                <button key={q} role="radio" aria-checked={draft.quality === q} className={`quality-card ${draft.quality === q ? "on" : ""}`} onClick={() => set("quality", q)}>
                  <span className="qc-top">
                    <strong>{t(QUALITY_INFO[q].title)}</strong>
                    {/* High is what new installs start on (settings.rs). */}
                    {q === "high" && <span className="qc-badge">{t("Default")}</span>}
                  </span>
                  <span className="qc-text">{t(QUALITY_INFO[q].text)}</span>
                  <span className="qc-size">{fmtMbps(mbpsOf(q))} Mbps · {mbPerMin(mbpsOf(q))} MB/min</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <Field label="Quality" hint="Using a custom bitrate instead (see Advanced).">
            <span className="muted small">{draft.bitrateMbps} Mbps</span>
          </Field>
        )}
        <Field label="Frame rate">
          <Seg value={draft.fps} onChange={(v) => set("fps", v)} options={FPS.map((f) => ({ v: f, label: t("{n} fps", { n: f }) }))} />
        </Field>
        <Field
          label="Resolution"
          hint={
            !draft.outputHeight
              ? "Records at your screen's resolution (most efficient)."
              : draft.outputHeight === recordSize({ ...draft, outputHeight: 0 }, monitors)[1]
                ? "Same as your screen, so nothing is scaled."
                : draft.outputHeight > recordSize({ ...draft, outputHeight: 0 }, monitors)[1]
                  ? "Bigger than your screen: it's upscaled, which adds no detail and uses some CPU."
                  : "Scaling down uses some CPU. Native is the most efficient."
          }
        >
          <Select value={draft.outputHeight} onChange={(e) => set("outputHeight", +e.target.value)}>
            {HEIGHTS.map((h) => (
              <option key={h.v} value={h.v}>{t(h.label)}</option>
            ))}
          </Select>
        </Field>
        <Field label="Show mouse cursor">
          <Toggle value={draft.captureCursor} onChange={(v) => set("captureCursor", v)} />
        </Field>
      </Section>

      <Advanced>
        <Field
          label="Hide other windows when you tab out of a game"
          hint="On: while you're tabbed out, clips show a “Game not in focus” screen. Off: clips show whatever is on your screen."
        >
          <Toggle value={draft.gameCapture === "window"} onChange={(v) => set("gameCapture", v ? "window" : "monitor")} />
        </Field>
        <Field label="Display for Desktop mode">
          <Select value={draft.monitor} onChange={(e) => set("monitor", +e.target.value)}>
            {monitors.map((m) => (
              <option key={m.index} value={m.index}>
                {t(m.primary ? "Display {n} ({w}×{h}), primary" : "Display {n} ({w}×{h})", { n: m.index + 1, w: m.width, h: m.height })}
              </option>
            ))}
            {monitors.length === 0 && <option value={0}>{t("Display {n}", { n: 1 })}</option>}
          </Select>
        </Field>
        <Field label="Rate control" hint={draft.rateControl === "quality" ? "The quality preset's fixed bitrate." : "Your own bitrate: fast action uses about this much (briefly up to 1.5×); quiet scenes use less."}>
          <Seg
            value={draft.rateControl}
            onChange={(v) => set("rateControl", v)}
            options={[
              { v: "quality", label: "Preset" },
              { v: "bitrate", label: "Custom bitrate" },
            ]}
          />
        </Field>
        {draft.rateControl === "bitrate" && (
          <Field label="Bitrate" hint={t("Up to ≈ {mb} MB per {secs}s clip. 20–50 Mbps suits 1080p60; 50–100 for 1440p/4K.", { mb: Math.round((draft.bitrateMbps * draft.replaySeconds) / 8), secs: draft.replaySeconds })}>
            <div className="row">
              <input type="range" min={5} max={150} step={1} value={draft.bitrateMbps} onChange={(e) => set("bitrateMbps", +e.target.value)} />
              <input className="num" type="number" min={2} max={300} value={draft.bitrateMbps} onChange={(e) => set("bitrateMbps", Math.max(2, Math.min(300, +e.target.value || 0)))} />
              <span className="unit">Mbps</span>
            </div>
          </Field>
        )}
        <Field label="Encoder" hint={backends.length ? t("Your GPU encoder: {list}", { list: backends.map((b) => b.toUpperCase()).join(", ") }) : "No GPU encoder found, so the CPU (x264) is used."}>
          <Select value={draft.encoder} onChange={(e) => set("encoder", e.target.value as Settings["encoder"])}>
            <option value="auto">{t("Automatic ({encoder})", { encoder: (backends[0] ?? "x264").toUpperCase() })}</option>
            {backends.map((b) => (
              <option key={b} value={b}>{b.toUpperCase()}</option>
            ))}
            <option value="x264">CPU (x264)</option>
          </Select>
        </Field>
        <Field label="Codec" hint={draft.codec === "h264" ? "Plays everywhere: browsers, phones, video editors." : draft.codec === "av1" ? "Smallest files; needs a recent GPU (RTX 40 / RX 7000 / Arc)." : "Smaller files, but Windows may need the HEVC extension to play them."}>
          <div className="seg">
            {(["h264", "hevc", "av1"] as const).map((c) => (
              <button key={c} className={draft.codec === c ? "on" : ""} disabled={activeBackend === "x264" && c !== "h264"} onClick={() => set("codec", c)}>
                {c === "h264" ? "H.264" : c.toUpperCase()}
              </button>
            ))}
          </div>
        </Field>
        <Field
          label="Replay buffer"
          hint={
            draft.bufferLocation === "memory"
              ? t("In RAM: nothing is written to your drive until you save a clip. Uses up to ≈ {mb} MB of memory.", { mb: bufferMb(draft) })
              : "Small rolling files on your drive, constantly rewritten."
          }
        >
          <Seg
            value={draft.bufferLocation}
            onChange={(v) => set("bufferLocation", v)}
            options={[
              { v: "disk", label: "Disk" },
              { v: "memory", label: "Memory (RAM)" },
            ]}
          />
        </Field>
        <Field label="FFmpeg location" hint={status?.ffmpegVersion ? t("Found: {version}", { version: status.ffmpegVersion.replace(/^ffmpeg version /, "FFmpeg ") }) : "Leave empty to find it automatically."}>
          <input className="grow" placeholder={t("Automatic")} value={draft.ffmpegPath} onChange={(e) => set("ffmpegPath", e.target.value)} />
        </Field>
      </Advanced>
    </>
  );
}

/** Rough upper bound of the in-memory buffer: video + audio for the replay length plus margin. */
function bufferMb(s: Settings): number {
  // Native size isn't known here: assume 16:9 at the output height (or 1080p).
  const h = s.outputHeight || 1080;
  const videoMbps = s.rateControl === "bitrate" ? s.bitrateMbps * 1.5 : presetMbps(s.quality, (h * 16) / 9, h, s.fps);
  const audioMbps = ((s.systemAudio ? 1 : 0) + (s.micEnabled ? 1 : 0)) * (s.audioKbps / 1000);
  return Math.round(((videoMbps + audioMbps) * (s.replaySeconds + 6)) / 8 / 10) * 10;
}

// ---------------------------------------------------------------- Audio

function AudioPage(props: PageProps) {
  const { draft, saved, set } = props;
  const [mics, setMics] = useState<string[]>([]);
  const [outputs, setOutputs] = useState<string[]>([]);
  useEffect(() => {
    api.listMics().then(setMics);
    api.listOutputs().then(setOutputs);
  }, []);

  return (
    <>
      <PageHeader title="Audio" desc="What you hear in your clips: your microphone and your game (and anything else your PC plays)." />
      <Section title="Microphone">
        <Field label="Record my microphone">
          <div className="row">
            <Toggle value={draft.micEnabled} onChange={(v) => set("micEnabled", v)} />
            <input type="range" min={0} max={2} step={0.05} value={draft.micVolume} disabled={!draft.micEnabled} onChange={(e) => set("micVolume", +e.target.value)} />
            <span className="value">{Math.round(draft.micVolume * 100)}%</span>
          </div>
        </Field>
        {draft.micEnabled && (
          <>
            <Field label="Microphone">
              <Select value={draft.micDevice} onChange={(e) => set("micDevice", e.target.value)}>
                <option value="">{t("Windows default")}</option>
                {mics.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </Select>
            </Field>
            <Field
              label="Mic keybind"
              hint={draft.micMode === "push" ? "Your mic records only while you hold one of these keys." : draft.micMode === "toggle" ? "Press one of these keys to mute or unmute your mic in clips." : "Your mic records all the time."}
            >
              <div className="seg">
                {(["always", "push", "toggle"] as const).map((m) => (
                  <button key={m} className={draft.micMode === m ? "on" : ""} onClick={() => set("micMode", m)}>
                    {m === "always" ? t("Always on") : m === "push" ? t("Push to talk") : t("Toggle")}
                  </button>
                ))}
              </div>
            </Field>
            {draft.micMode !== "always" && (
              <Field label="Keys" hint="Add the push-to-talk keys you use in Discord, OBS or your game; any of them works. Klipno doesn't block them, so those apps still get the key.">
                <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
                  {draft.micBinds.map((b, i) => (
                    <div className="row" key={i}>
                      <HotkeyInput value={b} mouse onChange={(v) => set("micBinds", draft.micBinds.map((x, j) => (j === i ? v : x)))} />
                      <button className="icon-btn" title={t("Remove key")} onClick={() => set("micBinds", draft.micBinds.filter((_, j) => j !== i))}><Icon name="trash" /></button>
                    </div>
                  ))}
                  <button className="btn ghost small" onClick={() => set("micBinds", [...draft.micBinds, ""])}><Icon name="plus" /> {t("Add key")}</button>
                </div>
              </Field>
            )}
            <div className="set-field block">
              <MicTester
                device={draft.micDevice}
                params={micParamsOf(draft)}
                mode={draft.micMode}
                keys={draft.micBinds}
                unsaved={(["micEnabled", "micDevice", "micMode", "micBinds", "micVolume", "micEffects", "micGate", "micGateThresholdDb", "micNoiseSuppression", "micHighPass"] as const).some((k) => JSON.stringify(draft[k]) !== JSON.stringify(saved[k]))}
                onThreshold={(db) => set("micGateThresholdDb", db)}
              />
            </div>
          </>
        )}
      </Section>

      <Section title="Game & system sound">
        <Field label="Record game sound" hint="Everything your PC plays, including voice chat.">
          <div className="row">
            <Toggle value={draft.systemAudio} onChange={(v) => set("systemAudio", v)} />
            <input type="range" min={0} max={2} step={0.05} value={draft.systemVolume} disabled={!draft.systemAudio} onChange={(e) => set("systemVolume", +e.target.value)} />
            <span className="value">{Math.round(draft.systemVolume * 100)}%</span>
          </div>
        </Field>
        {draft.systemAudio && (
          <Field label="Record from" hint="Pick “All outputs” if your game and voice chat play through different devices.">
            <Select value={draft.systemAudioDevice} onChange={(e) => set("systemAudioDevice", e.target.value)}>
              <option value="">{t("Default output (follows Windows)")}</option>
              <option value="*">{t("All outputs")}</option>
              {outputs.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </Select>
          </Field>
        )}
      </Section>

      <NotificationsPage {...props} />

      {/* Less common: fine-tuning how the mic sounds, then file-level audio settings. */}
      {draft.micEnabled && (
        <Section title="Mic effects">
        <Field label="Use mic effects" hint="Noise removal, a noise gate and a rumble filter. Off records your mic as it is.">
          <Toggle value={draft.micEffects} onChange={(v) => set("micEffects", v)} />
        </Field>
        {draft.micEffects && (
          <>
          <Field label="Remove background noise" hint="AI noise removal: fans, keyboard, hum and room noise. Your voice stays.">
            <Toggle value={draft.micNoiseSuppression} onChange={(v) => set("micNoiseSuppression", v)} />
          </Field>
          <Field label="Only record when I speak" hint="A noise gate: your mic stays silent until you're louder than the threshold. Set it with the mic test above.">
            <div className="row">
              <input type="range" min={-70} max={0} step={1} value={draft.micGateThresholdDb} disabled={!draft.micGate} onChange={(e) => set("micGateThresholdDb", +e.target.value)} />
              <span className="value wide">{draft.micGateThresholdDb} dB</span>
              <Toggle value={draft.micGate} onChange={(v) => set("micGate", v)} />
            </div>
          </Field>
          <Field label="Cut low rumble" hint="Removes desk bumps, AC hum and breath pops (below 80 Hz).">
            <Toggle value={draft.micHighPass} onChange={(v) => set("micHighPass", v)} />
          </Field>
          </>
        )}
        </Section>
      )}

      {/* Applies to every track (game, mic and the mix), so not under either. */}
      <Section title="Audio quality & tracks">
        <Field
          label="Audio quality"
          hint={t(draft.audioKbps <= 16 ? "AAC at {kbps} kbps per track, in mono at a lower sample rate: about {mb} MB per minute. Sound quality drops a lot." : "AAC at {kbps} kbps per track: about {mb} MB per minute. High is clear for game sound and voice; Ultra suits music.", { kbps: draft.audioKbps, mb: ((draft.audioKbps * 60) / 8000).toFixed(1) })}
        >
          <Select value={draft.audioKbps} onChange={(e) => set("audioKbps", +e.target.value)}>
            {AUDIO_QUALITIES.map((q) => (
              <option key={q.v} value={q.v}>{t(q.label, { kbps: q.v })}</option>
            ))}
          </Select>
        </Field>
        <Field label="Separate audio tracks" hint="Clips always have one track with game + mic mixed (what most players use). Turn this on to also keep game and mic as their own tracks, for video editors.">
          <Toggle value={draft.separateAudioTracks} onChange={(v) => set("separateAudioTracks", v)} />
        </Field>
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- Notifications & sound

function NotificationsPage({ draft, saved, set, toasts }: PageProps) {
  return (
    <>
      <Section title="Notifications & sound" desc="How Klipno lets you know it's recording and that a clip was saved.">
        <Field label="Clip sound" hint="Plays the moment you press the hotkey. It's never recorded into the clip.">
          <Toggle value={draft.playSoundOnSave} onChange={(v) => set("playSoundOnSave", v)} />
        </Field>
        {draft.playSoundOnSave && (
          <>
            <div className="set-field block">
              <SoundPicker draft={draft} set={set} toasts={toasts} />
            </div>
            <Field label="Sound volume">
              <div className="row">
                <input type="range" min={0} max={1} step={0.05} value={draft.clipSoundVolume} onChange={(e) => set("clipSoundVolume", +e.target.value)} />
                <span className="value">{Math.round(draft.clipSoundVolume * 100)}%</span>
              </div>
            </Field>
          </>
        )}
        <Field label="On-screen notifications" hint="A small toast in the corner when recording starts and when you clip. It's hidden from your recordings.">
          <div className="row">
            <button className="btn ghost small" onClick={() => api.testOverlay()} disabled={!saved.showOverlay}>{t("Preview")}</button>
            <Toggle value={draft.showOverlay} onChange={(v) => set("showOverlay", v)} />
          </div>
        </Field>
      </Section>
    </>
  );
}

const AUDIO_EXTS = ["mp3", "ogg", "oga", "opus", "wav", "flac", "m4a", "aac"];

/** Built-in sounds plus the user's sound library: pick one, preview any, add or remove files. */
function SoundPicker({ draft, set, toasts, screenshot = false }: Pick<PageProps, "draft" | "set" | "toasts"> & { screenshot?: boolean }) {
  const soundKey = screenshot ? "screenshotSoundKind" : "clipSound";
  const pathKey = screenshot ? "screenshotSoundPath" : "clipSoundPath";
  const sound = draft[soundKey];
  const soundPath = draft[pathKey];
  const volume = screenshot ? draft.screenshotSoundVolume : draft.clipSoundVolume;
  const [files, setFiles] = useState<SoundFile[]>([]);
  /** A picked file waiting in the trimmer. */
  const [trimming, setTrimming] = useState<string | null>(null);
  const refresh = () => api.listSounds().then(setFiles).catch(() => {});
  useEffect(() => void refresh(), []);

  const preview = (sound: ClipSound, path = "") =>
    api.previewSound(sound, path, volume).catch((e) => toasts.push({ kind: "error", title: t("Couldn't play that sound"), body: errText(e) }));
  const pickFile = (path: string) => {
    set(soundKey, "custom");
    set(pathKey, path);
  };
  const add = async () => {
    const f = await open({ filters: [{ name: t("Audio"), extensions: AUDIO_EXTS }] });
    if (typeof f !== "string") return;
    await api.allowSoundPreview(f).catch(() => {});
    setTrimming(f);
  };
  const importTrimmed = async (start: number, length: number) => {
    const f = trimming!;
    setTrimming(null);
    try {
      const added = await api.importSound(f, start, length);
      await refresh();
      pickFile(added.path);
      preview("custom", added.path);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't add that sound"), body: errText(e) });
    }
  };
  const remove = async (path: string) => {
    try {
      await api.removeSound(path);
      if (draft.clipSoundPath === path) {
        if (draft.clipSound === "custom") set("clipSound", "chime");
        set("clipSoundPath", "");
      }
      if (draft.screenshotSoundPath === path) {
        if (draft.screenshotSoundKind === "custom") set("screenshotSoundKind", "shutter");
        set("screenshotSoundPath", "");
      }
      refresh();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't remove that sound"), body: errText(e) });
    }
  };

  // A custom file chosen before the library existed still shows up, so it can be seen and changed.
  const legacy = sound === "custom" && soundPath && !files.some((f) => f.path === soundPath);
  const rows = [
    ...CLIP_SOUNDS.map((b) => ({ key: b.id, label: t(b.label), desc: t(b.desc), on: sound === b.id, pick: () => set(soundKey, b.id), play: () => preview(b.id), remove: undefined as (() => void) | undefined })),
    ...files.map((f) => ({ key: f.path, label: f.name, desc: t("Your sound"), on: sound === "custom" && soundPath === f.path, pick: () => pickFile(f.path), play: () => preview("custom", f.path), remove: () => remove(f.path) })),
    ...(legacy ? [{ key: "legacy", label: soundPath.split(/[\\/]/).pop()!, desc: t("File outside the library"), on: true, pick: () => {}, play: () => preview("custom", soundPath), remove: undefined }] : []),
  ];

  return (
    <div className="sound-list" role="radiogroup" aria-label={t(screenshot ? "Shutter sound" : "Clip sound")}>
      {rows.map((r) => (
        <div key={r.key} className={`sound-row ${r.on ? "on" : ""}`}>
          <button className="icon-btn" title={t("Preview {name}", { name: r.label })} onClick={r.play}><Icon name="play" /></button>
          <button className="sound-pick" role="radio" aria-checked={r.on} onClick={() => { r.pick(); r.play(); }}>
            <strong>{r.label}</strong>
            <small>{r.desc}</small>
          </button>
          {r.on && <Icon name="check" />}
          {r.remove && <button className="icon-btn" title={t("Remove from library")} onClick={r.remove}><Icon name="trash" /></button>}
        </div>
      ))}
      <div className="sound-foot">
        <span className="muted small">{t("Add your own MP3, OGG, WAV, FLAC or M4A file, then pick the part to use (up to 10 seconds). Klipno keeps a copy.")}</span>
        <div className="spacer" />
        <button className="btn ghost" onClick={add}><Icon name="plus" /> {t("Add sound file")}</button>
      </div>
      {trimming && <SoundTrimmer path={trimming} volume={volume} onCancel={() => setTrimming(null)} onAdd={importTrimmed} />}
    </div>
  );
}

// ---------------------------------------------------------------- Games

function GamesPage({ toasts }: { toasts: ToastApi }) {
  const [games, setGames] = useState<Game[]>([]);
  const refresh = () => api.listGames().then(setGames);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 4000);
    return () => clearInterval(timer);
  }, []);

  const [picking, setPicking] = useState(false);
  const addPath = async (path: string) => {
    try {
      const g = await api.addGame(path);
      setPicking(false);
      refresh();
      toasts.push({ kind: "success", title: t("Added {name}", { name: g.name }), body: t("Klipno records it whenever it runs.") });
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't add game"), body: errText(e) });
    }
  };
  const browse = async () => {
    const path = await open({ filters: [{ name: t("Programs"), extensions: ["exe"] }] });
    if (typeof path === "string") addPath(path);
  };
  const add = () => setPicking(true);

  return (
    <>
      <PageHeader title="Games" desc="Games are found automatically (Steam, Epic, Riot, GOG, EA, Xbox, or anything fullscreen). Ignore anything that isn't a game, or add one that was missed." />
      <Section>
        {games.length === 0 && (
          <div className="set-field">
            <span className="muted">{t("No games yet. Launch one and it will show up here.")}</span>
          </div>
        )}
        {games.filter((g) => g.enabled).map((g) => (
          <div className="set-field game-row" key={g.exe}>
            <div className="set-label">
              <GameName game={g} onRenamed={refresh} />
              <small title={g.path}>
                {g.exe} · {g.manual ? t("added by you") : g.lastSeen ? t("last played {date}", { date: new Date(g.lastSeen).toLocaleDateString(lang()) }) : t("detected")}
              </small>
            </div>
            <div className="set-control">
              <button className="btn ghost small" title={t("Never record this app, even when it runs again")} onClick={() => api.updateGame(g.exe, { enabled: false }).then(refresh)}>
                <Icon name="eyeOff" size={16} /> {t("Ignore")}
              </button>
            </div>
          </div>
        ))}

        <div className="set-field">
          <div className="spacer" />
          <button className="btn ghost" onClick={add}><Icon name="plus" /> {t("Add game")}</button>
        </div>
      </Section>

      {/* Always here but folded away. Ignored apps stay in the list (switched off), which is what
          keeps them from being detected again. */}
      <Advanced label={t("Ignored apps ({n})", { n: games.filter((g) => !g.enabled).length })}>
        {!games.some((g) => !g.enabled) && (
          <div className="set-field">
            <span className="muted small">{t("Nothing ignored. Use Ignore on a game above, or in the Recording menu while it's recording. Ignored apps are never recorded, even when they run again.")}</span>
          </div>
        )}
          {games.filter((g) => !g.enabled).map((g) => (
            <div className="set-field game-row" key={g.exe}>
              <div className="set-label">
                <span>{g.name}</span>
                <small title={g.path}>{g.exe}</small>
              </div>
              <div className="set-control">
                <div className="row">
                  <button className="icon-btn" title={t("Forget it: if it's a game, it can be detected again")} onClick={() => api.removeGame(g.exe).then(refresh)}>
                    <Icon name="trash" />
                  </button>
                  <button className="btn ghost small" onClick={() => api.updateGame(g.exe, { enabled: true }).then(refresh)}>
                    <Icon name="eye" size={16} /> {t("Record again")}
                  </button>
                </div>
              </div>
            </div>
          ))}
      </Advanced>

      {picking && <AddGameDialog games={games} onPick={addPath} onBrowse={browse} onClose={() => setPicking(false)} />}
    </>
  );
}

/** The game's name; click to rename it (e.g. "aion2" -> "Aion 2"). Used for new clips' names and folders. */
function GameName({ game, onRenamed }: { game: Game; onRenamed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(game.name);
  const commit = async () => {
    setEditing(false);
    const n = name.trim();
    if (n && n !== game.name) await api.updateGame(game.exe, { name: n });
    else setName(game.name);
    onRenamed();
  };
  if (editing)
    return (
      <input
        className="rename"
        autoFocus
        value={name}
        maxLength={60}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") {
            e.stopPropagation();
            setName(game.name);
            setEditing(false);
          }
        }}
      />
    );
  return (
    <button className="card-title game-name" title={t("Rename")} onClick={() => { setName(game.name); setEditing(true); }}>
      <span>{game.name}</span>
      <Icon name="edit" size={13} />
    </button>
  );
}

/** "Add game": pick from what's running right now, with a file browser as the fallback. */
function AddGameDialog({ games, onPick, onBrowse, onClose }: { games: Game[]; onPick: (path: string) => void; onBrowse: () => void; onClose: () => void }) {
  const [apps, setApps] = useState<RunningApp[] | null>(null);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const load = () => api.runningApps().then(setApps).catch(() => setApps([]));
    load();
    // A game launched while this is open shows up by itself.
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const q = query.trim().toLowerCase();
  const shown = (apps ?? []).filter((a) => !q || a.title.toLowerCase().includes(q) || a.exe.includes(q));
  const added = new Set(games.map((g) => g.exe));

  // Portal: the settings page's own styling would otherwise confine the "fixed" backdrop to it.
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal picker" role="dialog" aria-labelledby="addgame-title">
        <div className="trimmer-head">
          <div>
            <h2 id="addgame-title">{t("Add a game")}</h2>
            <p className="muted small">{t("Start the game, then pick it here. The list updates by itself.")}</p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label={t("Close")}><Icon name="x" size={18} /></button>
        </div>
        <label className="search picker-search">
          <Icon name="search" />
          <input
            autoFocus
            placeholder={t("Search running apps")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && shown.length === 1 && !added.has(shown[0].exe) && onPick(shown[0].path)}
          />
        </label>
        <div className="picker-list">
          {apps === null && <div className="picker-empty"><span className="spinner" /> {t("Looking for running apps…")}</div>}
          {apps && shown.length === 0 && (
            <div className="picker-empty">{q ? t("Nothing running matches \"{query}\".", { query: query.trim() }) : t("No apps with a window are running.")}</div>
          )}
          {shown.map((a) => {
            const has = added.has(a.exe);
            return (
              <button key={a.exe} className="picker-row" disabled={has} onClick={() => onPick(a.path)} title={a.path}>
                <Icon name="gamepad" size={18} />
                <span>
                  <strong>{a.title}</strong>
                  <small>{a.exe}</small>
                </span>
                {has ? <span className="picker-badge">{t("Already added")}</span> : <span className="picker-add"><Icon name="plus" /> {t("Add")}</span>}
              </button>
            );
          })}
        </div>
        <div className="modal-actions">
          <span className="muted small">{t("Game not running?")}</span>
          <button className="btn ghost" onClick={onBrowse}><Icon name="folder" /> {t("Browse for its .exe")}</button>
          <div className="spacer" />
          <button className="btn ghost" onClick={onClose}>{t("Done")}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- Storage

function StoragePage({ draft, set }: PageProps) {
  const [usage, setUsage] = useState<{ count: number; bytes: number } | null>(null);
  useEffect(() => {
    // Linked folders belong to other apps: they don't count toward the limit.
    api.listClips().then((c) => {
      const own = c.filter((x) => !x.linked);
      setUsage({ count: own.length, bytes: own.reduce((s, x) => s + x.size, 0) });
    });
  }, []);
  const limitBytes = draft.storageLimitGb * 1024 ** 3;
  // What saving these limits would remove right away, re-asked as they change.
  const [preview, setPreview] = useState<{ count: number; bytes: number; free: number | null } | null>(null);
  useEffect(() => {
    const id = setTimeout(() => api.cleanupPreview(draft.autoCleanup, draft.storageLimitGb, draft.maxClipAgeDays).then(setPreview, () => setPreview(null)), 250);
    return () => clearTimeout(id);
  }, [draft.autoCleanup, draft.storageLimitGb, draft.maxClipAgeDays]);
  /** Turning the limit on starts above what the clips use now (next 50 GB), so nothing goes at once. */
  const toggleLimit = (on: boolean) => set("storageLimitGb", on ? Math.max(50, Math.ceil(((usage?.bytes ?? 0) / 1024 ** 3 + 1) / 50) * 50) : 0);
  const browse = async () => {
    const dir = await open({ directory: true, defaultPath: draft.clipsDir });
    if (typeof dir === "string") set("clipsDir", dir);
  };
  const addLinked = async () => {
    const dir = await open({ directory: true });
    if (typeof dir === "string" && !draft.linkedFolders.includes(dir)) set("linkedFolders", [...draft.linkedFolders, dir]);
  };

  return (
    <>
      <PageHeader title="Storage" desc="Where clips are saved, and how much space they're allowed to use." />
      {usage && (
        <div className="usage-card">
          <div>
            <strong>{fmtSize(usage.bytes)}</strong>
            <span className="muted"> {usage.count === 1 ? t("used by 1 clip") : t("used by {n} clips", { n: usage.count })}</span>
            {draft.storageLimitGb > 0 && <span className="muted"> {t("of {n} GB", { n: draft.storageLimitGb })}</span>}
            {preview?.free != null && <span className="muted"> · {t("{size} free on this drive", { size: fmtSize(preview.free) })}</span>}
          </div>
          {draft.storageLimitGb > 0 && (
            <div className="usage-bar">
              <div style={{ width: `${Math.min(100, (usage.bytes / limitBytes) * 100)}%` }} />
            </div>
          )}
        </div>
      )}
      <Section>
        <Field label="Save clips to">
          <div className="row">
            <input className="grow" value={draft.clipsDir} onChange={(e) => set("clipsDir", e.target.value)} />
            <button className="btn ghost" onClick={browse}><Icon name="folder" /> {t("Browse")}</button>
            <button className="icon-btn" title={t("Open folder")} onClick={() => api.openClipsFolder()}><Icon name="export" /></button>
          </div>
        </Field>
        <Field label="Sort clips into game folders" hint="Each clip goes in a folder named after the game.">
          <Toggle value={draft.organizeByApp} onChange={(v) => set("organizeByApp", v)} />
        </Field>
        <Field label="Linked folders" hint="Clips in these folders show in the Library where they are. Klipno never copies, moves or cleans them up. Add more from Library → Import.">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-end" }}>
              {draft.linkedFolders.length === 0 && <span className="muted small">{t("No linked folders yet.")}</span>}
              {draft.linkedFolders.map((f) => (
                <div className="row" key={f}>
                  <span className="mono small">{f}</span>
                  <button className="icon-btn" title={t("Remove from the Library (the clips stay where they are)")} onClick={() => set("linkedFolders", draft.linkedFolders.filter((x) => x !== f))}>
                    <Icon name="x" />
                  </button>
                </div>
              ))}
              <button className="btn ghost" onClick={addLinked}><Icon name="folder" /> {t("Add folder")}</button>
            </div>
          </Field>
      </Section>
      <Section title="Storage limit" desc="Keeps your clips folder from filling your drive.">
        <Field
          label="Limit the clips folder size"
          hint={draft.autoCleanup ? "When your clips go over this size, the oldest are removed first." : "When your clips reach this size, Klipno stops saving new ones until you remove some in the Library."}
        >
          <div className="row">
            {draft.storageLimitGb > 0 && (
              <>
                <input
                  className="num"
                  type="number"
                  min={1}
                  step={10}
                  value={draft.storageLimitGb}
                  onChange={(e) => set("storageLimitGb", Math.max(1, +e.target.value || 1))}
                />
                <span className="unit">GB</span>
              </>
            )}
            <Toggle value={draft.storageLimitGb > 0} onChange={toggleLimit} />
          </div>
        </Field>
        <Field label="Remove old clips automatically" hint="Makes room by moving the oldest clips to the Recycle Bin, instead of stopping. Favorites are never removed.">
          <Toggle value={draft.autoCleanup} onChange={(v) => set("autoCleanup", v)} />
        </Field>
        {draft.autoCleanup && (
          <Field label="Remove clips older than">
          <Select value={draft.maxClipAgeDays} onChange={(e) => set("maxClipAgeDays", +e.target.value)}>
            <option value={0}>{t("Never")}</option>
            <option value={7}>{t("1 week")}</option>
            <option value={30}>{t("1 month")}</option>
            <option value={90}>{t("3 months")}</option>
            <option value={365}>{t("1 year")}</option>
          </Select>
        </Field>
        )}
        {!!preview?.count && (
          <div className="set-field block">
            <span className="ex-warn">
              <Icon name="alert" size={14} />
              {preview.count === 1
                ? t("Saving moves 1 clip ({size}) to the Recycle Bin now.", { size: fmtSize(preview.bytes) })
                : t("Saving moves {n} clips ({size}) to the Recycle Bin now.", { n: preview.count, size: fmtSize(preview.bytes) })}
            </span>
          </div>
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- About

function AboutPage({ status, draft, set, toasts }: PageProps) {
  const [version, setVersion] = useState("");
  useEffect(() => void getVersion().then(setVersion), []);
  const ffmpeg = useMemo(() => status?.ffmpegVersion?.match(/ffmpeg version (\S+)/)?.[1], [status?.ffmpegVersion]);
  const [notes, setNotes] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      const u = await api.checkUpdate();
      setUpdate(u);
      if (!u.available) toasts.push({ kind: "success", title: t("Klipno is up to date") });
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't check for updates"), body: errText(e) });
    } finally {
      setChecking(false);
    }
  };
  const install = async () => {
    if (!update) return;
    setInstalling(true);
    try {
      await api.installUpdate(update);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't update"), body: errText(e) });
      setInstalling(false);
    }
  };
  return (
    <>
      <PageHeader title="About" />
      <div className="about-card">
        <img src={logo} alt="" className="about-logo" />
        <div>
          <h2>Klipno {version && <span className="version">v{version}</span>}</h2>
          <p className="muted">{t("Lightweight, private game clipping. No accounts, no uploads.")}</p>
        </div>
      </div>
      <Section title="Updates">
        <Field label="Version">
          <span className="mono">{version || "…"}</span>
        </Field>
        <Field label="Updates" hint={update ? (update.available ? t("Klipno {version} is ready to install.", { version: update.latest }) : "You have the latest version.") : "Klipno checks GitHub for new releases."}>
          {update?.available ? (
            <button className="btn primary" onClick={install} disabled={installing}>
              <Icon name="download" /> {installing ? t("Updating…") : t("Update to {version}", { version: update.latest })}
            </button>
          ) : (
            <button className="btn ghost" onClick={check} disabled={checking}>
              <Icon name="restore" /> {checking ? t("Checking…") : t("Check for updates")}
            </button>
          )}
        </Field>
        <Field label="Check automatically" hint="Look for a new version when Klipno starts.">
          <Toggle value={draft.autoUpdateCheck} onChange={(v) => set("autoUpdateCheck", v)} />
        </Field>
      </Section>
      <Section>
        <Field label="What's new" hint="Patch notes for every version.">
          <button className="btn ghost" onClick={() => setNotes(true)}><Icon name="info" /> {t("Patch notes")}</button>
        </Field>
        <Field label="FFmpeg">
          <span className="mono">{ffmpeg ?? t("not found")}</span>
        </Field>
        <Field label="Video encoder">
          <span className="mono">{status?.backends?.length ? status.backends.map((b) => b.toUpperCase()).join(", ") : "CPU (x264)"}</span>
        </Field>
        <Field label="Logs" hint="If something goes wrong, the log file shows what happened.">
          <button className="btn ghost" onClick={() => api.openLogsFolder()}><Icon name="folder" /> {t("Open logs folder")}</button>
        </Field>
      </Section>
      {notes && <PatchNotes onClose={() => setNotes(false)} />}
    </>
  );
}

// ---------------------------------------------------------------- building blocks

function PageHeader({ title, desc }: { title: string; desc?: string }) {
  return (
    <div className="page-header">
      <h2>{t(title)}</h2>
      {desc && <p className="muted">{t(desc)}</p>}
    </div>
  );
}

function Section({ title, desc, children }: { title?: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="set-section">
      {title && <h3>{t(title)}</h3>}
      {desc && <p className="muted small">{t(desc)}</p>}
      <div className="set-fields">{children}</div>
    </section>
  );
}

/** A collapsed fold-out for settings most people never need; `label` replaces "Advanced". */
function Advanced({ label, children }: { label?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="set-section">
      <button className="advanced-toggle" onClick={() => setOpen(!open)}>
        <Icon name="chevronDown" /> {label ?? (open ? t("Hide advanced") : t("Advanced"))}
      </button>
      {open && <div className="set-fields">{children}</div>}
    </section>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="set-field">
      <div className="set-label">
        <span>{t(label)}</span>
        {hint && <small>{t(hint)}</small>}
      </div>
      <div className="set-control">{children}</div>
    </div>
  );
}

export function Seg<V extends string | number>({ value, options, onChange }: { value: V; options: { v: V; label: string }[]; onChange: (v: V) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={String(o.v)} className={value === o.v ? "on" : ""} onClick={() => onChange(o.v)}>
          {t(o.label)}
        </button>
      ))}
    </div>
  );
}

/** "" follows Windows. */
export function LanguageSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} aria-label={t("Language")}>
      <option value="">{t("Same as Windows")}</option>
      {LANGUAGES.map((l) => (
        <option key={l.code} value={l.code}>{l.name}</option>
      ))}
    </Select>
  );
}

export function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return <button role="switch" aria-checked={value} className={`toggle ${value ? "on" : ""}`} onClick={() => onChange(!value)}><span /></button>;
}

const MOD_CODES = new Set(["ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight"]);

/** `mouse`: also accept mouse buttons 3-5 and a lone modifier (e.g. Left Ctrl), as push-to-talk keys. */
export function HotkeyInput({ value, onChange, mouse }: { value: string; onChange: (v: string) => void; mouse?: boolean }) {
  const [listening, setListening] = useState(false);
  return (
    <button
      className={`hotkey ${listening ? "listening" : ""}`}
      onClick={() => setListening(true)}
      onBlur={() => setListening(false)}
      onMouseDown={(e) => {
        if (!mouse || !listening || e.button === 0 || e.button === 2) return;
        e.preventDefault(); // the back/forward buttons would otherwise navigate
        onChange(`Mouse${e.button + 1}`);
        setListening(false);
      }}
      onMouseUp={(e) => mouse && e.button > 2 && e.preventDefault()}
      onKeyUp={(e) => {
        // A modifier released with nothing else pressed is bound on its own.
        if (mouse && listening && MOD_CODES.has(e.code)) {
          onChange(e.code);
          setListening(false);
        }
      }}
      onKeyDown={(e) => {
        if (!listening) return;
        e.preventDefault();
        if (e.code === "Escape") return setListening(false);
        if (MOD_CODES.has(e.code)) return;
        const parts = [];
        if (e.ctrlKey) parts.push("Ctrl");
        if (e.altKey) parts.push("Alt");
        if (e.shiftKey) parts.push("Shift");
        if (e.metaKey) parts.push("Super");
        parts.push(e.code);
        onChange(parts.join("+"));
        setListening(false);
      }}
    >
      {listening ? (mouse ? t("Press a key or mouse button…") : t("Press keys…")) : prettyHotkey(value).split("+").join(" + ") || t("Not set")}
    </button>
  );
}
