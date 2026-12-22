import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { listen } from "@tauri-apps/api/event";
import { Icon } from "../components/Icon";
import { useShotViewport } from "../components/ShotViewport";
import { Select } from "../components/Select";
import { useConfirm } from "../components/Confirm";
import type { ToastApi } from "../components/Toasts";
import { api, errText, fileUrl, fmtSize, type Screenshot } from "../lib/api";
import { lang, t } from "../lib/i18n";
import { usePaged } from "../lib/paging";
import ScreenshotEditor from "./ScreenshotEditor";
import "./Screenshots.css";

interface Props {
  initialShot?: { path: string; edit: boolean };
  onBack: () => void;
  onAddToEdit: (paths: string[]) => void;
  toasts: ToastApi;
}
const widths = { s: 200, m: 260, l: 340 };
const source = (shot: Screenshot) => `${fileUrl(shot.path)}?mtime=${shot.modified}`;
const paths = (items: Screenshot[]) => items.map(item => item.path);
const favoriteLabel = (on: boolean) => on ? t("Remove from favorites") : t("Add to favorites");

export function LibraryTabs({ shots, onSwitch }: { shots: boolean; onSwitch: () => void }) {
  return <div className="seg library-tabs" role="group" aria-label={t("Library")}>
    <button className={!shots ? "on" : ""} aria-pressed={!shots} onClick={shots ? onSwitch : undefined}>{t("Clips")}</button>
    <button className={shots ? "on" : ""} aria-pressed={shots} onClick={!shots ? onSwitch : undefined}>{t("Screenshots")}</button>
  </div>;
}

export default function Screenshots({ initialShot, onBack, onAddToEdit, toasts }: Props) {
  const confirm = useConfirm();
  const [shots, setShots] = useState<Screenshot[] | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [game, setGame] = useState("*");
  const [favorites, setFavorites] = useState(false);
  const [sort, setSort] = useState("newest");
  const [size, setSize] = useState<keyof typeof widths>("m");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editSource, setEditSource] = useState<Screenshot | null>(null);
  const { controls, viewport } = useShotViewport(`${editing}:${open ?? ""}`);
  const [rename, setRename] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: Screenshot[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(initialShot);
  const refresh = () => setRevision(n => n + 1);
  const report = (e: unknown) => toasts.push({ kind: "error", title: t("Screenshot action failed"), body: errText(e) });
  const clear = () => { setSelected(new Set()); anchor.current = null; };
  const reset = () => { setQuery(""); setGame("*"); setFavorites(false); };
  const show = (path: string, edit = false, items = shots) => {
    setRename(null);
    setOpen(path);
    setEditing(edit);
    setEditSource(edit ? items?.find(s => s.path === path) ?? null : null);
    setMenu(null);
  };

  useEffect(() => {
    const unlisten = listen("screenshot-saved", refresh);
    window.addEventListener("focus", refresh);
    return () => { unlisten.then(stop => stop()); window.removeEventListener("focus", refresh); };
  }, []);
  useEffect(() => {
    if (!initialShot) return;
    pending.current = initialShot;
    reset(); clear(); setRename(null); setMenu(null); refresh();
  }, [initialShot]);
  useEffect(() => {
    let active = true;
    api.listScreenshots().then(items => {
      if (!active) return;
      setShots(items); setError("");
      const request = pending.current;
      if (request) {
        pending.current = undefined;
        if (items.some(item => item.path === request.path)) show(request.path, request.edit, items);
        else report(t("Couldn't load image"));
      }
    }).catch(e => { if (active) setError(errText(e)); });
    return () => { active = false; };
  }, [revision]);

  const games = useMemo(() => Array.from(new Set((shots ?? []).map(s => s.game))).sort(), [shots]);
  const visible = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return (shots ?? []).filter(s => (game === "*" || s.game === game) && (!favorites || s.favorite) && `${s.name} ${s.game}`.toLocaleLowerCase().includes(q)).sort((a, b) => {
      switch (sort) {
        case "oldest": return a.modified - b.modified;
        case "largest": return b.size - a.size;
        case "smallest": return a.size - b.size;
        case "name": return a.name.localeCompare(b.name, lang(), { numeric: true });
        default: return b.modified - a.modified;
      }
    });
  }, [shots, query, game, favorites, sort]);
  const paged = usePaged(visible, 24, JSON.stringify([query, game, favorites, sort]));
  const picked = visible.filter(s => selected.has(s.path));
  const index = visible.findIndex(s => s.path === open);
  const current = editing && editSource ? editSource : visible[index] ?? shots?.find(s => s.path === open);
  const selectAll = () => setSelected(new Set(paths(visible)));
  useEffect(() => { clear(); setMenu(null); }, [query, game, favorites, sort]);
  useEffect(() => {
    if (!shots) return;
    const available = new Set(paths(visible));
    setSelected(old => Array.from(old).every(path => available.has(path)) ? old : new Set(Array.from(old).filter(path => available.has(path))));
    if (anchor.current && !available.has(anchor.current)) anchor.current = null;
    if (open && !editing && !shots.some(s => s.path === open)) setOpen(null);
  }, [shots, visible, open, editing]);
  useEffect(() => {
    document.querySelector('.shot-strip [aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [open, editing]);

  function select(e: MouseEvent, shot: Screenshot, checkbox = false) {
    if (!checkbox && !e.ctrlKey && !e.metaKey && !e.shiftKey && !picked.length) return show(shot.path);
    const next = new Set(selected);
    const a = visible.findIndex(s => s.path === anchor.current);
    const b = visible.indexOf(shot);
    if (e.shiftKey && a >= 0) {
      for (const s of visible.slice(Math.min(a, b), Math.max(a, b) + 1)) next.add(s.path);
    } else {
      if (next.has(shot.path)) next.delete(shot.path); else next.add(shot.path);
      anchor.current = shot.path;
    }
    setSelected(next);
  }
  function move(delta: number) {
    const target = visible[index + delta];
    if (target) show(target.path);
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setMenu(null); setBusy(true);
    try { await action(); } catch (e) { report(e); }
    finally { setBusy(false); }
  }
  function favorite(items: Screenshot[]) {
    void run(async () => {
      const on = !items.every(s => s.favorite);
      await api.favoriteScreenshots(paths(items), on);
      const changed = new Set(paths(items));
      setShots(old => old?.map(s => changed.has(s.path) ? { ...s, favorite: on } : s) ?? null);
      refresh();
    });
  }
  function copy(items: Screenshot[]) {
    void run(async () => {
      await api.copyScreenshots(paths(items));
      toasts.push({ kind: "info", title: t("Copied to clipboard") });
    });
  }
  function remove(items: Screenshot[]) {
    void run(async () => {
      if (!await confirm({ title: t("Delete screenshots?"), body: items.length === 1 ? items[0].name : t("{n} selected", { n: items.length }), danger: true, confirmLabel: t("Delete") })) return;
      try {
        await api.deleteScreenshots(paths(items));
      } catch (error) {
        // Windows may recycle only part of a batch when a file is locked.
        refresh();
        throw error;
      }
      const removed = new Set(paths(items));
      if (open && removed.has(open)) {
        const next = visible.slice(index + 1).find(s => !removed.has(s.path)) ?? visible.slice(0, index).reverse().find(s => !removed.has(s.path));
        if (next) show(next.path); else setOpen(null);
      }
      setShots(old => old?.filter(s => !removed.has(s.path)) ?? null);
      clear(); refresh();
    });
  }
  function add(items: Screenshot[]) {
    setMenu(null);
    onAddToEdit(paths([...items].sort((a, b) => a.modified - b.modified)));
  }
  function beginRename(shot: Screenshot) {
    if (busy) return;
    setMenu(null);
    setRename(shot.path);
  }
  function submitRename(shot: Screenshot, value: string, stem: string) {
    setRename(null);
    const name = value.trim();
    if (!name || value === stem || name === stem) return;
    void run(async () => {
      const path = await api.renameScreenshot(shot.path, name);
      const filename = path.split(/[\\/]/).pop()!;
      setShots(old => old?.map(s => s.path === shot.path ? { ...s, path, name: filename } : s) ?? null);
      setOpen(old => old === shot.path ? path : old);
      setSelected(old => old.has(shot.path) ? new Set([...old].map(p => p === shot.path ? path : p)) : old);
      if (anchor.current === shot.path) anchor.current = path;
      refresh();
    });
  }
  function shotTitle(shot: Screenshot, viewer = false) {
    const stem = shot.name.replace(/\.[^.]+$/, "");
    if (rename === shot.path && viewer === !!current) {
      return <input key={shot.path} className="rename" autoFocus aria-label={t("Rename")} defaultValue={stem}
        onFocus={e => e.currentTarget.select()}
        onClick={e => e.stopPropagation()} onContextMenu={e => e.stopPropagation()}
        onBlur={e => submitRename(shot, e.currentTarget.value, stem)}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
          e.preventDefault();
          if (e.key === "Escape") e.currentTarget.value = stem;
          e.currentTarget.blur();
        }} />;
    }
    return <button className={viewer ? "card-title big" : "card-title"} title={t("{name} (click to rename)", { name: shot.name })}
      onClick={e => { e.stopPropagation(); beginRename(shot); }}>
      <span>{stem}</span><Icon name="edit" size={13} />
    </button>;
  }
  function context(e: MouseEvent, shot: Screenshot) {
    e.preventDefault();
    const items = selected.has(shot.path) && !open ? picked : [shot];
    setMenu({ x: Math.max(4, Math.min(e.clientX, window.innerWidth - 252)), y: Math.max(4, Math.min(e.clientY, window.innerHeight - 350)), items });
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (busy || editing || document.querySelector('[role="alertdialog"]')) return;
      if (menu) { if (e.key === "Escape") setMenu(null); return; }
      if (rename) { if (e.key === "Escape") setRename(null); return; }
      if (current) {
        if (e.key === "Escape") setOpen(null);
        else if (e.key === "ArrowLeft") move(-1);
        else if (e.key === "ArrowRight") move(1);
        else if (e.key === "Delete") remove([current]);
        else if (e.key === "F2") beginRename(current);
        else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") copy([current]);
        else return;
        e.preventDefault(); return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); search.current?.focus(); search.current?.select(); return; }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { e.preventDefault(); selectAll(); }
      else if (e.key === "Escape") clear();
      else if (e.key === "F2" && picked.length === 1) { e.preventDefault(); beginRename(picked[0]); }
      else if (e.key === "Delete" && picked.length) remove(picked);
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && picked.length) { e.preventDefault(); copy(picked); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function actions(items: Screenshot[], inMenu = false) {
    const one = items.length === 1 ? items[0] : undefined;
    const button = inMenu ? "menu-item" : "btn ghost small";
    return <>
      {one && inMenu && !current && <button className={button} onClick={() => show(one.path)}>{t("Open")}</button>}
      {one && (inMenu || current) && <button className={button} onClick={() => show(one.path, true)}><Icon name="scissors" /> {t("Edit")}</button>}
      <button className={button} onClick={() => favorite(items)}><Icon name="star" /> {favoriteLabel(items.every(s => s.favorite))}</button>
      <button className={button} onClick={() => copy(items)}>{t("Copy")}</button>
      <button className={button} onClick={() => add(items)}>{t("Add to edit")}</button>
      {one && (inMenu || current) && <>
        <button className={button} onClick={() => beginRename(one)}><Icon name="edit" /> {t("Rename")}</button>
        <button className={button} onClick={() => { setMenu(null); api.showInFolder(one.path).catch(report); }}><Icon name="folder" /> {t("Show in folder")}</button>
      </>}
      <button className={`${button} shot-delete`} onClick={() => remove(items)}>{t("Delete")}</button>
    </>;
  }

  return <div className={`library shots ${picked.length ? "selecting" : ""}`}>
    <div className="lib-head">
      <div><h1>{t("Library")}</h1><p className="muted">{shots ? `${shots.length} · ${fmtSize(shots.reduce((sum, s) => sum + s.size, 0))}` : t("Loading…")}</p></div>
      <div className="spacer" />
      <label className="search"><Icon name="search" /><input ref={search} placeholder={t("Search screenshots or games")} title={t("Search (Ctrl+F)")} value={query} onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === "Escape") query ? setQuery("") : e.currentTarget.blur(); }} />
        {query && <button className="icon-btn" aria-label={t("Clear search")} onClick={() => setQuery("")}><Icon name="x" /></button>}
      </label>
      <button className="btn ghost" disabled={!visible.length} onClick={picked.length ? clear : selectAll}><Icon name={picked.length ? "x" : "checked"} /> {picked.length ? t("Cancel") : t("Select")}</button>
      <button className="btn ghost" onClick={() => api.openScreenshotsFolder().catch(report)}><Icon name="folder" /> {t("Open screenshots folder")}</button>
    </div>
    <LibraryTabs shots onSwitch={onBack} />
    {!!shots?.length && <div className="filter-bar">
      <Select value={game} onChange={e => setGame(e.target.value)} className={game !== "*" ? "active" : ""}>
        <option value="*">{t("All games")}</option>
        {games.map(g => <option key={g} value={g}>{g || t("Unsorted")}</option>)}
      </Select>
      <button className={`chip ${favorites ? "active" : ""}`} aria-pressed={favorites} onClick={() => setFavorites(!favorites)}><Icon name="star" /> {t("Favorites")}</button>
      <div className="spacer" />
      {(query || favorites || game !== "*") && <><span className="muted small">{t("Showing {n} of {total}", { n: visible.length, total: shots.length })}</span><button className="btn ghost small" onClick={reset}>{t("Clear")}</button></>}
      <Select value={sort} onChange={e => setSort(e.target.value)}>
        <option value="newest">{t("Newest first")}</option><option value="oldest">{t("Oldest first")}</option>
        <option value="largest">{t("Largest first")}</option><option value="smallest">{t("Smallest first")}</option><option value="name">{t("Name (A–Z)")}</option>
      </Select>
      <div className="seg" role="group" aria-label={t("Card size")}>{(["s", "m", "l"] as const).map(d => <button key={d} className={size === d ? "on" : ""} onClick={() => setSize(d)} title={t({ s: "Small cards", m: "Medium cards", l: "Large cards" }[d])}>{d.toUpperCase()}</button>)}</div>
    </div>}
    {error ? <div className="empty" role="alert"><h2>{t("Couldn't read that folder")}</h2><p>{error}</p><button className="btn" onClick={refresh}>{t("Retry")}</button></div>
      : !shots ? <p className="muted">{t("Loading…")}</p>
      : !shots.length ? <div className="empty"><div className="empty-art"><Icon name="camera" size={40} /></div><h2>{t("No screenshots yet")}</h2><button className="btn" onClick={() => api.takeScreenshot().catch(report)}><Icon name="camera" /> {t("Take screenshot")}</button></div>
      : !visible.length ? <div className="empty"><Icon name="search" size={32} /><h2>{t("Nothing matches these filters.")}</h2><button className="btn" onClick={reset}>{t("Clear")}</button></div>
      : <div className="shot-grid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(${widths[size]}px, 100%), 1fr))` }}>
        {paged.shown.map(shot => {
          const checked = selected.has(shot.path);
          return <div key={shot.path} className={`card shot-card ${checked ? "selected" : ""}`} onContextMenu={e => context(e, shot)}>
            <button className="thumb" aria-label={shot.name} onClick={e => select(e, shot)}><ShotImage shot={shot} /></button>
            <button className="select-box" role="checkbox" aria-checked={checked} aria-label={t("Select")} onClick={e => select(e, shot, true)}><Icon name={checked ? "checked" : "checkbox"} size={18} /></button>
            <button className={`fav-btn ${shot.favorite ? "is-fav" : ""}`} title={favoriteLabel(shot.favorite)} aria-pressed={shot.favorite} onClick={() => favorite([shot])}><Icon name="star" size={16} /></button>
            <div className="card-body" onClick={e => select(e, shot)}>
              <div className="card-top">
                {shotTitle(shot)}
                <div className="card-menu">
                  <button className="icon-btn" title={t("More")} aria-label={t("More actions")} onClick={e => { e.stopPropagation(); context(e, shot); }}><Icon name="more" /></button>
                </div>
              </div>
              <div className="card-meta">
                {shot.game && <span className="tag">{shot.game}</span>}
                <span>{new Date(shot.modified).toLocaleString(lang(), { dateStyle: "short", timeStyle: "short" })}</span>
                <span>·</span><span>{fmtSize(shot.size)}</span>
              </div>
            </div>
          </div>;
        })}
      </div>}
    {paged.more && <div ref={paged.sentinel} className="load-more" />}
    {!!picked.length && !current && <div className="bulkbar show shot-bulk"><strong>{t("{n} selected", { n: picked.length })}</strong><div className="spacer" />{actions(picked)}<button className="icon-btn" aria-label={t("Cancel")} onClick={clear}><Icon name="x" /></button></div>}
    {current && <div className="lightbox shot-overlay" role="dialog" aria-modal="true" aria-label={current.name} onMouseDown={e => { if (!editing && e.target === e.currentTarget) setOpen(null); }}>
      <div className="lb-card shot-panel">
        {editing ? <ScreenshotEditor key={current.path} shot={current} src={source(current)} report={report} onCancel={() => setEditing(false)} onSaved={path => {
          reset(); clear(); setEditing(false); setOpen(null); pending.current = { path, edit: false }; refresh();
          toasts.push({ kind: "info", title: t("Screenshot saved") });
        }} /> : <>
          <div className="lb-head shot-tools">
            {shotTitle(current, true)}
            {index >= 0 && <span className="muted small">{index + 1} / {visible.length}</span>}
            {controls}
            <button autoFocus className="icon-btn" aria-label={t("Close")} onClick={() => setOpen(null)}><Icon name="x" /></button>
          </div>
          <div className="shot-display">
            <button className="lb-nav" aria-label={t("Previous screenshot")} disabled={index <= 0} onClick={() => move(-1)}><Icon name="back" /></button>
            <div className="shot-view-area" onContextMenu={e => context(e, current)}>
              {viewport(<ShotImage shot={current} full />)}
            </div>
            <button className="lb-nav next" aria-label={t("Next screenshot")} disabled={index < 0 || index >= visible.length - 1} onClick={() => move(1)}><Icon name="back" /></button>
          </div>
          <div className="shot-strip">{visible.map(s => <button key={s.path} aria-current={s.path === current.path} title={s.name} onClick={() => show(s.path)}><ShotImage shot={s} /></button>)}</div>
          <div className="shot-tools shot-actions">{actions([current])}</div>
        </>}
      </div>
    </div>}
    {menu && <div className="shot-menu-layer" onMouseDown={e => { if (e.target === e.currentTarget) setMenu(null); }} onContextMenu={e => { e.preventDefault(); setMenu(null); }}>
      <div className="menu shot-menu" style={{ left: menu.x, top: menu.y }}>{actions(menu.items, true)}</div>
    </div>}
  </div>;
}

function ShotImage({ shot, full = false }: { shot: Screenshot; full?: boolean }) {
  const [failed, setFailed] = useState("");
  const src = source(shot);
  return failed === src ? <span className="muted">{t("Couldn't load image")}</span> : <img src={src} alt={full ? shot.name : ""} loading={full ? "eager" : "lazy"} decoding="async" draggable={false} onError={() => setFailed(src)} />;
}
