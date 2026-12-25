'use strict';
/**
 * LAYAN 3.0 — Bounded response continuation driver.
 *
 * Supports replies that legitimately unfold in stages tied to the SAME request
 * (e.g. "لحظة أشوفه" → result → note) without waiting for the user to write
 * «كمل». Hard safety rules:
 *  - only continues when the model itself declared continuation=true
 *  - bounded by maxSteps (settings) — no open generation loops
 *  - aborts immediately when the per-chat token aborts (new incoming message,
 *    shutdown, admin cancel)
 *  - every stage must relate to the current request via the continuation
 *    instruction (no random proactive messages)
 */
const MAX_STEPS_HARD_CAP = 5;

function maxSteps() {
  const settings = require('../settings');
  const value = Number(settings.get('maxContinuationSteps'));
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.min(MAX_STEPS_HARD_CAP, Math.floor(value));
}

function enabled() {
  const configLoader = require('../configLoader');
  const settings = require('../settings');
  // LAYAN 3.1: continuationEnabled (3.1 name) gates automatic continuation
  // together with the legacy responseContinuationEnabled key.
  let aliasOn = true;
  try { aliasOn = settings.get('continuationEnabled') !== false; } catch (e) { aliasOn = true; }
  return configLoader.isFeatureEnabled('responseContinuation')
    && settings.get('responseContinuationEnabled') !== false
    && aliasOn;
}

/** Decide whether another continuation stage may run. */
function shouldContinue({ continuation = false, step = 0, token = null }) {
  if (!continuation) return false;
  if (!enabled()) return false;
  if (step >= maxSteps()) return false;
  if (token && token.aborted) return false;
  return true;
}

/** Instruction appended to the continuation generation turn. */
function continuationInstruction() {
  return [
    '--- CONTINUATION TASK (نفس الطلب الحالي) ---',
    'أكملي الجزء التالي المرتبط بنفس الطلب نفسه: نفس الموضوع، نفس المعالجة، دون تكرار ما أرسلته سابقاً.',
    'لا تبدئي موضوعاً جديداً ولا تسألي سؤالاً تمت الإجابة عنه.',
    'إذا لم يبق شيء ذو صلة فعلياً بالطلب، أنهي بعلامة continuation=false.',
    'التزمي بنفس OUTPUT FORMAT.',
  ].join('\n');
}

module.exports = { shouldContinue, continuationInstruction, maxSteps, MAX_STEPS_HARD_CAP };
