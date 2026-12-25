'use strict';
/**
 * LAYAN 3.1 — Per-chat serialized queue with incoming tracking,
 * cancellation, bounded backlog, task timeout and duplicate protection.
 *
 * Guarantees non-overlapping responses per conversation, never mixes
 * users, prevents duplicate processing, and supports cancellation.
 *
 * 3.0→3.1 hardening:
 *  - per-key entries are DELETED when the last task settles (3.0 leaked
 *    one entry per chat forever and reported keys as "pending");
 *  - backlog cap per chat (settings queueMaxPendingPerChat): beyond it,
 *    enqueue rejects with QUEUE_FULL instead of growing unboundedly;
 *  - per-task timeout (settings queueTaskTimeoutMs): the CALLER promise
 *    rejects with QUEUE_TIMEOUT and the token aborts, while the chain
 *    itself still waits for the underlying task so per-chat order can
 *    never overlap (a hung task can no longer block resolution forever);
 *  - optional dedupeKey (Telegram chat:user:message): a redelivered
 *    update inside the dedupe window rejects with DUPLICATE_MESSAGE;
 *  - pendingCount() now counts pending TASKS, not historical keys;
 *    stats() exposes { queues, pendingTasks, shuttingDown }.
 */
const logger = require('../logger');

const entries = new Map(); // key -> { chain, pending, currentToken, incomingTotal }
const seenDedupe = new Map(); // dedupeKey -> first seen ts
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const DEDUPE_MAX_KEYS = 2000;
let shuttingDown = false;

function keyFor(chatId, userId) {
  return `${userId}:${chatId == null ? 'private' : chatId}`;
}

function maxPendingPerChat(options) {
  if (options && Number.isFinite(Number(options.maxPending))) return Math.max(1, Math.floor(Number(options.maxPending)));
  try {
    const s = require('../settings');
    const value = Number(s.get('queueMaxPendingPerChat'));
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  } catch (e) { /* fall through */ }
  return 10;
}

function taskTimeoutMs(options) {
  if (options && Number.isFinite(Number(options.timeoutMs))) return Math.max(0, Math.floor(Number(options.timeoutMs)));
  try {
    const s = require('../settings');
    const value = Number(s.get('queueTaskTimeoutMs'));
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
  } catch (e) { /* fall through */ }
  return 120000;
}

function pruneDedupe(now = Date.now()) {
  for (const [key, ts] of seenDedupe) {
    if (now - ts > DEDUPE_WINDOW_MS) seenDedupe.delete(key);
  }
  while (seenDedupe.size > DEDUPE_MAX_KEYS) {
    const oldest = seenDedupe.keys().next().value;
    if (oldest === undefined) break;
    seenDedupe.delete(oldest);
  }
}

function entryFor(key) {
  let entry = entries.get(key);
  if (!entry) {
    entry = { chain: Promise.resolve(), pending: 0, currentToken: null, incomingTotal: 0 };
    entries.set(key, entry);
  }
  return entry;
}

/** Called by the message handler BEFORE enqueueing a new incoming message. */
function noteIncoming(chatId, userId) {
  const entry = entryFor(keyFor(chatId, userId));
  entry.incomingTotal += 1;
  return entry.incomingTotal;
}

/** Snapshot of the incoming counter — capture at task start. */
function incomingSnapshot(chatId, userId) {
  const entry = entries.get(keyFor(chatId, userId));
  return entry ? entry.incomingTotal : 0;
}

/** True when at least one new message arrived after the given snapshot. */
function hasNewIncoming(chatId, userId, snapshot) {
  const entry = entries.get(keyFor(chatId, userId));
  return entry ? entry.incomingTotal > snapshot : false;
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

function queueError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Enqueue a task for a chat. Tasks run strictly in order per chat key and
 * fully independently across chats/users (one slow chat never blocks
 * another). The task receives (abortToken) for cooperative cancellation.
 *
 * options: { timeoutMs?, maxPending?, dedupeKey? }
 * Rejects with codes: SHUTTING_DOWN | QUEUE_FULL | DUPLICATE_MESSAGE |
 * QUEUE_TIMEOUT (caller-side; the underlying task is aborted).
 */
function enqueue(chatId, userId, task, options = {}) {
  if (shuttingDown) return Promise.reject(queueError('SHUTTING_DOWN', 'SHUTTING_DOWN'));
  const key = keyFor(chatId, userId);

  if (options.dedupeKey) {
    pruneDedupe();
    const seenAt = seenDedupe.get(String(options.dedupeKey));
    if (seenAt && Date.now() - seenAt <= DEDUPE_WINDOW_MS) {
      logger.warn('queue', `رسالة مكررة تم تجاهلها (${options.dedupeKey})`);
      return Promise.reject(queueError('DUPLICATE_MESSAGE', 'DUPLICATE_MESSAGE'));
    }
    seenDedupe.set(String(options.dedupeKey), Date.now());
  }

  const entry = entryFor(key);
  const cap = maxPendingPerChat(options);
  if (entry.pending >= cap) {
    logger.warn('queue', `طابور المحادثة ${key} ممتلئ (${entry.pending}/${cap}) — رُفضت مهمة جديدة`);
    return Promise.reject(queueError('QUEUE_FULL', 'QUEUE_FULL'));
  }

  const token = makeAbortToken();
  entry.pending += 1;
  entry.currentToken = token;
  const timeoutMs = taskTimeoutMs(options);

  let timeoutTimer = null;
  const run = entry.chain.then(() => task(token));
  // Caller-facing promise: races the task against its deadline. On timeout
  // the token aborts (cooperative stop between steps) and the caller is
  // released with QUEUE_TIMEOUT; the chain still serializes on `run`.
  const caller = new Promise((resolve, reject) => {
    run.then(resolve, reject);
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        token.abort('QUEUE_TIMEOUT');
        logger.warn('queue', `انتهت مهلة مهمة في طابور ${key} بعد ${timeoutMs}ms`);
        reject(queueError('QUEUE_TIMEOUT', 'QUEUE_TIMEOUT'));
      }, timeoutMs);
      // Deliberately NOT unref'd: an unref'd deadline may never fire if
      // nothing else keeps the event loop alive, leaving callers hung.
      // The timer is always cleared when the task settles first.
    }
  });
  caller.then(
    () => { if (timeoutTimer) clearTimeout(timeoutTimer); },
    () => { if (timeoutTimer) clearTimeout(timeoutTimer); },
  );

  // Chain: keep alive after failures; clean up the entry when drained.
  entry.chain = run
    .catch((e) => {
      logger.warn('queue', `فشل مهمة في طابور ${key}: ${e && e.message ? e.message : e}`);
    })
    .finally(() => {
      entry.pending -= 1;
      if (entry.currentToken === token) entry.currentToken = null;
      if (entry.pending <= 0) {
        entry.pending = 0;
        // Delete only if this entry is still the live one for the key.
        if (entries.get(key) === entry) entries.delete(key);
      }
    });

  return caller;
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
    const entry = entries.get(key);
    if (entry && entry.currentToken) {
      entry.currentToken.abort(reason);
      return true;
    }
  }
  return false;
}

function pendingTasks() {
  let total = 0;
  for (const entry of entries.values()) total += entry.pending;
  return total;
}

function pendingCount() {
  return pendingTasks();
}

function stats() {
  return { queues: entries.size, pendingTasks: pendingTasks(), shuttingDown };
}

function shutdown() {
  shuttingDown = true;
  for (const entry of entries.values()) {
    if (entry.currentToken) entry.currentToken.abort('SHUTDOWN');
  }
}

function reset() {
  shuttingDown = false;
  entries.clear();
  seenDedupe.clear();
}

module.exports = {
  enqueue, keyFor, pendingCount, pendingTasks, shutdown, reset,
  noteIncoming, incomingSnapshot, hasNewIncoming, makeAbortToken, cancelCurrent, stats,
};
