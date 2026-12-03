import { updateJob, getJob } from './jobStore.js';
import {
  downloadVideo,
  downloadAudioOnly,
  downloadVideoSection,
  prepareSource,
} from './downloader.js';
import { transcribe } from './transcriber.js';
import { fetchYoutubeCaptions } from './captions.js';
import { findSpeechMoments } from './speechWindows.js';
import { selectHighlights } from './highlighter.js';
import { renderClips } from './renderer.js';
import { attachMetadataToClips } from './metadataPacker.js';
import { resolveJobLanguage } from '../utils/language.js';

/**
 * Run the full LocalClip pipeline asynchronously for a job.
 * Highlight Clips fast path priority:
 * 1) YouTube captions (seconds)
 * 2) Audio + speech-window detect + Whisper only on short segments
 * @param {string} jobId
 * @param {string} url
 * @param {object} options
 */
export async function runPipeline(jobId, url, options) {
  const mode = options.mode === 'highlights' ? 'highlights' : 'shorts';

  try {
    const progressHooks = {
      quality: options.quality || 1080,
      onProgress: async ({ percent, step }) => {
        const patch = {};
        if (typeof percent === 'number') patch.progress = percent;
        if (step) patch.step = step;
        if (Object.keys(patch).length) await updateJob(jobId, patch);
      },
      onSourceMeta: async (meta) => {
        await updateJob(jobId, {
          source: {
            title: meta.title || null,
            channel: meta.channel || null,
            videoId: meta.videoId || null,
            duration: meta.duration ?? null,
          },
        });
      },
    };

    if (mode === 'highlights') {
      await runHighlightsFastPath(jobId, url, options, progressHooks);
    } else {
      await runShortsPath(jobId, url, options, progressHooks);
    }
  } catch (err) {
    const message = readableError(err);
    console.error(`[pipeline] job ${jobId} failed:`, message);
    try {
      await updateJob(jobId, {
        status: 'failed',
        step: 'Failed',
        error: message,
      });
    } catch (updateErr) {
      console.error('[pipeline] failed to persist error state:', updateErr);
    }
  }
}

async function runHighlightsFastPath(jobId, url, options, hooks) {
  await updateJob(jobId, {
    status: 'downloading',
    step: 'Checking video…',
    progress: 5,
    error: null,
  });

  const meta = await prepareSource(url, hooks);

  await updateJob(jobId, {
    status: 'transcribing',
    step: 'Trying YouTube captions (fast)…',
    progress: 15,
  });

  let transcript = null;
  let transcriptPath = null;
  let moments = null;

  const language = resolveJobLanguage(options);
  const captioned = await fetchYoutubeCaptions(url, jobId, { ...meta, language }).catch((err) => {
    console.warn('[pipeline] captions failed:', err.message);
    return null;
  });

  const hasCustom =
    options.useCustomTimes === true && Array.isArray(options.customRanges) && options.customRanges.length;

  if (hasCustom) {
    await updateJob(jobId, {
      status: 'selecting',
      step:
        options.customMode === 'one'
          ? 'Using your timelines (one joined clip)'
          : 'Using your timelines (multiple clips)',
      progress: 45,
    });
    moments = momentsFromCustomRanges(options.customRanges, options.customMode);
  } else if (captioned?.transcript?.segments?.length) {
    transcript = captioned.transcript;
    transcriptPath = captioned.transcriptPath;
    await updateJob(jobId, {
      transcriptPath,
      progress: 45,
      step: `Captions ready (${transcript.segments.length} lines)`,
    });

    await updateJob(jobId, {
      status: 'selecting',
      step: 'Finding highlights from captions',
      progress: 55,
    });
    moments = await selectHighlights(transcript, options);
  } else {
    // No captions (or rate-limited): audio → speech windows → short-segment Whisper
    await updateJob(jobId, {
      status: 'downloading',
      step: 'No captions — downloading audio…',
      progress: 18,
    });
    const audioPath = await downloadAudioOnly(url, jobId, hooks);
    await updateJob(jobId, {
      audioPath,
      progress: 35,
      step: 'Detecting speech windows (skip full Whisper)…',
    });

    await updateJob(jobId, {
      status: 'selecting',
      step: 'Picking densest speech highlight…',
      progress: 45,
    });
    moments = await findSpeechMoments(audioPath, options);
  }

  // Custom timelines still benefit from captions when available (for subtitles/metadata)
  if (hasCustom && captioned?.transcript?.segments?.length && !transcript) {
    transcript = captioned.transcript;
    transcriptPath = captioned.transcriptPath;
    await updateJob(jobId, { transcriptPath });
  }

  await updateJob(jobId, {
    moments,
    progress: 60,
    step: hasCustom
      ? `Ready ${moments.length} custom clip${moments.length === 1 ? '' : 's'} — fetching segments…`
      : `Selected ${moments.length} highlights — fetching segments…`,
  });

  const momentsWithMedia = await attachSectionMedia(url, jobId, moments, hooks, options.quality);

  // Build / refresh transcript for captions on the short segment(s) only
  if (!transcript?.segments?.length) {
    await updateJob(jobId, {
      status: 'transcribing',
      step: 'Transcribing selected clip only (short)…',
      progress: 72,
    });
    const model = process.env.WHISPER_MODEL || 'tiny';
    const first = momentsWithMedia[0];
    const whisperPath =
      first.mediaPath || first.segments?.[0]?.mediaPath;
    const whisperOffset = first.segments?.[0]?.start ?? first.start;
    const whispered = await transcribe(whisperPath, jobId, {
      model,
      fast: true,
      language,
    });
    transcript = shiftTranscript(whispered.transcript, whisperOffset);
    transcriptPath = whispered.transcriptPath;
    await updateJob(jobId, { transcriptPath, progress: 80 });
  }

  await updateJob(jobId, {
    status: 'rendering',
    step:
      options.customMode === 'one'
        ? 'Rendering joined highlight clip'
        : 'Rendering highlight clips (landscape)',
    progress: 85,
  });

  const fallbackMedia =
    momentsWithMedia[0].mediaPath || momentsWithMedia[0].segments?.[0]?.mediaPath;
  const rendered = await renderClips(
    fallbackMedia,
    transcript,
    momentsWithMedia,
    jobId,
    { mode: 'highlights', subtitles: options.subtitles === true, quality: options.quality }
  );
  const job = await getJob(jobId);
  const clips = attachMetadataToClips(rendered, {
    transcript,
    sourceUrl: url,
    source: job?.source || {},
    mode: 'highlights',
  });

  await updateJob(jobId, {
    clips,
    status: 'done',
    step: 'Done',
    progress: 100,
    error: null,
  });
}

async function runShortsPath(jobId, url, options, hooks) {
  const hasCustom =
    options.useCustomTimes === true && Array.isArray(options.customRanges) && options.customRanges.length;

  // My timelines / One clip: never download the full multi-hour VOD — only the cut windows.
  if (hasCustom) {
    await runShortsCustomFastPath(jobId, url, options, hooks);
    return;
  }

  await updateJob(jobId, {
    status: 'downloading',
    step: 'Checking video…',
    progress: 5,
    error: null,
  });

  // Captions-first: skip slow full-video Whisper when YouTube already has subs.
  const meta = await prepareSource(url, hooks);
  const language = resolveJobLanguage(options);
  const durationSec = Number(meta.duration) || 0;

  await updateJob(jobId, {
    status: 'transcribing',
    step: 'Trying YouTube captions (fast)…',
    progress: 12,
  });

  let transcript = null;
  let transcriptPath = null;
  const captioned = await fetchYoutubeCaptions(url, jobId, { ...meta, language }).catch((err) => {
    console.warn('[pipeline] shorts captions failed:', err.message);
    return null;
  });

  if (captioned?.transcript?.segments?.length) {
    transcript = captioned.transcript;
    transcriptPath = captioned.transcriptPath;
    await updateJob(jobId, {
      transcriptPath,
      progress: 28,
      step: `Captions ready (${transcript.segments.length} lines) — skipping Whisper`,
    });
  }

  await updateJob(jobId, {
    status: 'downloading',
    step: 'Downloading video…',
    progress: 32,
  });
  const videoPath = await downloadVideo(url, jobId, hooks);
  await updateJob(jobId, {
    videoPath,
    progress: 55,
    step: 'Download complete',
  });

  if (!transcript?.segments?.length) {
    // Fallback: tiny + fast Whisper (much quicker than full base model on CPU)
    const model = process.env.WHISPER_MODEL || (durationSec > 0 && durationSec <= 15 * 60 ? 'tiny' : 'base');
    await updateJob(jobId, {
      status: 'transcribing',
      step: `Transcribing audio (fast ${model})…`,
      progress: 58,
    });
    const whispered = await transcribe(videoPath, jobId, {
      model,
      language,
      fast: true,
      noWords: options.subtitles !== true,
    });
    transcript = whispered.transcript;
    transcriptPath = whispered.transcriptPath;
    await updateJob(jobId, {
      transcriptPath,
      progress: 70,
      step: 'Transcription complete',
    });
  }

  await updateJob(jobId, {
    status: 'selecting',
    step: 'Finding highlights',
    progress: 74,
  });

  const moments = await selectHighlights(transcript, options);
  await updateJob(jobId, {
    moments,
    progress: 80,
    step: `Selected ${moments.length} highlights`,
  });

  const faceDetect = options.faceDetect === true;
  const shortsStyle = options.shortsStyle || (faceDetect ? 'facecam' : 'auto');
  await updateJob(jobId, {
    status: 'rendering',
    step: shortsStyleStep(shortsStyle, false),
    progress: 84,
  });

  const rendered = await renderClips(videoPath, transcript, moments, jobId, {
    mode: 'shorts',
    subtitles: options.subtitles === true,
    faceDetect,
    shortsStyle,
    quality: options.quality,
  });
  const job = await getJob(jobId);
  const clips = attachMetadataToClips(rendered, {
    transcript,
    sourceUrl: url,
    source: job?.source || meta || {},
    mode: 'shorts',
  });

  await updateJob(jobId, {
    clips,
    status: 'done',
    step: 'Done',
    progress: 100,
    error: null,
  });
}

/**
 * Custom timelines for Shorts: section-download only (same idea as Highlights).
 * A 60s cut on a 4h VOD must not pull or Whisper the whole source.
 */
async function runShortsCustomFastPath(jobId, url, options, hooks) {
  await updateJob(jobId, {
    status: 'downloading',
    step: 'Checking video…',
    progress: 5,
    error: null,
  });

  const meta = await prepareSource(url, hooks);
  const language = resolveJobLanguage(options);
  const moments = momentsFromCustomRanges(options.customRanges, options.customMode);
  const clipSec = Math.round(
    moments.reduce((sum, m) => {
      if (Array.isArray(m.segments) && m.segments.length) {
        return sum + m.segments.reduce((s, seg) => s + Math.max(0, seg.end - seg.start), 0);
      }
      return sum + Math.max(0, m.end - m.start);
    }, 0)
  );
  const wantSubs = options.subtitles === true;

  await updateJob(jobId, {
    status: 'selecting',
    step:
      options.customMode === 'one'
        ? `Using your timelines → 1 Short (~${clipSec}s)`
        : `Using your timelines → ${moments.length} Short${moments.length === 1 ? '' : 's'} (~${clipSec}s)`,
    progress: 15,
    moments,
  });

  // Download the cut FIRST — captions/Whisper must not block the media fetch.
  await updateJob(jobId, {
    status: 'downloading',
    step: `Downloading only your ${clipSec}s cut(s)…`,
    progress: 25,
  });
  const momentsWithMedia = await attachSectionMedia(url, jobId, moments, hooks, options.quality);
  await updateJob(jobId, {
    progress: 70,
    step: `Segment ready — rendering ${options.quality || 1080}p…`,
  });

  let transcript = { language: language || 'en', duration: 0, segments: [] };
  let transcriptPath = null;

  // Captions only when burn-in is requested (full-VOD caption fetch is slow on long lives).
  if (wantSubs) {
    await updateJob(jobId, {
      status: 'transcribing',
      step: 'Fetching captions for burn-in…',
      progress: 74,
    });
    const captioned = await fetchYoutubeCaptions(url, jobId, { ...meta, language }).catch((err) => {
      console.warn('[pipeline] shorts custom captions failed:', err.message);
      return null;
    });
    if (captioned?.transcript?.segments?.length) {
      transcript = captioned.transcript;
      transcriptPath = captioned.transcriptPath;
      await updateJob(jobId, { transcriptPath, progress: 80 });
    } else {
      await updateJob(jobId, {
        status: 'transcribing',
        step: 'Transcribing your clip only (short)…',
        progress: 76,
      });
      const model = process.env.WHISPER_MODEL || 'tiny';
      const first = momentsWithMedia[0];
      const whisperPath = first.mediaPath || first.segments?.[0]?.mediaPath;
      const whisperOffset = first.segments?.[0]?.start ?? first.start;
      const whispered = await transcribe(whisperPath, jobId, {
        model,
        fast: true,
        language,
        noWords: false,
      });
      transcript = shiftTranscript(whispered.transcript, whisperOffset);
      transcriptPath = whispered.transcriptPath;
      await updateJob(jobId, { transcriptPath, progress: 82 });
    }
  }

  const faceDetect = options.faceDetect === true;
  // Prefer fast styles for custom cuts; facecam uses heuristic (no heavy OpenCV farm).
  const shortsStyle = options.shortsStyle || (faceDetect ? 'facecam' : 'gameplay');
  await updateJob(jobId, {
    status: 'rendering',
    step: shortsStyleStep(shortsStyle, true),
    progress: 86,
  });

  const fallbackMedia =
    momentsWithMedia[0].mediaPath || momentsWithMedia[0].segments?.[0]?.mediaPath;
  const rendered = await renderClips(fallbackMedia, transcript, momentsWithMedia, jobId, {
    mode: 'shorts',
    subtitles: wantSubs,
    faceDetect,
    shortsStyle,
    fastFraming: true,
    quality: options.quality,
  });
  const job = await getJob(jobId);
  const clips = attachMetadataToClips(rendered, {
    transcript,
    sourceUrl: url,
    source: job?.source || meta || {},
    mode: 'shorts',
  });

  await updateJob(jobId, {
    clips,
    status: 'done',
    step: 'Done',
    progress: 100,
    error: null,
  });
}

async function attachSectionMedia(url, jobId, moments, hooks, quality = 1080) {
  const momentsWithMedia = [];
  let sectionIndex = 0;
  for (let i = 0; i < moments.length; i++) {
    const moment = moments[i];
    if (Array.isArray(moment.segments) && moment.segments.length) {
      const parts = [];
      for (const seg of moment.segments) {
        sectionIndex += 1;
        const mediaPath = await downloadVideoSection(
          url,
          jobId,
          seg.start,
          seg.end,
          sectionIndex,
          hooks,
          { quality }
        );
        parts.push({
          ...seg,
          mediaPath,
          renderStart: 0,
        });
      }
      momentsWithMedia.push({
        ...moment,
        segments: parts,
      });
    } else {
      sectionIndex += 1;
      const mediaPath = await downloadVideoSection(
        url,
        jobId,
        moment.start,
        moment.end,
        sectionIndex,
        hooks,
        { quality }
      );
      momentsWithMedia.push({
        ...moment,
        mediaPath,
        renderStart: 0,
      });
    }
  }
  return momentsWithMedia;
}

function shortsStyleStep(shortsStyle, custom) {
  if (shortsStyle === 'gameplay') return 'Rendering Shorts (gameplay blur-fit)';
  if (shortsStyle === 'facecam') return 'Rendering Shorts (facecam split)';
  if (shortsStyle === 'facecam_feed') return 'Rendering Shorts (facecam + kill feed)';
  if (shortsStyle === 'talk') return 'Rendering Shorts (talk / speaker frame)';
  return custom ? 'Rendering Shorts (your timelines)' : 'Rendering Shorts (auto framing)';
}

function momentsFromCustomRanges(ranges, customMode = 'multiple') {
  const list = (ranges || []).map((r) => ({
    start: Number(r.start) || 0,
    end: Number(r.end) || (Number(r.start) || 0) + 1,
  }));
  if (!list.length) return [];

  // One clip + a single range → one moment (no stitch overhead / no duplicate parts)
  if (customMode === 'one' && list.length === 1) {
    const r = list[0];
    return [
      {
        start: r.start,
        end: r.end,
        score: 1,
        hook: `Pick ${formatClock(r.start)}–${formatClock(r.end)}`,
        reason: 'custom_timeline_one',
        index: 1,
      },
    ];
  }

  if (customMode === 'one') {
    const total = list.reduce((sum, r) => sum + Math.max(0.5, r.end - r.start), 0);
    const labels = list.map((r) => `${formatClock(r.start)}–${formatClock(r.end)}`).join(' + ');
    return [
      {
        start: list[0].start,
        end: list[0].start + total,
        score: 1,
        hook: `Joined ${list.length} cuts (${formatClock(total)})`,
        reason: 'custom_timeline_one',
        segments: list,
        labels,
      },
    ];
  }

  return list.map((r, i) => ({
    start: r.start,
    end: r.end,
    score: 1,
    hook: `Pick ${formatClock(r.start)}–${formatClock(r.end)}`,
    reason: 'custom_timeline',
    index: i + 1,
  }));
}

function formatClock(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

/** Shift a segment-local transcript back onto absolute timeline for metadata. */
function shiftTranscript(transcript, offsetSeconds) {
  const offset = Number(offsetSeconds) || 0;
  return {
    ...transcript,
    duration: (transcript.duration || 0) + offset,
    segments: (transcript.segments || []).map((s) => ({
      ...s,
      start: round3((s.start || 0) + offset),
      end: round3((s.end || 0) + offset),
      words: Array.isArray(s.words)
        ? s.words.map((w) => ({
            ...w,
            start: round3((w.start || 0) + offset),
            end: round3((w.end || 0) + offset),
          }))
        : undefined,
    })),
  };
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

function readableError(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err.code === 'ENOENT') {
    return `Missing dependency or file: ${err.path || err.message}`;
  }
  return err.message || String(err);
}
