import { useState } from 'react';
import { Link } from 'react-router-dom';

export default function ClipCard({ clip, jobId }) {
  const duration = Math.max(0, Number(clip.duration ?? ((clip.end || 0) - (clip.start || 0))));
  const [copied, setCopied] = useState('');

  async function copyField(label, value) {
    const text = Array.isArray(value) ? value.join(' ') : String(value || '');
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(''), 1200);
    } catch {
      setCopied('');
    }
  }

  const risk = clip.copyright_risk || 'medium';
  const isLandscape = clip.mode === 'highlights' || clip.layout === 'landscape';
  const layoutLabel =
    clip.layout === 'split'
      ? 'face split'
      : clip.layout === 'split_feed'
        ? 'facecam + kill feed'
        : clip.layout === 'gameplay'
          ? 'gameplay blur'
          : clip.layout === 'landscape'
            ? 'landscape'
            : isLandscape
              ? 'landscape'
              : '9:16';

  return (
    <article className={`clip-card ${isLandscape ? 'clip-card-landscape' : ''}`}>
      <div className={`clip-media ${isLandscape ? 'clip-media-landscape' : ''}`}>
        <video
          src={clip.file}
          poster={clip.thumbnail || undefined}
          controls
          playsInline
          preload="metadata"
        />
      </div>
      <div className="clip-body">
        <p className="clip-title">{clip.title || clip.hook || 'Clip'}</p>
        <p className="clip-hook">{clip.hook}</p>

        <div className="clip-meta">
          <span className="score">Score {clip.score}</span>
          <span className="duration">
            {duration.toFixed(0)}s · {layoutLabel}
          </span>
        </div>

        {clip.thumbnail ? (
          <div className="thumb-preview">
            <img src={clip.thumbnail} alt="Clip thumbnail" loading="lazy" />
          </div>
        ) : null}

        <div className={`risk-badge risk-${risk}`} title={clip.rights_notes || ''}>
          copyright_risk: {risk}
          {clip.music_detected && clip.music_detected !== 'unknown'
            ? ` · music: ${clip.music_detected}`
            : ''}
        </div>

        <Field label="title" value={clip.title} onCopy={copyField} />
        <Field label="caption" value={clip.caption} onCopy={copyField} />
        <Field label="description" value={clip.description} onCopy={copyField} />
        <Field
          label="hashtags"
          value={(clip.hashtags || []).join(' ')}
          onCopy={copyField}
        />
        <Field label="cta" value={clip.cta} onCopy={copyField} />
        <Field label="thumbnail_text" value={clip.thumbnail_text} onCopy={copyField} />
        <Field label="attribution" value={clip.attribution} onCopy={copyField} />
        <Field label="source_channel" value={clip.source_channel} onCopy={copyField} />
        <Field label="source_url" value={clip.source_url} onCopy={copyField} />

        {copied ? <p className="copied-toast">Copied {copied}</p> : null}

        <div className="clip-actions">
          {jobId && clip.file ? (
            <Link
              className="edit-btn"
              to={`/jobs/${encodeURIComponent(jobId)}/edit/${encodeURIComponent(clip.id)}`}
              state={{ clip }}
            >
              Edit
            </Link>
          ) : null}
          <a className="download-btn" href={clip.file} download>
            Download video
          </a>
          {clip.thumbnail ? (
            <a className="download-btn download-btn-secondary" href={clip.thumbnail} download>
              Download thumbnail
            </a>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function Field({ label, value, onCopy }) {
  if (!value) return null;
  return (
    <div className="meta-field">
      <div className="meta-field-top">
        <span className="meta-key">{label}</span>
        <button type="button" className="copy-btn" onClick={() => onCopy(label, value)}>
          Copy
        </button>
      </div>
      <p className="meta-val">{value}</p>
    </div>
  );
}
