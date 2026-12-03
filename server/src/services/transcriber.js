import path from 'path';
import fs from 'fs';
import fsp from 'fs/promises';
import { fileURLToPath } from 'url';
import { run } from '../utils/exec.js';
import { resolveLanguage } from '../utils/language.js';
import { TRANSCRIPTS_DIR } from './jobStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../scripts/whisper_transcribe.py');
const VENV_PYTHON = path.resolve(__dirname, '../../.venv/bin/python');

function resolvePython() {
  if (process.env.LOCALCLIP_PYTHON) return process.env.LOCALCLIP_PYTHON;
  try {
    fs.accessSync(VENV_PYTHON, fs.constants.X_OK);
    return VENV_PYTHON;
  } catch {
    return 'python3';
  }
}

/**
 * Transcribe a local video/audio file with the Python faster-whisper sidecar.
 * @param {string} videoPath
 * @param {string} jobId
 * @param {{ model?: string, language?: string|null, fast?: boolean, noWords?: boolean }} [opts]
 * @returns {Promise<{ transcriptPath: string, transcript: object }>}
 */
export async function transcribe(videoPath, jobId, opts = {}) {
  const python = resolvePython();

  await fsp.mkdir(TRANSCRIPTS_DIR, { recursive: true });
  const transcriptPath = path.join(TRANSCRIPTS_DIR, `${jobId}.json`);
  const model = opts.model || process.env.WHISPER_MODEL || 'tiny';
  const language = resolveLanguage(opts.language);

  const timeoutMs = Number(process.env.TRANSCRIBE_TIMEOUT_MS || 8 * 60 * 60 * 1000);
  const args = [SCRIPT, videoPath, transcriptPath, '--model', model];
  if (language) args.push('--language', language);
  if (opts.fast) args.push('--fast');
  // Fast mode already skips words; honor explicit noWords too
  if (opts.noWords || opts.fast) args.push('--no-words');

  const result = await run(python, args, { timeoutMs });

  if (result.code !== 0) {
    const msg = (result.stderr || result.stdout || '').trim();
    if (/No module named ['"]faster_whisper['"]/i.test(msg) || /ModuleNotFoundError/i.test(msg)) {
      throw new Error(
        'faster-whisper is not installed. Run: pip3 install faster-whisper'
      );
    }
    throw new Error(`Transcription failed: ${truncate(msg || `exit ${result.code}`)}`);
  }

  let transcript;
  try {
    const raw = await fsp.readFile(transcriptPath, 'utf8');
    transcript = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Could not read transcript output: ${err.message}`);
  }

  if (!transcript.segments || !Array.isArray(transcript.segments)) {
    throw new Error('Transcript JSON is missing a segments array.');
  }

  return { transcriptPath, transcript };
}

function truncate(s, n = 500) {
  const t = (s || '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}
