import { useEffect, useRef, useState } from "react";
import { api, CaptureMode, errText, Monitor, Status } from "../lib/api";
import { Icon } from "./Icon";
import type { ToastApi } from "./Toasts";
import { mark, t } from "../lib/i18n";
import { ClipLengthInput, replayOptions, Seg } from "../views/Settings";

const MODES: { id: CaptureMode; icon: string; title: string; desc: string }[] = [
  { id: "games", icon: "gamepad", title: mark("Games"), desc: mark("Record automatically while a game is running") },
  { id: "desktop", icon: "monitor", title: mark("Desktop"), desc: mark("Always record your monitor") },
  { id: "off", icon: "power", title: mark("Off"), desc: mark("Don't record anything") },
];

/** Status pill showing what's being recorded; click to switch capture mode. */
export function ModeMenu({ status, toasts }: { status: Status | null; toasts: ToastApi }) {
  const [open, setOpenNow] = useState(false);
  /** Playing the close animation; the menu unmounts after it. */
  const [closing, setClosing] = useState(false);
  const setOpen = (v: boolean) => {
    if (v) {
      setClosing(false);
      setOpenNow(true);
    } else if (open && !closing) {
      setClosing(true);
      window.setTimeout(() => {
        setOpenNow(false);
        setClosing(false);
      }, 120);
    }
  };
  const [monitors, setMonitors] = useState<Monitor[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  // Re-read on every open: displays can be plugged in or out while Klipno runs.
  useEffect(() => {
    if (open) api.listMonitors().then(setMonitors).catch(() => {});
  }, [open]);

  const setOpenRef = useRef(setOpen);
  setOpenRef.current = setOpen;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpenRef.current(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  const running = !!status?.running;
  const mode = status?.mode ?? "games";
  let label: string;
  // Running: the pulsing red dot already says "recording", so the pill shows just what.
  if (running) label = status!.target === "Desktop" || !status!.target ? t("Desktop") : status!.target;
  else if (mode === "games") label = t("Waiting for a game");
  else if (mode === "desktop") label = t("Starting…");
  else label = t("Recording off");
  const fill = status ? Math.min(1, status.buffered / Math.max(1, status.replaySeconds)) : 0;

  // The menu stays open (it closes on a click outside): picking Desktop reveals its display list.
  const choose = async (m: CaptureMode) => {
    try {
      await api.setCaptureMode(m);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't change mode"), body: errText(e) });
    }
  };

  const pickMonitor = async (index: number) => {
    try {
      await api.setMonitor(index);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't switch display"), body: errText(e) });
    }
  };

  // Ignoring = switching the game off in its list entry, which keeps it from being detected again.
  const ignoreTarget = async () => {
    if (!status?.targetExe) return;
    const name = status.target ?? status.targetExe;
    const exe = status.targetExe;
    setOpen(false);
    try {
      await api.updateGame(exe, { enabled: false });
      toasts.push({ kind: "info", title: t("Ignoring {name}", { name }), body: t("Klipno won't record it again. Undo in Settings → Games → Ignored apps.") });
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't ignore it"), body: errText(e) });
    }
  };

  const setLength = async (secs: number) => {
    try {
      await api.setReplaySeconds(secs);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Couldn't change clip length"), body: errText(e) });
    }
  };

  return (
    <div className={`mode-menu ${open && !closing ? "open" : ""}`} ref={ref}>
      <button
        className={`pill ${running ? "live" : mode === "games" ? "armed" : ""}`}
        onClick={() => setOpen(!open || closing)}
        title={running ? t("Recording {target} · {encoder}", { target: label, encoder: status!.backend.toUpperCase() }) : label}
      >
        <span className="dot" />
        <span className="pill-label">{label}</span>
        <Icon name="chevronDown" size={14} />
        {running && (
          <span className="pill-fill">
            <span style={{ width: `${fill * 100}%` }} />
          </span>
        )}
      </button>
      {open && (
        <div className={`menu ${closing ? "closing" : ""}`}>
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
          {running && mode === "games" && status?.targetExe && (
            <>
              <div className="menu-sep" />
              <HoldButton onDone={ignoreTarget}>
                {(phase) => (
                  <>
                    <Icon name={phase === "done" ? "check" : "eyeOff"} size={18} />
                    <span>
                      <strong>{t("Ignore {name}", { name: label })}</strong>
                      <small>
                        {phase === "done" ? t("Ignored") : phase === "holding" ? t("Keep holding…") : t("Not a game? Hold to stop recording it, now and every time it runs")}
                      </small>
                    </span>
                  </>
                )}
              </HoldButton>
            </>
          )}
          {mode === "desktop" && monitors.length > 1 && (
            <>
              <div className="menu-sep" />
              <div className="menu-label">{t("Display")}</div>
              {monitors.map((m) => (
                <button key={m.index} className={`menu-item ${status?.monitor === m.index ? "on" : ""}`} onClick={() => pickMonitor(m.index)}>
                  <Icon name="monitor" size={16} />
                  <span>
                    <strong>{t(m.primary ? "Display {n}, primary" : "Display {n}", { n: m.index + 1 })}</strong>
                    <small>{m.width}×{m.height}</small>
                  </span>
                  {status?.monitor === m.index && <Icon name="check" />}
                </button>
              ))}
            </>
          )}
          {status && (
            <>
              <div className="menu-sep" />
              <div className="menu-label">{t("Clip length")}</div>
              <div className="menu-clip-len">
                <Seg value={status.replaySeconds} onChange={setLength} options={replayOptions()} />
                <ClipLengthInput value={status.replaySeconds} onChange={setLength} />
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const HOLD_MS = 1000;

type HoldPhase = "idle" | "holding" | "done";
/** How long the "done" flash shows before `onDone` runs (it usually closes the menu). */
const DONE_MS = 260;

/** A menu item that acts only after being held down for `HOLD_MS` (mouse, touch, or Enter/Space):
 *  a glowing bar fills across it, a quick flash confirms, then `onDone` runs. Letting go or leaving
 *  early drains the bar and cancels. For actions a stray click shouldn't trigger. */
function HoldButton({ onDone, children }: { onDone: () => void; children: (phase: HoldPhase) => React.ReactNode }) {
  const [phase, setPhase] = useState<HoldPhase>("idle");
  const timer = useRef<number | undefined>(undefined);
  const start = () => {
    if (timer.current !== undefined) return; // key auto-repeat, or already done
    setPhase("holding");
    timer.current = window.setTimeout(() => {
      setPhase("done");
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        onDone();
      }, DONE_MS);
    }, HOLD_MS);
  };
  const cancel = () => {
    if (phase === "done") return; // past the point of no return
    window.clearTimeout(timer.current);
    timer.current = undefined;
    setPhase("idle");
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      className={`menu-item hold ${phase}`}
      style={{ "--hold-ms": `${HOLD_MS}ms` } as React.CSSProperties}
      onPointerDown={(e) => e.button === 0 && start()}
      onPointerUp={cancel}
      onPointerLeave={cancel}
      onPointerCancel={cancel}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), start())}
      onKeyUp={(e) => (e.key === "Enter" || e.key === " ") && cancel()}
      onBlur={cancel}
    >
      {children(phase)}
    </button>
  );
}
