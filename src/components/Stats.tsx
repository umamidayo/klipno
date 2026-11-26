import { useEffect, useMemo, useState } from "react";
import { api, Clip, fmtDuration } from "../lib/api";
import { byHour, inRange, perDay, perWeek, Range, streak, topGames } from "../lib/stats";
import type { ReactNode } from "react";
import { lang, mark, t as tr } from "../lib/i18n";

const RANGE_KEY = "klipno.statsRange";
const RANGES: { id: Range; label: string }[] = [
  { id: "week", label: mark("7 days") },
  { id: "month", label: mark("30 days") },
  { id: "all", label: mark("All time") },
];

/** "Your stats" on Home: totals, activity over time, top games and time of day. `clips` excludes montages. */
export function Stats({ clips }: { clips: Clip[] }) {
  const [range, setRangeState] = useState<Range>(() => {
    try {
      const r = localStorage.getItem(RANGE_KEY);
      return r === "week" || r === "all" ? r : "month";
    } catch {
      return "month";
    }
  });
  const setRange = (r: Range) => {
    setRangeState(r);
    try {
      localStorage.setItem(RANGE_KEY, r);
    } catch {
      /* storage unavailable */
    }
  };

  // Durations come from the (cached) probe of each file; the totals fill in when they arrive.
  const [durations, setDurations] = useState<Map<string, number> | null>(null);
  const pathsKey = clips.map((c) => c.path).join("|");
  useEffect(() => {
    let live = true;
    api
      .clipDurations(clips.map((c) => c.path))
      .then((d) => live && setDurations(new Map(clips.map((c, i) => [c.path, d[i]]))))
      .catch(() => live && setDurations(new Map()));
    return () => void (live = false);
  }, [pathsKey]);

  const now = Date.now();
  const shown = useMemo(() => inRange(clips, range, now), [clips, range]);
  const footage = durations ? shown.reduce((s, c) => s + (durations.get(c.path) ?? 0), 0) : null;
  const games = new Set(shown.map((c) => c.folder || "\0")).size;
  const days = streak(clips, now);
  const favorites = shown.filter((c) => c.favorite).length;

  const activity = useMemo(() => {
    const fmtDay = (t: number) => new Date(t).toLocaleDateString(lang(), { weekday: "short", month: "short", day: "numeric" });
    if (range === "all") {
      return perWeek(clips, 26, now).map((w) => ({ key: w.start, value: w.count, label: tr("Week of {date}", { date: new Date(w.start).toLocaleDateString(lang(), { month: "short", day: "numeric" }) }), axis: new Date(w.start).toLocaleDateString(lang(), { month: "short" }) }));
    }
    return perDay(clips, range === "week" ? 7 : 30, now).map((d) => ({
      key: d.start,
      value: d.count,
      label: fmtDay(d.start),
      axis: range === "week" ? new Date(d.start).toLocaleDateString(lang(), { weekday: "short" }) : new Date(d.start).toLocaleDateString(lang(), { month: "short", day: "numeric" }),
    }));
  }, [clips, range]);
  const busiest = activity.reduce((m, d) => (d.value > m.value ? d : m), { value: 0, label: "" });

  const hours = useMemo(() => byHour(shown).map((v, h) => ({ key: h, value: v, label: hourLabel(h, true), axis: hourLabel(h, false) })), [shown]);
  const top = useMemo(() => topGames(shown, 6), [shown]);

  return (
    <section className="home-section stats">
      <div className="home-section-head">
        <h2>{tr("Your stats")}</h2>
        <div className="spacer" />
        <div className="seg" role="group" aria-label={tr("Time range")}>
          {RANGES.map((r) => (
            <button key={r.id} className={range === r.id ? "on" : ""} onClick={() => setRange(r.id)}>{tr(r.label)}</button>
          ))}
        </div>
      </div>

      <div className="kpis">
        <Kpi label={tr("Clips")} value={shown.length.toLocaleString(lang())} />
        <Kpi label={tr("Footage")} value={footage === null ? "…" : fmtDuration(footage)} />
        <Kpi label={games === 1 ? tr("Game") : tr("Games")} value={games} />
        <Kpi label={tr("Favorites")} value={favorites} />
        <Kpi label={tr("Day streak")} value={days} hint={days ? tr("days in a row with a clip") : tr("clip something today to start one")} />
        <Kpi label={range === "all" ? tr("Busiest week") : tr("Busiest day")} value={busiest.value || "—"} hint={busiest.value ? busiest.label : undefined} />
      </div>

      {shown.length === 0 ? (
        <p className="muted stats-empty">{tr("No clips in this period yet.")}</p>
      ) : (
        <div className="charts">
          <Chart title={range === "all" ? tr("Clips per week") : tr("Clips per day")} sub={range === "all" ? tr("Last 26 weeks") : undefined} wide>
            <Columns data={activity} unit="clip" axisEvery={range === "month" ? 5 : range === "all" ? 4 : 1} />
          </Chart>
          <Chart title={tr("Top games")} sub={tr("By number of clips")}>
            <Bars data={top} unit="clip" />
          </Chart>
          <Chart title={tr("When you clip")} sub={tr("By hour of day")}>
            <Columns data={hours} unit="clip" axisEvery={6} />
          </Chart>
        </div>
      )}
    </section>
  );
}

function Kpi({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="kpi" title={hint}>
      <span>{label}</span>
      <strong>{value}</strong>
      {hint && <small>{hint}</small>}
    </div>
  );
}

function Chart({ title, sub, wide, children }: { title: string; sub?: string; wide?: boolean; children: ReactNode }) {
  return (
    <figure className={`chart ${wide ? "wide" : ""}`}>
      <figcaption>
        <strong>{title}</strong>
        {sub && <span className="muted small">{sub}</span>}
      </figcaption>
      {children}
    </figure>
  );
}

// shortcut: every chart counts clips, so `unit` is ignored; give it its own strings if another unit appears.
const plural = (n: number, _unit: string) => (n === 1 ? tr("1 clip") : tr("{n} clips", { n: n.toLocaleString(lang()) }));

/** Single-series columns. The whole column slot is the hover target; only the peak is labeled. */
function Columns({ data, unit, axisEvery }: { data: { key: number; value: number; label: string; axis: string }[]; unit: string; axisEvery: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((d) => d.value));
  const peak = data.findIndex((d) => d.value === max && max > 0);
  const tip = hover !== null ? data[hover] : null;
  return (
    <div className="cols-wrap">
      <div className="cols" onMouseLeave={() => setHover(null)}>
        {data.map((d, i) => (
          <div
            key={d.key}
            className={`col ${hover === i ? "hot" : ""}`}
            tabIndex={0}
            aria-label={`${d.label}: ${plural(d.value, unit)}`}
            onMouseEnter={() => setHover(i)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(null)}
          >
            {i === peak && <span className="col-peak">{d.value}</span>}
            <div className="col-bar" style={{ height: `${(d.value / max) * 100}%` }} />
          </div>
        ))}
        {tip && hover !== null && (
          <div className="chart-tip" style={{ left: `${((hover + 0.5) / data.length) * 100}%` }}>
            <strong>{plural(tip.value, unit)}</strong>
            <span>{tip.label}</span>
          </div>
        )}
      </div>
      <div className="cols-axis">
        {data.map((d, i) => (
          <span key={d.key}>{i % axisEvery === 0 ? d.axis : ""}</span>
        ))}
      </div>
      <SrTable rows={data.map((d) => [d.label, d.value])} unit={unit} />
    </div>
  );
}

/** Single-series horizontal bars, value at the tip. */
function Bars({ data, unit }: { data: { name: string; count: number }[]; unit: string }) {
  const max = Math.max(1, ...data.map((d) => d.count));
  return (
    <div className="hbars">
      {data.map((d) => (
        <div key={d.name} className="hbar" title={`${d.name}: ${plural(d.count, unit)}`}>
          <span className="hbar-name">{d.name}</span>
          <div className="hbar-track">
            <div className="hbar-fill" style={{ width: `${(d.count / max) * 100}%` }} />
            <span className="hbar-value">{d.count}</span>
          </div>
        </div>
      ))}
      <SrTable rows={data.map((d) => [d.name, d.count])} unit={unit} />
    </div>
  );
}

/** The chart's numbers as a table for screen readers. */
function SrTable({ rows, unit }: { rows: [string, number][]; unit: string }) {
  return (
    <table className="sr-only">
      <tbody>
        {rows.map(([k, v]) => (
          <tr key={k}>
            <th scope="row">{k}</th>
            <td>{plural(v, unit)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function hourLabel(h: number, long: boolean): string {
  const t = new Date(2000, 0, 1, h).toLocaleTimeString(lang(), { hour: "numeric" });
  return long ? `${t} – ${new Date(2000, 0, 1, h + 1).toLocaleTimeString(lang(), { hour: "numeric" })}` : t;
}
