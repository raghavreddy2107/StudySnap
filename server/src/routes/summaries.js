// src/routes/summaries.js
import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import prisma from '../utils/prisma.js';

const router = express.Router();

// GET /api/summaries — all user summaries
router.get('/summaries', verifyJWT, async (req, res) => {
  try {
    const summaries = await prisma.summary.findMany({
      where: { userId: req.user.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        fileName: true,
        examTime: true,
        summaryType: true,
        focusTopic: true,
        status: true,
        createdAt: true,
      },
    });
    res.json(summaries);
  } catch (err) {
    console.error('[Summaries GET]', err);
    res.status(500).json({ error: 'Failed to fetch summaries', code: 'SERVER_ERROR' });
  }
});

// Never return internal columns (extracted text, file URI, idempotency data).
const PUBLIC_FIELDS = {
  id: true, fileName: true, examTime: true, summaryType: true, focusTopic: true,
  summaryText: true, status: true, errorMsg: true, createdAt: true,
};

// Ownership is part of the query; a foreign id looks the same as a missing one (404).
router.get('/summary/:id', verifyJWT, async (req, res) => {
  try {
    const summary = await prisma.summary.findFirst({
      where: { id: req.params.id, userId: req.user.id },
      select: PUBLIC_FIELDS,
    });
    if (!summary) return res.status(404).json({ error: 'Summary not found', code: 'NOT_FOUND' });
    res.json(summary);
  } catch (err) {
    console.error('[Summary GET]', err);
    res.status(500).json({ error: 'Failed to fetch summary', code: 'SERVER_ERROR' });
  }
});

router.delete('/summary/:id', verifyJWT, async (req, res) => {
  try {
    const { count } = await prisma.summary.deleteMany({
      where: { id: req.params.id, userId: req.user.id },
    });
    if (!count) return res.status(404).json({ error: 'Summary not found', code: 'NOT_FOUND' });
    res.json({ message: 'Summary deleted' });
  } catch (err) {
    console.error('[Summary DELETE]', err);
    res.status(500).json({ error: 'Failed to delete summary', code: 'SERVER_ERROR' });
  }
});

export default router;
