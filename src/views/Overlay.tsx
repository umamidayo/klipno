import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { applyTheme } from "../lib/theme";
import { setLanguage, t } from "../lib/i18n";

interface Msg {
  kind: "recording" | "saved" | "error" | "mic-on" | "mic-off" | "countdown";
  title: string;
  body: string;
  vars: Record<string, string>;
}

/** Content of the transparent, click-through notification window. */
export default function Overlay() {
  const [msg, setMsg] = useState<(Msg & { n: number }) | null>(null);

  useEffect(() => {
    let n = 0;
    let timer = 0;
    const un = listen<Msg>("overlay", (e) => {
      const id = ++n;
      // This window lives for the whole session; pick up theme and language changes made since.
      api
        .getSettings()
        .then((s) => (applyTheme(s), setLanguage(s.language)))
        .catch(() => {})
        .finally(() => id === n && setMsg({ ...e.payload, n: id }));
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setMsg(null), 3800);
    });
    return () => void un.then((f) => f());
  }, []);

  if (!msg) return null;
  return (
    <div key={msg.n} className={`ov-card ${msg.kind}`}>
      <div className="ov-icon">
        {msg.kind === "recording" ? <span className="ov-rec" /> : <Icon name={msg.kind === "countdown" ? "camera" : msg.kind === "saved" ? "check" : msg.kind === "mic-on" ? "volume" : msg.kind === "mic-off" ? "mute" : "alert"} size={20} />}
      </div>
      <div className="ov-text">
        <strong>{t(msg.title, msg.vars)}</strong>
        <span>{t(msg.body, msg.vars)}</span>
      </div>
      <div className="ov-brand">KLIPNO</div>
    </div>
  );
}
