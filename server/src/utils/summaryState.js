import prisma from './prisma.js';
import { emit } from './events.js';

// Moves a summary to FAILED once, refunds the daily quota, and notifies listeners.
export async function markFailed(summaryId, message, runId) {
  const row = await prisma.$transaction(async (tx) => {
    const changed = await tx.summary.updateMany({
      where: {
        id: summaryId,
        status: { in: ['PENDING', 'PROCESSING'] },
        ...(runId === undefined ? {} : { runId }),
      },
      data: { status: 'FAILED', errorMsg: message },
    });
    if (!changed.count) return null;
    const s = await tx.summary.findUnique({ where: { id: summaryId } });
    await tx.user.updateMany({
      where: { id: s.userId, dailyRequestCount: { gt: 0 } },
      data: { dailyRequestCount: { decrement: 1 } },
    });
    return s;
  });
  if (row) await emit(summaryId, { type: 'error', run: row.runId, message });
}
