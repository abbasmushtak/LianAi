'use strict';
/**
 * LAYAN 3.0 — Per-chat serialized queue with incoming tracking & cancellation.
 *
 * Guarantees non-overlapping responses per conversation, never mixes users,
 * prevents duplicate processing, and supports cancellation/shutdown.
 *
 * LAYAN 3.0 additions:
 *  - incoming counter per chat key: the handler records every arriving
 *    message BEFORE enqueueing, so a running task can detect that new input
 *    arrived while it was generating/sending and stop sending stale parts.
 *  - AbortToken handed to each task: cooperative cancellation between
 *    message parts without killing the queue chain.
 *  - stats() for the admin panel (queues, pending tasks).
 */
const logger = require('../logger');

const queues = new Map(); // chatKey -> Promise chain
const incoming = new Map(); // chatKey -> { total, snapshotAtTaskStart }
let shuttingDown = false;

function keyFor(chatId, userId) {
  return `${userId}:${chatId == null ? 'private' : chatId}`;
}

/** Called by the message handler BEFORE enqueueing a new incoming message. */
function noteIncoming(chatId, userId) {
  const key = keyFor(chatId, userId);
  const state = incoming.get(key) || { total: 0 };
  state.total += 1;
  incoming.set(key, state);
  return state.total;
}

/** Snapshot of the incoming counter — capture at task start. */
function incomingSnapshot(chatId, userId) {
  const state = incoming.get(keyFor(chatId, userId));
  return state ? state.total : 0;
}

/** True when at least one new message arrived after the given snapshot. */
function hasNewIncoming(chatId, userId, snapshot) {
  const state = incoming.get(keyFor(chatId, userId));
  return state ? state.total > snapshot : false;
}

function makeAbortToken() {
  const listeners = [];
  return {
    aborted: false,
    reason: null,
    abort(reason = 'CANCELLED') {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason;
      for (const listener of listeners.splice(0)) {
        try { listener(reason); } catch (e) { /* listener errors never break the queue */ }
      }
    },
    onAbort(listener) {
      if (this.aborted) { try { listener(this.reason); } catch (e) { /* ignore */ } return () => {}; }
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
}

/**
 * Enqueue a task for a chat. Tasks run strictly in order per chat key.
 * The task receives (abortToken) so it can cooperatively cancel long
 * multi-part sends. Returns the task's result promise.
 */
function enqueue(chatId, userId, task) {
  if (shuttingDown) return Promise.reject(new Error('SHUTTING_DOWN'));
  const key = keyFor(chatId, userId);
  const token = makeAbortToken();
  const state = incoming.get(key) || { total: 0 };
  incoming.set(key, state);
  state.currentToken = token;
  const previous = queues.get(key) || Promise.resolve();
  const run = previous.then(() => task(token));
  // Keep the chain alive even if a task rejects; store a settled chain.
  queues.set(key, run.catch((e) => {
    logger.warn('queue', `فشل مهمة في طابور ${key}: ${e && e.message ? e.message : e}`);
  }));
  run.finally(() => {
    if (state.currentToken === token) state.currentToken = null;
  }).catch(() => {});
  return run;
}

/**
 * Abort the currently running (or next pending) task for a chat.
 * Cooperative: tasks check token.aborted between steps.
 * Private chats may be keyed by chat id or bare user id — try all variants.
 */
function cancelCurrent(chatId, userId, reason = 'ADMIN_CANCEL') {
  const candidates = new Set();
  if (chatId != null) candidates.add(keyFor(chatId, userId));
  candidates.add(keyFor(null, userId));
  candidates.add(keyFor(userId, userId));
  for (const key of candidates) {
    const state = incoming.get(key);
    if (state && state.currentToken) {
      state.currentToken.abort(reason);
      return true;
    }
  }
  return false;
}

function pendingCount() {
  return queues.size;
}

function stats() {
  return { queues: queues.size, shuttingDown };
}

function shutdown() {
  shuttingDown = true;
  for (const state of incoming.values()) {
    if (state.currentToken) state.currentToken.abort('SHUTDOWN');
  }
  queues.clear();
}

function reset() {
  shuttingDown = false;
  queues.clear();
  incoming.clear();
}

module.exports = {
  enqueue, keyFor, pendingCount, shutdown, reset,
  noteIncoming, incomingSnapshot, hasNewIncoming, makeAbortToken, cancelCurrent, stats,
};
