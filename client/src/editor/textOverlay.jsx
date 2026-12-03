export function createTextItem(partial = {}) {
  return {
    id: partial.id || `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    text: partial.text || 'Your text',
    x: partial.x ?? 0.5,
    y: partial.y ?? 0.82,
    size: partial.size ?? 36,
    color: partial.color || '#ffffff',
    font: partial.font || 'system-ui, sans-serif',
  };
}

/** Draw text overlays (normalized x/y are center anchors). */
export function drawTextOverlays(ctx, texts, outW, outH) {
  if (!ctx || !texts?.length) return;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const item of texts) {
    const raw = String(item.text || '').trim();
    if (!raw) continue;
    const size = Math.max(12, Number(item.size) || 36);
    ctx.font = `700 ${size}px ${item.font || 'system-ui, sans-serif'}`;
    const x = (Number(item.x) || 0.5) * outW;
    const y = (Number(item.y) || 0.5) * outH;
    const lines = wrapText(ctx, raw, outW * 0.86);
    const lineH = size * 1.2;
    const blockH = lines.length * lineH;
    let cy = y - blockH / 2 + lineH / 2;
    for (const line of lines) {
      ctx.lineWidth = Math.max(3, size / 10);
      ctx.strokeStyle = 'rgba(0,0,0,0.75)';
      ctx.fillStyle = item.color || '#fff';
      ctx.strokeText(line, x, cy);
      ctx.fillText(line, x, cy);
      cy += lineH;
    }
  }
  ctx.restore();
}

function wrapText(ctx, text, maxWidth) {
  const words = text.split(/\s+/);
  const lines = [];
  let line = '';
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [text];
}

export function TextPanel({ texts, onChange, onAdd, suggestedCaption }) {
  return (
    <div className="ed-panel">
      <div className="ed-panel-head">
        <h3>Text</h3>
        <div className="ed-panel-actions">
          {suggestedCaption ? (
            <button
              type="button"
              className="ed-ghost-btn"
              onClick={() => onAdd(createTextItem({ text: suggestedCaption, y: 0.85 }))}
            >
              Use caption
            </button>
          ) : null}
          <button type="button" className="ed-ghost-btn" onClick={() => onAdd(createTextItem())}>
            Add text
          </button>
        </div>
      </div>
      {!texts.length ? <p className="ed-muted">No text overlays yet.</p> : null}
      {texts.map((item) => (
        <div key={item.id} className="ed-text-card">
          <textarea
            value={item.text}
            rows={2}
            onChange={(e) => onChange(item.id, { text: e.target.value })}
          />
          <div className="ed-row">
            <label>
              Size
              <input
                type="range"
                min={18}
                max={72}
                value={item.size}
                onChange={(e) => onChange(item.id, { size: Number(e.target.value) })}
              />
            </label>
            <label>
              Color
              <input
                type="color"
                value={item.color}
                onChange={(e) => onChange(item.id, { color: e.target.value })}
              />
            </label>
          </div>
          <div className="ed-row">
            <label>
              X
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round((item.x || 0.5) * 100)}
                onChange={(e) => onChange(item.id, { x: Number(e.target.value) / 100 })}
              />
            </label>
            <label>
              Y
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round((item.y || 0.5) * 100)}
                onChange={(e) => onChange(item.id, { y: Number(e.target.value) / 100 })}
              />
            </label>
          </div>
          <button type="button" className="ed-danger-btn" onClick={() => onChange(item.id, null)}>
            Remove
          </button>
        </div>
      ))}
    </div>
  );
}
