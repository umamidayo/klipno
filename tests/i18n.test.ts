import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// UI strings are keyed by their English text (see src/lib/i18n.ts). This finds them in the source
// and checks every locale has each one, with the same {placeholders}.

const SRC = join(import.meta.dirname, "..", "src");
const LOCALES = join(SRC, "locales");
const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
const PATTERNS = [
  // t("…"), tr("…"), tx("…"), mark("…")
  new RegExp(String.raw`\b(?:t|tr|tx|mark)\(\s*` + STR, "g"),
  // Labels in tables and props that the components translate where they show them.
  new RegExp(String.raw`\b(?:label|title|desc|text|note|blurb)\s*[:=]\s*` + STR, "g"),
  // Sentences anywhere (ternaries inside t(…), lookup tables).
  new RegExp(String.raw`"([A-Z][^"\\]*\s[^"\\]*)"`, "g"),
];
/** Sent by the backend and translated where shown: overlay (lib.rs, micbind.rs) and export stages (montage.rs). */
const FROM_RUST = [
  "Recording {label}", "Press {key} to save the last {secs}s", "Press {key} to save a clip", "Clip saved", "{label} · last {secs}s",
  "Couldn't save clip", "Not recording", "Mic on", "Mic muted", "Your clips record your microphone only while it's on",
  "No game detected. Switch to Desktop mode to clip anything on screen.", "Recording is off. Turn it on from Klipno's top bar.", "The replay buffer isn't running.",
  "Finding the best moments…", "Matching the beat…", "Rendering…", "Done",
];
/** Matches of the patterns above that aren't UI text. */
const SKIP = new Set(["Klipno", "Montages", "FFmpeg "]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts") ? [join(dir, e.name)] : []));
}

export function uiStrings(): Set<string> {
  const out = new Set(FROM_RUST);
  for (const f of files(SRC)) {
    // Patch notes stay English.
    if (f.endsWith("changelog.ts")) continue;
    const src = readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\/?\*|import )/.test(l)).join("\n");
    for (const re of PATTERNS) for (const m of src.matchAll(re)) out.add(JSON.parse(`"${m[1]}"`));
  }
  // Not text: colours, SVG paths, template leftovers.
  for (const s of out) if (SKIP.has(s) || !/[a-z]/.test(s) || /^#|^M[\d.]|[$]/.test(s)) out.delete(s);
  return out;
}

const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

for (const file of readdirSync(LOCALES)) {
  test(`locale ${file} covers every UI string`, () => {
    const dict: Record<string, string> = JSON.parse(readFileSync(join(LOCALES, file), "utf8"));
    const missing = [...uiStrings()].filter((s) => !dict[s]);
    assert.deepEqual(missing, [], `${missing.length} strings missing from ${file}`);
    const bad = Object.entries(dict).filter(([k, v]) => holes(k) !== holes(v)).map(([k]) => k);
    assert.deepEqual(bad, [], `placeholders differ in ${file}`);
  });
}
