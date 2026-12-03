import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { getJob } from '../api.js';
import Progress from '../components/Progress.jsx';
import ClipCard from '../components/ClipCard.jsx';

const TERMINAL = new Set(['done', 'failed']);

export default function Job() {
  const { id } = useParams();
  const [job, setJob] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    let timer;

    async function poll() {
      try {
        const data = await getJob(id);
        if (cancelled) return;
        setJob(data);
        setError('');
        if (!TERMINAL.has(data.status)) {
          timer = setTimeout(poll, 1500);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err.message || 'Failed to load job');
        timer = setTimeout(poll, 3000);
      }
    }

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [id]);

  return (
    <section className="job-page">
      <div className="job-header">
        <Link to="/" className="back-link">
          ← New clip
        </Link>
        <h1>Job</h1>
        <p className="job-id">{id}</p>
      </div>

      {error && !job ? <p className="form-error">{error}</p> : null}

      {job ? (
        <>
          {job.status !== 'done' && job.status !== 'failed' ? (
            <Progress status={job.status} step={job.step} progress={job.progress} />
          ) : null}

          {job.status === 'failed' ? (
            <div className="error-panel">
              <h2>Something went wrong</h2>
              <p>{job.error || 'Unknown error'}</p>
              {job.step ? (
                <p className="muted">Stopped while: {job.step}</p>
              ) : null}
              <Link to="/" className="primary-btn inline">
                Try another URL
              </Link>
            </div>
          ) : null}

          {job.status === 'done' ? (
            <div className="clips-section">
              <div className="clips-heading">
                <h2>Your clips</h2>
                <p>
                  {job.clips?.length || 0}{' '}
                  {job.mode === 'highlights'
                    ? 'landscape highlight clips ready'
                    : 'vertical Shorts ready'}
                </p>
              </div>
              <div
                className={`clips-grid ${job.mode === 'highlights' ? 'clips-grid-landscape' : ''}`}
              >
                {(job.clips || []).map((clip) => (
                  <ClipCard key={clip.id} clip={clip} jobId={id} />
                ))}
              </div>
            </div>
          ) : null}

          {job.status !== 'done' && job.status !== 'failed' ? (
            <p className="muted job-url" title={job.url}>
              Source: {job.url}
            </p>
          ) : null}
        </>
      ) : (
        !error && <p className="muted">Loading job…</p>
      )}
    </section>
  );
}
