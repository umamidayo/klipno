import { useState } from "react";
import { api, errText } from "../lib/api";
import { t } from "../lib/i18n";

export function ScreenshotActions({ path, onOpen }: { path: string; onOpen: () => void }) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  async function run(action: "edit" | "copy" | "show") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "copy") {
        await api.copyScreenshots([path]);
        setCopied(true);
      } else {
        await api.openSavedScreenshot(path, action === "edit");
        onOpen();
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return <div className="shot-actions">
    {error ? <button className="toast-action" title={error} onClick={() => setError("")}>{t("Screenshot action failed")} ×</button> : <>
      <button className="toast-action" disabled={busy} onClick={() => run("edit")}>{t("Edit")}</button>
      <button className="toast-action" disabled={busy} title={t("Copy to clipboard")} aria-label={copied ? t("Copied to clipboard") : t("Copy to clipboard")} onClick={() => run("copy")}>{copied ? "✓ " : ""}{t("Copy")}</button>
      <button className="toast-action" disabled={busy} onClick={() => run("show")}>{t("Show in app")}</button>
    </>}
  </div>;
}
