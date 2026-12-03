import { useRef } from 'react';

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

export function formatTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r.toFixed(1).padStart(4, '0')}`;
}

/**
 * Simple CapCut-like trim bar with in/out handles + playhead.
 */
export function TrimTimeline({
  duration,
  trimStart,
  trimEnd,
  currentTime,
  onChangeTrim,
  onSeek,
}) {
  const trackRef = useRef(null);
  const dur = Math.max(0.1, duration || 0.1);
  const startPct = (trimStart / dur) * 100;
  const endPct = (trimEnd / dur) * 100;
  const playPct = (currentTime / dur) * 100;

  function posToTime(clientX) {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const t = ((clientX - rect.left) / rect.width) * dur;
    return clamp(t, 0, dur);
  }

  function beginDrag(kind, e) {
    e.preventDefault();
    e.stopPropagation();
    const move = (ev) => {
      const t = posToTime(ev.clientX);
      if (kind === 'start') {
        onChangeTrim({ start: clamp(t, 0, trimEnd - 0.2), end: trimEnd });
      } else if (kind === 'end') {
        onChangeTrim({ start: trimStart, end: clamp(t, trimStart + 0.2, dur) });
      } else {
        onSeek?.(clamp(t, trimStart, trimEnd));
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    move(e);
  }

  return (
    <div className="ed-timeline">
      <div className="ed-timeline-meta">
        <span>
          In {formatTime(trimStart)} → Out {formatTime(trimEnd)}
        </span>
        <span>{formatTime(Math.max(0, trimEnd - trimStart))} selected</span>
      </div>
      <div
        className="ed-timeline-track"
        ref={trackRef}
        onPointerDown={(e) => beginDrag('seek', e)}
      >
        <div
          className="ed-timeline-range"
          style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%` }}
        />
        <div className="ed-timeline-playhead" style={{ left: `${playPct}%` }} />
        <button
          type="button"
          className="ed-handle ed-handle-start"
          style={{ left: `${startPct}%` }}
          aria-label="Trim start"
          onPointerDown={(e) => beginDrag('start', e)}
        />
        <button
          type="button"
          className="ed-handle ed-handle-end"
          style={{ left: `${endPct}%` }}
          aria-label="Trim end"
          onPointerDown={(e) => beginDrag('end', e)}
        />
      </div>
    </div>
  );
}
