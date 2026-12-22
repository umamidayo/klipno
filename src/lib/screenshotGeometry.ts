export type Point = { x: number; y: number };
export type Size = { w: number; h: number };
export type Rect = Point & Size;
export type Handle = "nw" | "ne" | "sw" | "se";
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function nearest(value: number, targets: number[], tolerance: number) {
  const best = targets.reduce((a, b) => Math.abs(value - b) < Math.abs(value - a) ? b : a);
  return Math.abs(value - best) <= tolerance ? Math.round(best) : value;
}

export function snapPoint(p: Point, size: Size, tolerance: number): Point {
  const axis = (n: number, extent: number) => clamp(nearest(Math.round(n), [0, extent / 3, extent / 2, 2 * extent / 3, extent], tolerance), 0, extent);
  return { x: axis(p.x, size.w), y: axis(p.y, size.h) };
}

export function selection(a: Point, b: Point, size: Size, ratio = 0): Rect {
  const dx = clamp(b.x, 0, size.w) - a.x;
  const dy = clamp(b.y, 0, size.h) - a.y;
  let w = Math.abs(dx), h = Math.abs(dy);
  if (ratio > 0 && (w || h)) {
    const maxW = dx < 0 ? a.x : size.w - a.x;
    const maxH = dy < 0 ? a.y : size.h - a.y;
    w = Math.min(maxW, maxH * ratio, Math.max(w, h * ratio));
    h = w / ratio;
  }
  w = Math.round(w);
  h = Math.round(h);
  return { x: dx < 0 ? a.x - w : a.x, y: dy < 0 ? a.y - h : a.y, w, h };
}

export function opposite(r: Rect, handle: Handle): Point {
  return { x: handle.endsWith("w") ? r.x + r.w : r.x, y: handle.startsWith("n") ? r.y + r.h : r.y };
}

export function moveRect(rect: Rect, delta: Point, size: Size, tolerance = 0): Rect {
  function axis(n: number, length: number, extent: number) {
    const limit = extent - length;
    const targets = [0, limit / 2, limit];
    for (const guide of [extent / 3, extent / 2, 2 * extent / 3]) targets.push(guide, guide - length);
    return clamp(nearest(Math.round(n), targets, tolerance), 0, limit);
  }
  return { ...rect, x: axis(rect.x + delta.x, rect.w, size.w), y: axis(rect.y + delta.y, rect.h, size.h) };
}

export function fitRatio(rect: Rect, ratio: number): Rect {
  if (!ratio) return rect;
  const w = Math.max(1, Math.round(Math.min(rect.w, rect.h * ratio)));
  const h = Math.max(1, Math.round(Math.min(rect.h, rect.w / ratio)));
  return { x: rect.x + Math.round((rect.w - w) / 2), y: rect.y + Math.round((rect.h - h) / 2), w, h };
}
