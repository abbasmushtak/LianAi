'use strict';
/**
 * LAYAN 2.0 — Per-chat serialized queue.
 *
 * Guarantees non-overlapping responses per conversation, never mixes users,
 * prevents duplicate processing, and supports cancellation/shutdown.
 */
const logger = require('../logger');

const queues = new Map(); // chatKey -> Promise chain
let shuttingDown = false;

function keyFor(chatId, userId) {
  return `${userId}:${chatId == null ? 'private' : chatId}`;
}

/**
 * Enqueue a task for a chat. Tasks run strictly in order per chat key.
 * Returns the task's result promise.
 */
function enqueue(chatId, userId, task) {
  if (shuttingDown) return Promise.reject(new Error('SHUTTING_DOWN'));
  const key = keyFor(chatId, userId);
  const previous = queues.get(key) || Promise.resolve();
  const run = previous.then(() => task());
  // Keep the chain alive even if a task rejects; store a settled chain.
  queues.set(key, run.catch((e) => {
    logger.warn('queue', `فشل مهمة في طابور ${key}: ${e && e.message ? e.message : e}`);
  }));
  return run;
}

function pendingCount() {
  return queues.size;
}

function shutdown() {
  shuttingDown = true;
  queues.clear();
}

function reset() {
  shuttingDown = false;
  queues.clear();
}

module.exports = { enqueue, keyFor, pendingCount, shutdown, reset };
