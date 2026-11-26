import { useCallback, useMemo, useRef, useState } from "react";
import { Icon } from "./Icon";
import { t as tr } from "../lib/i18n";

export interface Toast {
  id: number;
  kind: "success" | "error" | "info" | "progress";
  title: string;
  body?: string;
  action?: { label: string; run: () => void };
}

export type ToastApi = ReturnType<typeof useToasts>;

let nextId = 1;

const lifetime = (kind: Toast["kind"]) => (kind === "error" ? 8000 : kind === "progress" ? 60000 : 4500);

export function useToasts() {
  const [items, setItems] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, number>());
  const dismiss = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setItems((t) => t.filter((x) => x.id !== id));
  }, []);
  const schedule = useCallback(
    (id: number, kind: Toast["kind"]) => {
      window.clearTimeout(timers.current.get(id));
      timers.current.set(id, window.setTimeout(() => dismiss(id), lifetime(kind)));
    },
    [dismiss],
  );
  /** Shows a toast; returns its id (for `update`). */
  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = nextId++;
      setItems((cur) => [...cur.slice(-3), { ...t, id }]);
      schedule(id, t.kind);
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
      schedule(id, t.kind);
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
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === "progress" ? <span className="spinner" /> : <Icon name={t.kind === "error" ? "alert" : t.kind === "success" ? "check" : "info"} />}
          <div className="toast-text">
            <strong>{t.title}</strong>
            {t.body && <span>{t.body}</span>}
          </div>
          {t.action && (
            <button
              className="btn ghost small"
              onClick={() => {
                t.action!.run();
                toasts.dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon-btn" onClick={() => toasts.dismiss(t.id)} aria-label={tr("Dismiss")}>
            <Icon name="x" />
          </button>
        </div>
      ))}
    </div>
  );
}
