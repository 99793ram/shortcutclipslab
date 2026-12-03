/** CSS filter string from editor effect sliders (percent-based). */
export function buildCssFilter(effects = {}) {
  const brightness = Number(effects.brightness ?? 100);
  const contrast = Number(effects.contrast ?? 100);
  const saturation = Number(effects.saturation ?? 100);
  return `brightness(${brightness}%) contrast(${contrast}%) saturate(${saturation}%)`;
}

/** Apply the same look on a 2D canvas context via filter. */
export function applyCanvasFilter(ctx, effects = {}) {
  if (!ctx) return;
  ctx.filter = buildCssFilter(effects);
}

export function resetCanvasFilter(ctx) {
  if (!ctx) return;
  ctx.filter = 'none';
}

export const DEFAULT_EFFECTS = {
  brightness: 100,
  contrast: 100,
  saturation: 100,
  speed: 1,
};
