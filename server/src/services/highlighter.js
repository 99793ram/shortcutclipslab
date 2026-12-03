/**
 * Highlight selection for LocalClip.
 *
 * Default: heuristic scoring (no paid APIs).
 * Future: set USE_LLM_HIGHLIGHTER=true and implement selectHighlightsWithLlm().
 */

const EXCITEMENT = [
  'laugh',
  'crazy',
  'insane',
  'wait',
  'bro',
  'omg',
  'clutch',
  'fail',
  'story',
  'joke',
  'wow',
  'unbelievable',
  'shocking',
  'literally',
  'actually',
  'dude',
  'holy',
  'no way',
  'what',
  'hilarious',
  'epic',
  'wild',
];

const PENALTY_PHRASES = [
  'subscribe',
  'like and subscribe',
  'hit the bell',
  'follow me',
  'link in bio',
  'sponsor',
  'use code',
  'check out my',
  'comment below',
  'thanks for watching',
  'see you next',
];

const FILLER = new Set([
  'um',
  'uh',
  'uhm',
  'like',
  'you know',
  'i mean',
  'sort of',
  'kind of',
  'basically',
  'literally',
]);

/**
 * @param {object} transcript  { segments: [{start,end,text}] }
 * @param {{ maxClips?: number, minSeconds?: number, maxSeconds?: number }} options
 * @returns {Promise<Array<{ start: number, end: number, score: number, hook: string }>>}
 */
export async function selectHighlights(transcript, options = {}) {
  const useLlm = String(process.env.USE_LLM_HIGHLIGHTER || 'false').toLowerCase() === 'true';
  if (useLlm) {
    return selectHighlightsWithLlm(transcript, options);
  }
  return selectHighlightsHeuristic(transcript, options);
}

/**
 * Placeholder for a future Ollama / local LLM path.
 * Kept modular so prompting can live in prompts.md.
 */
async function selectHighlightsWithLlm(transcript, options) {
  // Fall back to heuristic until an LLM backend is wired.
  console.warn(
    '[highlighter] USE_LLM_HIGHLIGHTER=true but no LLM backend is configured; using heuristic.'
  );
  return selectHighlightsHeuristic(transcript, options);
}

/**
 * Heuristic window scoring (MVP).
 */
export function selectHighlightsHeuristic(transcript, options = {}) {
  const maxClips = clampInt(options.maxClips, 1, 20, 5);
  const minSeconds = clampNum(options.minSeconds, 5, 120, 20);
  const maxSeconds = clampNum(options.maxSeconds, minSeconds, 180, 40);

  const segments = (transcript?.segments || [])
    .map((s) => ({
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      text: String(s.text || '').trim(),
    }))
    .filter((s) => s.end > s.start && s.text.length > 0);

  if (segments.length === 0) {
    throw new Error('Transcript has no usable speech segments for highlight selection.');
  }

  const duration = Math.max(
    Number(transcript.duration) || 0,
    segments[segments.length - 1].end
  );

  const step = Math.max(2, Math.min(5, minSeconds / 4));
  const candidates = [];

  for (let start = 0; start + minSeconds <= duration + 0.01; start += step) {
    for (let len = minSeconds; len <= maxSeconds; len += Math.max(2, step)) {
      const end = Math.min(duration, start + len);
      if (end - start < minSeconds - 0.05) continue;

      const windowSegs = segments.filter((s) => s.end > start && s.start < end);
      if (windowSegs.length === 0) continue;

      const scored = scoreWindow(windowSegs, start, end);
      if (scored.score <= 0) continue;

      candidates.push({
        start: round1(start),
        end: round1(end),
        score: scored.score,
        hook: scored.hook,
      });
    }
  }

  if (candidates.length === 0) {
    // Fallback: take densest contiguous block of speech
    const fallback = buildFallbackWindows(segments, minSeconds, maxSeconds, maxClips);
    if (fallback.length === 0) {
      throw new Error('Could not find any highlight candidates in this video.');
    }
    return fallback;
  }

  // Prefer higher scores; break ties with earlier start
  candidates.sort((a, b) => b.score - a.score || a.start - b.start);

  const selected = [];
  for (const c of candidates) {
    if (selected.length >= maxClips) break;
    const overlaps = selected.some((s) => rangesOverlap(s.start, s.end, c.start, c.end, 1.5));
    if (overlaps) continue;
    selected.push(c);
  }

  selected.sort((a, b) => a.start - b.start);
  return selected.map((m, i) => ({
    ...m,
    score: Math.round(m.score),
    hook: m.hook || `Highlight ${i + 1}`,
  }));
}

function scoreWindow(segs, start, end) {
  const duration = Math.max(0.1, end - start);
  const text = segs.map((s) => s.text).join(' ');
  const lower = text.toLowerCase();
  const speechSeconds = segs.reduce((acc, s) => {
    const a = Math.max(s.start, start);
    const b = Math.min(s.end, end);
    return acc + Math.max(0, b - a);
  }, 0);
  const density = speechSeconds / duration;

  let score = 40;
  score += density * 35;

  let excitementHits = 0;
  for (const kw of EXCITEMENT) {
    if (lower.includes(kw)) excitementHits += 1;
  }
  score += Math.min(25, excitementHits * 4);

  // Question / answer patterns
  const questions = (text.match(/\?/g) || []).length;
  score += Math.min(12, questions * 4);
  if (/\b(why|how|what|who|when|where)\b/i.test(text) && questions > 0) {
    score += 5;
  }

  // Penalties
  for (const phrase of PENALTY_PHRASES) {
    if (lower.includes(phrase)) score -= 18;
  }

  const words = lower.split(/\s+/).filter(Boolean);
  const fillerCount = words.filter((w) => FILLER.has(w.replace(/[^a-z']/g, ''))).length;
  if (words.length > 0 && fillerCount / words.length > 0.25) {
    score -= 15;
  }

  // Silence / sparse speech
  if (density < 0.35) score -= 20;
  if (density < 0.2) score -= 20;

  // Very short text windows
  if (text.replace(/\s+/g, '').length < 40) score -= 10;

  const hook = makeHook(segs);
  return { score: Math.max(0, Math.min(100, score)), hook };
}

function makeHook(segs) {
  const joined = segs.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim();
  if (!joined) return 'Highlight moment';

  // Prefer a punchy early sentence / clause
  const sentence = joined.split(/(?<=[.!?])\s+/)[0] || joined;
  const clipped = sentence.length > 72 ? `${sentence.slice(0, 69).trim()}…` : sentence;
  return clipped;
}

function buildFallbackWindows(segments, minSeconds, maxSeconds, maxClips) {
  const out = [];
  let i = 0;
  while (i < segments.length && out.length < maxClips) {
    const start = segments[i].start;
    let end = segments[i].end;
    let j = i;
    while (j + 1 < segments.length && end - start < maxSeconds) {
      j += 1;
      end = segments[j].end;
      if (end - start >= minSeconds && end - start <= maxSeconds) break;
    }
    if (end - start < minSeconds) {
      end = start + minSeconds;
    }
    if (end - start > maxSeconds) {
      end = start + maxSeconds;
    }
    const windowSegs = segments.filter((s) => s.end > start && s.start < end);
    const scored = scoreWindow(windowSegs, start, end);
    out.push({
      start: round1(start),
      end: round1(end),
      score: Math.round(Math.max(35, scored.score)),
      hook: scored.hook,
    });
    // advance past this window
    while (i < segments.length && segments[i].start < end) i += 1;
    if (i === j) i += 1;
  }
  return out;
}

function rangesOverlap(a0, a1, b0, b1, pad = 0) {
  return a0 < b1 - pad && b0 < a1 - pad;
}

function clampInt(v, min, max, fallback) {
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
