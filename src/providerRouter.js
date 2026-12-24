'use strict';
/** Independent AI provider registry and in-memory key manager. */
const { config } = require('./config');
const db = require('./db');

const providers = new Map();

function callGemini(params) {
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey: params.apiKey });
  const { apiKey, ...request } = params;
  return ai.models.generateContent(request);
}

function registerProvider(name, adapter) {
  if (!/^[a-z][a-z0-9_]*$/.test(String(name))) throw new Error('Provider name invalid');
  if (typeof adapter !== 'function') throw new Error('Provider adapter must be a function');
  providers.set(name, adapter);
  return adapter;
}

registerProvider('gemini', callGemini);
// D-09 (approved 2026-12-24, fallback first): generic OpenAI-compatible
// adapter. The owner selects the actual endpoint/model via env
// (AI_FALLBACK_BASE_URL / AI_FALLBACK_MODEL / AI_FALLBACK_API_KEYS);
// nothing is hardcoded beyond the protocol. Text generation only.
registerProvider('openai_compatible', require('./openaiCompatibleProvider').createDefaultAdapter());

function getProvider(name) {
  return providers.get(name) || null;
}

function listProviders() {
  return [...providers.keys()].map((name) => ({ name, configured: name === config.aiProvider }));
}

function environmentKeys(provider) {
  if (provider === 'gemini') return config.geminiApiKeys || [];
  if (provider === config.aiFallbackProvider) return config.aiFallbackApiKeys || [];
  const value = config[`${provider}ApiKeys`];
  return Array.isArray(value) ? value : [];
}

class KeyManager {
  constructor(provider = 'gemini') {
    this.provider = provider;
  }

  keys() {
    const result = [];
    const seen = new Set();
    for (const [index, key] of environmentKeys(this.provider).entries()) {
      if (!key) continue;
      const hash = db.hashApiKey(key);
      if (seen.has(hash)) continue;
      seen.add(hash);
      result.push({ id: `env:${hash}`, key, label: `environment-${index + 1}`, hash, source: 'environment' });
    }
    let records = [];
    try { records = db.listApiKeyMetadata(this.provider); } catch (e) { /* environment fallback */ }
    for (const record of records) {
      if (!record.enabled) continue;
      try {
        const key = db.getApiKeySecret(record.id);
        if (!key) continue;
        const fingerprint = db.hashApiKey(key);
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        result.push({ id: `db:${record.id}`, key, label: record.key_label, hash: fingerprint, source: 'database', recordId: record.id });
      } catch (e) {
        // A key encrypted with an old/unavailable key is skipped, not logged.
      }
    }
    return result;
  }

  markUsed(keyRef) {
    if (keyRef && keyRef.source === 'database' && keyRef.recordId != null) db.markApiKeyUsed(keyRef.recordId);
  }

  status() {
    try {
      return this.keys().map((entry) => ({
        id: entry.source === 'environment' ? `env:${entry.hash.slice(0, 12)}` : `db:${entry.recordId}`,
        label: entry.label,
        source: entry.source,
        enabled: true,
      }));
    } catch (e) {
      return [];
    }
  }
}

async function generate(provider, params) {
  const adapter = getProvider(provider);
  if (!adapter) {
    const error = new Error(`AI provider not registered: ${provider}`);
    error.code = 'PROVIDER_NOT_FOUND';
    throw error;
  }
  return adapter(params);
}

module.exports = { registerProvider, getProvider, listProviders, generate, KeyManager };
