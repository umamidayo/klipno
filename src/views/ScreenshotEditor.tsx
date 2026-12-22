import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { api, type Screenshot } from "../lib/api";
import { t } from "../lib/i18n";
import { useConfirm } from "../components/Confirm";

type Tool = "Crop" | "Outline" | "Redact";
type Box = { tool: Tool; x: number; y: number; w: number; h: number; color: string };
type Step = Box | { tool: "Brightness"; value: number };
interface Props {
  shot: Screenshot;
  src: string;
  onSaved: (path: string) => void;
  onCancel: () => void;
  report: (error: unknown) => void;
}

// Replay small commands instead of retaining a full bitmap per undo step.
function render(canvas: HTMLCanvasElement, image: HTMLImageElement, steps: Step[], preview?: Box) {
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  for (const step of steps) {
    if (step.tool === "Brightness") {
      ctx.save();
      ctx.filter = `brightness(${step.value}%)`;
      ctx.globalCompositeOperation = "copy";
      ctx.drawImage(canvas, 0, 0);
      ctx.restore();
    } else if (step.tool === "Crop") {
      const pixels = ctx.getImageData(step.x, step.y, step.w, step.h);
      canvas.width = step.w;
      canvas.height = step.h;
      ctx.putImageData(pixels, 0, 0);
    } else mark(ctx, step);
  }
  if (preview) mark(ctx, preview);
}

function mark(ctx: CanvasRenderingContext2D, box: Box) {
  const { x, y, w, h, tool, color } = box;
  if (tool === "Redact") {
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, w, h);
  } else {
    ctx.lineWidth = Math.max(2, Math.round(ctx.canvas.width / 420));
    ctx.strokeStyle = tool === "Crop" ? "white" : color;
    if (tool === "Crop") {
      ctx.fillStyle = "rgba(0,0,0,.55)";
      ctx.beginPath();
      ctx.rect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.rect(x, y, w, h);
      ctx.fill("evenodd");
    }
    ctx.strokeRect(x, y, w, h);
  }
}

export default function ScreenshotEditor({ shot, src, onSaved, onCancel, report }: Props) {
  const confirm = useConfirm();
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const [image, setImage] = useState<HTMLImageElement>();
  const [failed, setFailed] = useState(false);
  const [tool, setTool] = useState<Tool>("Crop");
  const [color, setColor] = useState("#ff4655");
  const [steps, setSteps] = useState<Step[]>([]);
  const [preview, setPreview] = useState<Box>();
  const [brightness, setBrightness] = useState(100);
  const [busy, setBusy] = useState(false);
  const dirty = steps.length > 0 || brightness !== 100;
  const commands = (): Step[] => brightness === 100 ? steps : [...steps, { tool: "Brightness", value: brightness }];

  useEffect(() => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => setImage(img);
    img.onerror = () => setFailed(true);
    img.src = src;
    return () => { img.onload = img.onerror = null; };
  }, [src]);

  useLayoutEffect(() => {
    if (!image || !canvas.current) return;
    // Set native dimensions before the first pointer event and immediately after a crop.
    if (!preview) {
      render(canvas.current, image, commands());
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (canvas.current) render(canvas.current, image, commands(), preview);
    });
    return () => cancelAnimationFrame(frame);
  }, [steps, brightness, preview, image]);

  function undo() {
    if (brightness !== 100) setBrightness(100);
    else setSteps(old => old.slice(0, -1));
  }
  async function cancel() {
    if (busy) return;
    if (!dirty || await confirm({ title: t("Discard changes"), body: shot.name, confirmLabel: t("Discard"), danger: true })) onCancel();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (busy || document.querySelector('[role="alertdialog"]')) return;
      if (e.key === "Escape") void cancel();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  function point(e: PointerEvent<HTMLCanvasElement>) {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * el.width),
      y: Math.round(Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)) * el.height),
    };
  }
  function drag(e: PointerEvent<HTMLCanvasElement>, finish = false) {
    const a = start.current;
    if (!a || a.id !== e.pointerId) return;
    const b = point(e);
    const box = { tool, color, x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
    if (!finish) return setPreview(box);
    start.current = null;
    setPreview(undefined);
    if (box.w && box.h) {
      setSteps([...commands(), box]);
      setBrightness(100);
    }
  }
  async function save(overwrite: boolean) {
    if (!image || busy || !canvas.current) return;
    setBusy(true);
    try {
      if (overwrite && !await confirm({ title: t("Overwrite the original screenshot?"), body: shot.name, danger: true, confirmLabel: t("Overwrite") })) return;
      const output = document.createElement("canvas");
      render(output, image, commands());
      const blob = await new Promise<Blob | null>(resolve => output.toBlob(resolve, "image/png"));
      if (!blob) throw new Error(t("Couldn't save screenshot"));
      onSaved(await api.saveScreenshotEdit(shot.path, new Uint8Array(await blob.arrayBuffer()), overwrite));
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  return <>
    <div className="lb-head shot-tools">
      <strong className="card-title">{shot.name}</strong>
      <button className="btn ghost" disabled={busy} onClick={cancel}>{t("Cancel")}</button>
      <button className="btn" disabled={busy || !dirty} onClick={() => save(true)}>{t("Overwrite original")}</button>
      <button className="btn primary" disabled={busy || !dirty} onClick={() => save(false)}>{t("Save a copy")}</button>
    </div>
    <fieldset className="shot-tools" disabled={busy || !image}>
      <div className="seg">{(["Crop", "Outline", "Redact"] as const).map(name => <button key={name} className={tool === name ? "on" : ""} onClick={() => setTool(name)}>{t(name)}</button>)}</div>
      {tool === "Outline" && <input type="color" aria-label={t("Outline")} value={color} onChange={e => setColor(e.target.value)} />}
      <label className="row">{t("Brightness")} <input type="range" min={20} max={200} value={brightness} onChange={e => setBrightness(Number(e.target.value))} /> {brightness}%</label>
      <button className="btn ghost small" disabled={!dirty} onClick={undo}>{t("Undo (Ctrl+Z)")}</button>
    </fieldset>
    <div className="shot-canvas">
      {!image && <span>{failed ? t("Couldn't load image") : t("Loading…")}</span>}
      <canvas ref={canvas} hidden={!image} onPointerDown={e => {
        if (busy || e.button !== 0 || start.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { ...point(e), id: e.pointerId };
      }} onPointerMove={e => drag(e)} onPointerUp={e => drag(e, true)} onLostPointerCapture={() => { start.current = null; setPreview(undefined); }} />
    </div>
    <p className="muted small shot-hint">{t("Drag on the image to apply the selected tool.")}</p>
  </>;
}
