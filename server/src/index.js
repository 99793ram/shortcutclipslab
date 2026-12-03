import express from 'express';
import cors from 'cors';
import jobsRouter from './routes/jobs.js';
import { DATA_ROOT } from './services/jobStore.js';

const PORT = Number(process.env.PORT) || 4000;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.use('/api', jobsRouter);

app.use((err, _req, res, _next) => {
  console.error('[server]', err);
  res.status(500).json({ error: err.message || 'Internal server error' });
});

app.listen(PORT, () => {
  console.log(`LocalClip server listening on http://localhost:${PORT}`);
  console.log(`Data directory: ${DATA_ROOT}`);
  console.log(`USE_LLM_HIGHLIGHTER=${process.env.USE_LLM_HIGHLIGHTER || 'false'}`);
});
