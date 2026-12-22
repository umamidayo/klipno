import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, cachedClipMeta, Clip, ClipMeta, clipTitle, errText, metaCache, metaKey, fileUrl, fmtSize, fmtTime, prettyHotkey, Status } from "../lib/api";
import { Icon } from "../components/Icon";
import { Select } from "../components/Select";
import Player from "./Player";
import Screenshots, { LibraryTabs } from "./Screenshots";
import Editor from "./Editor";
import { useConfirm } from "../components/Confirm";
import { ImportClips } from "../components/ImportClips";
import type { ToastApi } from "../components/Toasts";
import { lang, t, tx } from "../lib/i18n";
import { usePaged } from "../lib/paging";

interface Props {
  version: number;
  status: Status | null;
  /** Path of a clip to open in the viewer on mount (e.g. coming back from the editor). */
  initialOpen?: string;
  initialShot?: { path: string; edit: boolean };
  /** Opens the montage studio with these clips. */
  onMontage: (clips: string[]) => void;
  /** Opens the editor with these clips added to the end of the timeline. */
  onAddToEdit: (clips: string[]) => void;
  toasts: ToastApi;
}

type Sort = "newest" | "oldest" | "largest" | "smallest" | "name";
interface Filters {
  game: string;
  date: "any" | "today" | "week" | "month";
  size: "any" | "small" | "medium" | "large";
  sort: Sort;
  /** Starred clips only. */
  fav: boolean;
}
const DEFAULT_FILTERS: Filters = { game: "*", date: "any", size: "any", sort: "newest", fav: false };
const FILTERS_KEY = "klipno.libraryFilters";
const DENSITY_KEY = "klipno.cardSize";
const DENSITY = { s: 200, m: 260, l: 340 } as const;
type Density = keyof typeof DENSITY;
function loadFilters(): Filters {
  try {
    return { ...DEFAULT_FILTERS, ...JSON.parse(localStorage.getItem(FILTERS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_FILTERS;
  }
}

export default function Library({ version, status, initialOpen, initialShot, onMontage, onAddToEdit, toasts }: Props) {
  const [importing, setImporting] = useState(false);
  const [showShots, setShowShots] = useState(!!initialShot);
  const [request, setRequest] = useState(initialShot);
  const [open, setOpen] = useState<string | null>(initialOpen ?? null);
  /** Clip in the quick editor, shown over the library so closing it lands right back here. */
  const [editing, setEditing] = useState<{ clip: Clip; fromViewer: boolean } | null>(null);
  // The viewer closes while editing: it would hold the file open (blocking an overwrite) and keep playing.
  const onEdit = (clip: Clip) => { setEditing({ clip, fromViewer: open !== null }); setOpen(null); };
  useEffect(() => {
    if (!initialShot) return;
    setOpen(null);
    setEditing(null);
    setImporting(false);
    setRequest(initialShot);
    setShowShots(true);
  }, [initialShot?.path, initialShot?.edit]);
  const confirm = useConfirm();
  const [clips, setClips] = useState<Clip[] | null>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<Filters>(loadFilters);
  const setFilter = <K extends keyof Filters>(k: K, v: Filters[K]) => {
    const next = { ...filters, [k]: v };
    setFilters(next);
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  };
  const [density, setDensityState] = useState<Density>(() => {
    try {
      const d = localStorage.getItem(DENSITY_KEY);
      return d === "s" || d === "l" ? d : "m";
    } catch {
      return "m";
    }
  });
  const setDensity = (d: Density) => {
    setDensityState(d);
    try {
      localStorage.setItem(DENSITY_KEY, d);
    } catch {
      /* storage unavailable */
    }
  };
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<number | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.listClips().then(setClips).catch((e) => toasts.push({ kind: "error", title: t("Couldn't list clips"), body: errText(e) }));
  }, [version, reload, toasts]);

  const folders = useMemo(() => {
    const counts = new Map<string, number>();
    clips?.forEach((c) => counts.set(c.folder, (counts.get(c.folder) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [clips]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const now = Date.now();
    const maxAge = { any: Infinity, today: 0, week: 7 * 86_400_000, month: 30 * 86_400_000 }[filters.date];
    const startOfToday = new Date().setHours(0, 0, 0, 0);
    const MB = 1024 * 1024;
    const sizeOk = (b: number) =>
      filters.size === "any" || (filters.size === "small" ? b < 50 * MB : filters.size === "medium" ? b >= 50 * MB && b < 200 * MB : b >= 200 * MB);
    const list = (clips ?? []).filter(
      (c) =>
        (filters.game === "*" || c.folder === filters.game) &&
        (!filters.fav || c.favorite) &&
        (!q || c.name.toLowerCase().includes(q) || c.folder.toLowerCase().includes(q)) &&
        (filters.date === "today" ? c.modified >= startOfToday : now - c.modified <= maxAge) &&
        sizeOk(c.size),
    );
    const by: Record<Sort, (a: Clip, b: Clip) => number> = {
      newest: (a, b) => b.modified - a.modified,
      oldest: (a, b) => a.modified - b.modified,
      largest: (a, b) => b.size - a.size,
      smallest: (a, b) => a.size - b.size,
      name: (a, b) => a.name.localeCompare(b.name),
    };
    return list.sort(by[filters.sort]);
  }, [clips, filters, query]);
  const groups = useMemo(
    () => (filters.sort === "newest" || filters.sort === "oldest" ? groupByDay(visible) : [{ key: "all", label: "", clips: visible }]),
    [visible, filters.sort],
  );
  const indexOf = useMemo(() => new Map(visible.map((c, i) => [c, i])), [visible]);
  const paged = usePaged(visible, 120, `${JSON.stringify(filters)}|${query}`);
  const filtered = filters.game !== "*" || filters.date !== "any" || filters.size !== "any" || filters.fav;

  // Drop selections that are no longer visible (deleted, filtered out).
  useEffect(() => {
    setSelected((s) => {
      const keep = new Set([...s].filter((p) => visible.some((c) => c.path === p)));
      return keep.size === s.size ? s : keep;
    });
  }, [visible]);

  const totalSize = useMemo(() => (clips ?? []).reduce((s, c) => s + c.size, 0), [clips]);
  const selecting = selected.size > 0;
  const selectedSize = useMemo(() => visible.filter((c) => selected.has(c.path)).reduce((s, c) => s + c.size, 0), [visible, selected]);

  const clear = useCallback(() => {
    setSelected(new Set());
    anchor.current = null;
  }, []);
  const selectAll = useCallback(() => setSelected(new Set(visible.map((c) => c.path))), [visible]);

  const onCardClick = (i: number, e: React.MouseEvent, toggleOnly = false) => {
    const clip = visible[i];
    if (e.shiftKey && anchor.current !== null) {
      const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
      setSelected((s) => new Set([...s, ...visible.slice(a, b + 1).map((c) => c.path)]));
      return;
    }
    if (toggleOnly || e.ctrlKey || e.metaKey || selecting) {
      anchor.current = i;
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(clip.path)) n.delete(clip.path);
        else n.add(clip.path);
        return n;
      });
      return;
    }
    setOpen(clip.path);
  };

  const deleteSelected = useCallback(async () => {
    const paths = [...selected];
    const ok = await confirm({
      title: paths.length === 1 ? t("Delete 1 clip?") : t("Delete {n} clips?", { n: paths.length }),
      body: t("They'll be moved to the Recycle Bin."),
      confirmLabel: t("Delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteClips(paths);
      toasts.push({ kind: "info", title: paths.length === 1 ? t("Moved 1 clip to Recycle Bin") : t("Moved {n} clips to Recycle Bin", { n: paths.length }) });
      clear();
      setReload((r) => r + 1);
    } catch (e) {
      toasts.push({ kind: "error", title: t("Delete failed"), body: errText(e) });
    }
  }, [selected, toasts, clear, confirm]);

  useEffect(() => {
    if (showShots) return;
    const onKey = (e: KeyboardEvent) => {
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") || (e.key === "/" && (e.target as HTMLElement)?.tagName !== "INPUT")) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        selectAll();
      } else if (e.key === "Escape") clear();
      else if (e.key === "Delete" && selecting) deleteSelected();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectAll, clear, selecting, deleteSelected, showShots]);

  return (
    <>
    {showShots && <Screenshots initialShot={request} onBack={() => { setRequest(undefined); setShowShots(false); }} onAddToEdit={onAddToEdit} toasts={toasts} />}
    <div className={`library ${selecting ? "selecting" : ""}`} style={showShots ? { display: "none" } : undefined}>
      {importing && <ImportClips onClose={() => setImporting(false)} toasts={toasts} />}
      <div className="lib-head">
        <div>
          <h1>{t("Library")}</h1>
          <p className="muted">
            {clips ? `${clips.length === 1 ? t("1 clip") : t("{n} clips", { n: clips.length })} · ${fmtSize(totalSize)}` : t("Loading…")}
          </p>
        </div>
        <div className="spacer" />
        <label className="search">
          <Icon name="search" />
          <input
            ref={searchRef}
            placeholder={t("Search clips or games")}
            title={t("Search (Ctrl+F)")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && (query ? setQuery("") : e.currentTarget.blur())}
          />
          {query && (
            <button className="icon-btn" aria-label={t("Clear search")} onClick={() => setQuery("")}>
              <Icon name="x" size={14} />
            </button>
          )}
        </label>
        <button className="btn ghost" onClick={selecting ? clear : selectAll} disabled={!visible.length}>
          <Icon name={selecting ? "x" : "checked"} /> {selecting ? t("Cancel") : t("Select")}
        </button>
        <button className="btn ghost" onClick={() => setImporting(true)} title={t("Bring in clips from Medal, OBS, NVIDIA or any folder")}>
          <Icon name="download" /> {t("Import")}
        </button>
        <button className="btn ghost" onClick={() => api.openClipsFolder()}>
          <Icon name="folder" /> {t("Open folder")}
        </button>
      </div>

      <LibraryTabs shots={false} onSwitch={() => setShowShots(true)} />
      {clips && clips.length > 0 && (
        <div className="filter-bar">
          <Select value={filters.game} onChange={(e) => setFilter("game", e.target.value)} className={filters.game !== "*" ? "active" : ""}>
            <option value="*">{t("All games")}</option>
            {folders.map(([f, n]) => (
              <option key={f} value={f}>{(f || t("Unsorted")) + ` (${n})`}</option>
            ))}
          </Select>
          <Select value={filters.date} onChange={(e) => setFilter("date", e.target.value as Filters["date"])} className={filters.date !== "any" ? "active" : ""}>
            <option value="any">{t("Any date")}</option>
            <option value="today">{t("Today")}</option>
            <option value="week">{t("Past 7 days")}</option>
            <option value="month">{t("Past 30 days")}</option>
          </Select>
          <Select value={filters.size} onChange={(e) => setFilter("size", e.target.value as Filters["size"])} className={filters.size !== "any" ? "active" : ""}>
            <option value="any">{t("Any size")}</option>
            <option value="small">{t("Under 50 MB")}</option>
            <option value="medium">50 – 200 MB</option>
            <option value="large">{t("Over 200 MB")}</option>
          </Select>
          <button className={`chip ${filters.fav ? "active" : ""}`} onClick={() => setFilter("fav", !filters.fav)} aria-pressed={filters.fav}>
            <span className={`fav-icon ${filters.fav ? "is-fav" : ""}`}><Icon name="star" size={14} /></span> {t("Favorites")}
          </button>
          <div className="spacer" />
          {(filtered || query.trim()) && (
            <>
              <span className="muted small">{t("Showing {n} of {total}", { n: visible.length, total: clips.length })}</span>
              <button className="btn ghost small" onClick={() => { setFilters({ ...DEFAULT_FILTERS, sort: filters.sort }); setQuery(""); }}>{t("Clear")}</button>
            </>
          )}
          <Select value={filters.sort} onChange={(e) => setFilter("sort", e.target.value as Sort)}>
            <option value="newest">{t("Newest first")}</option>
            <option value="oldest">{t("Oldest first")}</option>
            <option value="largest">{t("Largest first")}</option>
            <option value="smallest">{t("Smallest first")}</option>
            <option value="name">{t("Name (A–Z)")}</option>
          </Select>
          <div className="seg" role="group" aria-label={t("Card size")}>
            {(["s", "m", "l"] as const).map((d) => (
              <button key={d} className={density === d ? "on" : ""} onClick={() => setDensity(d)} title={t({ s: "Small cards", m: "Medium cards", l: "Large cards" }[d])}>
                {d.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      )}

      {clips && clips.length === 0 ? (
        <EmptyState status={status} />
      ) : clips && visible.length === 0 ? (
        <div className="no-results">
          <Icon name="search" size={32} />
          <h2>{t("No clips match")}</h2>
          <p className="muted">{query.trim() ? t("Nothing named or tagged “{query}”.", { query: query.trim() }) : t("Nothing matches these filters.")}</p>
          <button className="btn ghost" onClick={() => { setQuery(""); setFilters({ ...DEFAULT_FILTERS, sort: filters.sort }); }}>{t("Clear search and filters")}</button>
        </div>
      ) : (
        <>
        {(() => {
          // Only the first pages are drawn; the day headers still count the whole day.
          let budget = paged.shown.length;
          return groups.map((g) => {
            if (budget <= 0) return null;
            const part = g.clips.slice(0, budget);
            budget -= part.length;
            return (
          <section className="day-group" key={g.key}>
            {g.label && (
              <h2 className="day-head">
                {g.label}
                <span className="muted">
                  {g.clips.length === 1 ? t("1 clip") : t("{n} clips", { n: g.clips.length })} · {fmtSize(g.clips.reduce((n, c) => n + c.size, 0))}
                </span>
              </h2>
            )}
            <div className="grid" style={{ "--card-min": `${DENSITY[density]}px` } as React.CSSProperties}>
              {part.map((c) => {
                const i = indexOf.get(c) ?? -1;
                return (
                  <ClipCard
                    key={c.path}
                    clip={c}
                    selected={selected.has(c.path)}
                    preview={!open}
                    onClick={(e) => onCardClick(i, e)}
                    onToggle={(e) => onCardClick(i, e, true)}
                    onEdit={() => onEdit(c)}
                    onChanged={() => setReload((r) => r + 1)}
                    toasts={toasts}
                  />
                );
              })}
            </div>
          </section>
            );
          });
        })()}
        {paged.more && <div ref={paged.sentinel} className="load-more" />}
        </>
      )}

      {(() => {
        const i = open ? visible.findIndex((c) => c.path === open) : -1;
        const clip = i >= 0 ? visible[i] : clips?.find((c) => c.path === open);
        if (!clip) return null;
        return (
          <Player
            clip={clip}
            cachedMeta={metaCache.get(metaKey(clip))}
            onClose={() => setOpen(null)}
            onEdit={() => onEdit(clip)}
            onPrev={i > 0 ? () => setOpen(visible[i - 1].path) : undefined}
            onNext={i >= 0 && i < visible.length - 1 ? () => setOpen(visible[i + 1].path) : undefined}
            onRenamed={(c) => { setOpen(c.path); setReload((r) => r + 1); }}
            onChanged={() => setReload((r) => r + 1)}
            onDeleted={() => { setOpen(visible[i + 1]?.path ?? visible[i - 1]?.path ?? null); setReload((r) => r + 1); }}
            toasts={toasts}
          />
        );
      })()}

      {editing && (
        <Editor clip={editing.clip} instant={editing.fromViewer} onClose={() => setEditing(null)} toasts={toasts} />
      )}

      <div className={`bulkbar ${selecting ? "show" : ""}`}>
        <strong>{t("{n} selected", { n: selected.size })}</strong>
        <span className="muted">{fmtSize(selectedSize)}</span>
        <div className="spacer" />
        <button className="btn ghost small" onClick={selectAll}>{t("Select all ({n})", { n: visible.length })}</button>
        <button className="btn ghost small" onClick={clear}>{t("Clear")}</button>
        <button className="btn small" title={t("Put the selected clips at the end of the timeline, oldest first")} onClick={() => onAddToEdit(visible.filter((c) => selected.has(c.path)).sort((a, b) => a.modified - b.modified).map((c) => c.path))}>
          <Icon name="plus" /> {t("Add to edit")}
        </button>
        <button
          className="btn small"
          disabled={selected.size < 2}
          title={selected.size < 2 ? t("Select at least two clips") : t("Edit the selected clips into a montage with music")}
          onClick={() => onMontage(visible.filter((c) => selected.has(c.path)).sort((a, b) => a.modified - b.modified).map((c) => c.path))}
        >
          <Icon name="wand" /> {t("Auto-edit")}
        </button>
        <button className="btn danger-outline small" onClick={deleteSelected}>
          <Icon name="trash" /> {t("Delete")}
        </button>
      </div>
    </div>
    </>
  );
}

function EmptyState({ status }: { status: Status | null }) {
  const hk = status ? prettyHotkey(status.hotkey) : "";
  return (
    <div className="empty">
      <div className="empty-art">
        <Icon name="clip" size={40} />
      </div>
      <h2>{t("No clips yet")}</h2>
      <p className="muted">
        {status?.mode === "games" && tx("Launch a game — Klipno starts recording automatically. Press {key} to save the last {n} seconds.", { key: <kbd>{hk}</kbd>, n: status.replaySeconds })}
        {status?.mode === "desktop" && tx("Klipno is recording your desktop. Press {key} to save the last {n} seconds.", { key: <kbd>{hk}</kbd>, n: status.replaySeconds })}
        {status?.mode === "off" && t("Recording is off. Pick Games or Desktop from the menu at the top to start.")}
      </p>
    </div>
  );
}

interface CardProps {
  clip: Clip;
  selected: boolean;
  /** Hover previews pause while the viewer is open, so they don't compete with it. */
  preview: boolean;
  onClick: (e: React.MouseEvent) => void;
  onToggle: (e: React.MouseEvent) => void;
  onEdit: () => void;
  onChanged: () => void;
  toasts: ToastApi;
}

function ClipCard({ clip, selected, preview, onClick, onToggle, onEdit, onChanged, toasts }: CardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const confirm = useConfirm();
  const [meta, setMeta] = useState<ClipMeta | null>(() => metaCache.get(metaKey(clip)) ?? null);
  const [hover, setHover] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(clip.name);
  /** Open via the ⋯ button (true) or a right-click at this spot inside the card. */
  const [menu, setMenu] = useState<boolean | { left: number; top: number }>(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const ctxRef = useRef<HTMLDivElement>(null);

  // Only generate thumbnails for cards that scroll into view.
  useEffect(() => {
    const el = ref.current;
    if (!el || metaCache.has(metaKey(clip))) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          cachedClipMeta(clip).then(setMeta).catch(() => {});
        }
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [clip.path, clip.modified]);

  // Close the ⋯ menu on any outside click.
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) =>
      !menuRef.current?.contains(e.target as Node) && !ctxRef.current?.contains(e.target as Node) && setMenu(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menu]);

  const commitRename = async () => {
    setRenaming(false);
    if (name.trim() && name !== clip.name) {
      try {
        await api.renameClip(clip.path, name);
        onChanged();
      } catch (e) {
        setName(clip.name);
        toasts.push({ kind: "error", title: t("Rename failed"), body: errText(e) });
      }
    }
  };

  const doDelete = async () => {
    setMenu(false);
    // The hover preview plays the file; Windows won't move a file to the Recycle Bin while it's open.
    setHover(false);
    const ok = await confirm({
      title: t("Delete this clip?"),
      body: t("\"{name}\" will be moved to the Recycle Bin.", { name: clip.name }),
      confirmLabel: t("Delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteClips([clip.path]);
      toasts.push({ kind: "info", title: t("Moved to Recycle Bin"), body: clip.name });
      onChanged();
    } catch (e) {
      toasts.push({ kind: "error", title: t("Delete failed"), body: errText(e) });
    }
  };

  // Relative to the card (not fixed): the card's hover transform would re-anchor a fixed menu anyway.
  const onContextMenu = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return; // keep copy/paste while renaming
    e.preventDefault();
    const r = ref.current!.getBoundingClientRect();
    setMenu({ left: Math.min(e.clientX - r.left, r.width - 190), top: e.clientY - r.top });
  };

  const toggleFavorite = () => {
    setMenu(false);
    api.setFavorite(clip.path, !clip.favorite).then(onChanged, (e) => toasts.push({ kind: "error", title: t("Couldn't update favorites"), body: errText(e) }));
  };

  const items = (
    <>
      <button className="menu-item" onClick={toggleFavorite}>
        <Icon name="star" /> <span>{clip.favorite ? t("Remove from favorites") : t("Add to favorites")}</span>
      </button>
      <button className="menu-item" onClick={() => { setMenu(false); onEdit(); }}>
        <Icon name="scissors" /> <span>{t("Edit")}</span>
      </button>
      <button className="menu-item" onClick={() => { setMenu(false); setRenaming(true); }}>
        <Icon name="edit" /> <span>{t("Rename")}</span>
      </button>
      <button className="menu-item" onClick={() => { setMenu(false); api.showInFolder(clip.path); }}>
        <Icon name="folder" /> <span>{t("Show in folder")}</span>
      </button>
      <div className="menu-sep" />
      <button className="menu-item danger" onClick={doDelete}>
        <Icon name="trash" /> <span>{t("Delete")}</span>
      </button>
    </>
  );

  const time = new Date(clip.modified).toLocaleTimeString(lang(), { hour: "numeric", minute: "2-digit" });
  return (
    <div className={`card ${selected ? "selected" : ""} ${menu ? "menu-open" : ""}`} ref={ref} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onContextMenu={onContextMenu}>
      <button className="thumb" onClick={onClick} title={t("Play")}>
        {meta?.thumb ? <img src={fileUrl(meta.thumb)} alt="" draggable={false} /> : <div className="thumb-skeleton" />}
        {hover && preview && !selected && <video src={fileUrl(clip.path)} muted autoPlay loop playsInline />}
        {meta && <span className="duration">{fmtTime(meta.info.duration)}</span>}
        {meta && meta.info.height > 0 && <span className="res">{meta.info.height}p{Math.round(meta.info.fps) || ""}</span>}
      </button>
      <button
        className={`fav-btn ${clip.favorite ? "is-fav" : ""}`}
        title={clip.favorite ? t("Remove from favorites") : t("Add to favorites")}
        aria-pressed={clip.favorite}
        onClick={(e) => {
          e.stopPropagation();
          toggleFavorite();
        }}
      >
        <Icon name="star" size={16} />
      </button>
      <span className="select-box" role="checkbox" aria-checked={selected} title={t("Select")} onClick={(e) => { e.stopPropagation(); onToggle(e); }}>
        <Icon name={selected ? "checked" : "checkbox"} size={18} />
      </span>
      <div className="card-body">
        <div className="card-top">
          {renaming ? (
            <input
              className="rename"
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") {
                  setName(clip.name);
                  setRenaming(false);
                }
              }}
            />
          ) : (
            <button className="card-title" title={t("{name} (click to rename)", { name: clip.name })} onClick={() => setRenaming(true)}>
              <span>{clipTitle(clip)}</span>
              <Icon name="edit" size={13} />
            </button>
          )}
          <div className="card-menu" ref={menuRef}>
            <button className="icon-btn" title={t("More")} aria-label={t("More actions")} onClick={() => setMenu(menu === true ? false : true)}>
              <Icon name="more" />
            </button>
            {menu === true && <div className="menu compact">{items}</div>}
          </div>
        </div>
        <div className="card-meta">
          {clip.folder && clip.folder !== clipTitle(clip) && <span className="tag">{clip.folder}</span>}
          <span>{time}</span>
          <span>·</span>
          <span>{fmtSize(clip.size)}</span>
        </div>
      </div>
      {typeof menu === "object" && (
        <div className="menu compact ctx" ref={ctxRef} style={menu}>
          {items}
        </div>
      )}
    </div>
  );
}

/** Groups clips by the local day they were saved, keeping their current order. */
function groupByDay(clips: Clip[]): { key: string; label: string; clips: Clip[] }[] {
  const groups: { key: string; label: string; clips: Clip[] }[] = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (const c of clips) {
    const d = new Date(c.modified);
    d.setHours(0, 0, 0, 0);
    const key = d.toDateString();
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      const days = Math.round((today.getTime() - d.getTime()) / 86_400_000);
      const label =
        days === 0
          ? t("Today")
          : days === 1
            ? t("Yesterday")
            : days < 7
              ? d.toLocaleDateString(lang(), { weekday: "long" })
              : d.toLocaleDateString(lang(), { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
      g = { key, label, clips: [] };
      groups.push(g);
    }
    g.clips.push(c);
  }
  return groups;
}
