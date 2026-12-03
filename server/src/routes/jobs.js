import { Router } from 'express';
import path from 'path';
import fs from 'fs';
import {
  createJob,
  createJobId,
  getJob,
  toPublicJob,
  CLIPS_DIR,
} from '../services/jobStore.js';
import { runPipeline } from '../services/pipeline.js';

const router = Router();

const MODE_RULES = {
  shorts: {
    maxClipsLimit: 10,
    minSecondsMin: 5,
    maxSecondsMax: 180, // current YouTube Shorts limit
    defaults: { maxClips: 5, minSeconds: 20, maxSeconds: 40 },
  },
  highlights: {
    maxClipsLimit: 3,
    minSecondsMin: 60,
    maxSecondsMax: 900,
    defaults: { maxClips: 1, minSeconds: 60, maxSeconds: 900 },
  },
};

const CUSTOM_TIMELINE_LIMIT = 10;
const CUSTOM_PIECE_MIN = 5;

function parseCustomRanges(raw, rules, customMode) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'Pick times needs at least one start–end timeline.' };
  }
  if (raw.length > CUSTOM_TIMELINE_LIMIT) {
    return { error: `You can add up to ${CUSTOM_TIMELINE_LIMIT} timelines.` };
  }
  const ranges = [];
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i] || {};
    const start = Number(row.start);
    const end = Number(row.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      return { error: `Timeline ${i + 1}: invalid start/end time.` };
    }
    if (end <= start) {
      return { error: `Timeline ${i + 1}: end must be after start.` };
    }
    const dur = end - start;
    if (dur < CUSTOM_PIECE_MIN) {
      return {
        error: `Timeline ${i + 1}: too short (${Math.round(dur)}s). Min ${CUSTOM_PIECE_MIN}s.`,
      };
    }
    if (dur > rules.maxSecondsMax) {
      return {
        error: `Timeline ${i + 1}: too long (${Math.round(dur)}s). Max ${rules.maxSecondsMax}s.`,
      };
    }
    ranges.push({
      start: Math.round(start * 1000) / 1000,
      end: Math.round(end * 1000) / 1000,
    });
  }

  const total = ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
  if (customMode === 'one') {
    if (total > rules.maxSecondsMax) {
      return {
        error: `Joined length ${Math.round(total)}s exceeds max ${rules.maxSecondsMax}s.`,
      };
    }
    if (total < CUSTOM_PIECE_MIN) {
      return { error: `Joined clip must be at least ${CUSTOM_PIECE_MIN}s.` };
    }
  }

  return { ranges, total };
}

function isLikelyYoutubeUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, '');
    if (!['youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com'].includes(host)) {
      return false;
    }
    if (host === 'youtu.be') return u.pathname.length > 1;
    if (u.pathname === '/watch') return Boolean(u.searchParams.get('v'));
    if (u.pathname.startsWith('/shorts/')) return u.pathname.split('/').filter(Boolean).length >= 2;
    if (u.pathname.startsWith('/live/')) return true;
    return false;
  } catch {
    return false;
  }
}

router.post('/jobs', async (req, res) => {
  try {
    const body = req.body || {};
    const url = body.url;
    const mode = body.mode === 'highlights' ? 'highlights' : 'shorts';
    const rules = MODE_RULES[mode];

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'A YouTube URL is required.' });
    }
    if (!isLikelyYoutubeUrl(url.trim())) {
      return res.status(400).json({
        error: 'Invalid YouTube URL. Paste a public youtube.com or youtu.be link.',
      });
    }

    const useCustomTimes =
      body.useCustomTimes === true ||
      body.useCustomTimes === 'true' ||
      body.useCustomTimes === 1 ||
      (Array.isArray(body.customRanges) && body.customRanges.length > 0);
    const customMode = body.customMode === 'one' ? 'one' : 'multiple';

    let customRanges;
    let customTotal = 0;
    if (useCustomTimes) {
      const parsed = parseCustomRanges(body.customRanges, rules, customMode);
      if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
      }
      customRanges = parsed.ranges;
      customTotal = parsed.total;
    }

    const maxClipsRaw = body.maxClips ?? rules.defaults.maxClips;
    const minSeconds = Number(body.minSeconds ?? rules.defaults.minSeconds);
    const maxSeconds = Number(body.maxSeconds ?? rules.defaults.maxSeconds);
    const maxClips = Number(maxClipsRaw);

    if (!useCustomTimes) {
      if (!Number.isFinite(maxClips) || maxClips < 1 || maxClips > rules.maxClipsLimit) {
        return res.status(400).json({
          error: `maxClips must be between 1 and ${rules.maxClipsLimit} for ${mode} mode.`,
        });
      }
      if (
        Number.isNaN(minSeconds) ||
        Number.isNaN(maxSeconds) ||
        minSeconds < rules.minSecondsMin ||
        maxSeconds > rules.maxSecondsMax ||
        maxSeconds < minSeconds
      ) {
        return res.status(400).json({
          error:
            mode === 'shorts'
              ? 'For Vertical Shorts: minSeconds ≥ 5, maxSeconds ≤ 180 (YouTube Shorts limit), and max ≥ min.'
              : 'For Highlight Clips: minSeconds ≥ 60, maxSeconds ≤ 900, and max ≥ min.',
        });
      }
    }

    const id = createJobId();
    const language =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim().toLowerCase()
        : undefined;
    // Subtitles / face detect default OFF unless explicitly enabled
    const subtitles = body.subtitles === true || body.subtitles === 'true' || body.subtitles === 1;
    const allowedStyles = new Set(['auto', 'gameplay', 'talk', 'facecam', 'facecam_feed']);
    let shortsStyle = String(body.shortsStyle || '').toLowerCase();
    if (!allowedStyles.has(shortsStyle)) {
      // Backward compat: old faceDetect toggle
      shortsStyle =
        body.faceDetect === true || body.faceDetect === 'true' || body.faceDetect === 1
          ? 'facecam'
          : 'auto';
    }
    const faceDetect = shortsStyle === 'facecam' || shortsStyle === 'facecam_feed';
    const allowedQuality = new Set([480, 720, 1080, 1440]);
    let quality = Number(body.quality);
    if (!allowedQuality.has(quality)) {
      const qLabel = String(body.quality || '')
        .toLowerCase()
        .replace(/p$/i, '');
      quality = Number(qLabel);
    }
    if (!allowedQuality.has(quality)) quality = 1080;

    const options = {
      mode,
      maxClips: customRanges
        ? customMode === 'one'
          ? 1
          : customRanges.length
        : Math.round(maxClips),
      minSeconds: customRanges
        ? Math.min(...customRanges.map((r) => r.end - r.start))
        : minSeconds,
      maxSeconds: customRanges
        ? customMode === 'one'
          ? customTotal
          : Math.max(...customRanges.map((r) => r.end - r.start))
        : maxSeconds,
      subtitles,
      faceDetect,
      shortsStyle,
      quality,
      ...(customRanges
        ? { useCustomTimes: true, customMode, customRanges }
        : {}),
      ...(language ? { language } : {}),
    };

    const job = await createJob({ id, url: url.trim(), options });

    setImmediate(() => {
      runPipeline(id, job.url, options);
    });

    return res.status(201).json({ id: job.id, status: job.status, mode });
  } catch (err) {
    console.error('[POST /jobs]', err);
    return res.status(500).json({ error: err.message || 'Failed to create job' });
  }
});

router.get('/jobs/:id', async (req, res) => {
  try {
    const job = await getJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    return res.json(toPublicJob(job));
  } catch (err) {
    console.error('[GET /jobs/:id]', err);
    return res.status(500).json({ error: err.message || 'Failed to load job' });
  }
});

router.get('/clips/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  if (!/^[\w.-]+\.(mp4|jpe?g|png|webp)$/i.test(filename)) {
    return res.status(400).json({ error: 'Invalid media filename' });
  }
  const filePath = path.join(CLIPS_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Clip not found' });
  }
  const ext = path.extname(filename).toLowerCase();
  const type =
    ext === '.mp4'
      ? 'video/mp4'
      : ext === '.png'
        ? 'image/png'
        : ext === '.webp'
          ? 'image/webp'
          : 'image/jpeg';
  res.setHeader('Content-Type', type);
  if (ext === '.mp4') {
    res.setHeader('Accept-Ranges', 'bytes');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=86400');
  }
  return res.sendFile(filePath);
});

export default router;
