import { useCallback, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";
import { ScreenshotActions } from "./ScreenshotActions";
import { t as tr } from "../lib/i18n";

export interface Toast {
  id: number;
  /** Playing the exit animation; removed right after. */
  leaving?: boolean;
  kind: "success" | "error" | "info" | "progress";
  title: string;
  body?: string;
  areaPath?: string;
  action?: { label: string; run: () => void };
}

export type ToastApi = ReturnType<typeof useToasts>;

let nextId = 1;

const lifetime = (kind: Toast["kind"]) => (kind === "error" ? 8000 : kind === "progress" ? 60000 : 4500);
/** Length of the exit animation (styles.css `toast-out`). */
const LEAVE_MS = 220;

export function useToasts() {
  const [items, setItems] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, number>());
  const dismiss = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    // Slide out first, then remove.
    setItems((t) => t.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    window.setTimeout(() => setItems((t) => t.filter((x) => x.id !== id)), LEAVE_MS);
  }, []);
  const schedule = useCallback(
    (id: number, toast: Omit<Toast, "id">) => {
      window.clearTimeout(timers.current.get(id));
      timers.current.set(id, window.setTimeout(() => dismiss(id), toast.areaPath ? 8000 : lifetime(toast.kind)));
    },
    [dismiss],
  );
  /** Shows a toast; returns its id (for `update`). */
  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = nextId++;
      setItems((cur) => [...cur.filter((x) => !x.leaving).slice(-3), { ...t, id }]);
      schedule(id, t);
      return id;
    },
    [schedule],
  );
  /** Replaces a toast's content in place (e.g. "Saving…" -> "Clip saved"). */
  const update = useCallback(
    (id: number, t: Omit<Toast, "id">) => {
      // A toast is alive exactly while its dismiss timer is pending.
      if (!timers.current.has(id)) return false;
      setItems((cur) => cur.map((x) => (x.id === id ? { ...t, id } : x)));
      schedule(id, t);
      return true;
    },
    [schedule],
  );
  return useMemo(() => ({ items, push, update, dismiss }), [items, push, update, dismiss]);
}

export function Toasts({ toasts }: { toasts: ToastApi }) {
  return (
    <div className="toasts">
      {toasts.items.map((t) => (
        // `toast-<kind>`, not a bare `progress`/`error`: those names are taken by other styles.
        <div key={t.id} className={`toast toast-${t.kind} ${t.leaving ? "leaving" : ""}`}>
          {/* Keyed on kind: when "Saving…" becomes "Saved", the new icon remounts and pops in. */}
          <span className="toast-icon" key={t.kind}>
            {t.kind === "progress" ? <span className="spinner" /> : <Icon name={t.kind === "error" ? "alert" : t.kind === "success" ? "check" : "info"} />}
          </span>
          <div className="toast-text">
            <strong>{t.title}</strong>
            {t.body && <span>{t.body}</span>}
            {t.areaPath && <ScreenshotActions path={t.areaPath} onOpen={() => toasts.dismiss(t.id)} />}
          </div>
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                t.action!.run();
                toasts.dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon-btn toast-close" onClick={() => toasts.dismiss(t.id)} aria-label={tr("Dismiss")}>
            <Icon name="x" />
          </button>
          {/* Working: a soft shimmer along the bottom edge. */}
          {t.kind === "progress" && <span className="toast-working" />}
        </div>
      ))}
    </div>
  );
}
