import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { api, type Screenshot } from "../lib/api";
import { mark, t } from "../lib/i18n";
import { useConfirm } from "../components/Confirm";
import { Icon } from "../components/Icon";
import { useShotViewport } from "../components/ShotViewport";
import { fitRatio, moveRect, opposite, selection, snapPoint, type Handle, type Point, type Rect } from "../lib/screenshotGeometry";
import { adjustmentFilter, drawRegion, exportCanvas, neutral, renderSteps, type Adjustments, type Region, type RegionTool, type Step } from "../lib/screenshotRender";
import "./ScreenshotEditor.css";

interface Props {
  shot: Screenshot;
  src: string;
  onSaved: (path: string) => void;
  onCancel: () => void;
  report: (error: unknown) => void;
}

type Tool = "Crop" | RegionTool;
type Edit = { steps: Step[]; adjustments: Adjustments };
type Drag = { id: number; anchor: Point; moving?: Rect; previous?: Rect };
const toolLabels: Record<Tool, string> = {
  Crop: mark("Crop"), Outline: mark("Outline"), Redact: mark("Redact"), Blur: mark("Blur"), Mosaic: mark("Mosaic"),
};
const tools = Object.keys(toolLabels) as Tool[];
const channelLabels: Record<keyof Adjustments, string> = {
  Brightness: mark("Brightness"), Contrast: mark("Contrast"), Hue: mark("Hue"), Saturation: mark("Saturation"),
};
const ratios = ["1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "16:10", "10:16", "21:9", "9:21", "4:5", "5:4"];
const guides = [mark("None"), mark("Thirds"), mark("Center"), mark("Grid")];
const handles: Handle[] = ["nw", "ne", "sw", "se"];
const channels = Object.keys(neutral) as (keyof Adjustments)[];
const initial: Edit = { steps: [], adjustments: neutral };

export default function ScreenshotEditor({ shot, src, onSaved, onCancel, report }: Props) {
  const confirm = useConfirm();
  const canvas = useRef<HTMLCanvasElement>(null);
  const base = useRef<HTMLCanvasElement | null>(null);
  const drag = useRef<Drag | null>(null);
  const sliderStart = useRef<Edit | null>(null);
  const [image, setImage] = useState<HTMLImageElement>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tool, setTool] = useState<Tool>("Crop");
  const [color, setColor] = useState("#ff4655");
  const [strength, setStrength] = useState(12);
  const [ratio, setRatio] = useState(0);
  const [guide, setGuide] = useState("Thirds");
  const [snap, setSnap] = useState(true);
  const [crop, setCrop] = useState<Rect>();
  const [preview, setPreview] = useState<Region>();
  const [edit, setEdit] = useState(initial);
  const [past, setPast] = useState<Edit[]>([]);
  const [future, setFuture] = useState<Edit[]>([]);
  const { steps, adjustments } = edit;
  const lastCrop = [...steps].reverse().find(step => step.tool === "Crop");
  const size = { w: lastCrop?.w ?? image?.naturalWidth ?? 1, h: lastCrop?.h ?? image?.naturalHeight ?? 1 };
  const { controls, viewport, zoom } = useShotViewport(`${src}:${size.w}:${size.h}`);
  const adjusted = channels.some(key => adjustments[key] !== neutral[key]);
  const dirty = steps.length > 0 || adjusted;
  const canSave = image && dirty && !busy && !crop && !preview;

  useEffect(() => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => setImage(img);
    img.onerror = () => setFailed(true);
    img.src = src;
    return () => { img.onload = img.onerror = null; };
  }, [src]);

  useLayoutEffect(() => {
    if (!image) return;
    const bitmap = base.current ??= document.createElement("canvas");
    renderSteps(bitmap, image, steps);
  }, [image, steps]);

  useLayoutEffect(() => {
    const target = canvas.current;
    const bitmap = base.current;
    if (!target || !bitmap) return;
    function paint() {
      if (!target || !bitmap) return;
      if (target.width !== bitmap.width) target.width = bitmap.width;
      if (target.height !== bitmap.height) target.height = bitmap.height;
      const ctx = target.getContext("2d")!;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(bitmap, 0, 0);
      if (preview) drawRegion(ctx, preview);
    }
    if (!preview) return paint();
    const frame = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(frame);
  }, [image, steps, preview]);

  function commit(next: Edit) {
    setPast(old => [...old, edit]);
    setFuture([]);
    setEdit(next);
  }
  function changeChannel(key: keyof Adjustments, value: number) {
    const next = { ...edit, adjustments: { ...adjustments, [key]: value } };
    if (sliderStart.current) setEdit(next);
    else commit(next);
  }
  function finishSlider() {
    const before = sliderStart.current;
    sliderStart.current = null;
    if (before && channels.some(k => before.adjustments[k] !== adjustments[k])) {
      setPast(old => [...old, before]);
      setFuture([]);
    }
  }
  function history(redo: boolean) {
    if (busy || drag.current || sliderStart.current) return;
    const source = redo ? future : past;
    const next = source[source.length - 1];
    if (!next) return;
    setCrop(undefined);
    setEdit(next);
    if (redo) {
      setFuture(source.slice(0, -1));
      setPast([...past, edit]);
    } else {
      setPast(source.slice(0, -1));
      setFuture([...future, edit]);
    }
  }
  function applyCrop() {
    if (!crop || busy || drag.current) return;
    if (crop.w !== size.w || crop.h !== size.h) commit({ ...edit, steps: [...steps, { ...crop, tool: "Crop" }] });
    setCrop(undefined);
  }
  async function cancel() {
    if (busy) return;
    if ((!dirty && !crop) || await confirm({ title: t("Discard changes"), body: shot.name, confirmLabel: t("Discard"), danger: true })) onCancel();
  }
  async function save(overwrite: boolean) {
    if (!canSave || !base.current || drag.current) return;
    setBusy(true);
    try {
      if (overwrite && !await confirm({ title: t("Overwrite the original screenshot?"), body: shot.name, danger: true, confirmLabel: t("Overwrite") })) return;
      const output = exportCanvas(base.current, adjustments);
      const blob = await new Promise<Blob | null>(resolve => output.toBlob(resolve, "image/png"));
      if (!blob) throw new Error(t("Couldn't save screenshot"));
      onSaved(await api.saveScreenshotEdit(shot.path, new Uint8Array(await blob.arrayBuffer()), overwrite));
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (busy || e.defaultPrevented || document.querySelector('[role="alertdialog"]')) return;
      if (e.key === "Escape") {
        if (drag.current) abortDrag();
        else if (crop) setCrop(undefined);
        else void cancel();
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === "z" || k === "y") {
          e.preventDefault();
          history(k === "y" || e.shiftKey);
        }
        return;
      }
      if (!crop || drag.current || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        applyCrop();
      }
      const distance = e.shiftKey ? 10 : 1;
      const x = e.key === "ArrowLeft" ? -distance : e.key === "ArrowRight" ? distance : 0;
      const y = e.key === "ArrowUp" ? -distance : e.key === "ArrowDown" ? distance : 0;
      if (x || y) {
        e.preventDefault();
        setCrop(moveRect(crop, { x, y }, size));
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function point(e: PointerEvent<HTMLDivElement>) {
    const bounds = e.currentTarget.getBoundingClientRect();
    const scale = size.w / bounds.width;
    const raw = { x: Math.round((e.clientX - bounds.left) * scale), y: Math.round((e.clientY - bounds.top) * size.h / bounds.height) };
    return { raw, tolerance: snap && !e.altKey ? 6 * scale : 0 };
  }
  function begin(e: PointerEvent<HTMLDivElement>) {
    if (busy || e.button !== 0 || drag.current) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    const { raw, tolerance } = point(e);
    const target = e.target as HTMLElement;
    const handle = target.dataset.handle as Handle | undefined;
    const moving = target.dataset.move ? crop : undefined;
    const anchor = handle && crop ? opposite(crop, handle) : moving ? raw : snapPoint(raw, size, tool === "Crop" ? tolerance : 0);
    drag.current = { id: e.pointerId, anchor, moving, previous: crop };
  }
  function updateDrag(e: PointerEvent<HTMLDivElement>, finish = false) {
    const active = drag.current;
    if (!active || active.id !== e.pointerId) return;
    const { raw, tolerance } = point(e);
    const { anchor, moving } = active;
    if (finish) drag.current = null;
    if (tool === "Crop") {
      const rect = moving ? moveRect(moving, { x: raw.x - anchor.x, y: raw.y - anchor.y }, size, tolerance)
        : selection(anchor, snapPoint(raw, size, tolerance), size, ratio);
      setCrop(rect.w && rect.h ? rect : active.previous);
      return;
    }
    const region: Region = { ...selection(anchor, raw, size), tool, color, strength };
    if (!finish) return setPreview(region);
    setPreview(undefined);
    if (region.w && region.h) commit({ ...edit, steps: [...steps, region] });
  }
  function abortDrag() {
    if (!drag.current) return;
    setCrop(drag.current.previous);
    drag.current = null;
    setPreview(undefined);
  }
  const divisions = guide === "Thirds" ? 3 : guide === "Center" ? 2 : guide === "Grid" ? 8 : 1;
  return <>
    <div className="lb-head shot-tools">
      <strong className="card-title" title={shot.name}>{shot.name}</strong>
      {([false, true] as const).map(redo => {
        const label = redo ? t("Redo (Ctrl+Y)") : t("Undo (Ctrl+Z)");
        return <button key={label} className="icon-btn" title={label} aria-label={label} aria-keyshortcuts={redo ? ["Control+y", "Control+Shift+z"].join(" ") : "Control+z"} disabled={busy || !(redo ? future : past).length} onClick={() => history(redo)}><Icon name={redo ? "redo" : "undo"} /></button>;
      })}
      {controls}
      <button className="btn ghost" disabled={busy} onClick={cancel}>{t("Cancel")}</button>
      <button className="btn" disabled={!canSave} onClick={() => save(true)}>{t("Overwrite original")}</button>
      <button className="btn primary" disabled={!canSave} onClick={() => save(false)}>{t("Save a copy")}</button>
    </div>
    <fieldset className="shot-tools shot-edit-tools" disabled={busy || !image}>
      <div className="seg">{tools.map(name => <button key={name} aria-pressed={tool === name} className={tool === name ? "on" : ""} onClick={() => { setTool(name); if (name !== "Crop") setCrop(undefined); }}>{t(toolLabels[name])}</button>)}</div>
      {tool === "Outline" && <input type="color" aria-label={t("Outline")} value={color} onChange={e => setColor(e.target.value)} />}
      {(tool === "Blur" || tool === "Mosaic") && <label className="row">{t("Strength")} <input type="range" min={2} max={64} value={strength} onChange={e => setStrength(Number(e.target.value))} /> {strength}px</label>}
      {tool === "Crop" && <>
        <select aria-label={t("Aspect ratio")} value={ratio} onChange={e => {
          const next = Number(e.target.value);
          setRatio(next);
          if (next) setCrop(fitRatio(crop ?? { x: 0, y: 0, ...size }, next));
        }}>
          <option value={0}>{t("Freeform")}</option>
          {ratios.map(label => { const [w, h] = label.split(":").map(Number); return <option key={label} value={w / h}>{label}</option>; })}
        </select>
        <label className="row">{t("Guides")} <select value={guide} onChange={e => setGuide(e.target.value)}>{guides.map(name => <option key={name} value={name}>{t(name)}</option>)}</select></label>
        <label className="row"><input type="checkbox" checked={snap} onChange={e => setSnap(e.target.checked)} /> {t("Snap")}</label>
        <button className="btn ghost small" disabled={!crop} onClick={() => crop && setCrop({ ...crop, x: Math.round((size.w - crop.w) / 2), y: Math.round((size.h - crop.h) / 2) })}>{t("Center")}</button>
        <button className="btn ghost small" disabled={!crop} onClick={() => setCrop(undefined)}>{t("Clear")}</button>
        <button className="btn primary small" disabled={!crop} onClick={applyCrop}>{t("Apply crop")}</button>
      </>}
    </fieldset>
    <fieldset className="shot-tools shot-adjustments" disabled={busy || !image}>
      {channels.map(key => <label className="row" key={key}>{t(channelLabels[key])}
        <input type="range" min={key === "Hue" ? -180 : 0} max={key === "Hue" ? 180 : 200} value={adjustments[key]}
          onPointerDown={e => { if (e.button === 0) { sliderStart.current = edit; e.currentTarget.setPointerCapture(e.pointerId); } }}
          onLostPointerCapture={finishSlider} onBlur={finishSlider} onChange={e => changeChannel(key, Number(e.target.value))} />
        <output>{adjustments[key]}{key === "Hue" ? "°" : "%"}</output>
      </label>)}
      <button className="btn ghost small" disabled={!adjusted} onClick={() => commit({ ...edit, adjustments: neutral })}>{t("Reset")}</button>
    </fieldset>
    <div className="shot-canvas">
      {viewport(!image ? <span>{failed ? t("Couldn't load image") : t("Loading…")}</span> :
        <div className="shot-edit-stage" tabIndex={0} aria-label={shot.name}
          style={{ width: `min(100cqw, ${100 * size.w / size.h}cqh)`, aspectRatio: `${size.w} / ${size.h}` }}
          onPointerDown={begin} onPointerMove={e => updateDrag(e)} onPointerUp={e => updateDrag(e, true)}
          onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) abortDrag(); }}>
          <canvas ref={canvas} style={{ filter: adjusted ? adjustmentFilter(adjustments) : undefined }} />
          {crop && <div className="shot-crop" data-move="true" style={{ left: `${100 * crop.x / size.w}%`, top: `${100 * crop.y / size.h}%`, width: `${100 * crop.w / size.w}%`, height: `${100 * crop.h / size.h}%`, outlineWidth: 1 / zoom }}>
            {Array.from({ length: divisions - 1 }, (_, i) => {
              const offset = `${100 * (i + 1) / divisions}%`;
              return <span key={i}><i style={{ left: offset, height: "100%", width: 1 / zoom }} /><i style={{ top: offset, width: "100%", height: 1 / zoom }} /></span>;
            })}
            {handles.map(handle => <b key={handle} data-handle={handle} style={{ width: 14 / zoom, height: 14 / zoom, borderWidth: 2 / zoom }} />)}
          </div>}
        </div>)}
    </div>
    <p className="muted small shot-hint">{image && <strong>{crop?.w ?? size.w} × {crop?.h ?? size.h} · </strong>}{tool === "Crop" ? t("Drag to crop. Move or resize the selection, use arrow keys to nudge, then press Enter to apply.") : t("Drag on the image to apply the selected tool.")}</p>
  </>;
}
