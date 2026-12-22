import { useEffect, useRef, useState, type PointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { t } from "../lib/i18n";

type Rect = [number, number, number, number];
type Point = [number, number];
type Frame = { url: string; width: number; height: number };

// The wrapper has the exact displayed image bounds, excluding letterboxing.
// Both pointer coordinates and DOMRect are CSS pixels, even on scaled displays.
function pixel(e: PointerEvent<HTMLDivElement>, frame: Frame): Point {
  const bounds = e.currentTarget.getBoundingClientRect();
  const coord = (offset: number, span: number, pixels: number) => {
    // The last visible pointer position can be one physical pixel short of the edge.
    const edge = 1 / window.devicePixelRatio;
    if (offset <= 0) return 0;
    if (offset >= span - edge) return pixels;
    return Math.round((offset / span) * pixels);
  };
  return [coord(e.clientX - bounds.left, bounds.width, frame.width), coord(e.clientY - bounds.top, bounds.height, frame.height)];
}

export default function AreaSelector() {
  const [frame, setFrame] = useState<Frame | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [failed, setFailed] = useState(false);
  const drag = useRef<{ id: number; start: Point } | null>(null);
  const finishing = useRef(false);

  function finish(selection: Rect | null, error = false) {
    if (finishing.current) return;
    finishing.current = true;
    void invoke("area_finish", { rect: selection, failed: error }).catch(() => {
      setFailed(true);
      void getCurrentWindow().close().catch(() => { finishing.current = false; });
    });
  }

  useEffect(() => {
    let disposed = false;
    let url: string | undefined;
    let heartbeat: number | undefined;
    async function load() {
      // Defer the request past StrictMode's initial effect cleanup.
      await Promise.resolve();
      if (disposed) return;
      const bytes = await invoke<ArrayBuffer>("area_frame");
      if (disposed) return;
      url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      const image = new Image();
      image.src = url;
      await image.decode();
      if (disposed) return;
      const previous = await invoke<Rect | null>("area_ready");
      if (disposed) return;
      setRect(previous);
      setFrame({ url, width: image.naturalWidth, height: image.naturalHeight });
      heartbeat = window.setInterval(() => {
        if (!finishing.current) void invoke("area_heartbeat").catch(() => {
          if (!disposed) finish(null, true);
        });
      }, 2000);
    }
    void load().catch(() => {
      if (disposed) return;
      setFailed(true);
      finish(null, true);
    });
    return () => {
      disposed = true;
      window.clearInterval(heartbeat);
      if (url) URL.revokeObjectURL(url);
    };
  }, []);

  useEffect(() => {
    function keydown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter" && rect && !drag.current) {
        e.preventDefault();
        finish(rect);
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [rect]);

  function update(e: PointerEvent<HTMLDivElement>) {
    if (!frame || drag.current?.id !== e.pointerId) return;
    const [x, y] = drag.current.start;
    const [endX, endY] = pixel(e, frame);
    const w = Math.abs(endX - x);
    const h = Math.abs(endY - y);
    const selection: Rect | null = w && h ? [Math.min(x, endX), Math.min(y, endY), w, h] : null;
    setRect(selection);
    return selection;
  }

  return (
    <div style={{ position: "fixed", inset: 0, display: "grid", placeItems: "center", background: "#050609", color: "white", overflow: "hidden" }}>
      {frame && !failed && (
        <div
          style={{ position: "relative", width: `min(100vw, ${(100 * frame.width) / frame.height}vh)`, aspectRatio: `${frame.width} / ${frame.height}`, cursor: "crosshair", touchAction: "none", overflow: "hidden" }}
          onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
            if (e.button !== 0 || !e.isPrimary || drag.current || finishing.current) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, start: pixel(e, frame) };
            setRect(null);
          }}
          onPointerMove={update}
          onPointerUp={(e: PointerEvent<HTMLDivElement>) => {
            if (drag.current?.id !== e.pointerId) return;
            const selection = update(e);
            drag.current = null;
            if (selection) finish(selection);
          }}
          onLostPointerCapture={(e: PointerEvent<HTMLDivElement>) => {
            if (drag.current?.id === e.pointerId) {
              drag.current = null;
              setRect(null);
            }
          }}
        >
          <img src={frame.url} alt="" draggable={false} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }} />
          {rect ? (
            <div style={{
              position: "absolute", pointerEvents: "none",
              left: `${(100 * rect[0]) / frame.width}%`, top: `${(100 * rect[1]) / frame.height}%`,
              width: `${(100 * rect[2]) / frame.width}%`, height: `${(100 * rect[3]) / frame.height}%`,
              boxShadow: "0 0 0 150vmax rgba(0,0,0,.55), inset 0 0 0 1px white",
            }} />
          ) : <div style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,.42)", pointerEvents: "none" }} />}
        </div>
      )}
      <div role="status" style={{ position: "absolute", top: 24, maxWidth: "95vw", textAlign: "center", padding: "10px 16px", borderRadius: 10, background: "rgba(15,17,23,.94)", boxShadow: "0 2px 14px #0005", pointerEvents: "none", fontSize: 14, fontVariantNumeric: "tabular-nums" }}>
        {failed ? t("Couldn’t load screenshot") : <>
          <strong>{rect ? `${rect[2]} × ${rect[3]} px` : t("Drag to select an area")}</strong>
          <span style={{ marginLeft: 16, color: "#d0d4de" }}>{rect && !drag.current ? t("Enter to save · Esc to cancel") : t("Release to capture · Esc to cancel")}</span>
        </>}
      </div>
    </div>
  );
}
