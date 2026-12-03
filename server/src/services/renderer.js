import fs from 'fs/promises';
import path from 'path';
import { run, hasBinary } from '../utils/exec.js';
import { CLIPS_DIR } from './jobStore.js';
import { detectFaceLayout } from './faceDetect.js';
import { transcriptNeedsDevanagariFont } from '../utils/language.js';
import { resolveCanvas } from '../utils/quality.js';

const DEVANAGARI_FONT = 'Noto Sans Devanagari';
const DEFAULT_FONT = 'Arial';
const NOTO_FONTSDIR = '/usr/share/fonts/truetype/noto';

/** @typedef {{ w: number, h: number, topH: number, botH: number, quality: number }} CanvasSize */

/**
 * Render clips with burned-in captions.
 * - shorts: vertical 9:16; face split when face available
 * - highlights: landscape 16:9 channel-style cut (no face split)
 *
 * @param {string} videoPath
 * @param {object} transcript
 * @param {Array<{ start: number, end: number, score: number, hook: string }>} moments
 * @param {string} jobId
 * @param {{ mode?: 'shorts'|'highlights', subtitles?: boolean, faceDetect?: boolean, shortsStyle?: string, quality?: number }} [options]
 * @returns {Promise<Array<object>>}
 */
export async function renderClips(videoPath, transcript, moments, jobId, options = {}) {
  if (!(await hasBinary('ffmpeg'))) {
    throw new Error(
      'ffmpeg is not installed or not on PATH. Install ffmpeg to render clips.'
    );
  }

  const mode = options.mode === 'highlights' ? 'highlights' : 'shorts';
  const burnSubtitles = options.subtitles === true;
  const shortsStyle = resolveShortsStyle(options);
  const fastFraming = options.fastFraming === true;
  /** @type {CanvasSize} */
  const canvas = resolveCanvas(mode, options.quality);
  await fs.mkdir(CLIPS_DIR, { recursive: true });
  const clips = [];
  const renderTimeoutMs = mode === 'highlights' ? 45 * 60 * 1000 : 20 * 60 * 1000;
  const useDevanagari = burnSubtitles && transcriptNeedsDevanagariFont(transcript);
  const subOpts = { useDevanagari, burnSubtitles };

  for (let i = 0; i < moments.length; i++) {
    const moment = moments[i];
    const nn = String(i + 1).padStart(2, '0');
    const filename = `${jobId}_${nn}.mp4`;
    const outPath = path.join(CLIPS_DIR, filename);

    let layout;
    let duration;
    if (Array.isArray(moment.segments) && moment.segments.length > 1) {
      const stitched = await renderStitchedMoment({
        videoPath,
        transcript,
        moment,
        outPath,
        jobId,
        nn,
        mode,
        shortsStyle,
        subOpts,
        burnSubtitles,
        renderTimeoutMs,
        fastFraming,
        canvas,
      });
      layout = stitched.layout;
      duration = stitched.duration;
    } else {
      const single =
        Array.isArray(moment.segments) && moment.segments.length === 1
          ? { ...moment, ...moment.segments[0] }
          : moment;
      const rendered = await renderSingleMoment({
        videoPath,
        transcript,
        moment: single,
        outPath,
        nn,
        mode,
        shortsStyle,
        subOpts,
        burnSubtitles,
        renderTimeoutMs,
        fastFraming,
        canvas,
      });
      layout = rendered.layout;
      duration = rendered.duration;
    }

    const thumbFilename = `${jobId}_${nn}.jpg`;
    const thumbPath = path.join(CLIPS_DIR, thumbFilename);
    const thumbOk = await extractThumbnail(outPath, thumbPath, duration, layout, canvas);

    clips.push({
      id: nn,
      filename,
      thumbnailFilename: thumbOk ? thumbFilename : null,
      start: moment.start,
      end: moment.start + duration,
      score: moment.score,
      hook: moment.hook,
      layout,
      mode,
      quality: canvas.quality,
    });
  }

  return clips;
}

async function renderSingleMoment({
  videoPath,
  transcript,
  moment,
  outPath,
  nn,
  mode,
  shortsStyle,
  subOpts,
  burnSubtitles,
  renderTimeoutMs,
  skipSubtitles = false,
  fastFraming = false,
  canvas = resolveCanvas('shorts', 1080),
}) {
  const srtPath = `${outPath}.srt`;
  const writeSubs = burnSubtitles && !skipSubtitles;

  if (writeSubs) {
    const srt = buildSrtForWindow(transcript, moment.start, moment.end);
    await fs.writeFile(srtPath, `\uFEFF${srt}`, 'utf8');
  }

  const duration = Math.max(0.5, moment.end - moment.start);
  const inputPath = moment.mediaPath || videoPath;
  const seekStart =
    typeof moment.renderStart === 'number'
      ? moment.renderStart
      : moment.mediaPath
        ? 0
        : moment.start;

  let layout = mode === 'highlights' ? 'landscape' : 'fill';
  let args;

  if (mode === 'highlights') {
    args = buildLandscapeArgs(
      inputPath,
      seekStart,
      duration,
      outPath,
      srtPath,
      { ...subOpts, burnSubtitles: writeSubs },
      canvas
    );
  } else {
    const framed = await chooseShortsFraming(inputPath, seekStart, duration, shortsStyle, {
      fast: fastFraming,
    });
    layout = framed.layout;
    const partSubs = { ...subOpts, burnSubtitles: writeSubs };
    if (framed.layout === 'split_feed') {
      args = buildFacecamKillfeedArgs(
        inputPath,
        seekStart,
        duration,
        outPath,
        srtPath,
        framed,
        partSubs,
        canvas
      );
    } else if (framed.layout === 'split') {
      args = buildSplitArgs(
        inputPath,
        seekStart,
        duration,
        outPath,
        srtPath,
        framed.crop,
        partSubs,
        framed.gameCrop,
        framed.cover || framed.face || framed.crop,
        framed.videoWidth,
        framed.videoHeight,
        canvas
      );
    } else if (framed.layout === 'gameplay') {
      args = buildGameplayBlurArgs(inputPath, seekStart, duration, outPath, srtPath, partSubs, canvas);
    } else {
      args = buildFillArgs(
        inputPath,
        seekStart,
        duration,
        outPath,
        srtPath,
        partSubs,
        framed.fillCrop,
        canvas
      );
    }
  }

  let result = await run('ffmpeg', args, { timeoutMs: renderTimeoutMs });

  // Facecam must stay face-on-top. If split fails (wrong crop size), retry with
  // real frame dimensions — never fall back to gameplay blur for facecam.
  if (result.code !== 0 && (layout === 'split' || layout === 'split_feed')) {
    console.warn(`[renderer] ${layout} failed for clip ${nn}, retrying with probed size`);
    if (writeSubs) {
      const srt = buildSrtForWindow(transcript, moment.start, moment.end);
      await fs.writeFile(srtPath, `\uFEFF${srt}`, 'utf8');
    }
    const partSubs = { ...subOpts, burnSubtitles: writeSubs };
    const size = await probeVideoSize(inputPath);
    if (layout === 'split_feed') {
      const safe = defaultFacecamKillfeed(size.w, size.h);
      result = await run(
        'ffmpeg',
        buildFacecamKillfeedArgs(
          inputPath,
          seekStart,
          duration,
          outPath,
          srtPath,
          safe,
          partSubs,
          canvas
        ),
        { timeoutMs: renderTimeoutMs }
      );
      layout = 'split_feed';
    } else {
      const safe = defaultFacecamSplit(size.w, size.h);
      result = await run(
        'ffmpeg',
        buildSplitArgs(
          inputPath,
          seekStart,
          duration,
          outPath,
          srtPath,
          safe.crop,
          partSubs,
          safe.gameCrop,
          safe.cover,
          size.w,
          size.h,
          canvas
        ),
        { timeoutMs: renderTimeoutMs }
      );
      layout = 'split';
    }
  } else if (result.code !== 0 && layout === 'gameplay') {
    console.warn(`[renderer] gameplay failed for clip ${nn}, falling back to fill`);
    if (writeSubs) {
      const srt = buildSrtForWindow(transcript, moment.start, moment.end);
      await fs.writeFile(srtPath, `\uFEFF${srt}`, 'utf8');
    }
    const partSubs = { ...subOpts, burnSubtitles: writeSubs };
    result = await run(
      'ffmpeg',
      buildFillArgs(inputPath, seekStart, duration, outPath, srtPath, partSubs, null, canvas),
      { timeoutMs: renderTimeoutMs }
    );
    layout = 'fill';
  }

  if (writeSubs) await fs.unlink(srtPath).catch(() => {});

  if (result.code !== 0) {
    throw new Error(
      `FFmpeg failed rendering clip ${nn}: ${truncate(result.stderr || result.stdout)}`
    );
  }

  return { layout, duration };
}

/**
 * Render each timeline part, then concat into one output (One clip mode).
 */
async function renderStitchedMoment({
  videoPath,
  transcript,
  moment,
  outPath,
  jobId,
  nn,
  mode,
  shortsStyle,
  subOpts,
  burnSubtitles,
  renderTimeoutMs,
  fastFraming = false,
  canvas = resolveCanvas('shorts', 1080),
}) {
  const parts = moment.segments;
  const tempFiles = [];
  let layout = mode === 'highlights' ? 'landscape' : 'fill';
  let totalDuration = 0;

  try {
    for (let p = 0; p < parts.length; p++) {
      const seg = parts[p];
      const partPath = path.join(CLIPS_DIR, `${jobId}_${nn}_part${p + 1}.mp4`);
      tempFiles.push(partPath);
      const partMoment = {
        start: seg.start,
        end: seg.end,
        mediaPath: seg.mediaPath,
        renderStart: typeof seg.renderStart === 'number' ? seg.renderStart : seg.mediaPath ? 0 : undefined,
      };
      const rendered = await renderSingleMoment({
        videoPath,
        transcript,
        moment: partMoment,
        outPath: partPath,
        nn: `${nn}p${p + 1}`,
        mode,
        shortsStyle,
        subOpts,
        burnSubtitles: false, // burn after join if needed
        renderTimeoutMs,
        skipSubtitles: true,
        fastFraming,
        canvas,
      });
      layout = rendered.layout;
      totalDuration += rendered.duration;
    }

    const listPath = path.join(CLIPS_DIR, `${jobId}_${nn}_concat.txt`);
    const listBody = tempFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n');
    await fs.writeFile(listPath, listBody, 'utf8');
    tempFiles.push(listPath);

    const concatArgs = [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      '-c',
      'copy',
      outPath,
    ];
    let result = await run('ffmpeg', concatArgs, { timeoutMs: renderTimeoutMs });
    if (result.code !== 0) {
      // Re-encode fallback if stream copy fails
      result = await run(
        'ffmpeg',
        [
          '-y',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outPath,
        ],
        { timeoutMs: renderTimeoutMs }
      );
    }
    if (result.code !== 0) {
      throw new Error(
        `FFmpeg failed joining timelines: ${truncate(result.stderr || result.stdout)}`
      );
    }

    if (burnSubtitles) {
      const srtPath = path.join(CLIPS_DIR, `${jobId}_${nn}_joined.srt`);
      const srt = buildSrtForStitched(transcript, parts);
      await fs.writeFile(srtPath, `\uFEFF${srt}`, 'utf8');
      const burnedPath = path.join(CLIPS_DIR, `${jobId}_${nn}_burned.mp4`);
      const margin = mode === 'highlights' ? 80 : 160;
      const burn = await run(
        'ffmpeg',
        [
          '-y',
          '-i',
          outPath,
          '-vf',
          subtitlesFilter(srtPath, margin, subOpts.useDevanagari),
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-c:a',
          'copy',
          '-movflags',
          '+faststart',
          burnedPath,
        ],
        { timeoutMs: renderTimeoutMs }
      );
      await fs.unlink(srtPath).catch(() => {});
      if (burn.code === 0) {
        await fs.rename(burnedPath, outPath);
      } else {
        await fs.unlink(burnedPath).catch(() => {});
        console.warn('[renderer] joined subtitle burn failed, keeping silent join');
      }
    }
  } finally {
    for (const f of tempFiles) {
      await fs.unlink(f).catch(() => {});
    }
  }

  return { layout, duration: totalDuration };
}

function buildSrtForStitched(transcript, parts) {
  const lines = [];
  let idx = 1;
  let offset = 0;
  for (const part of parts) {
    const windowStart = part.start;
    const windowEnd = part.end;
    const segments = (transcript?.segments || []).filter(
      (s) => s.end > windowStart && s.start < windowEnd && String(s.text || '').trim()
    );
    for (const seg of segments) {
      const start = Math.max(0, seg.start - windowStart) + offset;
      const end =
        Math.max(start + 0.2, Math.min(windowEnd, seg.end) - windowStart) + offset;
      const text = String(seg.text || '').trim();
      if (!text) continue;
      lines.push(String(idx++));
      lines.push(`${formatSrtTime(start)} --> ${formatSrtTime(end)}`);
      lines.push(text);
      lines.push('');
    }
    offset += Math.max(0.5, windowEnd - windowStart);
  }
  if (!lines.length) {
    lines.push('1', '00:00:00,000 --> 00:00:01,000', ' ', '');
  }
  return lines.join('\n');
}

/**
 * Grab a still from the finished clip for upload / preview.
 * @returns {Promise<boolean>}
 */
async function extractThumbnail(clipPath, outPath, clipDuration, layout, canvas) {
  const dur = Math.max(0.5, Number(clipDuration) || 1);
  // Prefer an early “hook” frame, avoid pure black at t=0 on some encodes
  const seek = Math.min(Math.max(0.35, dur * 0.12), Math.max(0.2, dur - 0.15));
  const isLandscape = layout === 'landscape';
  const size = canvas || resolveCanvas(isLandscape ? 'highlights' : 'shorts', 1080);
  const scale = `${size.w}:${size.h}`;

  const result = await run(
    'ffmpeg',
    [
      '-y',
      '-ss',
      String(round3(seek)),
      '-i',
      clipPath,
      '-frames:v',
      '1',
      '-update',
      '1',
      '-q:v',
      '2',
      '-vf',
      `scale=${scale}:force_original_aspect_ratio=decrease`,
      outPath,
    ],
    { timeoutMs: 60 * 1000 }
  );

  if (result.code !== 0) {
    console.warn('[renderer] thumbnail failed:', truncate(result.stderr || result.stdout, 240));
    await fs.unlink(outPath).catch(() => {});
    return false;
  }
  return true;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

function escapeSubtitlesPath(srtPath) {
  return srtPath.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function captionStyle(marginV = 120, useDevanagari = false) {
  const font = useDevanagari ? DEVANAGARI_FONT : DEFAULT_FONT;
  const size = useDevanagari ? 20 : 18;
  return `FontName=${font},FontSize=${size},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=3,Outline=2,Shadow=0,Alignment=2,MarginV=${marginV}`;
}

function subtitlesFilter(srtPath, marginV, useDevanagari = false) {
  const srtEscaped = escapeSubtitlesPath(srtPath);
  const style = captionStyle(marginV, useDevanagari);
  if (useDevanagari) {
    return `subtitles='${srtEscaped}':fontsdir='${NOTO_FONTSDIR}':force_style='${style}'`;
  }
  return `subtitles='${srtEscaped}':force_style='${style}'`;
}

function resolveShortsStyle(options = {}) {
  const raw = String(options.shortsStyle || '').toLowerCase();
  if (['auto', 'gameplay', 'talk', 'facecam', 'facecam_feed'].includes(raw)) return raw;
  // Backward compatible with old faceDetect toggle
  if (options.faceDetect === true) return 'facecam';
  return 'auto';
}

/**
 * Pick framing for Vertical Shorts based on style + content.
 * `fast: true` skips heavy OpenCV sampling (custom timeline path).
 */
async function chooseShortsFraming(inputPath, seekStart, duration, shortsStyle, opts = {}) {
  const fast = opts.fast === true;
  if (shortsStyle === 'gameplay') {
    return { layout: 'gameplay' };
  }
  if (shortsStyle === 'facecam_feed') {
    const size = await probeVideoSize(inputPath);
    // Face top-left + kill-feed (source top-left / red box) top-right + game below
    return defaultFacecamKillfeed(size.w, size.h);
  }
  if (shortsStyle === 'facecam') {
    // Always use real frame size — section downloads are often 480p, not 1920x1080.
    const size = await probeVideoSize(inputPath);
    if (fast) {
      // Source webcam is bottom-left → crop it and place on TOP of the Short
      return defaultFacecamSplit(size.w, size.h);
    }
    const face = await detectFaceLayout(inputPath, seekStart, seekStart + duration, {
      mode: 'split',
      samples: 4,
    });
    // Facecam style ALWAYS splits: face/webcam → TOP, gameplay → BOTTOM
    if (face.crop?.w > 2) {
      return {
        layout: 'split',
        crop: clampCrop(face.crop, size.w, size.h),
        gameCrop: clampCrop(face.gameCrop || defaultFacecamSplit(size.w, size.h).gameCrop, size.w, size.h),
        cover: face.cover,
        face: face.face,
        videoWidth: size.w,
        videoHeight: size.h,
      };
    }
    return defaultFacecamSplit(face.videoWidth || size.w, face.videoHeight || size.h);
  }
  if (shortsStyle === 'talk') {
    if (fast) {
      const size = await probeVideoSize(inputPath);
      return centeredTalkCrop(size.w, size.h);
    }
    // Talk / podcast: ALWAYS person-centered 9:16 fill — never gameplay blur
    const smart = await detectFaceLayout(inputPath, seekStart, seekStart + duration, {
      mode: 'fill',
      samples: 4,
    });
    if (smart.fillCrop?.w > 2) {
      return { layout: 'fill', fillCrop: smart.fillCrop };
    }
    return centeredTalkCrop(smart.videoWidth || 1920, smart.videoHeight || 1080);
  }

  // auto: in fast mode prefer gameplay (blur-fit) — no dual OpenCV passes
  if (fast) {
    return { layout: 'gameplay' };
  }
  const face = await detectFaceLayout(inputPath, seekStart, seekStart + duration, {
    mode: 'split',
    samples: 4,
  });
  if (face.layout === 'split' && face.found && face.crop?.w > 2) {
    return {
      layout: 'split',
      crop: face.crop,
      gameCrop: face.gameCrop,
      cover: face.cover,
      face: face.face,
    };
  }
  const smart = await detectFaceLayout(inputPath, seekStart, seekStart + duration, {
    mode: 'fill',
    samples: 4,
  });
  if (smart.found && smart.fillCrop?.w > 2 && smart.people > 0 && smart.focus !== 'gameplay') {
    return { layout: 'fill', fillCrop: smart.fillCrop };
  }
  return { layout: 'gameplay' };
}

/**
 * Typical stream layout: webcam bubble bottom-left in the 16:9 source.
 * Shorts output stacks that webcam on TOP and gameplay below.
 * Keep the face crop tight so championship / map overlays aren't pulled in.
 */
function defaultFacecamSplit(videoW, videoH) {
  const w = Math.max(2, even(videoW || 1920));
  const h = Math.max(2, even(videoH || 1080));
  // Snax / OBS watchparty: small bottom-left pip (~14–18% W × ~26–30% H)
  // Keep narrow so "MOBILE CHAMPIONSHIP" / map overlays stay out of the face panel.
  const bubbleW = even(Math.max(48, w * 0.16));
  const bubbleH = even(Math.max(48, h * 0.28));
  const crop = clampCrop(
    {
      x: even(w * 0.006),
      y: even(Math.max(0, h - bubbleH - h * 0.006)),
      w: bubbleW,
      h: bubbleH,
    },
    w,
    h
  );
  // Gameplay = rest of frame above the webcam row (full width)
  const gameCrop = clampCrop(
    {
      x: 0,
      y: 0,
      w,
      h: even(Math.max(64, crop.y - 2)),
    },
    w,
    h
  );
  return {
    layout: 'split',
    crop,
    gameCrop,
    cover: crop,
    face: crop,
    videoWidth: w,
    videoHeight: h,
  };
}

/**
 * Watchparty Shorts:
 * - Source bottom-left webcam → TOP-LEFT of Short
 * - Source top-left kill feed (red-box region) → TOP-RIGHT of Short
 * - Main gameplay → BOTTOM
 */
function defaultFacecamKillfeed(videoW, videoH) {
  const w = Math.max(2, even(videoW || 1920));
  const h = Math.max(2, even(videoH || 1080));
  const base = defaultFacecamSplit(w, h);

  // Kill feed lines are wide — take a wider, flatter band so names aren't clipped
  const feed = clampCrop(
    {
      x: even(w * 0.01),
      y: even(h * 0.08),
      w: even(w * 0.52),
      h: even(h * 0.34),
    },
    w,
    h
  );

  // Gameplay: middle band, avoid webcam row and keep action readable
  const gameCrop = clampCrop(
    {
      x: even(w * 0.08),
      y: even(h * 0.08),
      w: even(w * 0.7),
      h: even(Math.max(64, base.crop.y - h * 0.1)),
    },
    w,
    h
  );

  return {
    layout: 'split_feed',
    crop: base.crop,
    feedCrop: feed,
    gameCrop,
    cover: base.crop,
    face: base.crop,
    videoWidth: w,
    videoHeight: h,
  };
}

/**
 * Top row: [facecam | kill feed] then gameplay below.
 * Kill-feed panel is wider and uses fit+pad (not zoom-crop) so text stays readable.
 */
function buildFacecamKillfeedArgs(
  videoPath,
  start,
  duration,
  outPath,
  srtPath,
  framed,
  subOpts = {},
  canvas = resolveCanvas('shorts', 1080)
) {
  const OUT_W = canvas.w;
  const TOP_H = canvas.topH;
  const BOT_H = canvas.botH;
  const srcW = framed.videoWidth || 1920;
  const srcH = framed.videoHeight || 1080;
  const face = clampCrop(framed.crop, srcW, srcH);
  const feed = clampCrop(framed.feedCrop || framed.cover, srcW, srcH);
  const game = clampCrop(
    framed.gameCrop || { x: 0, y: 0, w: srcW, h: Math.max(64, face.y - 2) },
    srcW,
    srcH
  );

  // Give kill feed more width — names are long (e.g. GEEKEZ4BADBOY)
  const facePanelW = even(OUT_W * 0.38); // ~410
  const feedPanelW = even(OUT_W - facePanelW); // ~670

  const filterParts = [
    `[0:v]split=3[face][feed][game]`,
    // TOP-LEFT = webcam (source bottom-left) — fill the face panel
    `[face]crop=${face.w}:${face.h}:${face.x}:${face.y},scale=${facePanelW}:${TOP_H}:force_original_aspect_ratio=increase,crop=${facePanelW}:${TOP_H},setsar=1[facep]`,
    // TOP-RIGHT = kill feed — FIT entire crop (no side cut), pad letterbox
    `[feed]crop=${feed.w}:${feed.h}:${feed.x}:${feed.y},scale=${feedPanelW}:${TOP_H}:force_original_aspect_ratio=decrease,pad=${feedPanelW}:${TOP_H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[feedp]`,
    // BOTTOM = gameplay
    `[game]crop=${game.w}:${game.h}:${game.x}:${game.y},scale=${OUT_W}:${BOT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${BOT_H},setsar=1[bot]`,
    `[facep][feedp]hstack=inputs=2[top]`,
  ];
  if (subOpts.burnSubtitles) {
    filterParts.push(`[top][bot]vstack=inputs=2[stacked]`);
    filterParts.push(`[stacked]${subtitlesFilter(srtPath, 160, subOpts.useDevanagari)}[vout]`);
  } else {
    filterParts.push(`[top][bot]vstack=inputs=2[vout]`);
  }

  return [
    '-y',
    '-ss',
    String(start),
    '-i',
    videoPath,
    '-t',
    String(duration),
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[vout]',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outPath,
  ];
}

async function probeVideoSize(videoPath) {
  try {
    const result = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'csv=p=0:s=x',
        videoPath,
      ],
      { timeoutMs: 15000 }
    );
    if (result.code === 0) {
      const [ws, hs] = String(result.stdout || '')
        .trim()
        .split(/[x,]/);
      const w = even(Number(ws));
      const h = even(Number(hs));
      if (w > 2 && h > 2) return { w, h };
    }
  } catch {
    // fall through — try ffmpeg banner parse
  }
  try {
    const result = await run('ffmpeg', ['-i', videoPath], { timeoutMs: 15000 });
    const text = `${result.stderr || ''}\n${result.stdout || ''}`;
    const m = text.match(/Stream #0:\d+[^\n]*?(\d{2,5})x(\d{2,5})/);
    if (m) {
      const w = even(Number(m[1]));
      const h = even(Number(m[2]));
      if (w > 2 && h > 2) return { w, h };
    }
  } catch {
    // ignore
  }
  return { w: 1920, h: 1080 };
}

function clampCrop(crop, srcW, srcH) {
  const W = Math.max(2, even(srcW || 1920));
  const H = Math.max(2, even(srcH || 1080));
  let x = even(Math.max(0, Number(crop?.x) || 0));
  let y = even(Math.max(0, Number(crop?.y) || 0));
  let w = even(Math.max(2, Number(crop?.w) || W));
  let h = even(Math.max(2, Number(crop?.h) || H));
  if (x + w > W) w = even(Math.max(2, W - x));
  if (y + h > H) h = even(Math.max(2, H - y));
  if (w > W) w = W;
  if (h > H) h = H;
  return { x, y, w, h };
}

function centeredTalkCrop(videoW, videoH) {
  const w = videoW || 1920;
  const h = videoH || 1080;
  const cropW = even(Math.min(w, h * (9 / 16)));
  const cropH = even(Math.min(h, cropW / (9 / 16)));
  return {
    layout: 'fill',
    fillCrop: {
      x: even((w - cropW) / 2),
      y: even((h - cropH) / 2),
      w: Math.max(2, cropW),
      h: Math.max(2, cropH),
    },
  };
}

function buildFillArgs(
  videoPath,
  start,
  duration,
  outPath,
  srtPath,
  subOpts = {},
  fillCrop = null,
  canvas = resolveCanvas('shorts', 1080)
) {
  const OUT_W = canvas.w;
  const OUT_H = canvas.h;
  const parts = [];
  if (fillCrop && fillCrop.w > 2 && fillCrop.h > 2) {
    const x = even(fillCrop.x);
    const y = even(fillCrop.y);
    const w = Math.max(2, even(fillCrop.w));
    const h = Math.max(2, even(fillCrop.h));
    // Subject-aware vertical crop (follow speaker / keep both when possible)
    parts.push(`crop=${w}:${h}:${x}:${y}`);
    parts.push(`scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase`);
    parts.push(`crop=${OUT_W}:${OUT_H}`);
  } else {
    parts.push(`scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase`);
    parts.push(`crop=${OUT_W}:${OUT_H}`);
  }
  if (subOpts.burnSubtitles) {
    parts.push(subtitlesFilter(srtPath, 80, subOpts.useDevanagari));
  }
  return commonEncodeArgs(videoPath, start, duration, outPath, ['-vf', parts.join(',')]);
}

/**
 * Gameplay Shorts: keep the FULL frame sharp in the middle, blur-fill the 9:16 sides.
 * Fixes hard-crop zoom/blur on mobile/PC game captures.
 */
function buildGameplayBlurArgs(
  videoPath,
  start,
  duration,
  outPath,
  srtPath,
  subOpts = {},
  canvas = resolveCanvas('shorts', 1080)
) {
  const OUT_W = canvas.w;
  const OUT_H = canvas.h;
  const parts = [
    `[0:v]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H},gblur=sigma=28,eq=brightness=-0.05[bg]`,
    `[0:v]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease,setsar=1[fg]`,
  ];
  if (subOpts.burnSubtitles) {
    parts.push(`[bg][fg]overlay=(W-w)/2:(H-h)/2[stacked]`);
    parts.push(`[stacked]${subtitlesFilter(srtPath, 80, subOpts.useDevanagari)}[vout]`);
  } else {
    parts.push(`[bg][fg]overlay=(W-w)/2:(H-h)/2[vout]`);
  }

  return [
    '-y',
    '-ss',
    String(start),
    '-i',
    videoPath,
    '-t',
    String(duration),
    '-filter_complex',
    parts.join(';'),
    '-map',
    '[vout]',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outPath,
  ];
}

/** Landscape / original-aspect style for Highlight Clips (no face split). */
function buildLandscapeArgs(
  videoPath,
  start,
  duration,
  outPath,
  srtPath,
  subOpts = {},
  canvas = resolveCanvas('highlights', 1080)
) {
  const LAND_W = canvas.w;
  const LAND_H = canvas.h;
  const parts = [
    `scale=${LAND_W}:${LAND_H}:force_original_aspect_ratio=decrease`,
    `pad=${LAND_W}:${LAND_H}:(ow-iw)/2:(oh-ih)/2`,
    `setsar=1`,
  ];
  if (subOpts.burnSubtitles) {
    parts.push(subtitlesFilter(srtPath, 60, subOpts.useDevanagari));
  }
  return commonEncodeArgs(videoPath, start, duration, outPath, ['-vf', parts.join(',')]);
}

function commonEncodeArgs(videoPath, start, duration, outPath, filterArgs) {
  return [
    '-y',
    '-ss',
    String(start),
    '-i',
    videoPath,
    '-t',
    String(duration),
    ...filterArgs,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outPath,
  ];
}

/**
 * Facecam stream: FACE on TOP, gameplay BELOW.
 * Crop gameplay away from the webcam (no black drawbox — that looked like a bug).
 */
function buildSplitArgs(
  videoPath,
  start,
  duration,
  outPath,
  srtPath,
  crop,
  subOpts = {},
  gameCrop = null,
  cover = null,
  srcW = 1920,
  srcH = 1080,
  canvas = resolveCanvas('shorts', 1080)
) {
  const OUT_W = canvas.w;
  const TOP_H = canvas.topH;
  const BOT_H = canvas.botH;
  const face = clampCrop(crop, srcW, srcH);
  const x = face.x;
  const y = face.y;
  const w = face.w;
  const h = face.h;

  // Prefer detector gameCrop; otherwise build a region that avoids the webcam/cover
  let gx;
  let gy;
  let gw;
  let gh;
  if (gameCrop && gameCrop.w > 2 && gameCrop.h > 2) {
    const g = clampCrop(gameCrop, srcW, srcH);
    gx = g.x;
    gy = g.y;
    gw = g.w;
    gh = g.h;
  } else {
    const avoid = cover && cover.w > 2 ? cover : crop;
    const region = gameplayRegionAvoiding(avoid, srcW, srcH, canvas);
    gx = region.x;
    gy = region.y;
    gw = region.w;
    gh = region.h;
  }

  const filterParts = [
    `[0:v]split=2[face][game]`,
    // TOP panel = bottom-left webcam from source (face clearly on top of Short)
    `[face]crop=${w}:${h}:${x}:${y},scale=${OUT_W}:${TOP_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${TOP_H},setsar=1[top]`,
    // BOTTOM panel = gameplay (webcam area excluded)
    `[game]crop=${gw}:${gh}:${gx}:${gy},scale=${OUT_W}:${BOT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${BOT_H},setsar=1[bot]`,
  ];
  if (subOpts.burnSubtitles) {
    filterParts.push(`[top][bot]vstack=inputs=2[stacked]`);
    filterParts.push(`[stacked]${subtitlesFilter(srtPath, 160, subOpts.useDevanagari)}[vout]`);
  } else {
    // Explicit order: face TOP, gameplay BOTTOM
    filterParts.push(`[top][bot]vstack=inputs=2[vout]`);
  }
  const filter = filterParts.join(';');

  return [
    '-y',
    '-ss',
    String(start),
    '-i',
    videoPath,
    '-t',
    String(duration),
    '-filter_complex',
    filter,
    '-map',
    '[vout]',
    '-map',
    '0:a?',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '23',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    outPath,
  ];
}

function even(n) {
  const v = Math.max(0, Math.round(Number(n) || 0));
  return v - (v % 2);
}

/**
 * Fallback gameplay crop that stays opposite the webcam bubble.
 * Assumes a typical 16:9 source when exact frame size is unknown.
 */
function gameplayRegionAvoiding(avoid, frameW = 1920, frameH = 1080, canvas = resolveCanvas('shorts', 1080)) {
  const OUT_W = canvas.w;
  const BOT_H = canvas.botH;
  const srcW = Math.max(2, even(frameW || 1920));
  const srcH = Math.max(2, even(frameH || 1080));
  const ax = Number(avoid?.x) || 0;
  const ay = Number(avoid?.y) || 0;
  const aw = Math.max(2, Number(avoid?.w) || srcW * 0.28);
  const ah = Math.max(2, Number(avoid?.h) || srcH * 0.28);
  const acx = ax + aw / 2;
  const acy = ay + ah / 2;

  let x = 0;
  let y = 0;
  let w = srcW;
  let h = srcH;

  if (acy > srcH * 0.55) {
    // Bottom webcam → take upper gameplay band, bias away from cam side
    h = even(srcH * 0.62);
    w = even(Math.min(srcW, h * (OUT_W / BOT_H)));
    y = 0;
    x = acx < srcW * 0.5 ? even(srcW - w) : 0;
  } else if (acy < srcH * 0.45) {
    // Top webcam → take lower band
    y = even(srcH * 0.28);
    h = even(srcH - y);
    w = even(Math.min(srcW, h * (OUT_W / BOT_H)));
    x = acx < srcW * 0.5 ? even(srcW - w) : 0;
  } else if (acx < srcW * 0.45) {
    x = even(ax + aw + srcW * 0.02);
    w = even(Math.max(2, srcW - x));
    h = even(Math.min(srcH, w / (OUT_W / BOT_H)));
    y = even((srcH - h) / 2);
  } else {
    w = even(Math.max(2, ax - srcW * 0.02));
    h = even(Math.min(srcH, w / (OUT_W / BOT_H)));
    x = 0;
    y = even((srcH - h) / 2);
  }

  return { x: even(x), y: even(y), w: Math.max(2, even(w)), h: Math.max(2, even(h)) };
}

/**
 * Build an SRT whose timestamps are relative to the clip start (0-based).
 */
export function buildSrtForWindow(transcript, windowStart, windowEnd) {
  const segments = (transcript?.segments || []).filter(
    (s) => s.end > windowStart && s.start < windowEnd && String(s.text || '').trim()
  );

  const lines = [];
  let idx = 1;

  for (const seg of segments) {
    if (Array.isArray(seg.words) && seg.words.length > 0) {
      const chunks = chunkWords(seg.words, 5);
      for (const chunk of chunks) {
        const start = Math.max(0, chunk.start - windowStart);
        const end = Math.max(start + 0.2, Math.min(windowEnd, chunk.end) - windowStart);
        if (end <= 0 || start >= windowEnd - windowStart) continue;
        const text = chunk.text.trim();
        if (!text) continue;
        lines.push(String(idx++));
        lines.push(`${formatSrtTime(start)} --> ${formatSrtTime(end)}`);
        lines.push(text);
        lines.push('');
      }
    } else {
      const start = Math.max(0, seg.start - windowStart);
      const end = Math.max(start + 0.2, Math.min(windowEnd, seg.end) - windowStart);
      if (end <= 0) continue;
      const text = String(seg.text || '').trim();
      if (!text) continue;
      lines.push(String(idx++));
      lines.push(`${formatSrtTime(start)} --> ${formatSrtTime(end)}`);
      lines.push(text);
      lines.push('');
    }
  }

  if (lines.length === 0) {
    lines.push('1');
    lines.push('00:00:00,000 --> 00:00:01,000');
    lines.push(' ');
    lines.push('');
  }

  return lines.join('\n');
}

function chunkWords(words, size) {
  const out = [];
  for (let i = 0; i < words.length; i += size) {
    const slice = words.slice(i, i + size);
    out.push({
      start: slice[0].start,
      end: slice[slice.length - 1].end,
      text: slice.map((w) => w.word).join(' ').replace(/\s+/g, ' '),
    });
  }
  return out;
}

function formatSrtTime(seconds) {
  const s = Math.max(0, seconds);
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const secs = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(secs, 2)},${pad(ms, 3)}`;
}

function pad(n, w) {
  return String(n).padStart(w, '0');
}

function truncate(s, n = 400) {
  const t = (s || '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}
