import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import Overlay from "./views/Overlay";
import AreaSelector from "./views/AreaSelector";
import { ConfirmProvider } from "./components/Confirm";
import { api } from "./lib/api";
import { applyCachedTheme, applyTheme } from "./lib/theme";
import { setLanguage } from "./lib/i18n";
import "./styles.css";

// Suppress the browser context menu so it feels like a native app.
window.addEventListener("contextmenu", (e) => {
  if (!(e.target as HTMLElement).closest("input")) e.preventDefault();
});

const label = getCurrentWindow().label;
const isOverlay = label === "overlay";
const isAreaSelector = label.startsWith("area-selector-");
if (isOverlay) document.documentElement.classList.add("overlay-root");
applyCachedTheme();
// Render once the language is loaded so nothing flashes in English.
api
  .getSettings()
  .then((s) => (applyTheme(s), setLanguage(s.language)))
  .catch(() => {})
  .finally(render);

function render() {
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {isAreaSelector ? (
      <AreaSelector />
    ) : isOverlay ? (
      <Overlay />
    ) : (
      <ConfirmProvider>
        <App />
      </ConfirmProvider>
    )}
  </React.StrictMode>,
);
}
