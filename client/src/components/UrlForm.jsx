import { useEffect, useState } from 'react';

const MODE_PRESETS = {
  shorts: {
    maxClips: 5,
    minSeconds: 20,
    maxSeconds: 40,
    maxClipsLimit: 10,
    minSecondsLimit: 5,
    maxSecondsLimit: 180, // YouTube Shorts current max
  },
  highlights: {
    maxClips: 1,
    minSeconds: 60,
    maxSeconds: 900,
    maxClipsLimit: 3,
    minSecondsLimit: 60,
    maxSecondsLimit: 900,
  },
};

const TIMELINE_LIMIT = 10;
const PIECE_MIN_SEC = 5;
const EMPTY_RANGE = { start: '', end: '' };

const QUALITY_OPTIONS = [
  { id: 480, label: '480p', hint: 'Fast · smaller file' },
  { id: 720, label: '720p', hint: 'HD · balanced' },
  { id: 1080, label: '1080p', hint: 'Full HD · best' },
  { id: 1440, label: '1440p', hint: 'QHD · if source has it' },
];

export default function UrlForm({ onSubmit, loading }) {
  const [url, setUrl] = useState('');
  const [mode, setMode] = useState('shorts');
  const [maxClips, setMaxClips] = useState(MODE_PRESETS.shorts.maxClips);
  const [minSeconds, setMinSeconds] = useState(MODE_PRESETS.shorts.minSeconds);
  const [maxSeconds, setMaxSeconds] = useState(MODE_PRESETS.shorts.maxSeconds);
  const [subtitles, setSubtitles] = useState(false);
  const [shortsStyle, setShortsStyle] = useState('auto');
  const [quality, setQuality] = useState(1080);
  const [useCustomTimes, setUseCustomTimes] = useState(false);
  const [customMode, setCustomMode] = useState('multiple'); // one | multiple
  const [customRanges, setCustomRanges] = useState([{ ...EMPTY_RANGE }]);
  const [error, setError] = useState('');

  const SHORTS_STYLES = [
    {
      id: 'auto',
      label: 'Auto',
      hint: 'Pick best: facecam / talk / gameplay',
    },
    {
      id: 'gameplay',
      label: 'Gameplay',
      hint: 'Full game view + blur sides (PUBG etc.)',
    },
    {
      id: 'talk',
      label: 'Talk / podcast',
      hint: 'Follow speakers in 9:16',
    },
    {
      id: 'facecam',
      label: 'Facecam stream',
      hint: 'Face on top + gameplay below',
    },
    {
      id: 'facecam_feed',
      label: 'Facecam + kill feed',
      hint: 'Face top-left · kill feed top-right · game below',
    },
  ];

  const preset = MODE_PRESETS[mode];

  useEffect(() => {
    const p = MODE_PRESETS[mode];
    setMaxClips(p.maxClips);
    setMinSeconds(p.minSeconds);
    setMaxSeconds(p.maxSeconds);
    setError('');
  }, [mode]);

  function updateRange(index, key, value) {
    setCustomRanges((rows) =>
      rows.map((row, i) => (i === index ? { ...row, [key]: value } : row))
    );
  }

  function addRange() {
    setCustomRanges((rows) => {
      if (rows.length >= TIMELINE_LIMIT) return rows;
      return [...rows, { ...EMPTY_RANGE }];
    });
  }

  function removeRange(index) {
    setCustomRanges((rows) => {
      if (rows.length <= 1) return [{ ...EMPTY_RANGE }];
      return rows.filter((_, i) => i !== index);
    });
  }

  function parseRangesOrError() {
    const parsed = [];
    for (let i = 0; i < customRanges.length; i++) {
      const row = customRanges[i];
      const start = parseTimeInput(row.start);
      const end = parseTimeInput(row.end);
      if (start == null || end == null) {
        return { error: `Timeline ${i + 1}: use times like 0:25 and 0:45.` };
      }
      if (end <= start) {
        return { error: `Timeline ${i + 1}: end must be after start.` };
      }
      const dur = end - start;
      if (dur < PIECE_MIN_SEC) {
        return {
          error: `Timeline ${i + 1}: too short (${formatDuration(dur)}). Min ${PIECE_MIN_SEC}s.`,
        };
      }
      if (dur > preset.maxSecondsLimit) {
        return {
          error: `Timeline ${i + 1}: too long (${formatDuration(dur)}). Max ${preset.maxSecondsLimit}s.`,
        };
      }
      parsed.push({ start, end });
    }
    if (!parsed.length) {
      return { error: 'Add at least one start–end timeline.' };
    }
    if (parsed.length > TIMELINE_LIMIT) {
      return { error: `You can add up to ${TIMELINE_LIMIT} timelines.` };
    }

    const total = parsed.reduce((sum, r) => sum + (r.end - r.start), 0);
    if (customMode === 'one') {
      if (total > preset.maxSecondsLimit) {
        return {
          error: `Joined length ${formatDuration(total)} exceeds max ${preset.maxSecondsLimit}s.`,
        };
      }
      if (total < PIECE_MIN_SEC) {
        return { error: `Joined clip must be at least ${PIECE_MIN_SEC}s.` };
      }
    } else if (mode === 'shorts') {
      for (let i = 0; i < parsed.length; i++) {
        const dur = parsed[i].end - parsed[i].start;
        if (dur > preset.maxSecondsLimit) {
          return {
            error: `Clip ${i + 1}: max ${preset.maxSecondsLimit}s for Shorts.`,
          };
        }
      }
    }

    return { ranges: parsed, total };
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    if (!url.trim()) {
      setError('Paste a YouTube URL to continue.');
      return;
    }

    let clips = Number(maxClips);
    let minS = Number(minSeconds);
    let maxS = Number(maxSeconds);
    let rangesPayload;
    let customModePayload;

    if (useCustomTimes) {
      const parsed = parseRangesOrError();
      if (parsed.error) {
        setError(parsed.error);
        return;
      }
      rangesPayload = parsed.ranges;
      customModePayload = customMode === 'one' ? 'one' : 'multiple';
      clips = customModePayload === 'one' ? 1 : parsed.ranges.length;
      minS = Math.min(...parsed.ranges.map((r) => r.end - r.start));
      maxS =
        customModePayload === 'one'
          ? parsed.total
          : Math.max(...parsed.ranges.map((r) => r.end - r.start));
    } else {
      if (!Number.isFinite(clips) || clips < 1 || clips > preset.maxClipsLimit) {
        setError(`Max clips must be between 1 and ${preset.maxClipsLimit}.`);
        return;
      }
      if (!Number.isFinite(minS) || minS < preset.minSecondsLimit) {
        setError(`Min seconds must be at least ${preset.minSecondsLimit}.`);
        return;
      }
      if (!Number.isFinite(maxS) || maxS > preset.maxSecondsLimit) {
        setError(`Max seconds cannot exceed ${preset.maxSecondsLimit}.`);
        return;
      }
      if (maxS < minS) {
        setError('Max seconds must be greater than or equal to min seconds.');
        return;
      }
    }

    try {
      await onSubmit({
        url: url.trim(),
        mode,
        maxClips: clips,
        minSeconds: minS,
        maxSeconds: maxS,
        subtitles,
        shortsStyle: mode === 'shorts' ? shortsStyle : undefined,
        faceDetect:
          mode === 'shorts' && (shortsStyle === 'facecam' || shortsStyle === 'facecam_feed'),
        quality,
        useCustomTimes,
        customMode: useCustomTimes ? customModePayload : undefined,
        customRanges: useCustomTimes ? rangesPayload : undefined,
      });
    } catch (err) {
      setError(err.message || 'Something went wrong');
    }
  }

  const totalPreview = (() => {
    if (!useCustomTimes) return null;
    let total = 0;
    for (const row of customRanges) {
      const a = parseTimeInput(row.start);
      const b = parseTimeInput(row.end);
      if (a == null || b == null || b <= a) return null;
      total += b - a;
    }
    return total;
  })();

  return (
    <form className="url-form" onSubmit={handleSubmit}>
      <label className="field">
        <span className="field-label">YouTube URL</span>
        <input
          type="url"
          name="url"
          placeholder="https://www.youtube.com/watch?v=…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          disabled={loading}
          autoFocus
          required
        />
        <span className="field-hint">
          Finished YouTube videos and livestream VODs are supported (including multi-hour). Still-live streams are not.
        </span>
      </label>

      <div className="mode-switch" role="radiogroup" aria-label="Clip mode">
        <button
          type="button"
          className={`mode-btn ${mode === 'shorts' ? 'active' : ''}`}
          onClick={() => setMode('shorts')}
          disabled={loading}
          aria-pressed={mode === 'shorts'}
        >
          <strong>Vertical Shorts</strong>
          <span>9:16 · up to 3 min · optional face split</span>
        </button>
        <button
          type="button"
          className={`mode-btn ${mode === 'highlights' ? 'active' : ''}`}
          onClick={() => setMode('highlights')}
          disabled={loading}
          aria-pressed={mode === 'highlights'}
        >
          <strong>Highlight Clips</strong>
          <span>Landscape · 1–15 min cuts</span>
        </button>
      </div>

      <div className="quality-box" role="radiogroup" aria-label="Clip quality">
        <div className="shorts-style-head">
          <strong>Quality</strong>
          <span>Higher = sharper, slower download</span>
        </div>
        <div className="quality-grid">
          {QUALITY_OPTIONS.map((q) => (
            <button
              key={q.id}
              type="button"
              className={`quality-chip ${quality === q.id ? 'active' : ''}`}
              onClick={() => setQuality(q.id)}
              disabled={loading}
              aria-pressed={quality === q.id}
            >
              <strong>{q.label}</strong>
              <span>{q.hint}</span>
            </button>
          ))}
        </div>
      </div>

      {!useCustomTimes ? (
        <div className="options-row">
          <label className="field compact">
            <span className="field-label">Max clips</span>
            <input
              type="number"
              min={1}
              max={preset.maxClipsLimit}
              value={maxClips}
              onChange={(e) => setMaxClips(e.target.value)}
              disabled={loading}
            />
            <span className="field-mini">max {preset.maxClipsLimit}</span>
          </label>
          <label className="field compact">
            <span className="field-label">Min seconds</span>
            <input
              type="number"
              min={preset.minSecondsLimit}
              max={preset.maxSecondsLimit}
              value={minSeconds}
              onChange={(e) => setMinSeconds(e.target.value)}
              disabled={loading}
            />
            <span className="field-mini">min {preset.minSecondsLimit}</span>
          </label>
          <label className="field compact">
            <span className="field-label">Max seconds</span>
            <input
              type="number"
              min={preset.minSecondsLimit}
              max={preset.maxSecondsLimit}
              value={maxSeconds}
              onChange={(e) => setMaxSeconds(e.target.value)}
              disabled={loading}
            />
            <span className="field-mini">
              {mode === 'shorts' ? 'YouTube Shorts ≤180s' : 'max 900s'}
            </span>
          </label>
        </div>
      ) : null}

      <label className={`toggle-row ${subtitles ? 'on' : ''}`}>
        <span className="toggle-copy">
          <strong>Subtitles</strong>
          <span>
            {subtitles
              ? 'Burn captions into clips (Hindi when spoken)'
              : 'Off — English title & caption'}
          </span>
        </span>
        <span className="toggle-switch" aria-hidden="true">
          <span className="toggle-knob" />
        </span>
        <input
          type="checkbox"
          checked={subtitles}
          onChange={(e) => setSubtitles(e.target.checked)}
          disabled={loading}
          aria-label="Subtitles"
        />
      </label>

      {mode === 'shorts' ? (
        <div className="shorts-style" role="radiogroup" aria-label="Shorts style">
          <div className="shorts-style-head">
            <strong>Shorts style</strong>
            <span>Example: funny gameplay → Gameplay</span>
          </div>
          <div className="shorts-style-grid">
            {SHORTS_STYLES.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`style-chip ${shortsStyle === s.id ? 'active' : ''}`}
                onClick={() => setShortsStyle(s.id)}
                disabled={loading}
                aria-pressed={shortsStyle === s.id}
              >
                <strong>{s.label}</strong>
                <span>{s.hint}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="timeline-box">
        <div className="shorts-style-head">
          <strong>Pick times</strong>
          <span>Works for Shorts and Highlights</span>
        </div>

        <div className="pick-times-toggle" role="radiogroup" aria-label="Pick times on or off">
          <button
            type="button"
            className={`pick-times-btn ${!useCustomTimes ? 'active' : ''}`}
            onClick={() => setUseCustomTimes(false)}
            disabled={loading}
            aria-pressed={!useCustomTimes}
          >
            <strong>Auto pick</strong>
            <span>Use max / min / max seconds above</span>
          </button>
          <button
            type="button"
            className={`pick-times-btn ${useCustomTimes ? 'active' : ''}`}
            onClick={() => setUseCustomTimes(true)}
            disabled={loading}
            aria-pressed={useCustomTimes}
          >
            <strong>My timelines</strong>
            <span>Set exact start–end cuts</span>
          </button>
        </div>

        {useCustomTimes ? (
          <>
            <div className="pick-times-toggle" role="radiogroup" aria-label="One or multiple clips">
              <button
                type="button"
                className={`pick-times-btn ${customMode === 'multiple' ? 'active' : ''}`}
                onClick={() => setCustomMode('multiple')}
                disabled={loading}
                aria-pressed={customMode === 'multiple'}
              >
                <strong>Multiple</strong>
                <span>Each timeline = its own clip</span>
              </button>
              <button
                type="button"
                className={`pick-times-btn ${customMode === 'one' ? 'active' : ''}`}
                onClick={() => setCustomMode('one')}
                disabled={loading}
                aria-pressed={customMode === 'one'}
              >
                <strong>One clip</strong>
                <span>
                  {customRanges.length <= 1
                    ? 'Exactly this start–end window'
                    : 'Join all timelines into 1 video'}
                </span>
              </button>
            </div>

            {totalPreview != null ? (
              <p className="timeline-summary">
                {customMode === 'one'
                  ? customRanges.length <= 1
                    ? `1 clip · ${formatDuration(totalPreview)} only (not the full video)`
                    : `1 joined clip · ${formatDuration(totalPreview)} total (segments only)`
                  : `${customRanges.length} clip${customRanges.length === 1 ? '' : 's'} · ${formatDuration(totalPreview)} total (segments only)`}
              </p>
            ) : (
              <p className="timeline-summary muted">
                e.g. 3:47:30 → 3:48:30 — only that window is downloaded
              </p>
            )}

            <div className="timeline-list">
              {customRanges.map((row, index) => {
                const startSec = parseTimeInput(row.start);
                const endSec = parseTimeInput(row.end);
                const dur =
                  startSec != null && endSec != null && endSec > startSec
                    ? endSec - startSec
                    : null;
                return (
                  <div className="timeline-row" key={index}>
                    <span className="timeline-index">#{index + 1}</span>
                    <label className="field compact">
                      <span className="field-label">Start</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0:25"
                        value={row.start}
                        onChange={(e) => updateRange(index, 'start', e.target.value)}
                        disabled={loading}
                        aria-label={`Timeline ${index + 1} start`}
                      />
                    </label>
                    <label className="field compact">
                      <span className="field-label">End</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0:45"
                        value={row.end}
                        onChange={(e) => updateRange(index, 'end', e.target.value)}
                        disabled={loading}
                        aria-label={`Timeline ${index + 1} end`}
                      />
                    </label>
                    <span className="timeline-dur">
                      {dur != null ? formatDuration(dur) : '—'}
                    </span>
                    <button
                      type="button"
                      className="timeline-remove"
                      onClick={() => removeRange(index)}
                      disabled={loading || customRanges.length <= 1}
                      aria-label={`Remove timeline ${index + 1}`}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
            </div>
            <button
              type="button"
              className="timeline-add"
              onClick={addRange}
              disabled={loading || customRanges.length >= TIMELINE_LIMIT}
            >
              + Add another timeline
            </button>
          </>
        ) : null}
      </div>

      {error ? <p className="form-error">{error}</p> : null}

      <button type="submit" className="primary-btn" disabled={loading}>
        {loading
          ? 'Starting…'
          : useCustomTimes
            ? customMode === 'one'
              ? mode === 'shorts'
                ? 'Generate 1 Short'
                : 'Generate 1 Highlight'
              : mode === 'shorts'
                ? `Generate ${customRanges.length} Short${customRanges.length === 1 ? '' : 's'}`
                : `Generate ${customRanges.length} Highlight${customRanges.length === 1 ? '' : 's'}`
            : mode === 'shorts'
              ? 'Generate Shorts'
              : 'Generate Highlight Clips'}
      </button>
    </form>
  );
}

/** Parse "0:25", "2:25", "1:02:03", or plain seconds "45". */
function parseTimeInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = s.split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) {
    const [m, sec] = nums;
    if (sec >= 60) return null;
    return m * 60 + sec;
  }
  const [h, m, sec] = nums;
  if (m >= 60 || sec >= 60) return null;
  return h * 3600 + m * 60 + sec;
}

function formatDuration(seconds) {
  const s = Math.round(Number(seconds) || 0);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}
