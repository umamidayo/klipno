/** Pure statistics over the clip list (no app imports, so it's unit-testable). */

export interface StatClip {
  folder: string;
  modified: number;
}

export type Range = "week" | "month" | "all";
const DAY = 86_400_000;

/** Local midnight of the day `t` falls on. */
export const dayStart = (t: number) => new Date(t).setHours(0, 0, 0, 0);

export function inRange<T extends StatClip>(clips: T[], range: Range, now: number): T[] {
  if (range === "all") return clips;
  const from = dayStart(now) - (range === "week" ? 6 : 29) * DAY;
  return clips.filter((c) => c.modified >= from);
}

/** Clip counts for each of the last `n` days, oldest first (`start` = that day's midnight). */
export function perDay(clips: StatClip[], n: number, now: number): { start: number; count: number }[] {
  const today = dayStart(now);
  const out = Array.from({ length: n }, (_, i) => ({ start: new Date(today).setDate(new Date(today).getDate() - (n - 1 - i)), count: 0 }));
  for (const c of clips) {
    const i = out.findIndex((b) => b.start === dayStart(c.modified));
    if (i >= 0) out[i].count++;
  }
  return out;
}

/** Clip counts for each of the last `n` weeks (Monday-start), oldest first. */
export function perWeek(clips: StatClip[], n: number, now: number): { start: number; count: number }[] {
  const monday = (t: number) => {
    const d = new Date(dayStart(t));
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
  };
  const thisWeek = monday(now);
  const out = Array.from({ length: n }, (_, i) => ({ start: new Date(thisWeek).setDate(new Date(thisWeek).getDate() - 7 * (n - 1 - i)), count: 0 }));
  for (const c of clips) {
    const i = out.findIndex((b) => b.start === monday(c.modified));
    if (i >= 0) out[i].count++;
  }
  return out;
}

/** Most-clipped games, biggest first; the rest fold into "Other" so there are never more than `n` rows. */
export function topGames(clips: StatClip[], n: number): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const c of clips) {
    const name = c.folder || "Unsorted";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const sorted = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  if (sorted.length <= n) return sorted;
  const rest = sorted.slice(n - 1).reduce((s, g) => s + g.count, 0);
  return [...sorted.slice(0, n - 1), { name: "Other", count: rest }];
}

/** Clips by hour of day (0–23). */
export function byHour(clips: StatClip[]): number[] {
  const h = Array(24).fill(0);
  for (const c of clips) h[new Date(c.modified).getHours()]++;
  return h;
}

/** Days in a row with at least one clip, ending today (or yesterday, so the streak survives until you play today). */
export function streak(clips: StatClip[], now: number): number {
  const days = new Set(clips.map((c) => dayStart(c.modified)));
  let d = new Date(dayStart(now));
  if (!days.has(d.getTime())) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days.has(d.getTime())) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

/** Seconds per bin in a clip's key/mouse activity tag (src-tauri/src/activity.rs `BIN`). */
export const INPUT_BIN = 0.5;

/** The busiest `windowSecs` of a clip's activity tag ("3,0,5,…", presses per bin) as presses per
 *  minute, and how many seconds before the clip's end that stretch starts (bins are end-aligned).
 *  null when the tag has no presses. */
export function peakApm(tag: string, windowSecs = 5): { apm: number; fromEnd: number } | null {
  const bins = tag.split(",").map(Number).filter((n) => Number.isFinite(n));
  const w = Math.max(1, Math.round(windowSecs / INPUT_BIN));
  let best = -1, at = 0, sum = 0;
  for (let i = 0; i < bins.length; i++) {
    sum += bins[i] - (i >= w ? bins[i - w] : 0);
    if (i >= Math.min(w, bins.length) - 1 && sum > best) [best, at] = [sum, Math.max(0, i - w + 1)];
  }
  if (best <= 0) return null;
  const span = Math.min(w, bins.length) * INPUT_BIN;
  return { apm: Math.round((best / span) * 60), fromEnd: (bins.length - at) * INPUT_BIN };
}
