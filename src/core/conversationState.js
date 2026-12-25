'use strict';
/**
 * LAYAN 3.1 — Lightweight per-user conversation state (in-memory).
 *
 * This is a THIN layer above the existing persisted context (DB recent
 * window in src/memory.js / src/context.js, which stays the source of
 * truth). It only tracks, per user, the few transient signals the prompt
 * needs but the persisted window does not structure:
 *   currentTopic / previousTopic, replyTarget, currentTone,
 *   familiarityLevel, recentCorrection, recentMessages (echo, bounded),
 *   pendingResponse, lastSentAt, queueState, pendingMedia.
 *
 * Constraints (by design):
 *  - In-memory only: a restart starts fresh (persisted recent window in
 *    the DB still provides continuity). No new tables.
 *  - Strictly per-user: state is keyed by internal userId and can never
 *    leak into another user's prompt.
 *  - Bounded: capped users/messages with TTL pruning on access.
 *  - Contains no secrets handling: callers pass already-stored text;
 *    sensitive messages are never noted (conversation.js guards this).
 */
const { detectCorrection, isEmojiOnlyMessage } = require('./correction');

const MAX_USERS = 200;
const MAX_RECENT = 8;
const TTL_MS = 2 * 60 * 60 * 1000; // 2h idle -> state pruned on next access
const MAX_TEXT = 300;

const states = new Map(); // userId -> state

function truncate(value, limit = MAX_TEXT) {
  const text = String(value == null ? '' : value);
  return text.length > limit ? text.slice(0, limit) : text;
}

function freshState(userId) {
  return {
    userId,
    currentTopic: null,
    previousTopic: null,
    replyTarget: null, // { telegramMessageId, text } | null
    currentTone: null,
    familiarityLevel: null,
    recentCorrection: null, // { kind, correctedValue, at } | null
    recentMessages: [], // bounded echo: [{ role, text, at }]
    pendingResponse: false,
    lastSentAt: null,
    queueState: 'idle', // idle | processing | sending
    pendingMedia: false,
    updatedAt: Date.now(),
  };
}

function prune(now = Date.now()) {
  for (const [userId, state] of states) {
    if (now - state.updatedAt > TTL_MS) states.delete(userId);
  }
  while (states.size > MAX_USERS) {
    const oldest = states.keys().next().value;
    if (oldest === undefined) break;
    states.delete(oldest);
  }
}

function getState(userId, { create = true } = {}) {
  if (userId == null) return null;
  const key = String(userId);
  const now = Date.now();
  prune(now);
  let state = states.get(key);
  if (!state) {
    if (!create) return null;
    state = freshState(userId);
    states.set(key, state);
  } else if (now - state.updatedAt > TTL_MS) {
    state = freshState(userId);
    states.set(key, state);
  }
  return state;
}

function peek(userId) {
  return getState(userId, { create: false });
}

function inferTone(text, correction) {
  const value = String(text || '');
  if (correction && correction.isCorrection) return 'correction';
  if (isEmojiOnlyMessage(value)) return 'emoji_only';
  if (/ههه|😂|🤣/.test(value)) return 'playful';
  if (/[؟?]\s*$/.test(value.trim())) return 'question';
  return 'neutral';
}

/**
 * Record an incoming user message.
 * @param {number|string} userId internal user id
 * @param {{ text?: string, topic?: string|null, familiarityLevel?: number|null,
 *           replyTarget?: { telegramMessageId?: any, text?: string }|null,
 *           hasMedia?: boolean }} input
 */
function noteMessage(userId, input = {}) {
  const state = getState(userId);
  if (!state) return null;
  const now = Date.now();
  const text = truncate(input.text || '');
  const correction = detectCorrection(input.text || '');

  if (input.topic && input.topic !== state.currentTopic) {
    state.previousTopic = state.currentTopic;
    state.currentTopic = String(input.topic).slice(0, 120);
  }
  if (input.replyTarget && (input.replyTarget.text || input.replyTarget.telegramMessageId != null)) {
    state.replyTarget = {
      telegramMessageId: input.replyTarget.telegramMessageId != null ? input.replyTarget.telegramMessageId : null,
      text: truncate(input.replyTarget.text || '', 220),
    };
  }
  state.currentTone = inferTone(input.text || '', correction);
  if (input.familiarityLevel != null && Number.isFinite(Number(input.familiarityLevel))) {
    state.familiarityLevel = Number(input.familiarityLevel);
  }
  if (correction.isCorrection) {
    state.recentCorrection = {
      kind: correction.kind,
      correctedValue: correction.correctedValue,
      at: now,
    };
  }
  state.pendingMedia = Boolean(input.hasMedia);
  state.pendingResponse = true;
  state.queueState = 'processing';
  state.recentMessages.push({ role: 'user', text, at: now });
  if (state.recentMessages.length > MAX_RECENT) {
    state.recentMessages = state.recentMessages.slice(-MAX_RECENT);
  }
  state.updatedAt = now;
  return state;
}

/** Record an assistant reply that was sent (or queued to send). */
function noteAssistantReply(userId, text) {
  const state = getState(userId);
  if (!state) return null;
  const now = Date.now();
  state.lastSentAt = now;
  state.pendingResponse = false;
  state.queueState = 'idle';
  state.pendingMedia = false;
  state.recentMessages.push({ role: 'assistant', text: truncate(text || ''), at: now });
  if (state.recentMessages.length > MAX_RECENT) {
    state.recentMessages = state.recentMessages.slice(-MAX_RECENT);
  }
  state.updatedAt = now;
  return state;
}

function setQueueState(userId, queueState) {
  const state = getState(userId, { create: false });
  if (!state) return null;
  state.queueState = String(queueState || 'idle');
  state.updatedAt = Date.now();
  return state;
}

function clear(userId) {
  states.delete(String(userId));
}

/**
 * Compact prompt snapshot. Deliberately EXCLUDES recentMessages (the
 * persisted RECENT_CONVERSATION_WINDOW already carries them — sending
 * them again would duplicate tokens).
 */
function snapshotForPrompt(userId) {
  const state = peek(userId);
  if (!state) return null;
  return {
    currentTopic: state.currentTopic,
    previousTopic: state.previousTopic,
    currentTone: state.currentTone,
    familiarityLevel: state.familiarityLevel,
    recentCorrection: state.recentCorrection
      ? { kind: state.recentCorrection.kind, correctedValue: state.recentCorrection.correctedValue }
      : null,
    replyTarget: state.replyTarget && state.replyTarget.text
      ? { text: state.replyTarget.text, telegramMessageId: state.replyTarget.telegramMessageId }
      : null,
    pendingMedia: state.pendingMedia,
    pendingResponse: state.pendingResponse,
  };
}

function stats() {
  prune();
  return { trackedUsers: states.size };
}

function reset() {
  states.clear();
}

module.exports = {
  MAX_USERS,
  MAX_RECENT,
  TTL_MS,
  getState,
  peek,
  noteMessage,
  noteAssistantReply,
  setQueueState,
  clear,
  snapshotForPrompt,
  stats,
  reset,
  // exported for tests / diagnostics
  _states: states,
};
