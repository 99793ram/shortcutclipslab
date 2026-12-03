const STEPS = [
  { key: 'downloading', label: 'Downloading video' },
  { key: 'transcribing', label: 'Transcribing audio' },
  { key: 'selecting', label: 'Finding highlights' },
  { key: 'rendering', label: 'Rendering Shorts' },
];

const STATUS_TO_INDEX = {
  queued: 0,
  downloading: 0,
  transcribing: 1,
  selecting: 2,
  rendering: 3,
  done: 4,
};

function inferActiveKey(status, stepText) {
  if (STATUS_TO_INDEX[status] !== undefined && status !== 'failed' && status !== 'queued') {
    return STEPS[Math.min(STATUS_TO_INDEX[status], STEPS.length - 1)]?.key;
  }
  const t = String(stepText || '').toLowerCase();
  if (t.includes('download')) return 'downloading';
  if (t.includes('transcrib')) return 'transcribing';
  if (t.includes('highlight') || t.includes('select')) return 'selecting';
  if (t.includes('render')) return 'rendering';
  return 'downloading';
}

export default function Progress({ status, step, progress }) {
  const pct = Math.max(0, Math.min(100, Number(progress) || 0));
  const activeKey = inferActiveKey(status, step);
  const activeIndex =
    status === 'done' ? STEPS.length : STEPS.findIndex((s) => s.key === activeKey);

  return (
    <div className="progress-panel">
      <div className="progress-meta">
        <span className="progress-step-text">{step || status}</span>
        <span className="progress-pct">{pct}%</span>
      </div>
      <div
        className="progress-bar"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="progress-bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <ol className="step-list">
        {STEPS.map((s, i) => {
          let state = 'pending';
          if (status === 'failed') {
            if (s.key === activeKey) state = 'failed';
            else if (i < activeIndex) state = 'done';
          } else if (status === 'done' || i < activeIndex) {
            state = 'done';
          } else if (i === activeIndex) {
            state = 'active';
          }
          return (
            <li key={s.key} className={`step-item step-${state}`}>
              <span className="step-dot" />
              <span>{s.label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
