import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { getVersion } from "@tauri-apps/api/app";
import { api, errText, prettyHotkey, Settings } from "../lib/api";
import { ACCENTS, applyTheme, PRESETS } from "../lib/theme";
import { Icon } from "../components/Icon";
import type { ToastApi } from "../components/Toasts";
import { ClipLengthInput, HotkeyInput, LanguageSelect, Seg, ThemeCard, Toggle } from "./Settings";
import logo from "../assets/klipno.svg";
import { setLanguage, t, tx } from "../lib/i18n";

const STEPS = ["welcome", "look", "recording", "clips", "done"] as const;
type Step = (typeof STEPS)[number];
const REPLAY = [15, 30, 60, 120];

/** First-run setup: the few choices that matter, in the app's own look. Everything stays editable in Settings. */
export default function Welcome({ initial, onDone, toasts }: { initial: Settings; onDone: (s: Settings) => void; toasts: ToastApi }) {
  const [draft, setDraft] = useState(initial);
  const [step, setStep] = useState<Step>("welcome");
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const i = STEPS.indexOf(step);
  const next = () => setStep(STEPS[Math.min(STEPS.length - 1, i + 1)]);
  const back = () => setStep(STEPS[Math.max(0, i - 1)]);

  useEffect(() => applyTheme(draft, true), [draft.theme, draft.accent]);
  // Switch the language live, so the rest of setup reads in it.
  const [, rerender] = useState(0);
  useEffect(() => void setLanguage(draft.language).then(() => rerender((n) => n + 1)), [draft.language]);

  const finish = async (s: Settings) => {
    setBusy(true);
    try {
      // New users start fresh: no patch notes for the version they just installed.
      onDone(await api.saveSettings({ ...s, onboarded: true, lastSeenVersion: await getVersion() }));
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't save your choices"), body: errText(e) });
      setBusy(false);
    }
  };
  // Skipping keeps the defaults (and the original theme).
  const skip = () => {
    applyTheme(initial, true);
    finish(initial);
  };

  const browse = async () => {
    const dir = await open({ directory: true, defaultPath: draft.clipsDir });
    if (typeof dir === "string") set("clipsDir", dir);
  };

  return (
    <div className="welcome">
      <div className="welcome-card">
        {step !== "welcome" && step !== "done" && (
          <div className="welcome-progress" aria-label={t("Step {i} of {n}", { i, n: STEPS.length - 2 })}>
            {STEPS.slice(1, -1).map((s, k) => (
              <span key={s} className={k + 1 <= i ? "on" : ""} />
            ))}
          </div>
        )}

        <div className="welcome-step view-enter" key={step}>
          {step === "welcome" && (
            <div className="welcome-hero">
              <img src={logo} alt="" className="welcome-logo" />
              <h1>{t("Welcome to Klipno")}</h1>
              <p className="muted">{t("Save the best moments of your games with one key. Everything stays on your PC: no accounts, no uploads.")}</p>
              <p className="muted small">{t("Takes about 30 seconds. You can change all of it later in Settings.")}</p>
              <LanguageSelect value={draft.language} onChange={(v) => set("language", v)} />
            </div>
          )}

          {step === "look" && (
            <>
              <h2>{t("Pick a look")}</h2>
              <p className="muted">{t("Click a theme to try it. You can make your own later.")}</p>
              <div className="theme-grid welcome-themes">
                {PRESETS.map((p) => (
                  <ThemeCard key={p.id} name={p.name} blurb={t(p.blurb)} colors={p.colors} on={draft.theme === p.id} onClick={() => set("theme", p.id)} />
                ))}
              </div>
              <div className="welcome-row">
                <span>{t("Accent")}</span>
                <div className="swatches">
                  <button className={`swatch default ${!draft.accent ? "on" : ""}`} onClick={() => set("accent", "")}>{t("Theme default")}</button>
                  {ACCENTS.map((a) => (
                    <button key={a} className={`swatch ${draft.accent === a ? "on" : ""}`} style={{ background: a }} aria-label={t("Accent {color}", { color: a })} onClick={() => set("accent", a)} />
                  ))}
                </div>
              </div>
            </>
          )}

          {step === "recording" && (
            <>
              <h2>{t("How should Klipno record?")}</h2>
              <div className="welcome-fields">
                <div className="welcome-field">
                  <div>
                    <strong>{t("Record")}</strong>
                    <small>{draft.captureMode === "games" ? t("Only while a game is running (recommended).") : t("Your whole screen, all the time.")}</small>
                  </div>
                  <Seg value={draft.captureMode} onChange={(v) => set("captureMode", v)} options={[{ v: "games", label: t("Games") }, { v: "desktop", label: t("Desktop") }]} />
                </div>
                <div className="welcome-field">
                  <div>
                    <strong>{t("Clip hotkey")}</strong>
                    <small>{t("Press it any time, even in-game, to save what just happened.")}</small>
                  </div>
                  <HotkeyInput value={draft.hotkey} onChange={(v) => set("hotkey", v)} />
                </div>
                <div className="welcome-field">
                  <div>
                    <strong>{t("Clip length")}</strong>
                    <small>{t("How far back each clip goes.")}</small>
                  </div>
                  <div className="row">
                    <Seg value={draft.replaySeconds} onChange={(v) => set("replaySeconds", v)} options={REPLAY.map((r) => ({ v: r, label: r < 60 ? t("{n}s", { n: r }) : t("{n}m", { n: r / 60 }) }))} />
                    <ClipLengthInput value={draft.replaySeconds} onChange={(v) => set("replaySeconds", v)} />
                  </div>
                </div>
              </div>
            </>
          )}

          {step === "clips" && (
            <>
              <h2>{t("Where should clips go?")}</h2>
              <p className="muted">{t("Clips can add up, so pick a drive with room. Each game gets its own folder.")}</p>
              <div className="welcome-fields">
                <div className="welcome-field">
                  <div className="grow">
                    <strong>{t("Save clips to")}</strong>
                    <small className="mono">{draft.clipsDir}</small>
                  </div>
                  <button className="btn" onClick={browse}><Icon name="folder" /> {t("Change…")}</button>
                </div>
                <div className="welcome-field">
                  <div>
                    <strong>{t("Start with Windows")}</strong>
                    <small>{t("Starts quietly in the tray, so it's ready when you play.")}</small>
                  </div>
                  <Toggle value={draft.launchAtStartup} onChange={(v) => set("launchAtStartup", v)} />
                </div>
              </div>
            </>
          )}

          {step === "done" && (
            <div className="welcome-hero">
              <div className="welcome-check"><Icon name="check" size={34} /></div>
              <h1>{t("You're all set")}</h1>
              <p className="muted">
                {draft.captureMode === "games" ? t("Launch a game and Klipno starts recording by itself.") : t("Klipno is recording your screen.")}{" "}
                {tx("Press {key} to save the last {length}.", {
                  key: <kbd>{prettyHotkey(draft.hotkey)}</kbd>,
                  length: draft.replaySeconds < 60 ? t("{n} seconds", { n: draft.replaySeconds }) : t("{n} min", { n: draft.replaySeconds / 60 }),
                })}
              </p>
            </div>
          )}
        </div>

        <div className="welcome-actions">
          {step === "welcome" ? (
            <button className="btn ghost" onClick={skip} disabled={busy}>{t("Skip setup")}</button>
          ) : step !== "done" ? (
            <button className="btn ghost" onClick={back}><Icon name="back" /> {t("Back")}</button>
          ) : null}
          <div className="spacer" />
          {step === "done" ? (
            <button className="btn primary" onClick={() => finish(draft)} disabled={busy}>{busy ? t("Saving…") : t("Start using Klipno")}</button>
          ) : (
            <button className="btn primary" onClick={next}>{step === "welcome" ? t("Get started") : t("Continue")}</button>
          )}
        </div>
      </div>
    </div>
  );
}
