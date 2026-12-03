import { drawCroppedFrame } from './crop.js';
import { buildCssFilter } from './effects.js';
import { drawTextOverlays } from './textOverlay.jsx';

/**
 * Export edited clip in-browser via canvas + MediaRecorder.
 * Uses dedicated media elements so the preview player is untouched.
 * WebCodecs support is detected for UI hints; encode path is MediaRecorder (WebM/MP4).
 *
 * @returns {Promise<{ blob: Blob, filename: string, mime: string }>}
 */
export async function exportEditedClip({
  sourceUrl,
  musicUrl,
  edit,
  outWidth,
  outHeight,
  basename = 'edited',
  onProgress,
}) {
  if (!sourceUrl) throw new Error('Missing clip URL for export.');

  const video = document.createElement('video');
  video.src = sourceUrl;
  video.crossOrigin = 'anonymous';
  video.playsInline = true;
  video.preload = 'auto';
  video.muted = false;
  await loadMedia(video);

  const trimStart = Math.max(0, Number(edit.trim?.start) || 0);
  const trimEnd = Math.max(
    trimStart + 0.2,
    Math.min(Number(edit.trim?.end) || video.duration || trimStart + 0.2, video.duration || trimStart + 0.2)
  );
  const speed = clamp(Number(edit.effects?.speed) || 1, 0.5, 2);
  const duration = (trimEnd - trimStart) / speed;
  const fps = 30;
  const filter = buildCssFilter(edit.effects);

  const canvas = document.createElement('canvas');
  canvas.width = outWidth;
  canvas.height = outHeight;
  const ctx = canvas.getContext('2d', { alpha: false });

  const canvasStream = canvas.captureStream(fps);
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') await audioCtx.resume();
  const dest = audioCtx.createMediaStreamDestination();

  const videoSource = audioCtx.createMediaElementSource(video);
  const videoGain = audioCtx.createGain();
  videoGain.gain.value = 1;
  videoSource.connect(videoGain);
  videoGain.connect(dest);

  let musicEl = null;
  let musicSource = null;
  if (musicUrl) {
    musicEl = document.createElement('audio');
    musicEl.src = musicUrl;
    musicEl.crossOrigin = 'anonymous';
    musicEl.loop = true;
    musicEl.preload = 'auto';
    await loadMedia(musicEl);
    musicSource = audioCtx.createMediaElementSource(musicEl);
    const musicGain = audioCtx.createGain();
    const vol = Number(edit.music?.volume ?? 0.35);
    const fadeIn = Math.max(0, Number(edit.music?.fadeIn) || 0);
    const fadeOut = Math.max(0, Number(edit.music?.fadeOut) || 0);
    const now = audioCtx.currentTime;
    musicGain.gain.setValueAtTime(0, now);
    musicGain.gain.linearRampToValueAtTime(vol, now + Math.min(fadeIn, duration / 2));
    if (fadeOut > 0 && duration > fadeOut + 0.05) {
      musicGain.gain.setValueAtTime(vol, now + duration - fadeOut);
      musicGain.gain.linearRampToValueAtTime(0, now + duration);
    }
    musicSource.connect(musicGain);
    musicGain.connect(dest);
  }

  const tracks = [...canvasStream.getVideoTracks(), ...dest.stream.getAudioTracks()];
  const mixed = new MediaStream(tracks);
  const mime = pickMimeType();
  const recorder = new MediaRecorder(
    mixed,
    mime ? { mimeType: mime, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 }
  );
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data?.size) chunks.push(e.data);
  };
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = () => resolve();
    recorder.onerror = (e) => reject(e.error || new Error('MediaRecorder failed'));
  });

  video.playbackRate = speed;
  video.currentTime = trimStart;
  await waitEvent(video, 'seeked', 8000);

  recorder.start(200);
  onProgress?.(0.02);

  if (musicEl) {
    musicEl.currentTime = 0;
    await musicEl.play().catch(() => {});
  }
  await video.play();

  let raf = 0;
  const startedAt = performance.now();
  const wallMs = duration * 1000;

  try {
    await new Promise((resolve, reject) => {
      const tick = () => {
        try {
          const elapsed = performance.now() - startedAt;
          if (video.currentTime >= trimEnd - 0.03 || elapsed >= wallMs + 300) {
            resolve();
            return;
          }
          drawCroppedFrame(
            ctx,
            video,
            edit.crop || { x: 0, y: 0, w: 1, h: 1 },
            outWidth,
            outHeight,
            filter
          );
          drawTextOverlays(ctx, edit.texts || [], outWidth, outHeight);
          onProgress?.(clamp(elapsed / wallMs, 0, 0.97));
          raf = requestAnimationFrame(tick);
        } catch (err) {
          reject(err);
        }
      };
      raf = requestAnimationFrame(tick);
    });
  } finally {
    cancelAnimationFrame(raf);
    video.pause();
    if (musicEl) musicEl.pause();
  }

  drawCroppedFrame(ctx, video, edit.crop || { x: 0, y: 0, w: 1, h: 1 }, outWidth, outHeight, filter);
  drawTextOverlays(ctx, edit.texts || [], outWidth, outHeight);

  // Brief settle so last frames flush into the recorder
  await sleep(120);
  recorder.stop();
  await stopped;
  onProgress?.(1);

  try {
    await audioCtx.close();
  } catch {
    /* ignore */
  }

  const outMime = mime || chunks[0]?.type || 'video/webm';
  const blob = new Blob(chunks, { type: outMime });
  if (!blob.size) throw new Error('Export produced an empty file.');
  const ext = outMime.includes('mp4') ? 'mp4' : 'webm';
  return { blob, filename: `${basename}.${ext}`, mime: outMime };
}

export function supportsWebCodecs() {
  return typeof window !== 'undefined' && 'VideoEncoder' in window && 'VideoDecoder' in window;
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function pickMimeType() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const t of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(t)) return t;
  }
  return '';
}

function loadMedia(el) {
  return new Promise((resolve, reject) => {
    if (el.readyState >= 1 && (el.duration || el.videoWidth)) {
      resolve();
      return;
    }
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Failed to load media for export'));
    };
    const cleanup = () => {
      el.removeEventListener('loadeddata', onOk);
      el.removeEventListener('error', onErr);
    };
    el.addEventListener('loadeddata', onOk, { once: true });
    el.addEventListener('error', onErr, { once: true });
    el.load();
  });
}

function waitEvent(el, event, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for ${event}`));
    }, timeoutMs);
    const onOk = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(t);
      el.removeEventListener(event, onOk);
    };
    el.addEventListener(event, onOk, { once: true });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}
