import { useEffect, useRef, useState } from "react";
import { api, errText, type Settings } from "../lib/api";
import { t } from "../lib/i18n";
import { ScreenshotDelay, Seg } from "../views/Settings";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";

const modes = [{ v: "fullscreen" as const, label: "Fullscreen" }, { v: "area" as const, label: "Area" }];

export function ScreenshotMenu({ settings, onSaved, toasts }: { settings: Settings; onSaved: (s: Settings) => void; toasts: ToastApi }) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { screenshotMode: mode, screenshotDelay: delay, screenshotDelayScope: scope } = settings;
  const active = delay > 0 && (scope === "both" || scope === mode);
  useEffect(() => {
    if (!open) return;
    function outside(e: Event) {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("click", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  async function save(nextMode = mode, seconds = delay, nextScope = scope) {
    if (busy || (nextMode === mode && seconds === delay && nextScope === scope)) return;
    setBusy(true);
    try { onSaved(await api.setScreenshotOptions(nextMode, seconds, nextScope)); }
    catch (e) { toasts.push({ kind: "error", title: t("Couldn't save settings"), body: errText(e) }); }
    finally { setBusy(false); }
  }
  return <div ref={root} className="mode-menu">
    <button ref={trigger} className="btn ghost camera-toggle" aria-expanded={open} aria-label={t("Screenshots")} title={t("Screenshots")} onClick={() => setOpen(v => !v)}>
      {active && t("{n}s", { n: delay })}<Icon name="chevronDown" size={14} />
    </button>
    {open && <div className="menu camera-menu">
      <fieldset disabled={busy}>
        <strong>{t("Preferred camera mode")}</strong>
        <Seg value={mode} options={modes} onChange={v => save(v)} />
        <strong>{t("Capture delay")}</strong>
        <div className="menu-clip-len"><ScreenshotDelay value={delay} onChange={v => save(mode, v)} /></div>
        {delay > 0 && <><strong>{t("Apply delay to")}</strong>
          <Seg value={scope} options={[{ v: "both", label: "Both" }, ...modes]} onChange={v => save(mode, delay, v)} /></>}
      </fieldset>
    </div>}
  </div>;
}
