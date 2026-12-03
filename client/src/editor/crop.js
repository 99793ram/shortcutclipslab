/**
 * Aspect presets for reframe.
 * Crop rect is normalized 0–1 relative to source video.
 */

export const ASPECT_PRESETS = [
  { id: 'original', label: 'Original', ratio: null },
  { id: '9:16', label: '9:16 Short', ratio: 9 / 16 },
  { id: '16:9', label: '16:9 Wide', ratio: 16 / 9 },
  { id: '1:1', label: '1:1 Square', ratio: 1 },
];

export function fullCrop() {
  return { x: 0, y: 0, w: 1, h: 1 };
}

/**
 * Center-crop to a target aspect ratio given source video size.
 * @param {number} videoW
 * @param {number} videoH
 * @param {number|null} ratio width/height or null for full frame
 */
export function cropForAspect(videoW, videoH, ratio) {
  if (!videoW || !videoH || !ratio) return fullCrop();
  const src = videoW / videoH;
  if (Math.abs(src - ratio) < 0.01) return fullCrop();

  if (src > ratio) {
    // source wider — crop sides
    const w = ratio / src;
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  // source taller — crop top/bottom
  const h = src / ratio;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

/** Pixel crop rect inside the source video. */
export function cropToPixels(crop, videoW, videoH) {
  const x = Math.max(0, Math.round((crop.x || 0) * videoW));
  const y = Math.max(0, Math.round((crop.y || 0) * videoH));
  const w = Math.max(2, Math.round((crop.w || 1) * videoW));
  const h = Math.max(2, Math.round((crop.h || 1) * videoH));
  return {
    x: Math.min(x, videoW - 2),
    y: Math.min(y, videoH - 2),
    w: Math.min(w, videoW - x),
    h: Math.min(h, videoH - y),
  };
}

/**
 * Draw the cropped video frame into an output canvas (cover-fit).
 */
export function drawCroppedFrame(ctx, video, crop, outW, outH, effectsFilter) {
  const vw = video.videoWidth || 1;
  const vh = video.videoHeight || 1;
  const px = cropToPixels(crop, vw, vh);
  ctx.save();
  if (effectsFilter) ctx.filter = effectsFilter;
  else ctx.filter = 'none';
  ctx.clearRect(0, 0, outW, outH);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(video, px.x, px.y, px.w, px.h, 0, 0, outW, outH);
  ctx.restore();
}
