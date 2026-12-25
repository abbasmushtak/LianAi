'use strict';
/**
 * LAYAN 3.1 — Response Timing Engine.
 *
 * Measures processing time, computes a remaining delay so the TOTAL
 * perceived time lands in the per-category band from
 * config/response-behavior.json, and never stacks artificial delays:
 *  - the 3.0 "+floor" addition (minimumDelayMs re-added on top of the
 *    target remainder) is removed — it double-delayed short replies;
 *  - categories: emoji-only / very short / greeting / short question /
 *    normal / medium explanation / actual-processing-time (media);
 *  - responseTimingMultiplier (settings, %) scales the artificial part;
 *  - between-parts pauses (700–1800ms band) are cancellable when the
 *    person writes again or the queue token aborts;
 *  - urgent/safety replies are never delayed (callers skip the delay).
 *
 * Note: bands are targets for the ADDED delay only; total wall time also
 * includes real Gemini/Telegram time, which is measured separately
 * (src/core/responseMetrics.js).
 */
const configLoader = require('../configLoader');
const settings = require('../settings');
const correction = (() => { try { return require('../core/correction'); } catch (e) { return null; } })();

function behavior() {
  return configLoader.get('response-behavior') || {};
}

function enabled() {
  if (configLoader.isFeatureEnabled('adaptiveResponseDelay') === false) return false;
  if (behavior().enabled === false) return false;
  // LAYAN 3.1: effective = legacy dynamicTimingEnabled AND 3.1 responseTimingEnabled.
  if (settings.isResponseTimingEnabled) return settings.isResponseTimingEnabled();
  return settings.get('dynamicTimingEnabled') !== false;
}

function multiplier() {
  try {
    const value = Number(settings.get('responseTimingMultiplier'));
    if (Number.isFinite(value) && value > 0) return Math.max(25, Math.min(300, value)) / 100;
  } catch (e) { /* fall through */ }
  return 1;
}

function clampDelay(ms, minMs, maxMs) {
  return Math.max(minMs, Math.min(maxMs, Math.round(ms)));
}

/** Target total time for a request category, in ms (pre-multiplier). */
function targetFor(category, processingMs = 0) {
  const b = behavior();
  const targets = b.targets || {};
  const range = targets[category];
  if (Array.isArray(range) && range.length === 2) {
    const [min, max] = range.map(Number);
    if (Number.isFinite(min) && Number.isFinite(max)) {
      let target = min + Math.random() * (max - min);
      if (b.randomizationEnabled === false) target = (min + max) / 2;
      return target;
    }
  }
  if (range === 'actualProcessingTime') return processingMs;
  // Fallback: normal conversation band.
  return 2000 + Math.random() * 2000;
}

/**
 * How long to wait AFTER processing so the total perceived time lands in
 * the category band. Processing time counts toward the band; the result
 * is >= 0, scaled by the multiplier, capped by the absolute maximum, and
 * NEVER re-adds a minimum floor on top (3.0 double-delay bug).
 */
function remainingDelay(category, processingMs = 0) {
  if (!enabled()) return 0;
  const b = behavior();
  const spent = Math.max(0, Number(processingMs) || 0);
  const target = targetFor(category, spent);
  const remaining = target - spent;
  if (remaining <= 0) return 0; // processing already took the whole band

  let cap = Number(settings.get('timingMaxMs'));
  if (!Number.isFinite(cap) || cap <= 0) cap = Number(b.maximumDelayMs) || 12000;
  const behaviorCap = Number(b.maximumDelayMs) || 12000;
  cap = Math.min(cap, behaviorCap) * multiplier();

  let delay = remaining * multiplier();
  // Optional admin floor: only ever raises a positive delay, never adds to
  // a reply whose processing already filled its band.
  const floor = Number(settings.get('timingMinMs'));
  if (Number.isFinite(floor) && floor > 0 && delay > 0) delay = Math.max(delay, floor * multiplier());
  return clampDelay(delay, 0, Math.max(0, cap));
}

/** Pause between separate reply parts: 700–1800ms band × multiplier. */
function betweenPartsDelay() {
  if (!enabled()) return 0;
  const b = behavior();
  const range = Array.isArray(b.betweenPartsMs) ? b.betweenPartsMs.map(Number) : [700, 1800];
  const [min, max] = (range.length === 2 && range.every(Number.isFinite)) ? range : [700, 1800];
  const base = b.randomizationEnabled === false ? (min + max) / 2 : min + Math.random() * (max - min);
  return Math.round(base * multiplier());
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve(false);
  return new Promise((resolve) => setTimeout(() => resolve(false), ms));
}

/**
 * Sleep that resolves early (cancelled=true) when `shouldCancel()` turns
 * true — polled every 100ms so new incoming messages / aborts cut the
 * artificial pause instead of letting it run to completion.
 */
function sleepCancellable(ms, shouldCancel) {
  if (!(ms > 0)) return Promise.resolve(false);
  if (typeof shouldCancel !== 'function') return sleep(ms);
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const tick = () => {
      let cancelled = false;
      try { cancelled = Boolean(shouldCancel()); } catch (e) { cancelled = false; }
      if (cancelled) { resolve(true); return; }
      if (Date.now() - startedAt >= ms) { resolve(false); return; }
      setTimeout(tick, Math.min(100, ms));
    };
    tick();
  });
}

const GREETING_PATTERN = /^(?:سلام|مرحبا|هلا|أهلا|hi|hello|hey|صباح|مساء)[^\p{L}]{0,3}$/iu;

/** Classify a simple request category for timing purposes (LAYAN 3.1). */
function categoryFor(text = '', hasMedia = false) {
  if (hasMedia) return 'videoAnalysisMs';
  const value = String(text || '').trim();
  if (!value) return 'normalConversationMs';
  // Emoji-only / symbol-only signals answer fastest.
  if (correction && correction.isEmojiOnlyMessage(value)) return 'emojiOnlyMs';
  if (value.length <= 40 && GREETING_PATTERN.test(value)) return 'simpleGreetingMs';
  // One-or-two-word casual signals (ها، وينج، شكو، هههههه): short band.
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length <= 2 && value.length <= 24) return 'shortMessageMs';
  if (value.length <= 80 && /[؟?]/.test(value)) return 'shortQuestionMs';
  if (value.length > 400) return 'mediumExplanationMs';
  return 'normalConversationMs';
}

module.exports = {
  behavior,
  enabled,
  multiplier,
  targetFor,
  remainingDelay,
  betweenPartsDelay,
  clampDelay,
  sleep,
  sleepCancellable,
  categoryFor,
};
