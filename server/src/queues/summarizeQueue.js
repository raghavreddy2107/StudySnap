import { Queue } from 'bullmq';
import { createIsolatedRedisClient } from '../utils/redis.js';

// Producer connection fails fast; workers keep maxRetriesPerRequest: null.
export const summarizeQueue = new Queue('summarize', {
  connection: createIsolatedRedisClient({ maxRetriesPerRequest: 1 }),
  defaultJobOptions: {
    attempts: 4, // waits of about 5s, 10s, 20s
    backoff: { type: 'exponential', delay: 5000, jitter: 0.5 },
    removeOnComplete: { count: 100 },
    removeOnFail: { age: 24 * 3600 }, // kept so the reconciler can see it
  },
});
summarizeQueue.on('error', (e) => console.error('[Queue]', e.message));

export const withTimeout = (promise, ms = 3000) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Redis timeout')), ms); }),
  ]).finally(() => clearTimeout(timer));
};

const PRIORITY = { '1hour': 1, tomorrow: 2 };

// jobId = summaryId, so adding the same summary twice is a no-op.
export const enqueueSummarizeJob = ({ id, examTime }) =>
  withTimeout(
    summarizeQueue.add('summarize-pdf', { summaryId: id },
      { jobId: id, priority: PRIORITY[examTime] ?? 3 })
  );
