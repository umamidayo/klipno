import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { clamp, type Point } from "../lib/screenshotGeometry";
import { t } from "../lib/i18n";

const initial = { zoom: 1, x: 0, y: 0 };
export function useShotViewport(resetKey: string) {
  const root = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(initial);
  const drag = useRef<(Point & { id: number }) | null>(null);
  const [panning, setPanning] = useState(false);
  useLayoutEffect(() => { setView(initial); drag.current = null; setPanning(false); }, [resetKey]);
  function zoomBy(factor: number, anchor: Point = { x: 0, y: 0 }) {
    setView(old => {
      const zoom = clamp(old.zoom * factor, .1, 16);
      const scale = zoom / old.zoom;
      return { zoom, x: anchor.x + (old.x - anchor.x) * scale, y: anchor.y + (old.y - anchor.y) * scale };
    });
  }
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (drag.current || e.buttons) return;
      const r = el!.getBoundingClientRect();
      zoomBy(Math.exp(-clamp(e.deltaY * (e.deltaMode ? 16 : 1), -240, 240) * .0018), { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 });
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [resetKey]);
  const controls = <div className="row shot-zoom">
    <button className="icon-btn" disabled={view.zoom <= .1} title={t("Zoom out")} aria-label={t("Zoom out")} onClick={() => zoomBy(.8)}>−</button>
    <button className="btn ghost small" title={t("Fit")} onClick={() => setView(initial)}>{Math.round(view.zoom * 100)}%</button>
    <button className="icon-btn" disabled={view.zoom >= 16} title={t("Zoom in")} aria-label={t("Zoom in")} onClick={() => zoomBy(1.25)}>+</button>
  </div>;
  function viewport(children: ReactNode) {
    return <div ref={root} className={`shot-viewport${panning ? " panning" : ""}`}
      onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
      onAuxClick={e => { if (e.button === 1) e.preventDefault(); }}
      onPointerDownCapture={e => {
        if (e.button !== 1) return;
        e.preventDefault(); e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX - view.x, y: e.clientY - view.y };
        setPanning(true);
      }}
      onPointerMove={e => {
        const p = drag.current;
        if (p?.id !== e.pointerId) return;
        setView({ zoom: view.zoom, x: e.clientX - p.x, y: e.clientY - p.y });
      }}
      onLostPointerCapture={e => {
        if (drag.current?.id === e.pointerId) { drag.current = null; setPanning(false); }
      }}>
      <div className="shot-transform" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>{children}</div>
    </div>;
  }
  return { controls, viewport, zoom: view.zoom };
}
