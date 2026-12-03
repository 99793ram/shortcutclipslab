import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { run } from '../utils/exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, '../../scripts/detect_face.py');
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
 * Detect whether a usable face exists in [start, end] and return crop for split layout.
 * @param {string} videoPath
 * @param {number} start
 * @param {number} end
 * @param {{ mode?: 'split'|'fill', samples?: number }} [opts]
 */
export async function detectFaceLayout(videoPath, start, end, opts = {}) {
  const mode = opts.mode === 'fill' ? 'fill' : 'split';
  const samples = String(opts.samples || (mode === 'fill' ? 14 : 12));
  const python = resolvePython();
  const result = await run(
    python,
    [
      SCRIPT,
      videoPath,
      '--start',
      String(start),
      '--end',
      String(end),
      '--samples',
      samples,
      '--mode',
      mode,
      '--json',
    ],
    { timeoutMs: 3 * 60 * 1000 }
  );

  if (result.code !== 0) {
    console.warn('[faceDetect] detector failed, falling back to fill layout:', result.stderr);
    return { found: false, layout: 'fill' };
  }

  try {
    const line = (result.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    const data = JSON.parse(line);
    if (!data || typeof data !== 'object') {
      return { found: false, layout: 'fill' };
    }
    if (mode === 'fill') {
      return {
        found: Boolean(data.found),
        layout: 'fill',
        fillCrop: data.fillCrop || null,
        focus: data.focus || 'center',
        voiceSide: data.voiceSide || null,
        faces: data.faces || [],
        people: data.people || 0,
        videoWidth: data.videoWidth,
        videoHeight: data.videoHeight,
      };
    }
    const layout = data.layout === 'split' && data.found ? 'split' : 'fill';
    return {
      found: Boolean(data.found) && layout === 'split',
      layout,
      crop: data.crop || null,
      gameCrop: data.gameCrop || null,
      cover: data.cover || null,
      fillCrop: data.fillCrop || null,
      focus: data.focus || null,
      face: data.face || null,
      videoWidth: data.videoWidth,
      videoHeight: data.videoHeight,
      reason: data.reason || null,
    };
  } catch (err) {
    console.warn('[faceDetect] bad detector output:', err.message);
    return { found: false, layout: 'fill' };
  }
}
