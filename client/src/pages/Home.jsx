import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import UrlForm from '../components/UrlForm.jsx';
import { createJob } from '../api.js';

export default function Home() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);

  async function handleSubmit(payload) {
    setLoading(true);
    try {
      const job = await createJob(payload);
      navigate(`/jobs/${job.id}`);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="home">
      <div className="hero">
        <h1 className="brand-hero">LocalClip</h1>
        <p className="subtitle">Paste a YouTube link. Get Shorts clips on your PC.</p>
      </div>
      <UrlForm onSubmit={handleSubmit} loading={loading} />
      <p className="footnote">
        100% local MVP — yt-dlp, faster-whisper, and FFmpeg. No paid APIs. No watermark.
      </p>
    </section>
  );
}
