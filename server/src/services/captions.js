import fs from 'fs/promises';
import path from 'path';
import { run, hasBinary } from '../utils/exec.js';
import { ytDlpBaseArgs } from '../utils/binaries.js';
import { captionLangPrefs, resolveLanguage, ytSubLangsArg } from '../utils/language.js';
import { TRANSCRIPTS_DIR } from './jobStore.js';

/**
 * Try to build a transcript from YouTube auto/manual captions (no Whisper).
 * Prefers the job language (English when subtitles are off; Hindi when on)
 * so burned-in subs can match speech, while off-mode packaging stays English.
 *
 * @param {string} url
 * @param {string} jobId
 * @param {{ duration?: number|null, language?: string|null }} [meta]
 * @returns {Promise<{ transcriptPath: string, transcript: object, source: string }|null>}
 */
export async function fetchYoutubeCaptions(url, jobId, meta = {}) {
  if (!(await hasBinary('yt-dlp'))) return null;

  await fs.mkdir(TRANSCRIPTS_DIR, { recursive: true });
  const transcriptPath = path.join(TRANSCRIPTS_DIR, `${jobId}.json`);
  const outBase = path.join(TRANSCRIPTS_DIR, `${jobId}_subs`);
  const language = resolveLanguage(meta.language);

  const args = [
    ...ytDlpBaseArgs(),
    '--no-playlist',
    '--skip-download',
    '--write-auto-sub',
    '--write-sub',
    '--sub-langs',
    ytSubLangsArg(language),
    '--sub-format',
    'vtt/best',
    '--convert-subs',
    'vtt',
    '-o',
    `${outBase}.%(ext)s`,
    '--',
    url,
  ];

  const result = await run('yt-dlp', args, { timeoutMs: 120 * 1000 });
  if (result.code !== 0) {
    console.warn('[captions] yt-dlp sub download failed:', (result.stderr || '').slice(0, 240));
    const fromDump = await fetchCaptionsViaInfoJson(url, language);
    return await persistCaptionTranscript(transcriptPath, meta, fromDump, language);
  }

  const files = await fs.readdir(TRANSCRIPTS_DIR);
  const vttCandidates = files.filter(
    (f) => f.startsWith(`${jobId}_subs`) && f.endsWith('.vtt') && !f.includes('live_chat')
  );
  const vttName = pickPreferredVtt(vttCandidates, language);
  if (!vttName) {
    const fromDump = await fetchCaptionsViaInfoJson(url, language);
    return await persistCaptionTranscript(transcriptPath, meta, fromDump, language);
  }

  const vttPath = path.join(TRANSCRIPTS_DIR, vttName);
  const vtt = await fs.readFile(vttPath, 'utf8');
  const segments = parseVtt(vtt);
  // Clean leftover subtitle sidecars for this job
  await Promise.all(
    vttCandidates.map((f) => fs.unlink(path.join(TRANSCRIPTS_DIR, f)).catch(() => {}))
  );

  if (!segments.length) return null;

  const duration =
    meta.duration ||
    (segments.length ? segments[segments.length - 1].end : 0);

  const detectedLang = languageFromFilename(vttName) || language || 'hi';
  // If we want Hindi but only got English (auto-translate), skip so Whisper can do Hindi.
  if (shouldRejectCaptionLanguage(detectedLang, language, segments)) {
    console.warn(
      `[captions] got ${detectedLang} captions but need ${language || 'hi'} — falling back to Whisper`
    );
    return null;
  }
  const transcript = {
    language: detectedLang,
    duration,
    segments,
    source: 'youtube_captions',
  };
  await fs.writeFile(transcriptPath, JSON.stringify(transcript, null, 2), 'utf8');
  return { transcriptPath, transcript, source: 'youtube_captions' };
}

function shouldRejectCaptionLanguage(detectedLang, wanted, segments) {
  const want = (wanted || 'hi').toLowerCase();
  if (!want.startsWith('hi')) return false;
  const got = String(detectedLang || '').toLowerCase();
  if (got.startsWith('hi')) return false;
  // Filename said English — reject
  if (got.startsWith('en')) return true;
  // No clear lang tag: reject if text looks Latin-only (English auto-translate)
  const sample = (segments || [])
    .slice(0, 8)
    .map((s) => s.text || '')
    .join(' ');
  const hasDevanagari = /[\u0900-\u097F]/.test(sample);
  const hasLatin = /[A-Za-z]{3,}/.test(sample);
  return !hasDevanagari && hasLatin;
}

async function persistCaptionTranscript(transcriptPath, meta, fromDump, language) {
  if (!fromDump?.segments?.length) return null;
  const detectedLang = fromDump.language || language || 'hi';
  if (shouldRejectCaptionLanguage(detectedLang, language, fromDump.segments)) {
    console.warn(
      `[captions] got ${detectedLang} captions but need ${language || 'hi'} — falling back to Whisper`
    );
    return null;
  }
  const transcript = {
    language: detectedLang,
    duration: meta.duration || fromDump.duration || 0,
    segments: fromDump.segments,
    source: 'youtube_captions',
  };
  await fs.writeFile(transcriptPath, JSON.stringify(transcript, null, 2), 'utf8');
  return { transcriptPath, transcript, source: 'youtube_captions' };
}

function pickPreferredVtt(names, primary) {
  if (!names?.length) return null;
  const prefs = captionLangPrefs(primary);
  for (const code of prefs) {
    const needle = `.${code.replace(/^a\./, '')}.`;
    const hit = names.find((n) => n.toLowerCase().includes(needle.toLowerCase()));
    if (hit) return hit;
  }
  // e.g. job_subs.hi.vtt or job_subs.en.vtt
  for (const code of prefs) {
    const base = code.replace(/^a\./, '').toLowerCase();
    const hit = names.find((n) => {
      const lower = n.toLowerCase();
      return lower.includes(`.${base}.`) || lower.endsWith(`.${base}.vtt`);
    });
    if (hit) return hit;
  }
  return names[0];
}

function languageFromFilename(name) {
  const m = String(name).match(/\.([a-z]{2}(?:-[A-Za-z]+)?)\.vtt$/i);
  return m ? m[1].toLowerCase() : null;
}

async function fetchCaptionsViaInfoJson(url, primary) {
  const result = await run(
    'yt-dlp',
    [...ytDlpBaseArgs(), '--no-playlist', '--no-warnings', '-J', '--', url],
    { timeoutMs: 90 * 1000 }
  );
  if (result.code !== 0) return null;

  let info;
  try {
    info = JSON.parse(result.stdout);
  } catch {
    return null;
  }

  const preferred = captionLangPrefs(primary);
  const pools = [info.subtitles || {}, info.automatic_captions || {}];

  let chosenUrl = null;
  let language = resolveLanguage(primary) || 'hi';
  for (const lang of preferred) {
    for (const pool of pools) {
      const entries = pool[lang];
      if (!Array.isArray(entries) || !entries.length) continue;
      const json3 = entries.find((e) => e.ext === 'json3') || entries[0];
      if (json3?.url) {
        chosenUrl = json3.url;
        language = lang.replace(/^a\./, '');
        break;
      }
    }
    if (chosenUrl) break;
  }

  // Any language fallback
  if (!chosenUrl) {
    for (const pool of pools) {
      for (const [lang, entries] of Object.entries(pool)) {
        if (lang === 'live_chat' || !Array.isArray(entries) || !entries.length) continue;
        const json3 = entries.find((e) => e.ext === 'json3') || entries[0];
        if (json3?.url) {
          chosenUrl = json3.url;
          language = lang.replace(/^a\./, '');
          break;
        }
      }
      if (chosenUrl) break;
    }
  }

  if (!chosenUrl) return null;

  try {
    const res = await fetch(chosenUrl);
    if (!res.ok) return null;
    const text = await res.text();
    if (text.trim().startsWith('{')) {
      const data = JSON.parse(text);
      return {
        language,
        duration: Number(info.duration) || 0,
        segments: parseJson3(data),
      };
    }
    return {
      language,
      duration: Number(info.duration) || 0,
      segments: parseVtt(text),
    };
  } catch (err) {
    console.warn('[captions] caption URL fetch failed:', err.message);
    return null;
  }
}

function parseJson3(data) {
  const events = data?.events || [];
  const segments = [];
  for (const ev of events) {
    if (!ev?.segs || ev.tStartMs == null) continue;
    const text = ev.segs
      .map((s) => s.utf8 || '')
      .join('')
      .replace(/\n+/g, ' ')
      .trim();
    if (!text || text === '\n') continue;
    const start = ev.tStartMs / 1000;
    const end = (ev.tStartMs + (ev.dDurationMs || 2000)) / 1000;
    segments.push({
      start: round3(start),
      end: round3(Math.max(start + 0.2, end)),
      text,
    });
  }
  return mergeShortSegments(segments);
}

function parseVtt(vtt) {
  const lines = String(vtt || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const segments = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    i += 1;
    if (!line || line.startsWith('WEBVTT') || line.startsWith('NOTE') || line.startsWith('Kind:') || line.startsWith('Language:')) {
      continue;
    }
    const timeMatch = line.match(
      /(\d{2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})\s+-->\s+(\d{2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})/
    );
    if (!timeMatch) continue;
    const start = vttTimeToSec(timeMatch[1]);
    const end = vttTimeToSec(timeMatch[2]);
    const textLines = [];
    while (i < lines.length && lines[i].trim()) {
      textLines.push(lines[i].trim());
      i += 1;
    }
    const text = textLines
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    segments.push({ start: round3(start), end: round3(Math.max(start + 0.2, end)), text });
  }
  return mergeShortSegments(segments);
}

function mergeShortSegments(segments) {
  if (!segments.length) return [];
  const out = [];
  let cur = { ...segments[0] };
  for (let i = 1; i < segments.length; i++) {
    const s = segments[i];
    const gap = s.start - cur.end;
    const sameish = s.text === cur.text;
    if (sameish || (gap < 0.35 && cur.text.length < 80)) {
      cur.end = Math.max(cur.end, s.end);
      if (!sameish && s.text && !cur.text.includes(s.text)) {
        cur.text = `${cur.text} ${s.text}`.replace(/\s+/g, ' ').trim();
      }
    } else {
      out.push(cur);
      cur = { ...s };
    }
  }
  out.push(cur);
  return out;
}

function vttTimeToSec(t) {
  const parts = t.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(t) || 0;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}
