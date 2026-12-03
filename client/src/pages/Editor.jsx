import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { getJob } from '../api.js';
import { ASPECT_PRESETS, cropForAspect, drawCroppedFrame, fullCrop } from '../editor/crop.js';
import { DEFAULT_EFFECTS, buildCssFilter } from '../editor/effects.js';
import {
  downloadBlob,
  exportEditedClip,
  supportsWebCodecs,
} from '../editor/exportWebCodecs.js';
import { TextPanel, createTextItem, drawTextOverlays } from '../editor/textOverlay.jsx';
import { TrimTimeline, formatTime } from '../editor/timeline.jsx';
import '../editor/editor.css';

export default function Editor() {
  const { id: jobId, clipId } = useParams();
  const location = useLocation();
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const musicRef = useRef(null);
  const rafRef = useRef(0);
  const initedRef = useRef(false);

  const [clip, setClip] = useState(location.state?.clip || null);
  const [loadError, setLoadError] = useState('');
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [videoSize, setVideoSize] = useState({ w: 1080, h: 1920 });
  const [tab, setTab] = useState('trim');
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportError, setExportError] = useState('');

  const [trim, setTrim] = useState({ start: 0, end: 1 });
  const [aspect, setAspect] = useState('original');
  const [crop, setCrop] = useState(fullCrop());
  const [texts, setTexts] = useState([]);
  const [effects, setEffects] = useState({ ...DEFAULT_EFFECTS });
  const [music, setMusic] = useState({
    url: null,
    name: '',
    volume: 0.35,
    fadeIn: 0.4,
    fadeOut: 0.6,
  });

  // Load clip from navigation state or job poll (generate flow untouched)
  useEffect(() => {
    let cancelled = false;
    async function ensureClip() {
      if (location.state?.clip?.file) {
        setClip(location.state.clip);
        return;
      }
      try {
        const job = await getJob(jobId);
        if (cancelled) return;
        const found = (job.clips || []).find((c) => String(c.id) === String(clipId));
        if (!found) {
          setLoadError('Clip not found. Generate clips first, then open Edit.');
          return;
        }
        setClip(found);
      } catch (err) {
        if (!cancelled) setLoadError(err.message || 'Failed to load clip');
      }
    }
    ensureClip();
    return () => {
      cancelled = true;
    };
  }, [jobId, clipId, location.state]);

  const outSize = useMemo(() => {
    const preset = ASPECT_PRESETS.find((p) => p.id === aspect);
    if (!preset?.ratio) {
      // match source orientation, capped
      const maxEdge = 1280;
      const { w, h } = videoSize;
      if (w >= h) {
        const width = Math.min(maxEdge, w);
        return { w: even(width), h: even(Math.round((width * h) / w)) };
      }
      const height = Math.min(maxEdge, h);
      return { w: even(Math.round((height * w) / h)), h: even(height) };
    }
    if (preset.ratio < 1) {
      // vertical
      return { w: 1080, h: even(Math.round(1080 / preset.ratio)) };
    }
    return { w: 1280, h: even(Math.round(1280 / preset.ratio)) };
  }, [aspect, videoSize]);

  const paint = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !video.videoWidth) return;
    const ctx = canvas.getContext('2d');
    if (canvas.width !== outSize.w || canvas.height !== outSize.h) {
      canvas.width = outSize.w;
      canvas.height = outSize.h;
    }
    drawCroppedFrame(ctx, video, crop, outSize.w, outSize.h, buildCssFilter(effects));
    drawTextOverlays(ctx, texts, outSize.w, outSize.h);
  }, [crop, effects, texts, outSize]);

  useEffect(() => {
    const loop = () => {
      paint();
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [paint]);

  function onLoadedMeta() {
    const video = videoRef.current;
    if (!video) return;
    const dur = video.duration || 0;
    setDuration(dur);
    setVideoSize({ w: video.videoWidth || 1080, h: video.videoHeight || 1920 });
    setCurrentTime(0);
    if (!initedRef.current) {
      initedRef.current = true;
      setTrim({ start: 0, end: dur });
      setCrop(fullCrop());
      if (clip?.caption) {
        setTexts([createTextItem({ text: String(clip.caption).slice(0, 120), y: 0.85 })]);
      }
    }
    paint();
  }

  function onTimeUpdate() {
    const video = videoRef.current;
    if (!video) return;
    setCurrentTime(video.currentTime);
    if (playing && video.currentTime >= trim.end - 0.05) {
      video.pause();
      video.currentTime = trim.start;
      setPlaying(false);
      if (musicRef.current) {
        musicRef.current.pause();
        musicRef.current.currentTime = 0;
      }
    }
  }

  async function togglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (playing) {
      video.pause();
      musicRef.current?.pause();
      setPlaying(false);
      return;
    }
    if (video.currentTime < trim.start || video.currentTime >= trim.end) {
      video.currentTime = trim.start;
      await waitSeek(video);
    }
    video.playbackRate = effects.speed || 1;
    await video.play();
    if (music.url && musicRef.current) {
      musicRef.current.volume = music.volume;
      musicRef.current.play().catch(() => {});
    }
    setPlaying(true);
  }

  function seekTo(t) {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = t;
    setCurrentTime(t);
  }

  function applyAspect(id) {
    setAspect(id);
    const preset = ASPECT_PRESETS.find((p) => p.id === id);
    const next = cropForAspect(videoSize.w, videoSize.h, preset?.ratio ?? null);
    setCrop(next);
  }

  function updateText(id, patch) {
    if (patch === null) {
      setTexts((prev) => prev.filter((t) => t.id !== id));
      return;
    }
    setTexts((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }

  function onMusicFile(file) {
    if (music.url) URL.revokeObjectURL(music.url);
    if (!file) {
      setMusic((m) => ({ ...m, url: null, name: '' }));
      return;
    }
    const url = URL.createObjectURL(file);
    setMusic((m) => ({ ...m, url, name: file.name }));
  }

  async function handleExport() {
    if (!clip?.file) return;
    setExportError('');
    setExporting(true);
    setExportProgress(0);
    videoRef.current?.pause();
    musicRef.current?.pause();
    setPlaying(false);
    try {
      const result = await exportEditedClip({
        sourceUrl: clip.file,
        musicUrl: music.url,
        edit: {
          trim,
          crop,
          texts,
          effects,
          music: {
            volume: music.volume,
            fadeIn: music.fadeIn,
            fadeOut: music.fadeOut,
          },
        },
        outWidth: outSize.w,
        outHeight: outSize.h,
        basename: `localclip_${clip.id || 'clip'}_edit`,
        onProgress: setExportProgress,
      });
      downloadBlob(result.blob, result.filename);
    } catch (err) {
      setExportError(err.message || 'Export failed');
    } finally {
      setExporting(false);
    }
  }

  useEffect(() => {
    return () => {
      if (music.url) URL.revokeObjectURL(music.url);
    };
  }, [music.url]);

  if (loadError) {
    return (
      <section className="editor-page">
        <Link to={jobId ? `/jobs/${jobId}` : '/'} className="back-link">
          ← Back to clips
        </Link>
        <p className="form-error">{loadError}</p>
      </section>
    );
  }

  if (!clip?.file) {
    return (
      <section className="editor-page">
        <p className="muted">Loading editor…</p>
      </section>
    );
  }

  return (
    <section className="editor-page">
      <div className="editor-top">
        <Link to={`/jobs/${encodeURIComponent(jobId)}`} className="back-link">
          ← Back to clips
        </Link>
        <div className="editor-top-main">
          <h1>Edit clip</h1>
          <p className="muted">
            {clip.title || clip.hook || `Clip ${clip.id}`} · in-browser editor
            {supportsWebCodecs() ? ' · WebCodecs available' : ''}
          </p>
        </div>
        <button
          type="button"
          className="primary-btn editor-export-btn"
          onClick={handleExport}
          disabled={exporting}
        >
          {exporting ? `Exporting ${Math.round(exportProgress * 100)}%…` : 'Export'}
        </button>
      </div>

      {exportError ? <p className="form-error">{exportError}</p> : null}

      <div className="editor-layout">
        <div className="editor-preview-col">
          <div className="editor-stage">
            <canvas ref={canvasRef} className="editor-canvas" />
            <video
              ref={videoRef}
              src={clip.file}
              className="editor-video-hidden"
              playsInline
              preload="auto"
              crossOrigin="anonymous"
              onLoadedMetadata={onLoadedMeta}
              onTimeUpdate={onTimeUpdate}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
            />
            {music.url ? (
              <audio ref={musicRef} src={music.url} loop preload="auto" />
            ) : null}
          </div>

          <div className="editor-transport">
            <button type="button" className="ed-ghost-btn" onClick={togglePlay}>
              {playing ? 'Pause' : 'Play'}
            </button>
            <span className="ed-time">
              {formatTime(currentTime)} / {formatTime(duration)}
            </span>
            <span className="ed-time">
              Out {outSize.w}×{outSize.h}
            </span>
          </div>

          <TrimTimeline
            duration={duration}
            trimStart={trim.start}
            trimEnd={trim.end}
            currentTime={currentTime}
            onChangeTrim={(next) => {
              setTrim(next);
              if (currentTime < next.start || currentTime > next.end) seekTo(next.start);
            }}
            onSeek={seekTo}
          />
        </div>

        <aside className="editor-tools">
          <div className="ed-tabs" role="tablist">
            {[
              ['trim', 'Trim'],
              ['crop', 'Crop'],
              ['text', 'Text'],
              ['music', 'Music'],
              ['effects', 'Effects'],
            ].map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                className={`ed-tab ${tab === id ? 'active' : ''}`}
                aria-selected={tab === id}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === 'trim' ? (
            <div className="ed-panel">
              <h3>Trim</h3>
              <p className="ed-muted">Drag the handles on the timeline to set in/out points.</p>
              <div className="ed-row">
                <label>
                  Start (s)
                  <input
                    type="number"
                    min={0}
                    max={trim.end}
                    step={0.1}
                    value={Number(trim.start.toFixed(1))}
                    onChange={(e) =>
                      setTrim((t) => ({
                        ...t,
                        start: Math.min(Number(e.target.value) || 0, t.end - 0.2),
                      }))
                    }
                  />
                </label>
                <label>
                  End (s)
                  <input
                    type="number"
                    min={trim.start}
                    max={duration}
                    step={0.1}
                    value={Number(trim.end.toFixed(1))}
                    onChange={(e) =>
                      setTrim((t) => ({
                        ...t,
                        end: Math.max(Number(e.target.value) || t.start + 0.2, t.start + 0.2),
                      }))
                    }
                  />
                </label>
              </div>
            </div>
          ) : null}

          {tab === 'crop' ? (
            <div className="ed-panel">
              <h3>Crop / reframe</h3>
              <div className="ed-preset-row">
                {ASPECT_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`ed-chip ${aspect === p.id ? 'active' : ''}`}
                    onClick={() => applyAspect(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <p className="ed-muted">Centered crop for the selected aspect. Export uses this frame.</p>
            </div>
          ) : null}

          {tab === 'text' ? (
            <TextPanel
              texts={texts}
              suggestedCaption={clip.caption}
              onAdd={(item) => setTexts((prev) => [...prev, item])}
              onChange={updateText}
            />
          ) : null}

          {tab === 'music' ? (
            <div className="ed-panel">
              <h3>Music</h3>
              <label className="ed-file">
                <span>{music.name || 'Upload audio file'}</span>
                <input
                  type="file"
                  accept="audio/*"
                  onChange={(e) => onMusicFile(e.target.files?.[0] || null)}
                />
              </label>
              {music.url ? (
                <button type="button" className="ed-danger-btn" onClick={() => onMusicFile(null)}>
                  Remove music
                </button>
              ) : null}
              <label>
                Volume
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(music.volume * 100)}
                  onChange={(e) => {
                    const volume = Number(e.target.value) / 100;
                    setMusic((m) => ({ ...m, volume }));
                    if (musicRef.current) musicRef.current.volume = volume;
                  }}
                />
              </label>
              <div className="ed-row">
                <label>
                  Fade in
                  <input
                    type="number"
                    min={0}
                    max={5}
                    step={0.1}
                    value={music.fadeIn}
                    onChange={(e) =>
                      setMusic((m) => ({ ...m, fadeIn: Number(e.target.value) || 0 }))
                    }
                  />
                </label>
                <label>
                  Fade out
                  <input
                    type="number"
                    min={0}
                    max={5}
                    step={0.1}
                    value={music.fadeOut}
                    onChange={(e) =>
                      setMusic((m) => ({ ...m, fadeOut: Number(e.target.value) || 0 }))
                    }
                  />
                </label>
              </div>
            </div>
          ) : null}

          {tab === 'effects' ? (
            <div className="ed-panel">
              <h3>Effects</h3>
              {[
                ['brightness', 'Brightness', 50, 150],
                ['contrast', 'Contrast', 50, 150],
                ['saturation', 'Saturation', 0, 200],
              ].map(([key, label, min, max]) => (
                <label key={key}>
                  {label} ({effects[key]})
                  <input
                    type="range"
                    min={min}
                    max={max}
                    value={effects[key]}
                    onChange={(e) =>
                      setEffects((prev) => ({ ...prev, [key]: Number(e.target.value) }))
                    }
                  />
                </label>
              ))}
              <label>
                Speed ({effects.speed.toFixed(2)}x)
                <input
                  type="range"
                  min={75}
                  max={150}
                  value={Math.round(effects.speed * 100)}
                  onChange={(e) => {
                    const speed = Number(e.target.value) / 100;
                    setEffects((prev) => ({ ...prev, speed }));
                    if (videoRef.current) videoRef.current.playbackRate = speed;
                  }}
                />
              </label>
              <button
                type="button"
                className="ed-ghost-btn"
                onClick={() => {
                  setEffects({ ...DEFAULT_EFFECTS });
                  if (videoRef.current) videoRef.current.playbackRate = 1;
                }}
              >
                Reset effects
              </button>
            </div>
          ) : null}
        </aside>
      </div>
    </section>
  );
}

function even(n) {
  const v = Math.round(n);
  return v % 2 === 0 ? v : v + 1;
}

function waitSeek(video) {
  return new Promise((resolve) => {
    if (video.seeking) {
      video.addEventListener('seeked', () => resolve(), { once: true });
    } else resolve();
  });
}
