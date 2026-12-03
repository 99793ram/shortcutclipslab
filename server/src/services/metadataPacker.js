/**
 * Local viral + copyright metadata pack for each clip.
 * Heuristic only — no paid APIs.
 * Title / caption / hook are forced to Latin script so Copy fields stay English-friendly
 * even if the underlying transcript is Devanagari.
 */

import { looksLikeDevanagari } from '../utils/language.js';

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'is', 'are',
  'was', 'were', 'it', 'this', 'that', 'with', 'you', 'i', 'we', 'they', 'he', 'she',
  'my', 'your', 'our', 'me', 'him', 'her', 'at', 'as', 'be', 'by', 'from', 'so',
  'just', 'like', 'really', 'very', 'gonna', 'gotta', 'um', 'uh', 'oh', 'yeah',
]);

const MUSIC_HINTS = [
  'official audio', 'official music', 'lyrics', 'karaoke', 'soundtrack',
  'music video', 'mv ', ' song', 'album', 'spotify', 'apple music',
];

const RISK_HIGH = [
  'official music video', 'full movie', 'watch online free', 'copyrighted',
];

/**
 * @param {object} args
 * @param {object} args.moment
 * @param {object} args.transcript
 * @param {string} args.sourceUrl
 * @param {object} [args.source]
 * @param {string} [args.layout]
 * @param {string} [args.platform]
 */
export function buildClipMetadata({
  moment,
  transcript,
  sourceUrl,
  source = {},
  layout = 'fill',
  platform = 'youtube_shorts',
}) {
  const duration = Math.max(0, Number(moment.end || 0) - Number(moment.start || 0));
  const rawClipText = sliceTranscriptText(transcript, moment.start, moment.end);
  const clipText = toLatinPackaging(rawClipText);
  const hook = toLatinPackaging(
    cleanLine(moment.hook || firstSentence(rawClipText) || 'Highlight moment')
  );
  const title = makeTitle(hook, clipText);
  const channelName = cleanLine(source.channel) || cleanLine(source.title) || 'the original channel';
  const caption = makeCaption(hook, clipText, channelName, sourceUrl);
  const description = makeDescription(hook, clipText, source, sourceUrl, channelName);
  const hashtags = makeHashtags(clipText, source, platform);
  const thumbnailText = makeThumbnailText(hook);
  const cta = `Checkout this channel (${channelName})`;

  const musicDetected = detectMusic(clipText, source);
  const copyrightRisk = estimateCopyrightRisk({
    source,
    musicDetected,
    duration,
    clipText,
  });
  const attribution = makeAttribution(source, sourceUrl, channelName);

  return {
    title,
    hook,
    description,
    caption,
    hashtags,
    thumbnail_text: thumbnailText,
    cta,
    platform,
    duration: Math.round(duration * 10) / 10,
    score: moment.score ?? null,
    start: moment.start,
    end: moment.end,
    layout,
    source_url: sourceUrl || null,
    source_title: source.title || null,
    source_channel: source.channel || null,
    source_video_id: source.videoId || extractYoutubeId(sourceUrl),
    license: 'unknown',
    music_detected: musicDetected,
    copyright_risk: copyrightRisk,
    attribution,
    rights_notes:
      copyrightRisk === 'high'
        ? 'High risk clip — review music/movie rights before uploading.'
        : copyrightRisk === 'medium'
          ? 'Transformed short-form clip; still verify music and original creator rights before monetizing.'
          : 'Short transformative clip candidate; keep attribution and avoid copyrighted music beds.',
  };
}

/**
 * Attach metadata packs onto rendered clips.
 */
export function attachMetadataToClips(clips, { transcript, sourceUrl, source, mode = 'shorts' }) {
  const platform = mode === 'highlights' ? 'youtube' : 'youtube_shorts';
  return (clips || []).map((clip) => {
    const pack = buildClipMetadata({
      moment: clip,
      transcript,
      sourceUrl,
      source,
      layout: clip.layout || (mode === 'highlights' ? 'landscape' : 'fill'),
      platform,
    });
    return {
      ...clip,
      ...pack,
      mode: clip.mode || mode,
      // Prefer latinized packaging hook over raw transcript hook
      hook: pack.hook || clip.hook,
      title: pack.title || clip.title,
      caption: pack.caption || clip.caption,
      meta: pack,
    };
  });
}

function sliceTranscriptText(transcript, start, end) {
  return (transcript?.segments || [])
    .filter((s) => s.end > start && s.start < end)
    .map((s) => String(s.text || '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeTitle(hook, clipText) {
  const base = cleanLine(hook) || firstSentence(clipText) || 'Must-watch Short';
  return clampChars(base.replace(/[.?!]+$/g, ''), 70);
}

function makeCaption(hook, clipText, channelName, sourceUrl) {
  const second = firstSentence(clipText);
  const credit = `Checkout this channel (${channelName})`;
  let body = '';
  if (second && !similar(second, hook)) {
    body = `${hook} — ${second}`;
  } else {
    body = hook || second || 'Watch till the end';
  }
  // Keep caption short for Shorts; always end with channel credit
  return clampChars(`${clampChars(body, 70)} | ${credit}`, 150);
}

function makeDescription(hook, clipText, source, sourceUrl, channelName) {
  const who = channelName || 'the original channel';
  const link = sourceUrl || (source?.videoId ? `https://www.youtube.com/watch?v=${source.videoId}` : '');
  const bits = [
    hook || firstSentence(clipText) || 'Highlight clip',
    '',
    `Checkout this channel (${who})`,
    'All credit goes to the original creator / channel.',
    link ? `Full video: ${link}` : null,
    source?.title ? `Original title: ${source.title}` : null,
    '',
    'Fair-use style highlight/commentary clip. Not the original upload — please support the original channel.',
  ].filter((line) => line !== null);
  return bits.join('\n');
}

function makeHashtags(clipText, source, platform) {
  const tags = new Set(['#viral']);
  if (platform === 'youtube_shorts') {
    tags.add('#shorts');
    tags.add('#fyp');
    tags.add('#youtubeshorts');
  } else if (platform === 'youtube') {
    tags.add('#highlights');
    tags.add('#clip');
    tags.add('#youtube');
  }
  if (platform === 'tiktok') tags.add('#tiktok');
  if (platform === 'reels') tags.add('#reels');

  const keywords = extractKeywords(clipText, 4);
  for (const kw of keywords) {
    tags.add(`#${kw}`);
  }

  const channel = String(source.channel || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  if (channel && channel.length >= 3 && channel.length <= 24) {
    tags.add(`#${channel}`);
  }

  return Array.from(tags).slice(0, 8);
}

function makeThumbnailText(hook) {
  const words = String(hook || '')
    .replace(/[^\w\s']/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5);
  return words.join(' ').toUpperCase() || 'WATCH THIS';
}

function makeAttribution(source, sourceUrl, channelName) {
  const who = channelName || source.channel || source.title || 'original creator';
  const link = sourceUrl || (source.videoId ? `https://www.youtube.com/watch?v=${source.videoId}` : '');
  return [
    `Checkout this channel (${who}).`,
    'Credit / rights belong to the original channel.',
    link ? `Source: ${link}` : null,
    'This is a short highlight/commentary clip — verify rights before monetizing.',
  ]
    .filter(Boolean)
    .join(' ');
}

function detectMusic(clipText, source) {
  const blob = `${clipText} ${source.title || ''} ${source.channel || ''}`.toLowerCase();
  if (MUSIC_HINTS.some((h) => blob.includes(h))) return 'yes';
  // Without audio classifier we cannot be sure
  return 'unknown';
}

function estimateCopyrightRisk({ source, musicDetected, duration, clipText }) {
  const blob = `${source.title || ''} ${source.channel || ''} ${clipText || ''}`.toLowerCase();
  if (musicDetected === 'yes' || RISK_HIGH.some((h) => blob.includes(h))) return 'high';
  if (duration >= 45 || /movie|episode|concert|live set/i.test(blob)) return 'medium';
  if (/gameplay|reaction|review|tutorial|podcast|stream/i.test(blob)) return 'low';
  return 'medium';
}

function extractKeywords(text, limit = 4) {
  const counts = new Map();
  for (const raw of String(text || '').toLowerCase().match(/[a-z][a-z0-9']+/g) || []) {
    if (raw.length < 4 || STOP.has(raw)) continue;
    counts.set(raw, (counts.get(raw) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([w]) => w.replace(/'/g, ''));
}

function extractYoutubeId(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.split('/').filter(Boolean)[0] || null;
    if (u.searchParams.get('v')) return u.searchParams.get('v');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'live' || parts[0] === 'shorts') return parts[1] || null;
  } catch {
    return null;
  }
  return null;
}

function firstSentence(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  return cleanLine(t.split(/(?<=[.!?])\s+/)[0] || t);
}

function cleanLine(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** Prefer Latin/English packaging text for title, caption, hook, etc. */
function toLatinPackaging(text) {
  const t = cleanLine(text);
  if (!t) return t;
  if (!looksLikeDevanagari(t)) return t;
  return romanizeDevanagari(t);
}

/**
 * Lightweight Devanagari → Latin (approx. phonetic).
 * Enough to keep Copy fields readable in English UI without a translation API.
 */
function romanizeDevanagari(input) {
  const vowels = {
    'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo',
    'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au',
    'ॅ': 'e', 'ॉ': 'o',
  };
  const matras = {
    'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
    'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au',
    'ॅ': 'e', 'ॉ': 'o',
  };
  const consonants = {
    'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng',
    'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'ny',
    'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
    'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
    'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
    'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v',
    'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
    'क्ष': 'ksh', 'त्र': 'tr', 'ज्ञ': 'gy',
    'क़': 'q', 'ख़': 'kh', 'ग़': 'g', 'ज़': 'z', 'ड़': 'd', 'ढ़': 'dh', 'फ़': 'f', 'य़': 'y',
  };
  const signs = {
    'ं': 'n', 'ँ': 'n', 'ः': 'h', '्': '', '़': '', 'ॐ': 'om',
    '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
    '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
  };

  let out = '';
  const s = String(input);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    // Normalize consonant + nukta (ज़ → z, फ़ → f, etc.)
    const nuktaNext = s[i + 1] === '़';
    const base = nuktaNext ? nuktaConsonant(ch) || ch : ch;
    if (nuktaNext && nuktaConsonant(ch)) i += 1;
    const next = s[i + 1];

    if (consonants[base]) {
      out += consonants[base];
      if (matras[next]) {
        out += matras[next];
        i += 1;
      } else if (next === '्') {
        // virama — no inherent vowel; consume virama
        i += 1;
      } else if (signs[next]) {
        // anusvara etc. — keep inherent a then sign on next loop
        out += 'a';
      } else if (consonants[next] || vowels[next]) {
        out += 'a';
      } else if (!next || /[\s.,!?;:'"()\-]/.test(next) || !/[\u0900-\u097F]/.test(next || '')) {
        // Word end / Latin boundary: Hindi schwa deletion (thinka → think)
      }
      continue;
    }
    if (vowels[base]) {
      out += vowels[base];
      continue;
    }
    if (matras[base]) {
      out += matras[base];
      continue;
    }
    if (signs[base] !== undefined) {
      out += signs[base];
      continue;
    }
    out += base;
  }

  return out.replace(/\s+/g, ' ').trim();
}

function nuktaConsonant(ch) {
  return (
    {
      क: 'क़',
      ख: 'ख़',
      ग: 'ग़',
      ज: 'ज़',
      ड: 'ड़',
      ढ: 'ढ़',
      फ: 'फ़',
      य: 'य़',
    }[ch] || null
  );
}

function clampChars(s, n) {
  const t = cleanLine(s);
  if (t.length <= n) return t;
  return `${t.slice(0, n - 1).trim()}…`;
}

function similar(a, b) {
  const x = cleanLine(a).toLowerCase();
  const y = cleanLine(b).toLowerCase();
  if (!x || !y) return false;
  return x.includes(y.slice(0, Math.min(24, y.length))) || y.includes(x.slice(0, Math.min(24, x.length)));
}
