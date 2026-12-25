'use strict';
/**
 * LAYAN 3.1 — Per-request response timing measurements.
 *
 * Measures each pipeline stage with monotonic timestamps and logs ONLY
 * durations + stage names (never message content, prompts or secrets):
 *   queueWait, contextLoad, promptBuild, gemini, tool, processing
 *   (post-model), artificialDelay, telegramSend, total.
 *
 * Usage:
 *   const timer = createTimer();
 *   ... timer.mark('contextLoad'); timer.mark('promptBuild');
 *   const summary = timer.summary(); // { queueWaitMs, ..., totalMs }
 *   logSummary(timer, 'conversation');
 */
const logger = require('../logger');

function now() {
  // performance.now is monotonic and immune to wall-clock adjustments.
  return typeof performance !== 'undefined' && performance.now
    ? performance.now()
    : Date.now();
}

function createTimer(startedAt) {
  const start = startedAt != null ? startedAt : now();
  let lastMark = start;
  const durations = {};

  const timer = {
    start,
    /** Record time since the previous mark (or start) under `name`. */
    mark(name) {
      const t = now();
      const key = String(name);
      durations[key] = (durations[key] || 0) + (t - lastMark);
      lastMark = t;
      return timer;
    },
    /** Add an externally measured duration (e.g. queue wait, send time). */
    add(name, ms) {
      const value = Number(ms);
      if (Number.isFinite(value) && value >= 0) {
        durations[String(name)] = (durations[String(name)] || 0) + value;
      }
      return timer;
    },
    /** Plain summary: one `*Ms` number per measured stage + totalMs. */
    summary() {
      const out = {};
      for (const [name, ms] of Object.entries(durations)) {
        out[`${name}Ms`] = Math.round(ms);
      }
      out.totalMs = Math.round(now() - start);
      return out;
    },
    durations() {
      return { ...durations };
    },
  };
  return timer;
}

/** Log durations only. Safe for production logs: no content, no secrets. */
function logSummary(timer, moduleName = 'metrics', extra = {}) {
  if (!timer || typeof timer.summary !== 'function') return null;
  const summary = timer.summary();
  const label = Object.entries(summary)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  logger.info(moduleName, `timings ${label}`, extra && Object.keys(extra).length ? extra : undefined);
  return summary;
}

module.exports = { createTimer, logSummary, now };
