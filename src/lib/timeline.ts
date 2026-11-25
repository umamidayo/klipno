// The edit model: the source timeline is divided into pieces by `bounds`
// (bounds[0] = 0, bounds[last] = duration). Each piece is kept or removed.
// Everything is immutable so undo/redo is just a stack of snapshots.

export interface Cuts {
  bounds: number[];
  removed: boolean[];
}

export const MIN_PIECE = 0.1;

export function initCuts(duration: number): Cuts {
  return { bounds: [0, duration], removed: [false] };
}

export function pieceAt(c: Cuts, t: number): number {
  for (let i = 0; i < c.removed.length; i++) {
    if (t < c.bounds[i + 1]) return i;
  }
  return c.removed.length - 1;
}

export function split(c: Cuts, t: number): Cuts {
  if (c.bounds.some((b) => Math.abs(b - t) < MIN_PIECE)) return c;
  const i = pieceAt(c, t);
  const bounds = [...c.bounds.slice(0, i + 1), t, ...c.bounds.slice(i + 1)];
  const removed = [...c.removed.slice(0, i + 1), c.removed[i], ...c.removed.slice(i + 1)];
  return { bounds, removed };
}

export function toggle(c: Cuts, i: number): Cuts {
  const removed = c.removed.slice();
  removed[i] = !removed[i];
  return { ...c, removed };
}

/** Moves internal boundary `i` (1..n-1), clamped between its neighbours. */
export function moveBound(c: Cuts, i: number, t: number): Cuts {
  if (i <= 0 || i >= c.bounds.length - 1) return c;
  const lo = c.bounds[i - 1] + MIN_PIECE;
  const hi = c.bounds[i + 1] - MIN_PIECE;
  const bounds = c.bounds.slice();
  bounds[i] = Math.min(hi, Math.max(lo, t));
  return { ...c, bounds };
}

/** Removes internal boundary `i`, merging its two pieces (the left piece's state wins). */
export function removeBound(c: Cuts, i: number): Cuts {
  if (i <= 0 || i >= c.bounds.length - 1) return c;
  const bounds = c.bounds.filter((_, k) => k !== i);
  const removed = c.removed.filter((_, k) => k !== i);
  return { bounds, removed };
}

/** Removes everything before `t`. */
export function markIn(c: Cuts, t: number): Cuts {
  const s = split(c, t);
  return { ...s, removed: s.removed.map((r, i) => (s.bounds[i + 1] <= t + 1e-6 ? true : r)) };
}

/** Removes everything after `t`. */
export function markOut(c: Cuts, t: number): Cuts {
  const s = split(c, t);
  return { ...s, removed: s.removed.map((r, i) => (s.bounds[i] >= t - 1e-6 ? true : r)) };
}

/** Kept ranges with adjacent kept pieces merged. */
export function keptRanges(c: Cuts): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  c.removed.forEach((r, i) => {
    if (r) return;
    const start = c.bounds[i];
    const end = c.bounds[i + 1];
    const last = out[out.length - 1];
    if (last && Math.abs(last.end - start) < 1e-6) last.end = end;
    else out.push({ start, end });
  });
  return out;
}

export function keptDuration(c: Cuts): number {
  return keptRanges(c).reduce((s, r) => s + (r.end - r.start), 0);
}

/** Start of the next kept range at or after `t`, or null if none. */
export function nextKeptStart(c: Cuts, t: number): number | null {
  for (const r of keptRanges(c)) {
    if (t < r.end - 0.01) return Math.max(r.start, t);
  }
  return null;
}

export function isPristine(c: Cuts): boolean {
  return c.removed.every((r) => !r);
}
