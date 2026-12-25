'use strict';
/**
 * LAYAN 2.0 — Response Timing Engine.
 *
 * Independent of model logic: measures processing time, computes a
 * remaining configurable delay (min/max from config/response-behavior.json),
 * and never delays urgent/safety responses twice or as punishment.
 */
const configLoader = require('../configLoader');
const settings = require('../settings');

function behavior() {
  return configLoader.get('response-behavior') || {};
}

function enabled() {
  if (configLoader.isFeatureEnabled('adaptiveResponseDelay') === false) return false;
  if (behavior().enabled === false) return false;
  // LAYAN 3.0: owner can disable dynamic timing from the admin panel.
  return settings.get('dynamicTimingEnabled') !== false;
}

function clampDelay(ms, minMs, maxMs) {
  return Math.max(minMs, Math.min(maxMs, Math.round(ms)));
}

/** Target total time for a request category, in ms. */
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
  return 3000 + Math.random() * 3000;
}

/**
 * Compute how long to wait AFTER processing finished so total perceived time
 * lands in the configured band. Processing time is included; result is >= 0 and
 * never exceeds maximumDelayMs.
 */
function remainingDelay(category, processingMs = 0) {
  if (!enabled()) return 0;
  const b = behavior();
  // LAYAN 3.0: dynamic min/max from the settings layer (admin-editable).
  let min = Number(settings.get('timingMinMs'));
  let max = Number(settings.get('timingMaxMs'));
  if (!Number.isFinite(min) || min < 0) min = Number(b.minimumDelayMs) || 0;
  if (!Number.isFinite(max) || max < min) max = Number(b.maximumDelayMs) || 12000;
  const target = targetFor(category, processingMs);
  const remaining = target - processingMs;
  if (remaining <= 0) return 0; // never delay beyond actual processing time
  const floor = Math.max(0, min - Math.min(processingMs, min));
  return clampDelay(remaining + floor, 0, Math.max(0, max - Math.min(processingMs, max)));
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Classify a simple request category for timing purposes. */
function categoryFor(text = '', hasMedia = false) {
  if (hasMedia) return 'videoAnalysisMs';
  const value = String(text || '').trim();
  if (!value) return 'normalConversationMs';
  if (value.length <= 30 && /^(?:سلام|مرحبا|هلا|أهلا|hi|hello|hey|صباح|مساء)[^\p{L}]{0,3}$/iu.test(value)) return 'simpleGreetingMs';
  if (value.length <= 80 && /[؟?]/.test(value)) return 'shortQuestionMs';
  if (value.length > 400) return 'mediumExplanationMs';
  return 'normalConversationMs';
}

module.exports = { behavior, enabled, targetFor, remainingDelay, clampDelay, sleep, categoryFor };
