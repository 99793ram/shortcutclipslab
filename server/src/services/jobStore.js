import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_ROOT = path.resolve(__dirname, '../../../data');
export const JOBS_DIR = path.join(DATA_ROOT, 'jobs');
export const INPUT_DIR = path.join(DATA_ROOT, 'input');
export const TRANSCRIPTS_DIR = path.join(DATA_ROOT, 'transcripts');
export const CLIPS_DIR = path.join(DATA_ROOT, 'clips');

/** Serialize read-modify-write per job id to avoid empty JSON races. */
const jobLocks = new Map();

async function ensureDirs() {
  await Promise.all([
    fs.mkdir(JOBS_DIR, { recursive: true }),
    fs.mkdir(INPUT_DIR, { recursive: true }),
    fs.mkdir(TRANSCRIPTS_DIR, { recursive: true }),
    fs.mkdir(CLIPS_DIR, { recursive: true }),
  ]);
}

function jobPath(id) {
  return path.join(JOBS_DIR, `${id}.json`);
}

function withJobLock(id, fn) {
  const prev = jobLocks.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  jobLocks.set(id, next);
  return prev.then(fn).finally(() => {
    release();
    if (jobLocks.get(id) === next) jobLocks.delete(id);
  });
}

/**
 * Atomic JSON write so pollers never see a truncated file.
 * Windows often returns EPERM on rename-replace while antivirus / pollers
 * hold the destination open — retry, then fall back to direct write.
 */
async function writeJobAtomic(id, job) {
  const target = jobPath(id);
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  const payload = `${JSON.stringify(job, null, 2)}\n`;
  await fs.writeFile(tmp, payload, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < 14; attempt++) {
    try {
      if (process.platform === 'win32') {
        // rename() cannot replace an existing file on Windows if it's locked.
        // Remove destination first when possible, then rename.
        try {
          await fs.unlink(target);
        } catch (unlinkErr) {
          if (unlinkErr.code !== 'ENOENT') {
            // Still try rename / fallback below
          }
        }
      }
      await fs.rename(tmp, target);
      return;
    } catch (err) {
      lastErr = err;
      const retryable = ['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'EIO'].includes(err.code);
      if (!retryable) break;
      await sleep(40 + attempt * 45);
    }
  }

  // Last resort: overwrite in place (brief window, but job won't fail)
  try {
    await fs.writeFile(target, payload, 'utf8');
    await fs.unlink(tmp).catch(() => {});
    return;
  } catch (writeErr) {
    await fs.unlink(tmp).catch(() => {});
    throw lastErr || writeErr;
  }
}

export function createJobId() {
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `job_${stamp}_${rand}`;
}

/**
 * @param {object} initial
 */
export async function createJob(initial) {
  await ensureDirs();
  const now = new Date().toISOString();
  const job = {
    id: initial.id,
    url: initial.url,
    status: 'queued',
    step: 'Queued',
    progress: 0,
    options: initial.options || {},
    videoPath: null,
    transcriptPath: null,
    source: null,
    moments: [],
    clips: [],
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  await writeJobAtomic(job.id, job);
  return job;
}

export async function getJob(id) {
  await ensureDirs();
  const file = jobPath(id);

  // Retry briefly if another write is mid-flight (empty / partial JSON).
  let lastErr = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const raw = await fs.readFile(file, 'utf8');
      if (!raw.trim()) {
        lastErr = new SyntaxError('Unexpected end of JSON input');
        await sleep(25 + attempt * 15);
        continue;
      }
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      if (err instanceof SyntaxError) {
        lastErr = err;
        await sleep(25 + attempt * 15);
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error(`Could not read job ${id}`);
}

/**
 * @param {string} id
 * @param {object} patch
 */
export async function updateJob(id, patch) {
  return withJobLock(id, async () => {
    const job = await getJob(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    const next = {
      ...job,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await writeJobAtomic(id, next);
    return next;
  });
}

/**
 * Shape returned to the API client.
 * @param {object} job
 */
export function toPublicJob(job) {
  const mode = job.options?.mode === 'highlights' ? 'highlights' : 'shorts';
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    step: job.step,
    progress: job.progress,
    error: job.error,
    mode,
    options: job.options || null,
    source: job.source || null,
    clips: (job.clips || []).map((c) => ({
      id: c.id,
      file: `/api/clips/${c.filename}`,
      thumbnail: c.thumbnailFilename ? `/api/clips/${c.thumbnailFilename}` : null,
      start: c.start,
      end: c.end,
      score: c.score,
      hook: c.hook,
      layout: c.layout || (mode === 'highlights' ? 'landscape' : 'fill'),
      mode: c.mode || mode,
      title: c.title || c.hook || null,
      description: c.description || null,
      caption: c.caption || null,
      hashtags: c.hashtags || [],
      thumbnail_text: c.thumbnail_text || null,
      cta: c.cta || null,
      platform: c.platform || (mode === 'highlights' ? 'youtube' : 'youtube_shorts'),
      duration: c.duration ?? Math.max(0, (c.end || 0) - (c.start || 0)),
      source_url: c.source_url || job.url || null,
      source_title: c.source_title || job.source?.title || null,
      source_channel: c.source_channel || job.source?.channel || null,
      source_video_id: c.source_video_id || job.source?.videoId || null,
      license: c.license || 'unknown',
      music_detected: c.music_detected || 'unknown',
      copyright_risk: c.copyright_risk || 'medium',
      attribution: c.attribution || null,
      rights_notes: c.rights_notes || null,
    })),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
