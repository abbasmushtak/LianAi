'use strict';
/**
 * LAYAN 2.0 — Central configuration loader.
 *
 * Loads the canonical JSON files from config/ and security/ once, validates
 * their shape, and exposes them through a single access point so behavior
 * is configurable without scattering constants. Secrets are NEVER read from
 * these files — only from environment variables (see src/config.js).
 */
const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { config } = require('./config');

const CONFIG_DIR = path.join(config.rootDir, 'config');
const SECURITY_DIR = path.join(config.rootDir, 'security');

const cache = new Map();
const warnings = [];

function readJsonFile(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    warnings.push(`تعذر قراءة ${path.basename(filePath)}: ${e.message} — استخدام القيمة الافتراضية`);
    return fallback;
  }
}

function load(name) {
  if (cache.has(name)) return cache.get(name);
  const fallbacks = {
    'app': {},
    'personality': { core: {}, writingStyle: {}, responsePriorities: [] },
    'identity-response': { enabled: true, canonicalFacts: {} },
    'relationships': { levels: [], thresholds: [], progressionRules: {} },
    'response-behavior': {},
    'memory': { categories: [], rules: {} },
    'character-memory': {},
    'character-lore': { facts: [] },
    'media': {},
    'social-platforms': { platforms: {} },
    'model': {},
    'features': {},
  };
  const value = readJsonFile(path.join(CONFIG_DIR, `${name}.json`), fallbacks[name] || {});
  cache.set(name, value);
  return value;
}

function loadSecurity(name) {
  if (cache.has(`security:${name}`)) return cache.get(`security:${name}`);
  const value = readJsonFile(path.join(SECURITY_DIR, `${name}.json`), {});
  cache.set(`security:${name}`, value);
  return value;
}

function get(name) { return load(name); }
function security(name) { return loadSecurity(name); }

function features() {
  const flags = load('features');
  // Environment overrides keep hosting flexible without editing JSON:
  // FEATURE_<NAME>=false disables a flag. Unknown names are ignored.
  const result = { ...flags };
  for (const [key, value] of Object.entries(process.env)) {
    const match = /^FEATURE_([A-Z0-9_]+)$/.exec(key);
    if (!match) continue;
    const flagName = match[1].toLowerCase().replace(/_([a-z])/g, (m, c) => c.toUpperCase());
    if (flagName in result) result[flagName] = String(value).toLowerCase() === 'true';
  }
  return result;
}

function isFeatureEnabled(name) {
  const flags = features();
  return flags[name] !== false;
}

/** Validate required config sections at startup; returns safe warnings only. */
function validateAll() {
  const problems = [];
  const identity = load('identity-response');
  if (identity.enabled && (!identity.canonicalFacts || !identity.canonicalFacts.name)) {
    problems.push('identity-response.json يفتقر canonicalFacts.name');
  }
  const relationships = load('relationships');
  if (relationships.enabled && (!Array.isArray(relationships.levels) || relationships.levels.length !== 8)) {
    problems.push('relationships.json يجب أن يحتوي 8 مستويات بالضبط');
  }
  if (relationships.enabled && (!Array.isArray(relationships.thresholds) || relationships.thresholds.length !== 8)) {
    problems.push('relationships.json يفتقر جدول العتبات (8 صفوف)');
  }
  const behavior = load('response-behavior');
  if (behavior.enabled) {
    if (!(Number(behavior.minimumDelayMs) > 0) || !(Number(behavior.maximumDelayMs) >= Number(behavior.minimumDelayMs))) {
      problems.push('response-behavior.json: minimumDelayMs/maximumDelayMs غير صالحين');
    }
  }
  for (const warning of warnings) problems.push(warning);
  return problems;
}

function reload() {
  cache.clear();
  warnings.length = 0;
  return validateAll();
}

function startupReport() {
  const problems = validateAll();
  for (const problem of problems) logger.warn('config', problem);
  return problems;
}

module.exports = { get, security, features, isFeatureEnabled, validateAll, reload, startupReport, CONFIG_DIR, SECURITY_DIR };
