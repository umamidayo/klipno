import { createElement, Fragment, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";

/** Codes match `src/locales/<code>.json`. English is the source text, so it has no file. */
export const LANGUAGES = [
  { code: "en", name: "English" },
  { code: "es", name: "Español" },
  { code: "ja", name: "日本語" },
  { code: "ko", name: "한국어" },
  { code: "th", name: "ไทย" },
];

let dict: Record<string, string> = {};
let current = "en";

/** Resolves "" (follow Windows) to a supported code. */
export const resolveLanguage = (code: string) =>
  LANGUAGES.some((l) => l.code === code) ? code : (LANGUAGES.find((l) => navigator.language.toLowerCase().startsWith(l.code))?.code ?? "en");

/** Loads the dictionary; call before rendering. Strings are keyed by their English text. */
export async function setLanguage(code: string) {
  current = resolveLanguage(code);
  // Inside the function so tests can import this module outside Vite.
  const files = import.meta.glob<Record<string, string>>("../locales/*.json", { import: "default" });
  dict = current === "en" ? {} : ((await files[`../locales/${current}.json`]?.()) ?? {});
  document.documentElement.lang = current;
  invoke("set_tray_language", { lang: current }).catch(() => {});
}

/** The active language, for `toLocale*String`. */
export const lang = () => current;

/** Translates English `s`, filling `{name}` placeholders from `vars`. Unknown strings stay English. */
export function t(s: string, vars?: Record<string, string | number>) {
  const out = dict[s] || s;
  return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : out;
}

/** Like `t`, but placeholders can be elements (e.g. a `<kbd>`). */
export const tx = (s: string, vars: Record<string, ReactNode>) =>
  (dict[s] || s).split(/\{(\w+)\}/).map((p, i) => createElement(Fragment, { key: i }, i % 2 ? (vars[p] ?? `{${p}}`) : p));

/** Marks a string for translation where it's defined (module-level tables); translate with `t()` where shown. */
export const mark = (s: string) => s;
