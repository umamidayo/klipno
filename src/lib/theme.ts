import type { Settings } from "./api";

/** Colour tokens a theme sets; each key is a CSS variable (`--bg`, `--accent`, …). */
export const TOKENS = [
  { key: "bg", label: "Background" },
  { key: "bg-2", label: "Title bar & sidebars" },
  { key: "surface", label: "Cards" },
  { key: "surface-2", label: "Menus & raised" },
  { key: "border", label: "Borders" },
  { key: "border-strong", label: "Strong borders" },
  { key: "text", label: "Text" },
  { key: "text-2", label: "Secondary text" },
  { key: "text-3", label: "Muted text" },
  { key: "accent", label: "Accent" },
] as const;
export type TokenKey = (typeof TOKENS)[number]["key"];
export type ThemeColors = Record<TokenKey, string>;

export interface Preset {
  id: string;
  name: string;
  /** Who it's for, shown under the name. */
  blurb: string;
  colors: ThemeColors;
}

const t = (bg: string, bg2: string, s: string, s2: string, b: string, bs: string, tx: string, tx2: string, tx3: string, accent: string): ThemeColors => ({
  bg, "bg-2": bg2, surface: s, "surface-2": s2, border: b, "border-strong": bs, text: tx, "text-2": tx2, "text-3": tx3, accent,
});

export const PRESETS: Preset[] = [
  { id: "klipno", name: "Klipno", blurb: "The default dark look", colors: t("#0d0f14", "#13161d", "#181c25", "#1f2430", "#272d3a", "#353d4e", "#e8ebf2", "#a3abbd", "#6c7489", "#ff4655") },
  { id: "daylight", name: "Daylight", blurb: "Light, for bright rooms", colors: t("#f3f5f9", "#ffffff", "#ffffff", "#eef1f6", "#dde2ea", "#c6cdd9", "#151922", "#4a5365", "#767e90", "#2563eb") },
  { id: "oled", name: "OLED Black", blurb: "True black for OLED and late nights", colors: t("#000000", "#050505", "#0d0d0f", "#17171a", "#222226", "#333339", "#f4f4f5", "#a1a1aa", "#6b6b74", "#a78bfa") },
  { id: "frost", name: "Frost", blurb: "Calm, low-contrast slate", colors: t("#2b303b", "#2f3542", "#353b49", "#3d4454", "#464e60", "#566073", "#eceff4", "#c3cad6", "#8f99ab", "#88c0d0") },
  { id: "sakura", name: "Sakura", blurb: "Soft pastel pink, light", colors: t("#fbf3f6", "#fff9fb", "#ffffff", "#f7e9ee", "#efd8e0", "#e1c1cc", "#2d1f25", "#6b5560", "#98838e", "#d6477a") },
  { id: "terminal", name: "Terminal", blurb: "Retro green-on-black", colors: t("#050a06", "#08100a", "#0c170f", "#122017", "#1a2e1f", "#24402b", "#c8f7cf", "#7fbf8a", "#4f7d58", "#3ddc5f") },
  { id: "ember", name: "Ember", blurb: "Warm and cozy browns", colors: t("#17110e", "#1d1612", "#241b16", "#2e231c", "#3a2c23", "#4a392d", "#f3e7dc", "#c2ab98", "#8a7464", "#ff8a3d") },
  { id: "abyss", name: "Abyss", blurb: "Deep-sea navy with cyan", colors: t("#07111f", "#0a1728", "#0e1d32", "#13263f", "#1b3150", "#264369", "#e3eefb", "#9db4cf", "#62809f", "#22d3ee") },
  { id: "synthwave", name: "Synthwave", blurb: "Neon pink on midnight indigo", colors: t("#0b0b1e", "#0f0f27", "#151533", "#1c1c40", "#272750", "#363669", "#f3ecff", "#b9afd9", "#7f76a3", "#ff2e97") },
  { id: "forest", name: "Forest", blurb: "Earthy moss and gold", colors: t("#0f1410", "#131a14", "#182119", "#1f2a20", "#2a372b", "#3a4a3b", "#e8efe4", "#aebdaa", "#75866f", "#e0b04a") },
  { id: "graphite", name: "Graphite", blurb: "Plain neutral grey, no tint", colors: t("#121212", "#171717", "#1e1e1e", "#262626", "#303030", "#404040", "#ededed", "#a8a8a8", "#707070", "#14b8a6") },
  { id: "royal", name: "Royal", blurb: "Deep purple and gold", colors: t("#140f22", "#19132b", "#1f1835", "#271f42", "#332a55", "#44386d", "#efeaff", "#b4a9d6", "#7c7099", "#f5c542") },
  { id: "paper", name: "Paper", blurb: "Warm, paper-like light", colors: t("#f4efe4", "#faf6ee", "#fffdf8", "#efe7d8", "#e0d6c3", "#cfc2aa", "#2b2419", "#5e5242", "#8a7d6a", "#0f766e") },
  { id: "contrast", name: "High Contrast", blurb: "Maximum readability", colors: t("#000000", "#000000", "#0a0a0a", "#1a1a1a", "#8a8a8a", "#ffffff", "#ffffff", "#e6e6e6", "#bdbdbd", "#ffd400") },
];

export const ACCENTS = ["#ff4655", "#ff8a3d", "#ffd400", "#3ddc5f", "#2dd4bf", "#3b82f6", "#a78bfa", "#ec4899"];

type ThemeSettings = Pick<Settings, "theme" | "accent" | "customThemes">;

/** The colours `s` selects: a preset or custom theme (missing tokens come from Klipno), plus any accent override. */
export function resolveTheme(s: ThemeSettings): ThemeColors {
  const custom = s.theme.startsWith("custom:") ? s.customThemes.find((c) => `custom:${c.id}` === s.theme) : undefined;
  const base = custom ? { ...PRESETS[0].colors, ...custom.colors } : (PRESETS.find((p) => p.id === s.theme) ?? PRESETS[0]).colors;
  return s.accent ? { ...base, accent: s.accent } : base;
}

/** Relative luminance (0 = black, 1 = white) of a "#rrggbb" colour. */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1, 7), 16);
  if (isNaN(n)) return 0;
  const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

const CACHE_KEY = "klipno.theme";
let applied = "";

/** Sets the theme's CSS variables on <html>; `fade` cross-fades from the current theme. */
export function applyColors(c: ThemeColors, fade = false) {
  const key = JSON.stringify(c);
  if (key === applied) return;
  const root = document.documentElement;
  if (fade && applied) {
    root.classList.add("theme-fade");
    window.setTimeout(() => root.classList.remove("theme-fade"), 350);
  }
  applied = key;
  for (const { key: k } of TOKENS) root.style.setProperty(`--${k}`, c[k]);
  const dark = luminance(c.bg) < 0.2;
  root.style.setProperty("--on-accent", luminance(c.accent) > 0.4 ? "#111111" : "#ffffff");
  root.style.setProperty("--shadow", dark ? "rgba(0, 0, 0, 0.5)" : "rgba(30, 35, 50, 0.16)");
  root.style.colorScheme = dark ? "dark" : "light";
  try {
    localStorage.setItem(CACHE_KEY, key);
  } catch {
    /* storage unavailable: the next launch just paints the default first */
  }
}

export const applyTheme = (s: ThemeSettings, fade = false) => applyColors(resolveTheme(s), fade);

/** Paints the last-used theme before settings load, so there's no flash of the default. */
export function applyCachedTheme() {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null");
    if (c && typeof c.bg === "string") applyColors({ ...PRESETS[0].colors, ...c });
  } catch {
    /* no cache yet */
  }
}
