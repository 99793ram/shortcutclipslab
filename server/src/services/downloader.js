import path from 'path';
import fs from 'fs/promises';
import { run, hasBinary } from '../utils/exec.js';
import { ytDlpBaseArgs } from '../utils/binaries.js';
import { INPUT_DIR } from './jobStore.js';
import {
  normalizeQuality,
  sectionFormatTries,
  minAcceptableHeight,
} from '../utils/quality.js';

/**
 * Optional safety cap. Default 0 = unlimited (long livestream VODs are supported).
 * Set MAX_VIDEO_SECONDS=3600 etc. only if you want a hard limit.
 */
const MAX_VIDEO_SECONDS = Number(process.env.MAX_VIDEO_SECONDS || 0);
const DOWNLOAD_TIMEOUT_MS = Number(process.env.DOWNLOAD_TIMEOUT_MS || 6 * 60 * 60 * 1000);

async function ensureYtDlp() {
  if (!(await hasBinary('yt-dlp'))) {
    throw new Error(
      'yt-dlp is not installed or not on PATH. Install it: https://github.com/yt-dlp/yt-dlp'
    );
  }
}

/**
 * Probe + validate source metadata (no media download).
 */
export async function prepareSource(url, hooks = {}) {
  await ensureYtDlp();
  await hooks.onProgress?.({ percent: 6, step: 'Checking video info…' });
  const meta = await probeVideo(url);
  if (meta.isLive) {
    throw new Error(
      'This stream is still live. Wait until it ends, then paste the finished livestream / VOD URL.'
    );
  }
  if (MAX_VIDEO_SECONDS > 0 && meta.duration && meta.duration > MAX_VIDEO_SECONDS) {
    const mins = Math.round(meta.duration / 60);
    const limitMins = Math.round(MAX_VIDEO_SECONDS / 60);
    throw new Error(
      `This video is ~${mins} min, above MAX_VIDEO_SECONDS (~${limitMins} min). Raise or unset MAX_VIDEO_SECONDS to allow it.`
    );
  }
  await hooks.onSourceMeta?.(meta);
  return meta;
}

/**
 * Fast path: download audio only for transcription (much smaller than full video).
 * @returns {Promise<string>} path to audio file
 */
export async function downloadAudioOnly(url, jobId, hooks = {}) {
  await ensureYtDlp();
  await fs.mkdir(INPUT_DIR, { recursive: true });
  const outTemplate = path.join(INPUT_DIR, `${jobId}_audio.%(ext)s`);

  await hooks.onProgress?.({
    percent: 8,
    step: 'Downloading audio (fast path)…',
  });

  const args = [
    ...ytDlpBaseArgs({ fast: true }),
    '--newline',
    '-f',
    'ba[ext=m4a]/bestaudio/best',
    '-x',
    '--audio-format',
    'm4a',
    '--audio-quality',
    '5',
    '-o',
    outTemplate,
    '--',
    url,
  ];

  let lastReported = 8;
  const result = await run('yt-dlp', args, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    onStderr: async (chunk) => {
      const pct = parseYtDlpPercent(chunk);
      if (pct == null) return;
      const mapped = Math.min(24, Math.max(8, 8 + Math.round(pct * 0.16)));
      if (mapped <= lastReported) return;
      lastReported = mapped;
      await hooks.onProgress?.({
        percent: mapped,
        step: `Downloading audio… ${Math.round(pct)}%`,
      });
    },
  });

  if (result.code !== 0) {
    throwYtDlpError(result);
  }

  const audioPath = path.join(INPUT_DIR, `${jobId}_audio.m4a`);
  try {
    await fs.access(audioPath);
    return audioPath;
  } catch {
    const files = await fs.readdir(INPUT_DIR);
    const match = files.find(
      (f) => f.startsWith(`${jobId}_audio.`) && !f.endsWith('.part')
    );
    if (!match) throw new Error('Audio download finished but no output file was found.');
    return path.join(INPUT_DIR, match);
  }
}

/**
 * Download only a time window of the video (for rendering selected highlights).
 * @param {object} [opts]
 * @param {number|string} [opts.quality] 480 | 720 | 1080 | 1440
 * @returns {Promise<string>} path to section mp4
 */
export async function downloadVideoSection(url, jobId, start, end, index = 1, hooks = {}, opts = {}) {
  await ensureYtDlp();
  await fs.mkdir(INPUT_DIR, { recursive: true });

  const nn = String(index).padStart(2, '0');
  const outTemplate = path.join(INPUT_DIR, `${jobId}_seg_${nn}.%(ext)s`);
  const finalPath = path.join(INPUT_DIR, `${jobId}_seg_${nn}.mp4`);
  const safeStart = Math.max(0, Number(start) || 0);
  const safeEnd = Math.max(safeStart + 0.5, Number(end) || safeStart + 1);
  // tiny pad so cuts aren’t too tight on keyframes
  const section = `*${safeStart}-${safeEnd}`;
  const quality = normalizeQuality(opts.quality ?? hooks.quality, 1080);

  const segSec = Math.max(1, Math.round(safeEnd - safeStart));
  await hooks.onProgress?.({
    percent: 55,
    step: `Downloading ${quality}p segment ${nn} (${segSec}s)…`,
  });

  // Prefer selected quality first, then step down if unavailable.
  const formatTries = sectionFormatTries(quality);
  // Wipe any previous failed partial for this segment
  await fs.unlink(finalPath).catch(() => {});

  let result = null;
  let usedPath = null;
  for (const tryFmt of formatTries) {
    await hooks.onProgress?.({
      percent: 58,
      step: `Fetching ${segSec}s · ${quality}p${tryFmt.hd ? ' HD' : ''}…`,
    });
    const args = [
      ...ytDlpBaseArgs({ hd: tryFmt.hd === true, fast: tryFmt.hd !== true }),
      '--newline',
      '--download-sections',
      section,
      '-f',
      tryFmt.format,
      ...(tryFmt.sort ? ['-S', tryFmt.sort] : []),
      '--merge-output-format',
      'mp4',
      '-o',
      outTemplate,
      '--',
      url,
    ];
    result = await run('yt-dlp', args, { timeoutMs: tryFmt.timeoutMs });
    if (result.code !== 0) {
      console.warn(
        `[downloader] section format failed (${tryFmt.format}):`,
        truncate(result.stderr || result.stdout || '', 180)
      );
      continue;
    }
    usedPath = await resolveSectionPath(finalPath, jobId, nn);
    if (!usedPath) continue;

    const dims = await probeMediaSize(usedPath);
    const floor = minAcceptableHeight(quality);
    if (dims.h > 0 && dims.h < floor && tryFmt.hd) {
      console.warn(
        `[downloader] got ${dims.w}x${dims.h} but need ≥${floor}p for ${quality}p — retrying`
      );
      await fs.unlink(usedPath).catch(() => {});
      usedPath = null;
      continue;
    }
    if (dims.h > 0) {
      await hooks.onProgress?.({
        percent: 68,
        step: `Source segment ${dims.w}x${dims.h} ready`,
      });
      console.log(`[downloader] section ${nn}: ${dims.w}x${dims.h} (target ${quality}p)`);
    }
    break;
  }
  if (!usedPath) {
    throwYtDlpError(result || { code: 1, stderr: 'section download failed', stdout: '' });
  }
  return usedPath;
}

async function resolveSectionPath(finalPath, jobId, nn) {
  try {
    await fs.access(finalPath);
    return finalPath;
  } catch {
    const files = await fs.readdir(INPUT_DIR);
    const match = files.find(
      (f) => f.startsWith(`${jobId}_seg_${nn}.`) && !f.endsWith('.part')
    );
    if (!match) return null;
    const found = path.join(INPUT_DIR, match);
    if (!found.endsWith('.mp4')) {
      if (!(await hasBinary('ffmpeg'))) {
        throw new Error('ffmpeg is required to remux section media to mp4.');
      }
      const remux = await run('ffmpeg', ['-y', '-i', found, '-c', 'copy', finalPath], {
        timeoutMs: 2 * 60 * 1000,
      });
      if (remux.code !== 0) {
        throw new Error(`Failed to remux segment: ${truncate(remux.stderr)}`);
      }
      await fs.unlink(found).catch(() => {});
      return finalPath;
    }
    if (found !== finalPath) await fs.rename(found, finalPath);
    return finalPath;
  }
}

/** Best-effort width/height probe via ffmpeg banner. */
async function probeMediaSize(mediaPath) {
  try {
    const result = await run('ffmpeg', ['-i', mediaPath], { timeoutMs: 15000 });
    const text = `${result.stderr || ''}\n${result.stdout || ''}`;
    const m = text.match(/Stream #0:\d+[^\n]*?(\d{2,5})x(\d{2,5})/);
    if (m) {
      return { w: Number(m[1]) || 0, h: Number(m[2]) || 0 };
    }
  } catch {
    // ignore
  }
  return { w: 0, h: 0 };
}

/**
 * Full video download (used by Vertical Shorts / fallback).
 * @returns {Promise<string>} absolute path to downloaded mp4
 */
export async function downloadVideo(url, jobId, hooks = {}) {
  await ensureYtDlp();
  await fs.mkdir(INPUT_DIR, { recursive: true });
  const outTemplate = path.join(INPUT_DIR, `${jobId}.%(ext)s`);
  const finalPath = path.join(INPUT_DIR, `${jobId}.mp4`);

  const meta = await prepareSource(url, hooks);

  const durationLabel = meta.duration ? ` (~${formatDuration(meta.duration)})` : '';
  await hooks.onProgress?.({
    percent: 8,
    step: meta.title
      ? `Downloading “${truncate(meta.title, 42)}”${durationLabel}…`
      : `Downloading video${durationLabel}…`,
  });

  const quality = normalizeQuality(hooks.quality, 1080);
  const wantHd = quality >= 720;
  const args = [
    ...ytDlpBaseArgs({ hd: wantHd, fast: !wantHd }),
    '--newline',
    '-f',
    wantHd
      ? `bv*[height<=${quality}][height>=720][ext=mp4]+ba[ext=m4a]/bv*[height<=${quality}][height>=720]+ba/bv*[height<=${quality}]+ba/best`
      : `bv*[vcodec^=avc1][height<=${quality}]+ba[ext=m4a]/bv*[height<=${quality}][ext=mp4]+ba[ext=m4a]/b[height<=${quality}][ext=mp4]/best[height<=${quality}]/best`,
    '-S',
    `res:${quality},fps,br`,
    '--merge-output-format',
    'mp4',
    '-o',
    outTemplate,
    '--',
    url,
  ];

  let lastReported = 8;
  const result = await run('yt-dlp', args, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    onStderr: async (chunk) => {
      const pct = parseYtDlpPercent(chunk);
      if (pct == null) return;
      const mapped = Math.min(24, Math.max(8, 8 + Math.round(pct * 0.16)));
      if (mapped <= lastReported) return;
      lastReported = mapped;
      await hooks.onProgress?.({
        percent: mapped,
        step: `Downloading video… ${Math.round(pct)}%${durationLabel}`,
      });
    },
  });

  if (result.code !== 0) throwYtDlpError(result);

  try {
    await fs.access(finalPath);
    return finalPath;
  } catch {
    const files = await fs.readdir(INPUT_DIR);
    const match = files.find((f) => f.startsWith(jobId + '.') && !f.endsWith('.part'));
    if (!match) throw new Error('Download finished but no output file was found.');
    const found = path.join(INPUT_DIR, match);
    if (found !== finalPath) {
      if (!match.endsWith('.mp4')) {
        if (!(await hasBinary('ffmpeg'))) {
          throw new Error('ffmpeg is required to remux downloaded media to mp4.');
        }
        const remux = await run('ffmpeg', ['-y', '-i', found, '-c', 'copy', finalPath], {
          timeoutMs: 10 * 60 * 1000,
        });
        if (remux.code !== 0) {
          throw new Error(`Failed to remux to mp4: ${truncate(remux.stderr)}`);
        }
        await fs.unlink(found).catch(() => {});
        return finalPath;
      }
      await fs.rename(found, finalPath);
    }
    return finalPath;
  }
}

/**
 * Lightweight metadata probe (no download).
 */
export async function probeVideo(url) {
  const args = [
    ...ytDlpBaseArgs({ fast: true }),
    '--no-warnings',
    '--print',
    '%(is_live)s\t%(live_status)s\t%(duration)s\t%(id)s\t%(channel)s\t%(uploader)s\t%(title)s',
    '--',
    url,
  ];
  const result = await run('yt-dlp', args, { timeoutMs: 45 * 1000 });
  if (result.code !== 0) {
    throwYtDlpError(result);
  }

  const line = (result.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (!line) throw new Error('Could not read video info from YouTube.');

  const parts = line.split('\t');
  const isLiveRaw = parts[0];
  const liveStatus = parts[1];
  const durationRaw = parts[2];
  const videoId = parts[3] && parts[3] !== 'NA' ? parts[3] : null;
  const channel = parts[4] && parts[4] !== 'NA' ? parts[4] : null;
  const uploader = parts[5] && parts[5] !== 'NA' ? parts[5] : null;
  const title = parts.slice(6).join('\t').trim() || null;
  const isLiveFlag = String(isLiveRaw).toLowerCase() === 'true';
  const status = String(liveStatus || '').toLowerCase();
  const duration =
    durationRaw && durationRaw !== 'NA' && durationRaw !== 'None'
      ? Number(durationRaw)
      : null;

  return {
    isLive: isLiveFlag || status === 'is_live',
    liveStatus: status,
    duration: Number.isFinite(duration) ? duration : null,
    title,
    videoId,
    channel: channel || uploader || null,
  };
}

function throwYtDlpError(result) {
  const raw = `${result.stderr}\n${result.stdout}`;
  const combined = raw.toLowerCase();
  if (
    combined.includes("confirm you're not a bot") ||
    combined.includes('confirm you’re not a bot') ||
    combined.includes('sign in to confirm') ||
    combined.includes('cookies-from-browser') ||
    combined.includes('use --cookies')
  ) {
    throw new Error(
      'YouTube blocked the download (bot check). LocalClip now uses your browser cookies automatically — make sure you are logged into YouTube in Chrome, then retry. Or export cookies to localclip/data/youtube.cookies.txt (see README).'
    );
  }
  if (combined.includes('secretstorage')) {
    throw new Error(
      'Chrome cookie decrypt failed. In localclip/server run: source .venv/bin/activate && pip install secretstorage yt-dlp'
    );
  }
  if (combined.includes('private') || combined.includes('login required')) {
    throw new Error('This video is private or requires login. Use a public YouTube URL.');
  }
  if (combined.includes('unavailable') || combined.includes('not available')) {
    throw new Error('This video is unavailable. Check the URL and try again.');
  }
  if (combined.includes('video unavailable')) {
    throw new Error('Video unavailable. It may have been removed or restricted.');
  }
  if (combined.includes('live event will begin') || combined.includes('is live')) {
    throw new Error('Live streams are not supported. Use a finished public YouTube video.');
  }
  throw new Error(
    `yt-dlp failed (exit ${result.code}): ${truncate(result.stderr || result.stdout)}`
  );
}

function parseYtDlpPercent(chunk) {
  const m = String(chunk).match(/\[download\]\s+(\d{1,3}(?:\.\d+)?)%/);
  if (!m) return null;
  return Math.min(100, Math.max(0, Number(m[1])));
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function truncate(s, n = 400) {
  const t = (s || '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}
