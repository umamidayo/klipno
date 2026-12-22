import type { Rect } from "./screenshotGeometry";

export type RegionTool = "Outline" | "Redact" | "Blur" | "Mosaic";
export type Region = Rect & { tool: RegionTool; color: string; strength: number };
export type Step = Region | (Rect & { tool: "Crop" });
export const neutral = { Brightness: 100, Contrast: 100, Hue: 0, Saturation: 100 };
export type Adjustments = typeof neutral;

export function adjustmentFilter(a: Adjustments) {
  return `brightness(${a.Brightness}%) contrast(${a.Contrast}%) hue-rotate(${a.Hue}deg) saturate(${a.Saturation}%)`;
}

export function drawRegion(ctx: CanvasRenderingContext2D, region: Region) {
  const { x, y, w, h, tool, color, strength } = region;
  if (!w || !h) return;
  ctx.save();
  if (tool === "Outline") {
    ctx.lineWidth = Math.max(2, Math.round(ctx.canvas.width / 420));
    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, w, h);
  } else if (tool === "Redact") {
    ctx.fillStyle = "#000";
    ctx.fillRect(x, y, w, h);
  } else if (tool === "Mosaic") {
    const small = document.createElement("canvas");
    small.width = Math.max(1, Math.round(w / strength));
    small.height = Math.max(1, Math.round(h / strength));
    const sample = small.getContext("2d")!;
    sample.imageSmoothingQuality = "high";
    sample.drawImage(ctx.canvas, x, y, w, h, 0, 0, small.width, small.height);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(x, y, w, h);
    ctx.drawImage(small, x, y, w, h);
  } else {
    // Extend the selection's edge pixels so blur never blends in the original
    // sharp pixels at the boundary or samples outside the chosen region.
    const pad = Math.ceil(3 * strength);
    const patch = document.createElement("canvas");
    patch.width = w + pad * 2;
    patch.height = h + pad * 2;
    const p = patch.getContext("2d")!;
    p.imageSmoothingEnabled = false;
    const columns = [[x, 1, 0, pad], [x, w, pad, w], [x + w - 1, 1, pad + w, pad]];
    const rows = [[y, 1, 0, pad], [y, h, pad, h], [y + h - 1, 1, pad + h, pad]];
    for (const [sx, sw, dx, dw] of columns) {
      for (const [sy, sh, dy, dh] of rows) p.drawImage(ctx.canvas, sx, sy, sw, sh, dx, dy, dw, dh);
    }
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.clearRect(x, y, w, h);
    ctx.filter = `blur(${strength}px)`;
    ctx.drawImage(patch, x - pad, y - pad);
  }
  ctx.restore();
}

// Only the current bitmap is cached. History contains native-pixel commands.
export function renderSteps(canvas: HTMLCanvasElement, image: HTMLImageElement, steps: Step[]) {
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(image, 0, 0);
  for (const step of steps) {
    if (step.tool !== "Crop") {
      drawRegion(ctx, step);
      continue;
    }
    const pixels = ctx.getImageData(step.x, step.y, step.w, step.h);
    canvas.width = step.w;
    canvas.height = step.h;
    ctx.putImageData(pixels, 0, 0);
  }
}

export function exportCanvas(base: HTMLCanvasElement, adjustments: Adjustments) {
  const output = document.createElement("canvas");
  output.width = base.width;
  output.height = base.height;
  const ctx = output.getContext("2d")!;
  ctx.filter = adjustmentFilter(adjustments);
  ctx.drawImage(base, 0, 0);
  return output;
}
