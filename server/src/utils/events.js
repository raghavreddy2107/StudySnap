// Replayable event log per summary (Redis Stream replaces Pub/Sub).
import { getPubClient } from './redis.js';

export const eventsKey = (id) => `summary:${id}:events`;
export const resultKey = (id) => `summary:${id}:result`;

export const emit = (id, event) =>
  getPubClient()
    .multi()
    .xadd(eventsKey(id), 'MAXLEN', '~', 5000, '*', 'data', JSON.stringify(event))
    .expire(eventsKey(id), 3600)
    .exec()
    .catch((e) => console.error('[Events]', e.message)); // never fail a job over live updates
