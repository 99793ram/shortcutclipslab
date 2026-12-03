/**
 * Default speech/caption language for LocalClip.
 * Hindi is the default when burned-in subtitles are ON (Devanagari match).
 * When subtitles are OFF, English is preferred so title/caption packaging is Latin/English.
 * Override with job options.language or LOCALCLIP_LANGUAGE / WHISPER_LANGUAGE (e.g. en, auto).
 */
export function resolveLanguage(override) {
  const raw = String(
    override || process.env.LOCALCLIP_LANGUAGE || process.env.WHISPER_LANGUAGE || 'hi'
  )
    .trim()
    .toLowerCase();
  if (!raw || raw === 'auto' || raw === 'detect') return null;
  // Normalize common aliases
  if (raw === 'hindi' || raw === 'hin') return 'hi';
  if (raw === 'english') return 'en';
  return raw.slice(0, 8);
}

/**
 * Pick caption/Whisper language for a job.
 * - Explicit options.language / env always wins via resolveLanguage when provided.
 * - Subtitles OFF → English (title + caption copy fields stay English).
 * - Subtitles ON → Hindi default (burned captions match Hindi speech).
 *
 * @param {{ language?: string|null, subtitles?: boolean }} [options]
 * @returns {string|null}
 */
export function resolveJobLanguage(options = {}) {
  const explicit =
    typeof options.language === 'string' && options.language.trim()
      ? options.language.trim()
      : null;
  if (explicit) return resolveLanguage(explicit);

  // No explicit language: tie default to subtitle mode.
  if (options.subtitles === true) {
    return resolveLanguage(null); // env or hi
  }
  // Subtitles off → English packaging (ignore hi env default for this path)
  const envLang = String(
    process.env.LOCALCLIP_LANGUAGE || process.env.WHISPER_LANGUAGE || ''
  )
    .trim()
    .toLowerCase();
  if (envLang && envLang !== 'hi' && envLang !== 'hindi' && envLang !== 'hin') {
    return resolveLanguage(envLang);
  }
  return 'en';
}

/** yt-dlp / YouTube caption language preference order for a primary language. */
export function captionLangPrefs(primary) {
  const lang = resolveLanguage(primary) || 'hi';
  const byLang = {
    hi: ['hi', 'hi-IN', 'hin', 'a.hi'],
    en: ['en', 'en-US', 'en-GB', 'a.en'],
  };
  const primaryList = byLang[lang] || [lang, `a.${lang}`];
  const secondary =
    lang === 'hi'
      ? byLang.en
      : lang === 'en'
        ? byLang.hi
        : [...(byLang.hi || []), ...(byLang.en || [])];
  // Prefer original/manual-ish codes first, keep unique
  const seen = new Set();
  const out = [];
  for (const code of [...primaryList, ...secondary]) {
    if (seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

/** yt-dlp --sub-langs value preferring primary, then English fallback. */
export function ytSubLangsArg(primary) {
  const prefs = captionLangPrefs(primary);
  // Expand each code to code.* pattern for regional variants
  const parts = [];
  for (const code of prefs) {
    if (code.startsWith('a.')) {
      parts.push(code);
      continue;
    }
    parts.push(`${code}.*`, code);
  }
  return [...new Set(parts)].join(',');
}

export function looksLikeDevanagari(text) {
  return /[\u0900-\u097F]/.test(String(text || ''));
}

export function transcriptNeedsDevanagariFont(transcript) {
  const lang = String(transcript?.language || '').toLowerCase();
  if (lang.startsWith('hi') || lang === 'hin') return true;
  const sample = (transcript?.segments || [])
    .slice(0, 12)
    .map((s) => s.text || '')
    .join(' ');
  return looksLikeDevanagari(sample);
}
