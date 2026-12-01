import { test } from "node:test";
import assert from "node:assert/strict";
import { byHour, dayStart, inRange, peakApm, perDay, perWeek, streak, topGames } from "../src/lib/stats.ts";

const now = new Date(2026, 10, 24, 20, 0).getTime(); // Tue 24 Nov 2026, 20:00 local
const at = (daysAgo: number, hour = 12) => {
  const d = new Date(now);
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
};
const clip = (folder: string, daysAgo: number, hour = 12) => ({ folder, modified: at(daysAgo, hour) });

test("ranges are whole local days", () => {
  const clips = [clip("A", 0), clip("A", 6, 0), clip("A", 7, 23), clip("A", 29), clip("A", 30)];
  assert.equal(inRange(clips, "week", now).length, 2);
  assert.equal(inRange(clips, "month", now).length, 4);
  assert.equal(inRange(clips, "all", now).length, 5);
});

test("per-day and per-week buckets", () => {
  const clips = [clip("A", 0), clip("A", 0, 1), clip("A", 2), clip("A", 40)];
  const days = perDay(clips, 7, now);
  assert.equal(days.length, 7);
  assert.equal(days[6].start, dayStart(now));
  assert.deepEqual(days.map((d) => d.count), [0, 0, 0, 0, 1, 0, 2]);
  const weeks = perWeek(clips, 8, now);
  assert.equal(new Date(weeks[7].start).getDay(), 1, "weeks start on Monday");
  // Sun 22 Nov (2 days ago) is in the previous Monday-start week.
  assert.deepEqual(weeks.slice(-2).map((w) => w.count), [1, 2]);
  assert.equal(weeks.reduce((s, w) => s + w.count, 0), 4);
});

test("top games fold the tail into Other", () => {
  const clips = [..."AAAABBBCCDE"].map((g) => clip(g, 0));
  assert.deepEqual(topGames(clips, 3), [{ name: "A", count: 4 }, { name: "B", count: 3 }, { name: "Other", count: 4 }]);
  assert.equal(topGames(clips, 10).length, 5);
  assert.equal(topGames([clip("", 0)], 3)[0].name, "Unsorted");
});

test("hours and streaks", () => {
  assert.equal(byHour([clip("A", 0, 23), clip("A", 1, 23), clip("A", 0, 3)])[23], 2);
  assert.equal(streak([clip("A", 0), clip("A", 1), clip("A", 2), clip("A", 4)], now), 3);
  assert.equal(streak([clip("A", 1), clip("A", 2)], now), 2, "no clip yet today keeps yesterday's streak");
  assert.equal(streak([clip("A", 3)], now), 0);
});

test("peak APM finds the busiest 5 seconds", () => {
  // 20 bins (10 s); 10 presses in bins 4-13 (2-7 s in): 10 presses / 5 s = 120 APM.
  const bins = Array(20).fill(0);
  for (let i = 4; i < 14; i++) bins[i] = 1;
  bins[19] = 1; // a stray press at the end doesn't win
  assert.deepEqual(peakApm(bins.join(",")), { apm: 120, fromEnd: 8 });
  assert.equal(peakApm("0,0,0"), null, "no presses");
  // Shorter than the window: rate over what there is (3 presses in 1 s).
  assert.deepEqual(peakApm("1,2"), { apm: 180, fromEnd: 1 });
});
