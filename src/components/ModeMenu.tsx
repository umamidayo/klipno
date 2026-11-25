import { useEffect, useRef, useState } from "react";
import { api, CaptureMode, errText, Status } from "../lib/api";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";

const MODES: { id: CaptureMode; icon: string; title: string; desc: string }[] = [
  { id: "games", icon: "gamepad", title: "Games", desc: "Record automatically while a game is running" },
  { id: "desktop", icon: "monitor", title: "Desktop", desc: "Always record your monitor" },
  { id: "off", icon: "power", title: "Off", desc: "Don't record anything" },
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
  if (running) label = status!.target === "Desktop" || !status!.target ? "Recording desktop" : `Recording · ${status!.target}`;
  else if (mode === "games") label = "Waiting for a game";
  else if (mode === "desktop") label = "Starting…";
  else label = "Recording off";
  const fill = status ? Math.min(1, status.buffered / Math.max(1, status.replaySeconds)) : 0;

  const choose = async (m: CaptureMode) => {
    setOpen(false);
    try {
      await api.setCaptureMode(m);
    } catch (e) {
      toasts.push({ kind: "error", title: "Couldn't change mode", body: errText(e) });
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
                <strong>{m.title}</strong>
                <small>{m.desc}</small>
              </span>
              {mode === m.id && <Icon name="check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
