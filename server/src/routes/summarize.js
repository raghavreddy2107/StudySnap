// src/routes/summarize.js
import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import verifyJWT from '../middleware/verifyJWT.js';
import upload from '../middleware/upload.js';
import { extractTextFromPDF } from '../services/pdfService.js';
import { uploadPdf } from '../services/GeminiService.js';
import { summarizeQueue, enqueueSummarizeJob, withTimeout } from '../queues/summarizeQueue.js';
import { createIsolatedRedisClient } from '../utils/redis.js';
import { eventsKey } from '../utils/events.js';
import prisma from '../utils/prisma.js';

const router = express.Router();
const DAILY_LIMIT = 10;
const MAX_QUEUE_DEPTH = Number(process.env.MAX_QUEUE_DEPTH || 200);

const findByKey = (userId, idempotencyKey) =>
  prisma.summary.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey } } });

// Same key again: return the original summary instead of creating another.
async function replay(res, row, requestHash) {
  if (row.requestHash !== requestHash) {
    return res.status(422).json({ error: 'Idempotency key reused for a different request', code: 'KEY_REUSED' });
  }
  if (row.status === 'PENDING') await enqueueSummarizeJob(row).catch(() => {});
  return res.status(202).json({ summaryId: row.id, duplicate: true });
}

router.post('/summarize', verifyJWT, upload.single('pdf'), async (req, res) => {
  const userId = req.user.id;
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'PDF file is required', code: 'NO_FILE' });

  const key = req.get('Idempotency-Key') || crypto.randomUUID();
  let requestHash;
  try {
    const { examTime, summaryType, focusTopic, includeDiagrams } = req.body;
    if (!examTime || !summaryType) {
      return res.status(400).json({ error: 'examTime and summaryType are required', code: 'MISSING_FIELDS' });
    }
    requestHash = crypto.createHash('sha256')
      .update(await fs.promises.readFile(file.path))
      .update(JSON.stringify([examTime, summaryType, focusTopic || null, includeDiagrams === 'true']))
      .digest('hex');

    const existing = await findByKey(userId, key);
    if (existing) return await replay(res, existing, requestHash);

    // Backpressure. If Redis is down, accept anyway: the reconciler will enqueue.
    const counts = await withTimeout(summarizeQueue.getJobCounts('waiting', 'prioritized', 'delayed'), 1000)
      .catch(() => ({}));
    if (Object.values(counts).reduce((a, b) => a + b, 0) >= MAX_QUEUE_DEPTH) {
      res.set('Retry-After', '60');
      return res.status(503).json({ error: 'We are very busy. Please retry in a minute.', code: 'QUEUE_FULL' });
    }

    const { text, truncated, needsVision } = await extractTextFromPDF(file.path);
    const geminiFileUri = needsVision || includeDiagrams === 'true' ? await uploadPdf(file.path) : null;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const summary = await prisma.$transaction(async (tx) => {
      await tx.user.updateMany({
        where: { id: userId, OR: [{ lastRequestDate: null }, { lastRequestDate: { lt: today } }] },
        data: { dailyRequestCount: 0 },
      });
      // Atomic check-and-increment: parallel requests can't pass the limit.
      const reserved = await tx.user.updateMany({
        where: { id: userId, dailyRequestCount: { lt: DAILY_LIMIT } },
        data: { dailyRequestCount: { increment: 1 }, lastRequestDate: new Date() },
      });
      if (!reserved.count) throw Object.assign(new Error('limit'), { code: 'DAILY_LIMIT' });
      return tx.summary.create({
        data: {
          userId, examTime, summaryType, requestHash, geminiFileUri,
          idempotencyKey: key,
          fileName: file.originalname,
          focusTopic: focusTopic || null,
          extractedText: geminiFileUri ? null : text,
        },
      });
    });

    // The row is committed. A Redis failure here is repaired by the reconciler.
    await enqueueSummarizeJob(summary).catch((e) => console.error('[Enqueue deferred]', e.message));

    return res.status(202).json({
      summaryId: summary.id,
      truncated: truncated && !geminiFileUri,
      message: 'Summary queued successfully',
    });
  } catch (err) {
    // A concurrent duplicate may have won the race (the transaction rolled back).
    const winner = requestHash && (await findByKey(userId, key).catch(() => null));
    if (winner) return replay(res, winner, requestHash);
    if (err.code === 'DAILY_LIMIT') {
      return res.status(429).json({ error: 'Daily limit reached. Resets at midnight.', code: 'DAILY_LIMIT_REACHED' });
    }
    console.error('[Summarize]', err);
    return res.status(500).json({ error: 'Failed to process request', code: 'SERVER_ERROR' });
  } finally {
    await fs.promises.unlink(file.path).catch(() => {});
  }
});

// GET /api/summary/:summaryId/stream (token in the Authorization header only)
router.get('/summary/:summaryId/stream', verifyJWT, async (req, res) => {
  const { summaryId } = req.params;
  const where = { id: summaryId, userId: req.user.id }; // ownership is part of the query
  let redis;
  let closed = false;
  res.on('close', () => { closed = true; redis?.disconnect(); });

  const send = (event, id) =>
    res.write(`${id ? `id: ${id}\n` : ''}data: ${JSON.stringify(event)}\n\n`);

  // DONE always carries the full saved text, which replaces whatever the client has.
  const sendIfFinished = async (id) => {
    const s = await prisma.summary.findFirst({ where });
    if (!s) send({ type: 'error', message: 'Summary not found' });
    else if (s.status === 'DONE') send({ type: 'done', run: s.runId, text: s.summaryText }, id);
    else if (s.status === 'FAILED') send({ type: 'error', run: s.runId, message: s.errorMsg }, id);
    else return false;
    return true;
  };

  try {
    if (!(await prisma.summary.findFirst({ where, select: { id: true } }))) {
      return res.status(404).json({ error: 'Summary not found', code: 'NOT_FOUND' });
    }
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    if (await sendIfFinished()) return res.end();

    const lastId = req.get('Last-Event-ID');
    let cursor = /^\d+-\d+$/.test(lastId || '') ? lastId : '0-0';
    redis = createIsolatedRedisClient();
    await redis.connect();

    while (!closed) {
      const reply = await redis.xread('COUNT', 100, 'BLOCK', 15000, 'STREAMS', eventsKey(summaryId), cursor);
      if (!reply) {
        res.write(': ping\n\n');
        if (await sendIfFinished()) break;
        continue;
      }
      for (const [id, fields] of reply[0][1]) {
        cursor = id;
        const event = JSON.parse(fields[1]);
        if (event.type === 'done' || event.type === 'error') {
          if (await sendIfFinished(id)) return res.end();
        } else {
          send(event, id);
        }
      }
    }
    res.end();
  } catch (err) {
    if (!closed) console.error('[SSE Stream]', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Stream error', code: 'SERVER_ERROR' });
    else res.end(); // the client reconnects from its last event id
  } finally {
    redis?.disconnect();
  }
});

export default router;
