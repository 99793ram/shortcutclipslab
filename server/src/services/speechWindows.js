import { run, hasBinary } from '../utils/exec.js';

/**
 * Find dense speech windows using FFmpeg silencedetect (no Whisper).
 * Fast fallback when YouTube captions are missing / rate-limited.
 *
 * @param {string} audioPath
 * @param {{ minSeconds?: number, maxSeconds?: number, maxClips?: number }} options
 * @returns {Promise<Array<{ start: number, end: number, score: number, hook: string }>>}
 */
export async function findSpeechMoments(audioPath, options = {}) {
  if (!(await hasBinary('ffmpeg'))) {
    throw new Error('ffmpeg is required for fast speech-window detection.');
  }

  const minSeconds = Math.max(5, Number(options.minSeconds) || 60);
  const maxSeconds = Math.max(minSeconds, Number(options.maxSeconds) || 90);
  const maxClips = Math.max(1, Math.min(10, Number(options.maxClips) || 1));

  const result = await run(
    'ffmpeg',
    ['-hide_banner', '-i', audioPath, '-af', 'silencedetect=noise=-35dB:d=0.4', '-f', 'null', '-'],
    { timeoutMs: 10 * 60 * 1000 }
  );

  // silencedetect logs to stderr
  const duration = parseDuration(result.stderr) || estimateDurationFromSilences(result.stderr);
  const silences = parseSilences(result.stderr, duration);
  const speech = invertToSpeech(silences, duration);

  if (!speech.length || duration < minSeconds) {
    // Fallback: take from start
    return [
      {
        start: 0,
        end: Math.min(duration || maxSeconds, maxSeconds),
        score: 50,
        hook: 'Highlight moment',
      },
    ].slice(0, maxClips);
  }

  // Prefer mid/late windows for long VODs (intros are often weaker).
  const targetLen = Math.min(maxSeconds, Math.max(minSeconds, (minSeconds + maxSeconds) / 2));
  const step = Math.max(5, Math.min(20, targetLen / 3));
  const candidates = [];

  for (const span of speech) {
    const spanLen = span.end - span.start;
    if (spanLen < minSeconds * 0.5) continue;

    for (let start = span.start; start + minSeconds <= span.end + 0.05; start += step) {
      const end = Math.min(span.end, start + targetLen);
      if (end - start < minSeconds - 0.05) continue;
      const coverage = speechCoverage(speech, start, end) / Math.max(0.1, end - start);
      // Slight preference away from the very beginning
      const lateBonus = Math.min(15, (start / Math.max(1, duration)) * 20);
      const score = Math.round(
        Math.min(100, 35 + coverage * 50 + lateBonus + Math.min(10, spanLen / 60))
      );
      candidates.push({
        start: round1(start),
        end: round1(end),
        score,
        hook: 'Highlight moment',
      });
    }
  }

  if (!candidates.length) {
    // Pick longest speech span centered window
    const longest = [...speech].sort((a, b) => b.end - b.start - (a.end - a.start))[0];
    const mid = (longest.start + longest.end) / 2;
    const half = Math.min(maxSeconds, Math.max(minSeconds, longest.end - longest.start)) / 2;
    let start = Math.max(0, mid - half);
    let end = Math.min(duration, start + Math.max(minSeconds, Math.min(maxSeconds, half * 2)));
    if (end - start < minSeconds) end = Math.min(duration, start + minSeconds);
    return [{ start: round1(start), end: round1(end), score: 60, hook: 'Highlight moment' }];
  }

  candidates.sort((a, b) => b.score - a.score || a.start - b.start);
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= maxClips) break;
    if (selected.some((s) => rangesOverlap(s.start, s.end, c.start, c.end, 2))) continue;
    selected.push(c);
  }
  selected.sort((a, b) => a.start - b.start);
  return selected.map((m, i) => ({
    ...m,
    hook: selected.length === 1 ? 'Highlight moment' : `Highlight ${i + 1}`,
  }));
}

/**
 * Transcribe only a short media segment for captions (after window pick).
 */
export async function whisperShortSegment(transcribeFn, mediaPath, jobId, model = 'tiny') {
  return transcribeFn(mediaPath, `${jobId}_segcap`, { model, fast: true });
}

function parseDuration(stderr) {
  const m = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function parseSilences(stderr, duration) {
  const lines = String(stderr).split(/\r?\n/);
  const silences = [];
  let current = null;
  for (const line of lines) {
    const start = line.match(/silence_start:\s*([0-9.]+)/);
    if (start) {
      current = { start: Number(start[1]), end: null };
      continue;
    }
    const end = line.match(/silence_end:\s*([0-9.]+)/);
    if (end && current) {
      current.end = Number(end[1]);
      silences.push(current);
      current = null;
    }
  }
  if (current) {
    current.end = duration || current.start;
    silences.push(current);
  }
  return silences;
}

function estimateDurationFromSilences(stderr) {
  const ends = [...String(stderr).matchAll(/silence_end:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  return ends.length ? Math.max(...ends) + 1 : 0;
}

function invertToSpeech(silences, duration) {
  const dur = duration || (silences.length ? silences[silences.length - 1].end : 0);
  if (!dur) return [];
  const speech = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start > cursor + 0.2) {
      speech.push({ start: cursor, end: s.start });
    }
    cursor = Math.max(cursor, s.end || s.start);
  }
  if (cursor < dur - 0.2) speech.push({ start: cursor, end: dur });
  return speech.filter((s) => s.end - s.start >= 0.5);
}

function speechCoverage(speech, start, end) {
  let total = 0;
  for (const s of speech) {
    const a = Math.max(s.start, start);
    const b = Math.min(s.end, end);
    if (b > a) total += b - a;
  }
  return total;
}

function rangesOverlap(a0, a1, b0, b1, pad = 0) {
  return a0 < b1 - pad && b0 < a1 - pad;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
