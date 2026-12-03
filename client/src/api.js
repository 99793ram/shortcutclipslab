export async function createJob({
  url,
  mode,
  maxClips,
  minSeconds,
  maxSeconds,
  subtitles,
  faceDetect,
  shortsStyle,
  quality,
  useCustomTimes,
  customMode,
  customRanges,
}) {
  const res = await fetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      mode,
      maxClips,
      minSeconds,
      maxSeconds,
      subtitles: Boolean(subtitles),
      faceDetect: Boolean(faceDetect),
      shortsStyle: shortsStyle || 'auto',
      quality: Number(quality) || 1080,
      useCustomTimes: Boolean(useCustomTimes),
      ...(useCustomTimes
        ? {
            customMode: customMode === 'one' ? 'one' : 'multiple',
            customRanges: customRanges || [],
          }
        : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to create job (${res.status})`);
  }
  return data;
}

export async function getJob(id) {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Failed to load job (${res.status})`);
  }
  return data;
}

export async function getHealth() {
  const res = await fetch('/api/health');
  return res.json();
}
