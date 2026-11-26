import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Icon } from "../components/Icon";
import { api } from "../lib/api";
import { applyTheme } from "../lib/theme";

interface Msg {
  kind: "recording" | "saved" | "error" | "mic-on" | "mic-off";
  title: string;
  body: string;
}

/** Content of the transparent, click-through notification window. */
export default function Overlay() {
  const [msg, setMsg] = useState<(Msg & { n: number }) | null>(null);

  useEffect(() => {
    let n = 0;
    let t = 0;
    const un = listen<Msg>("overlay", (e) => {
      // This window lives for the whole session; pick up theme changes made since.
      api.getSettings().then((s) => applyTheme(s)).catch(() => {});
      setMsg({ ...e.payload, n: ++n });
      window.clearTimeout(t);
      t = window.setTimeout(() => setMsg(null), 3800);
    });
    return () => void un.then((f) => f());
  }, []);

  if (!msg) return null;
  return (
    <div key={msg.n} className={`ov-card ${msg.kind}`}>
      <div className="ov-icon">
        {msg.kind === "recording" ? <span className="ov-rec" /> : <Icon name={msg.kind === "saved" ? "check" : msg.kind === "mic-on" ? "volume" : msg.kind === "mic-off" ? "mute" : "alert"} size={20} />}
      </div>
      <div className="ov-text">
        <strong>{msg.title}</strong>
        <span>{msg.body}</span>
      </div>
      <div className="ov-brand">KLIPNO</div>
    </div>
  );
}
