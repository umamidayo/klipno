import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "./Icon";

/** Minimize / maximize-restore / close, styled like Windows 11 caption buttons. */
export function WindowControls() {
  const win = getCurrentWindow();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    win.isMaximized().then(setMaximized);
    const un = win.onResized(() => win.isMaximized().then(setMaximized));
    return () => void un.then((f) => f());
  }, [win]);

  return (
    <div className="win-controls">
      <button className="win-btn" onClick={() => win.minimize()} aria-label="Minimize" title="Minimize">
        <Icon name="winMin" size={14} />
      </button>
      <button className="win-btn" onClick={() => win.toggleMaximize()} aria-label={maximized ? "Restore down" : "Maximize"} title={maximized ? "Restore down" : "Maximize"}>
        <Icon name={maximized ? "winRestore" : "winMax"} size={12} />
      </button>
      <button className="win-btn close" onClick={() => win.close()} aria-label="Close" title="Close">
        <Icon name="x" size={15} />
      </button>
    </div>
  );
}
