import { useEffect } from "react";
import { createPortal } from "react-dom";
import { CHANGELOG } from "../lib/changelog";
import { Icon } from "./Icon";
import { lang, t } from "../lib/i18n";

/** Every release's patch notes, newest first. Opened from Home and Settings → About. */
export function PatchNotes({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal patch-notes" role="dialog" aria-labelledby="notes-title">
        <div className="trimmer-head">
          <div>
            <h2 id="notes-title">{t("Patch notes")}</h2>
            <p className="muted small">{t("What changed in each version of Klipno.")}</p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label={t("Close")}><Icon name="x" size={18} /></button>
        </div>
        <div className="patch-scroll">
          {CHANGELOG.map((r) => (
            <section key={r.version} className="patch-release">
              <div className="patch-release-head">
                <span className="notes-badge">{r.version}</span>
                <span className="muted small">{new Date(r.date + "T00:00").toLocaleDateString(lang(), { year: "numeric", month: "long", day: "numeric" })}</span>
              </div>
              <h3>{r.headline}</h3>
              <ul className="notes-list single">
                {r.notes.map((n, i) => (
                  <li key={i}>
                    <strong>{n.title}</strong>
                    <span className="muted">{n.text}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
