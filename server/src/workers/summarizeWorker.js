import 'dotenv/config';
import { Worker, UnrecoverableError } from 'bullmq';
import { createIsolatedRedisClient, getPubClient } from '../utils/redis.js';
import prisma from '../utils/prisma.js';
import { buildPrompt } from '../utils/promptBuilder.js';
import { streamSummary } from '../services/GeminiService.js';
import { emit, resultKey } from '../utils/events.js';
import { markFailed } from '../utils/summaryState.js';
import { startReconciler } from './reconciler.js';

const MAX_RUNS = 6; // stops a "poison" job that keeps crashing the worker

function classify(err) {
  const msg = String(err?.message || '');
  if (/PerDay/i.test(msg)) return { permanent: true, message: 'Daily AI quota reached. Try again tomorrow.' };
  if (err?.permanent || [400, 401, 403, 404, 413].includes(err?.status)) {
    return { permanent: true, message: 'This PDF could not be summarized.' };
  }
  return { permanent: false, message: 'The AI service is busy. Please try again later.' };
}

async function processJob(job) {
  const { summaryId } = job.data;

  // Claim the row and take a new fencing token in one statement.
  let row;
  try {
    row = await prisma.summary.update({
      where: { id: summaryId, status: { in: ['PENDING', 'PROCESSING'] } },
      data: { status: 'PROCESSING', runId: { increment: 1 } },
    });
  } catch (e) {
    if (e.code === 'P2025') return; // already DONE/FAILED/deleted: don't call Gemini
    throw e;
  }
  const run = row.runId;
  const started = Date.now();
  const attempt = `${job.attemptsMade + 1}/${job.opts.attempts}`;
  console.log(`[Worker] START summary=${summaryId} user=${row.userId} file="${row.fileName}" attempt=${attempt} run=${run}`);

  if (run > MAX_RUNS) {
    await markFailed(summaryId, 'This PDF repeatedly failed to process.', run);
    throw new UnrecoverableError('Too many runs');
  }
  await emit(summaryId, { type: 'reset', run });

  try {
    // Checkpoint: a finished generation whose DB save failed is reused.
    let text = await getPubClient().get(resultKey(summaryId));
    if (!text) {
      // Rows created before this upgrade have no saved input: fail, don't summarize nothing.
      if (!row.extractedText && !row.geminiFileUri) {
        throw Object.assign(new Error('No study material saved'), { permanent: true });
      }
      const prompt = buildPrompt({ ...row, extractedText: row.extractedText || '' });
      console.log(`[AI] Calling ${process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'} for summary=${summaryId}`);
      text = await streamSummary(
        { ...prompt, fileUri: row.geminiFileUri },
        (chunk) => { void emit(summaryId, { type: 'chunk', run, text: chunk }); }
      );
      await getPubClient().set(resultKey(summaryId), text, 'EX', 24 * 3600);
    }

    const saved = await prisma.summary.updateMany({
      where: { id: summaryId, runId: run, status: 'PROCESSING' },
      data: { summaryText: text, status: 'DONE', errorMsg: null, extractedText: null },
    });
    if (saved.count) await emit(summaryId, { type: 'done', run });
    console.log(`[Worker] ${saved.count ? 'DONE' : 'SKIPPED (not saved)'} summary=${summaryId} chars=${text.length} time=${((Date.now() - started) / 1000).toFixed(1)}s`); // else: a newer run owns it
  } catch (err) {
    console.error(`[Worker] ERROR summary=${summaryId} user=${row.userId} attempt=${attempt} run=${run}: ${err.message}`);
    const { permanent, message } = classify(err);
    if (permanent || job.attemptsMade + 1 >= job.opts.attempts) {
      await markFailed(summaryId, message, run);
    } else {
      await emit(summaryId, { type: 'retrying', run });
    }
    throw permanent ? new UnrecoverableError(message) : err;
  }
}

const worker = new Worker('summarize', processJob, {
  connection: createIsolatedRedisClient(),
  concurrency: Number(process.env.WORKER_CONCURRENCY || 5),
  limiter: { max: Number(process.env.GEMINI_RPM || 60), duration: 60_000 }, // shared by all workers
  lockDuration: 60_000,    // auto-renewed while the process is healthy
  stalledInterval: 30_000, // how often dead workers' jobs are detected
  maxStalledCount: 2,
});

worker.on('failed', (job, err) => console.error(`[Worker] Job ${job?.id} failed:`, err.message));
worker.on('stalled', (id) => console.warn(`[Worker] Job ${id} stalled, will be re-run`));
worker.on('error', (err) => console.error('[Worker]', err.message));

// Deploys and restarts: stop taking jobs and let active ones finish.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    await worker.close();
    process.exit(0);
  });
}

startReconciler();
console.log('StudySnap worker started');
