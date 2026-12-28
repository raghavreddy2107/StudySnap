// PostgreSQL is the source of truth; this repairs any drift from the queue.
import prisma from '../utils/prisma.js';
import { summarizeQueue, enqueueSummarizeJob, withTimeout } from '../queues/summarizeQueue.js';
import { markFailed } from '../utils/summaryState.js';

let started = false;

export async function reconcile() {
  const rows = await prisma.summary.findMany({
    where: {
      status: { in: ['PENDING', 'PROCESSING'] },
      updatedAt: { lt: new Date(Date.now() - 60_000) },
    },
    select: { id: true, examTime: true },
    orderBy: { updatedAt: 'asc' },
    take: 500,
  });

  for (const row of rows) {
    const job = await withTimeout(summarizeQueue.getJob(row.id));
    const state = job ? await withTimeout(job.getState()) : 'missing';

    if (state === 'failed') {
      await markFailed(row.id, 'Failed to generate summary. Please try again.');
    } else if (['missing', 'completed', 'unknown'].includes(state)) {
      if (job) await job.remove();
      await enqueueSummarizeJob(row); // lost enqueue or lost Redis data
    } // waiting / active / delayed / prioritized: healthy
  }
}

export function startReconciler() {
  if (started) return;
  started = true;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await reconcile(); }
    catch (e) { console.error('[Reconciler]', e.message); }
    finally { busy = false; }
  }, 60_000);
}
