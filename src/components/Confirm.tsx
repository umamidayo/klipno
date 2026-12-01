import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";
import { t } from "../lib/i18n";

export interface ConfirmOptions {
  title: string;
  body?: string;
  /** Label / value rows shown under the body (e.g. what an import will do). */
  details?: [string, string][];
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button (deleting, discarding). */
  danger?: boolean;
  /** A third choice between Cancel and confirm; picking it resolves "alt". */
  altLabel?: string;
}

type Confirm = (o: ConfirmOptions) => Promise<boolean | "alt">;
const Ctx = createContext<Confirm>(async () => false);

/** `const confirm = useConfirm(); if (await confirm({ title: "Delete?" })) ...` */
export const useConfirm = () => useContext(Ctx);

export function ConfirmProvider({ children }: { children: React.ReactNode }) {
  const [current, setCurrent] = useState<(ConfirmOptions & { resolve: (v: boolean | "alt") => void }) | null>(null);
  const confirm = useCallback<Confirm>((o) => new Promise((resolve) => setCurrent({ ...o, resolve })), []);
  const close = useCallback(
    (v: boolean | "alt") => {
      current?.resolve(v);
      setCurrent(null);
    },
    [current],
  );
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!current) return;
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        close(false);
      } else if (e.key === "Enter") {
        e.stopPropagation();
        e.preventDefault();
        close(true);
      }
    };
    // Capture phase, so the screen underneath doesn't also react to Esc / Enter.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [current, close]);

  return (
    <Ctx.Provider value={confirm}>
      {children}
      {/* Portaled like the other modals, and opened last, so it's above whichever asked. */}
      {current && createPortal(
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(false)}>
          <div className="modal" role="alertdialog" aria-labelledby="confirm-title">
            <div className={`modal-icon ${current.danger ? "danger" : ""}`}>
              <Icon name={current.danger ? "alert" : "info"} size={20} />
            </div>
            <div className="modal-text">
              <h2 id="confirm-title">{current.title}</h2>
              {current.body && <p className="muted">{current.body}</p>}
              {current.details && (
                <dl className="confirm-details">
                  {current.details.map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => close(false)}>{current.cancelLabel ?? t("Cancel")}</button>
              {current.altLabel && <button className="btn" onClick={() => close("alt")}>{current.altLabel}</button>}
              <button ref={okRef} className={`btn ${current.danger ? "danger" : "primary"}`} onClick={() => close(true)}>
                {current.confirmLabel ?? t("OK")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </Ctx.Provider>
  );
}
