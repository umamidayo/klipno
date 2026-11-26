import { useEffect, useRef, useState } from "react";
import { api, CaptureMode, errText, Status } from "../lib/api";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";
import { mark, t } from "../lib/i18n";

const MODES: { id: CaptureMode; icon: string; title: string; desc: string }[] = [
  { id: "games", icon: "gamepad", title: mark("Games"), desc: mark("Record automatically while a game is running") },
  { id: "desktop", icon: "monitor", title: mark("Desktop"), desc: mark("Always record your monitor") },
  { id: "off", icon: "power", title: mark("Off"), desc: mark("Don't record anything") },
];

/** Status pill showing what's being recorded; click to switch capture mode. */
export function ModeMenu({ status, toasts }: { status: Status | null; toasts: ToastApi }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const running = !!status?.running;
  const mode = status?.mode ?? "games";
  let label: string;
  if (running) label = status!.target === "Desktop" || !status!.target ? t("Recording desktop") : t("Recording · {target}", { target: status!.target });
  else if (mode === "games") label = t("Waiting for a game");
  else if (mode === "desktop") label = t("Starting…");
  else label = t("Recording off");
  const fill = status ? Math.min(1, status.buffered / Math.max(1, status.replaySeconds)) : 0;

  const choose = async (m: CaptureMode) => {
    setOpen(false);
    try {
      await api.setCaptureMode(m);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't change mode"), body: errText(e) });
    }
  };

  return (
    <div className="mode-menu" ref={ref}>
      <button className={`pill ${running ? "live" : mode === "games" ? "armed" : ""}`} onClick={() => setOpen(!open)}>
        <span className="dot" />
        <span className="pill-label">{label}</span>
        {running && <span className="pill-meta">{status!.backend.toUpperCase()}</span>}
        <Icon name="chevronDown" size={14} />
        {running && (
          <span className="pill-fill">
            <span style={{ width: `${fill * 100}%` }} />
          </span>
        )}
      </button>
      {open && (
        <div className="menu">
          {MODES.map((m) => (
            <button key={m.id} className={`menu-item ${mode === m.id ? "on" : ""}`} onClick={() => choose(m.id)}>
              <Icon name={m.icon} size={18} />
              <span>
                <strong>{t(m.title)}</strong>
                <small>{t(m.desc)}</small>
              </span>
              {mode === m.id && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
