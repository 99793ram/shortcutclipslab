/** Supported output / download quality tiers. */
export const QUALITY_OPTIONS = [480, 720, 1080, 1440];

/**
 * Normalize client/server quality to a supported height.
 * @param {unknown} raw
 * @param {number} [fallback=1080]
 */
export function normalizeQuality(raw, fallback = 1080) {
  const n = Number(raw);
  if (QUALITY_OPTIONS.includes(n)) return n;
  const label = String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, '');
  if (label === '480p' || label === 'sd') return 480;
  if (label === '720p' || label === 'hd') return 720;
  if (label === '1080p' || label === 'fhd' || label === 'fullhd') return 1080;
  if (label === '1440p' || label === 'qhd' || label === '2k') return 1440;
  return fallback;
}

/**
 * Output canvas for Shorts (9:16) or Highlights (16:9).
 * @param {'shorts'|'highlights'} mode
 * @param {unknown} quality
 */
export function resolveCanvas(mode, quality) {
  const q = normalizeQuality(quality, 1080);
  if (mode === 'highlights') {
    const map = {
      480: { w: 854, h: 480 },
      720: { w: 1280, h: 720 },
      1080: { w: 1920, h: 1080 },
      1440: { w: 2560, h: 1440 },
    };
    const { w, h } = map[q];
    return { w, h, topH: 0, botH: 0, quality: q };
  }
  const map = {
    480: { w: 480, h: 854 },
    720: { w: 720, h: 1280 },
    1080: { w: 1080, h: 1920 },
    1440: { w: 1440, h: 2560 },
  };
  const { w, h } = map[q];
  const topH = even(Math.round(h * 0.375));
  return { w, h, topH, botH: h - topH, quality: q };
}

/**
 * yt-dlp format tries for a target max height (prefer exact tier, then step down).
 * @param {unknown} quality
 * @returns {Array<{ format: string, timeoutMs: number, hd: boolean, sort?: string }>}
 */
export function sectionFormatTries(quality) {
  const q = normalizeQuality(quality, 1080);
  const wantHd = q >= 720;
  const tries = [];

  if (wantHd) {
    // Prefer near-target HD first (avoids silently landing on 360p)
    const minH = q >= 1080 ? 720 : 480;
    tries.push({
      format: `bv*[height<=${q}][height>=${minH}][ext=mp4]+ba[ext=m4a]/bv*[height<=${q}][height>=${minH}]+ba/b[height<=${q}][height>=${minH}]`,
      timeoutMs: 8 * 60 * 1000,
      hd: true,
      sort: `res:${q},fps,br`,
    });
    tries.push({
      format: `bv*[height<=${q}]+ba/b[height<=${q}]/best`,
      timeoutMs: 8 * 60 * 1000,
      hd: true,
      sort: `res:${q},br`,
    });
  }

  // Step-down ladder (still HD client when target is HD)
  for (const h of QUALITY_OPTIONS.filter((x) => x <= q).reverse()) {
    if (wantHd && h >= 720 && tries.some((t) => t.format.includes(`height<=${h}][height>=`))) {
      continue;
    }
    tries.push({
      format: `bv*[height<=${h}]+ba/b[height<=${h}]/best`,
      timeoutMs: (h >= 720 ? 6 : 3) * 60 * 1000,
      hd: h >= 720 || wantHd,
      sort: `res:${h},br`,
    });
  }

  // Last resort progressive (often 360p only)
  tries.push({
    format: '18/b[ext=mp4]/best',
    timeoutMs: 2 * 60 * 1000,
    hd: false,
  });
  return tries;
}

/** Minimum acceptable source height for a selected quality (soft floor). */
export function minAcceptableHeight(quality) {
  const q = normalizeQuality(quality, 1080);
  if (q >= 1440) return 1080;
  if (q >= 1080) return 720;
  if (q >= 720) return 480;
  return 360;
}

function even(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  return v - (v % 2);
}
