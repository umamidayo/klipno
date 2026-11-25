import { test } from "node:test";
import assert from "node:assert/strict";
import { luminance, PRESETS, resolveTheme, TOKENS } from "../src/lib/theme.ts";

const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

test("at least 6 distinct presets, all tokens set, text readable", () => {
  assert.ok(PRESETS.length >= 6);
  assert.equal(new Set(PRESETS.map((p) => p.id)).size, PRESETS.length);
  assert.equal(new Set(PRESETS.map((p) => p.colors.bg + p.colors.accent)).size, PRESETS.length);
  for (const p of PRESETS) {
    for (const t of TOKENS) assert.match(p.colors[t.key], /^#[0-9a-f]{6}$/, `${p.id} ${t.key}`);
    assert.ok(contrast(p.colors.text, p.colors.bg) >= 7, `${p.id} text`);
    assert.ok(contrast(p.colors["text-2"], p.colors.surface) >= 4.5, `${p.id} text-2`);
  }
});

test("custom themes fall back to Klipno tokens; accent override wins", () => {
  const s = { theme: "custom:a", accent: "", customThemes: [{ id: "a", name: "A", colors: { bg: "#123456" } }] };
  const c = resolveTheme(s);
  assert.equal(c.bg, "#123456");
  assert.equal(c.text, PRESETS[0].colors.text);
  assert.equal(resolveTheme({ ...s, accent: "#00ff00" }).accent, "#00ff00");
  assert.equal(resolveTheme({ theme: "gone", accent: "", customThemes: [] }).bg, PRESETS[0].colors.bg);
});
