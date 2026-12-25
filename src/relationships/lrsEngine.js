'use strict';
/**
 * LAYAN 2.0 — Relationship System (LRS).
 *
 * Eight progressive conversational familiarity stages. Stages personalize
 * conversational style ONLY — never assistance quality, respect, access, or
 * identity truth. Progression depends on meaningful interactions and active
 * days; spam, intimate language, sensitive disclosure, appearance or
 * manipulation attempts never progress the level. Inactivity is never
 * penalized. All state is per-user and isolated in the lrs_state table.
 */
const db = require('../db');
const configLoader = require('../configLoader');
const logger = require('../logger');

const MIN_LEVEL = 1;
const MAX_LEVEL = 8;

function config() {
  return configLoader.get('relationships') || {};
}

function thresholds() {
  const rows = config().thresholds || [];
  // Sorted ascending by level; each row: { level, meaningfulInteractions, activeDays }
  return rows
    .map((row) => ({
      level: Number(row.level),
      meaningful: Number(row.meaningfulInteractions || 0),
      days: Number(row.activeDays || 0),
    }))
    .filter((row) => Number.isInteger(row.level) && row.level >= MIN_LEVEL && row.level <= MAX_LEVEL)
    .sort((a, b) => a.level - b.level);
}

function levelDefinition(level) {
  const levels = config().levels || [];
  return levels.find((entry) => Number(entry.level) === level) || null;
}

function clampLevel(level) {
  return Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, Math.round(Number(level) || MIN_LEVEL)));
}

function getState(userId) {
  return db.getLrsState(userId);
}

/**
 * Compute the level a given (meaningfulInteractions, activeDays) pair maps to:
 * the highest threshold whose requirements are both satisfied.
 */
function levelForStats(meaningfulInteractions, activeDays) {
  const rows = thresholds();
  let level = MIN_LEVEL;
  for (const row of rows) {
    if (meaningfulInteractions >= row.meaningful && activeDays >= row.days) level = row.level;
  }
  return clampLevel(level);
}

/**
 * Evaluate progression after an interaction. Rules:
 *  - start at level 1
 *  - increase by no more than one stage per evaluation
 *  - never decrease (inactivity is not penalized)
 *  - empty/spam messages do not count as meaningful
 */
function evaluate(userId, { meaningful = false } = {}) {
  const rules = (config().progressionRules) || {};
  const state = db.recordLrsInteraction(userId, { meaningful });
  if (!state) return null;
  const target = levelForStats(state.meaningful_interaction_count || 0, state.active_days || 0);
  const current = clampLevel(state.relationship_level || MIN_LEVEL);
  const maxStep = Math.max(1, Number(rules.maxIncreasePerEvaluation) || 1);
  let next = current;
  if (target > current) next = Math.min(target, current + maxStep);
  if (next !== current) {
    db.updateLrsState(userId, { relationship_level: next });
    logger.info('lrs', `المستخدم ${userId}: المستوى ${current} -> ${next}`);
  }
  return db.getLrsState(userId);
}

/** Explicit user style override applies immediately and is stored. */
function setStyleOverride(userId, preferences = {}) {
  const state = db.getLrsState(userId);
  const merged = { ...(state && state.style_preferences) || {}, ...preferences };
  return db.updateLrsState(userId, { style_preferences: merged });
}

function setInitiativePreference(userId, preference) {
  const allowed = ['unknown', 'direct', 'contextual', 'minimal'];
  const value = allowed.includes(preference) ? preference : 'unknown';
  return db.updateLrsState(userId, { initiative_preference: value });
}

/** Personalization reset: back to level 1 with zeroed counters. */
function reset(userId) {
  return db.updateLrsState(userId, {
    relationship_level: MIN_LEVEL,
    interaction_count: 0,
    meaningful_interaction_count: 0,
    active_days: 0,
    context_confidence: 0,
    style_preferences: {},
    initiative_preference: 'unknown',
  });
}

/** Style text for the prompt builder, based on the current level. */
function styleForLevel(level) {
  const definition = levelDefinition(clampLevel(level));
  return definition ? { key: definition.key, label: definition.label, style: definition.style } : null;
}

module.exports = {
  MIN_LEVEL, MAX_LEVEL,
  config, thresholds, levelDefinition, clampLevel,
  getState, evaluate, levelForStats,
  setStyleOverride, setInitiativePreference, reset, styleForLevel,
};
